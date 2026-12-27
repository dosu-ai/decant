import type { Database } from "bun:sqlite";
import { zstdCompressSync, zstdDecompressSync } from "bun";
import { withImmediateTransaction } from "./db.ts";
import { byteLength, canonicalJson, get } from "./json.ts";
import type { Json, NormalizedBlock } from "./model.ts";
import {
  CURRENT_STORAGE_COMPACT_VERSION,
  deleteSyncStateKeys,
  readSyncStateInteger,
  SYNC_STATE_STORAGE_COMPACT_BLOCK_CURSOR,
  SYNC_STATE_STORAGE_COMPACT_CURSOR_VERSION,
  SYNC_STATE_STORAGE_COMPACT_MESSAGE_CURSOR,
  SYNC_STATE_STORAGE_COMPACT_VERSION,
  writeSyncStateInteger,
} from "./sync-state.ts";

const MIN_COMPRESS_BYTES = 1024;
const MIN_FACTOR_RAW_BYTES = 256;
const MIN_FACTOR_FIELD_BYTES = 64;
const MIN_FACTOR_SKEL_COMPRESS_BYTES = 128;
const MIN_RAW_SAVINGS_BYTES = 64;
const MIN_FACTOR_UPGRADE_SAVINGS_BYTES = 32;
const MIN_TOOL_RESULT_SAVINGS_BYTES = 32;
const COMPACT_BATCH_SIZE = 128;
const COMPACT_SCAN_WINDOW = 4_096;
const STRICT_UTF8_DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

// 4-byte magic ("DCF1") + 1-byte codec flag (0 = UTF-8 JSON, 1 = Zstd UTF-8 JSON).
// Cannot collide with standard Zstd frame magic (28 B5 2F FD).
const FACTORED_RAW_MAGIC = Buffer.from([0x44, 0x43, 0x46, 0x31]);
const FACTORED_RAW_HEADER_BYTES = 5;
const FACTORED_RAW_PLAIN = 0;
const FACTORED_RAW_ZSTD = 1;
const FACTOR_REF_KEY = "$dr";
const FACTOR_ESC_KEY = "$de";

export const MESSAGE_METADATA_SQL = "COALESCE(m.raw_meta, m.raw)";

export const METADATA_PATHS = [
  ["isSidechain"],
  ["subtype"],
  ["type"],
  ["isCompactSummary"],
  ["compactMetadata", "trigger"],
  ["compactMetadata", "preTokens"],
  ["data", "preCompactionTokens"],
  ["payload", "role"],
  ["message", "id"],
  ["message", "usage"],
  ["cost"],
  ["metrics", "cost_usd"],
  ["model", "providerID"],
  ["providerID"],
  ["reasoning_tokens"],
  ["callID"],
  ["id"],
  ["name"],
  ["tool"],
  ["state", "metadata", "sessionID"],
  ["state", "metadata", "sessionId"],
  ["sessionId"],
  ["agentId"],
  ["extra", "context_management", "type"],
  ["_compressed_summary"],
  ["usage"],
  ["tokensBefore"],
  ["message", "provider"],
  ["provider"],
  ["modelId"],
] as const;

export interface StoredMessageRaw {
  raw: string | Uint8Array;
  rawMeta: string | null;
  rawBytes: number | null;
}

export interface StoredBlockToolResult {
  toolResult: string | Uint8Array | null;
  toolResultBytes: number | null;
}

export interface FactorableBlock {
  ordinal: number;
  type: string | null;
  text: string | null;
  toolInput: string | null;
  toolResult: string | null;
}

type FactorRefField = "tr" | "tx" | "txo" | "ti" | "tis";

export function isFactoredMessageRaw(raw: string | Uint8Array | null | undefined): boolean {
  if (!(raw instanceof Uint8Array) || raw.byteLength < FACTORED_RAW_HEADER_BYTES) {
    return false;
  }
  return (
    raw[0] === FACTORED_RAW_MAGIC[0] &&
    raw[1] === FACTORED_RAW_MAGIC[1] &&
    raw[2] === FACTORED_RAW_MAGIC[2] &&
    raw[3] === FACTORED_RAW_MAGIC[3]
  );
}

export function decodeFactoredSkeleton(raw: Uint8Array): string {
  if (!isFactoredMessageRaw(raw) || raw.byteLength <= FACTORED_RAW_HEADER_BYTES) {
    throw new Error("factored message source record is malformed");
  }
  const flag = raw[4];
  const body = raw.subarray(FACTORED_RAW_HEADER_BYTES);
  if (flag === FACTORED_RAW_PLAIN) {
    return STRICT_UTF8_DECODER.decode(body);
  }
  if (flag === FACTORED_RAW_ZSTD) {
    return STRICT_UTF8_DECODER.decode(zstdDecompressSync(body));
  }
  throw new Error(`unsupported factored message codec flag ${flag}`);
}

export function factorableBlocksFromNormalized(
  blocks: readonly NormalizedBlock[],
): FactorableBlock[] {
  return blocks.map((block) => ({
    ordinal: block.ordinal,
    type: block.blockType,
    text: block.text,
    toolInput: block.toolInput === undefined ? null : canonicalJson(block.toolInput),
    toolResult: block.toolResult,
  }));
}

interface DbBlockPayloadRow {
  ordinal: number;
  type: string | null;
  text: string | null;
  tool_input: string | null;
  tool_result: string | Uint8Array | null;
  tool_result_bytes: number | null;
}

export function factorableBlocksFromRows(rows: readonly DbBlockPayloadRow[]): FactorableBlock[] {
  return rows.map((row) => ({
    ordinal: row.ordinal,
    type: row.type,
    text: row.text,
    toolInput: row.tool_input,
    toolResult: decodeBlockToolResult(row.tool_result, row.tool_result_bytes),
  }));
}

function loadFactorableBlocks(db: Database, messageId: number): FactorableBlock[] {
  const rows = db
    .query(
      `SELECT ordinal, type, text, tool_input, tool_result, tool_result_bytes
         FROM block WHERE message_id = ?1 ORDER BY ordinal`,
    )
    .all(messageId) as DbBlockPayloadRow[];
  return factorableBlocksFromRows(rows);
}

function factorMessageRawJson(
  value: Json,
  blocks: readonly FactorableBlock[],
): { skeleton: Json; refsReplaced: number } {
  const stringRefs = new Map<string, [number, FactorRefField]>();
  const objectRefs = new Map<string, [number, FactorRefField]>();
  for (const block of blocks) {
    if (block.toolResult != null && byteLength(block.toolResult) >= MIN_FACTOR_FIELD_BYTES) {
      if (!stringRefs.has(block.toolResult)) {
        stringRefs.set(block.toolResult, [block.ordinal, "tr"]);
      }
    }
    if (block.text != null && byteLength(block.text) >= MIN_FACTOR_FIELD_BYTES) {
      if (!stringRefs.has(block.text)) {
        stringRefs.set(block.text, [block.ordinal, "tx"]);
      }
      if (block.type === "other" && !objectRefs.has(block.text)) {
        objectRefs.set(block.text, [block.ordinal, "txo"]);
      }
    }
    if (block.toolInput != null && byteLength(block.toolInput) >= MIN_FACTOR_FIELD_BYTES) {
      if (!objectRefs.has(block.toolInput)) {
        objectRefs.set(block.toolInput, [block.ordinal, "ti"]);
      }
      if (!stringRefs.has(block.toolInput)) {
        stringRefs.set(block.toolInput, [block.ordinal, "tis"]);
      }
    }
  }
  if (stringRefs.size === 0 && objectRefs.size === 0) {
    return { skeleton: value, refsReplaced: 0 };
  }

  let refsReplaced = 0;
  const walk = (node: Json): Json => {
    if (typeof node === "string") {
      const hit = stringRefs.get(node);
      if (hit != null) {
        refsReplaced += 1;
        const ref = Object.create(null) as Record<string, Json>;
        ref[FACTOR_REF_KEY] = hit;
        return ref;
      }
      return node;
    }
    if (Array.isArray(node)) {
      return node.map(walk);
    }
    if (node != null && typeof node === "object") {
      if (objectRefs.size > 0) {
        const hit = objectRefs.get(canonicalJson(node));
        if (hit != null) {
          refsReplaced += 1;
          const ref = Object.create(null) as Record<string, Json>;
          ref[FACTOR_REF_KEY] = hit;
          return ref;
        }
      }
      const out = Object.create(null) as Record<string, Json>;
      let escaped: Record<string, Json> | null = null;
      for (const key of Object.keys(node)) {
        const child = walk(node[key] as Json);
        if (key === FACTOR_REF_KEY || key === FACTOR_ESC_KEY) {
          escaped ??= Object.create(null) as Record<string, Json>;
          escaped[key] = child;
        } else {
          out[key] = child;
        }
      }
      if (escaped != null) {
        out[FACTOR_ESC_KEY] = escaped;
      }
      return out;
    }
    return node;
  };
  return { skeleton: walk(value), refsReplaced };
}

function rehydrateMessageRawJson(skeleton: Json, blocks: readonly FactorableBlock[]): Json {
  const byOrdinal = new Map<number, FactorableBlock>();
  for (const block of blocks) {
    byOrdinal.set(block.ordinal, block);
  }
  const walk = (node: Json): Json => {
    if (Array.isArray(node)) {
      return node.map(walk);
    }
    if (node != null && typeof node === "object") {
      const keys = Object.keys(node);
      if (keys.length === 1 && keys[0] === FACTOR_REF_KEY) {
        const ref = node[FACTOR_REF_KEY];
        if (!Array.isArray(ref) || ref.length !== 2) {
          throw new Error("invalid factored message block reference");
        }
        const [ordinal, field] = ref;
        if (typeof ordinal !== "number" || typeof field !== "string") {
          throw new Error("invalid factored message block reference fields");
        }
        const block = byOrdinal.get(ordinal);
        if (block == null) {
          throw new Error(`factored message references missing block ordinal ${ordinal}`);
        }
        if (field === "tr") {
          if (block.toolResult == null) {
            throw new Error(`factored message block ${ordinal} is missing tool_result`);
          }
          return block.toolResult;
        }
        if (field === "tx") {
          if (block.text == null) {
            throw new Error(`factored message block ${ordinal} is missing text`);
          }
          return block.text;
        }
        if (field === "txo") {
          if (block.text == null) {
            throw new Error(`factored message block ${ordinal} is missing object text`);
          }
          return JSON.parse(block.text) as Json;
        }
        if (field === "ti") {
          if (block.toolInput == null) {
            throw new Error(`factored message block ${ordinal} is missing tool_input`);
          }
          return JSON.parse(block.toolInput) as Json;
        }
        if (field === "tis") {
          if (block.toolInput == null) {
            throw new Error(`factored message block ${ordinal} is missing tool_input string`);
          }
          return block.toolInput;
        }
        throw new Error(`unsupported factored message reference field ${field}`);
      }
      const out = Object.create(null) as Record<string, Json>;
      for (const key of keys) {
        const value = node[key] as Json;
        if (key === FACTOR_ESC_KEY) {
          if (value == null || typeof value !== "object" || Array.isArray(value)) {
            throw new Error("invalid factored message escape map");
          }
          for (const escapedKey of Object.keys(value)) {
            out[escapedKey] = walk(value[escapedKey] as Json);
          }
        } else {
          out[key] = walk(value);
        }
      }
      return out;
    }
    return node;
  };
  return walk(skeleton);
}

function encodeFactoredEnvelope(skeletonJson: string): Uint8Array {
  const plainBuf = Buffer.from(skeletonJson, "utf8");
  let flag = FACTORED_RAW_PLAIN;
  let body: Uint8Array = plainBuf;
  if (plainBuf.byteLength >= MIN_FACTOR_SKEL_COMPRESS_BYTES) {
    const compressed = zstdCompressSync(plainBuf, { level: 3 });
    if (compressed.byteLength < plainBuf.byteLength) {
      flag = FACTORED_RAW_ZSTD;
      body = compressed;
    }
  }
  const out = new Uint8Array(FACTORED_RAW_HEADER_BYTES + body.byteLength);
  out.set(FACTORED_RAW_MAGIC, 0);
  out[4] = flag;
  out.set(body, FACTORED_RAW_HEADER_BYTES);
  return out;
}

export function rawMetadata(raw: Json): string {
  const metadata: Record<string, Json> = {};
  for (const path of METADATA_PATHS) {
    let value: Json | undefined = raw;
    for (const key of path) value = get(value, key);
    if (value === undefined) continue;
    let target = metadata;
    for (const key of path.slice(0, -1)) {
      target[key] ??= {};
      target = target[key] as Record<string, Json>;
    }
    target[path[path.length - 1] as string] = value;
  }
  if (get(raw, "type") === "session.compaction_complete") {
    metadata.data ??= {};
    (metadata.data as Record<string, Json>).preCompactionTokens ??= null;
  }
  return canonicalJson(metadata);
}

export function encodeMessageRaw(
  raw: string,
  parsed?: Json,
  blocks?: readonly FactorableBlock[],
): StoredMessageRaw {
  const bytes = byteLength(raw);
  const canFactor = blocks != null && blocks.length > 0 && bytes >= MIN_FACTOR_RAW_BYTES;
  if (!canFactor && bytes < MIN_COMPRESS_BYTES) return { raw, rawMeta: null, rawBytes: null };
  let value = parsed;
  if (value === undefined) {
    try {
      value = JSON.parse(raw) as Json;
    } catch {
      return { raw, rawMeta: null, rawBytes: null };
    }
  }
  const rawMeta = rawMetadata(value);
  const metaBytes = byteLength(rawMeta);

  let bestBlob: Uint8Array | null = null;
  if (bytes >= MIN_COMPRESS_BYTES) {
    const compressed = zstdCompressSync(raw, { level: 3 });
    if (compressed.byteLength + metaBytes + MIN_RAW_SAVINGS_BYTES < bytes) {
      bestBlob = compressed;
    }
  }

  if (canFactor && blocks != null) {
    const { skeleton, refsReplaced } = factorMessageRawJson(value, blocks);
    if (refsReplaced > 0) {
      const skeletonJson = canonicalJson(skeleton);
      const factoredBlob = encodeFactoredEnvelope(skeletonJson);
      const factoredTotal = factoredBlob.byteLength + metaBytes;
      const beatsPlain = factoredTotal + MIN_RAW_SAVINGS_BYTES < bytes;
      const beatsV1 = bestBlob == null || factoredBlob.byteLength < bestBlob.byteLength;
      if (beatsPlain && beatsV1) {
        const restored = canonicalJson(rehydrateMessageRawJson(skeleton, blocks));
        if (restored === raw) {
          bestBlob = factoredBlob;
        }
      }
    }
  }

  if (bestBlob == null) {
    return { raw, rawMeta: null, rawBytes: null };
  }
  return { raw: bestBlob, rawMeta, rawBytes: bytes };
}

export function decodeMessageRaw(
  raw: string | Uint8Array,
  blocks?: readonly FactorableBlock[],
): string {
  if (typeof raw === "string") return raw;
  if (raw.byteLength === 0) {
    throw new Error("compressed message source record is empty");
  }
  if (isFactoredMessageRaw(raw)) {
    if (blocks == null) {
      throw new Error(
        "factored message source record requires its blocks; use decodeStoredMessageRaw",
      );
    }
    const skeleton = JSON.parse(decodeFactoredSkeleton(raw)) as Json;
    return canonicalJson(rehydrateMessageRawJson(skeleton, blocks));
  }
  return STRICT_UTF8_DECODER.decode(zstdDecompressSync(raw));
}

export function decodeStoredMessageRaw(
  db: Database,
  messageId: number,
  raw: string | Uint8Array,
): string {
  if (typeof raw === "string" || !isFactoredMessageRaw(raw)) {
    return decodeMessageRaw(raw);
  }
  return decodeMessageRaw(raw, loadFactorableBlocks(db, messageId));
}

export function encodeBlockToolResult(toolResult: string | null): StoredBlockToolResult {
  if (toolResult == null) return { toolResult: null, toolResultBytes: null };
  const bytes = byteLength(toolResult);
  if (bytes < MIN_COMPRESS_BYTES) return { toolResult, toolResultBytes: null };
  const compressed = zstdCompressSync(toolResult, { level: 3 });
  if (compressed.byteLength + MIN_TOOL_RESULT_SAVINGS_BYTES >= bytes) {
    return { toolResult, toolResultBytes: null };
  }
  return { toolResult: compressed, toolResultBytes: bytes };
}

export function decodeBlockToolResult(
  toolResult: string | Uint8Array | null,
  expectedBytes?: number | null,
): string | null {
  if (toolResult == null || typeof toolResult === "string") return toolResult;
  if (toolResult.byteLength === 0) {
    throw new Error("compressed tool_result payload is empty");
  }
  const decoded = zstdDecompressSync(toolResult);
  if (expectedBytes != null && decoded.byteLength !== expectedBytes) {
    throw new Error(
      `compressed tool_result byte length ${decoded.byteLength} does not match recorded ${expectedBytes}`,
    );
  }
  return STRICT_UTF8_DECODER.decode(decoded);
}

export interface CompactMessageStorageResult {
  scanned: number;
  compressed: number;
  saved_bytes: number;
}

export interface CompactStorageOptions {
  startAfterId?: number;
  maxId?: number;
  cancel?: { aborted: boolean };
  onCursor?: (cursorId: number) => void;
}

export interface CompactPendingStorageResult {
  completed: boolean;
  messages: CompactMessageStorageResult;
  toolResults: CompactMessageStorageResult;
}

export interface CompactPendingProgress {
  phase: "messages" | "tool_results";
  result: Readonly<CompactMessageStorageResult>;
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  return a.byteLength === b.byteLength && Buffer.compare(a, b) === 0;
}

function isAborted(cancel: { aborted: boolean } | undefined): boolean {
  return cancel?.aborted === true;
}

function maxRowId(db: Database, table: "message" | "block"): number {
  const row = db.query(`SELECT COALESCE(MAX(id), 0) AS max_id FROM ${table}`).get() as {
    max_id: number;
  };
  return row.max_id;
}

export function compactMessageStorage(
  db: Database,
  onProgress?: (result: Readonly<CompactMessageStorageResult>) => void,
  options?: CompactStorageOptions,
): CompactMessageStorageResult {
  const result = { scanned: 0, compressed: 0, saved_bytes: 0 };
  const endId = options?.maxId ?? maxRowId(db, "message");
  let after = options?.startAfterId ?? 0;
  if (after >= endId) return result;
  const nextWindow = db.prepare(
    `SELECT MAX(id) AS end_id FROM (
       SELECT id FROM message WHERE id > ?1 AND id <= ?2 ORDER BY id LIMIT ?3
     )`,
  );
  const ids = db.prepare(
    `SELECT id FROM message
      WHERE id > ?1 AND id <= ?2
        AND (
          (typeof(raw) = 'text' AND octet_length(raw) >= ?3)
          OR (
            typeof(raw) = 'blob'
            AND substr(raw, 1, 4) != ?4
            AND EXISTS (
              SELECT 1 FROM block b INDEXED BY idx_block_message
               WHERE b.message_id = message.id
                 AND (
                   octet_length(COALESCE(b.text, '')) >= ?5
                   OR octet_length(COALESCE(b.tool_input, '')) >= ?5
                   OR COALESCE(b.tool_result_bytes, octet_length(COALESCE(b.tool_result, ''))) >= ?5
                 )
            )
          )
        )
      ORDER BY id LIMIT ?6`,
  );
  const read = db.prepare(
    "SELECT raw, raw_meta, CAST(raw AS BLOB) AS raw_blob FROM message WHERE id = ?1",
  );
  const update = db.prepare(
    "UPDATE message SET raw = ?1, raw_meta = ?2, raw_bytes = ?3 WHERE id = ?4",
  );
  try {
    while (after < endId) {
      if (isAborted(options?.cancel)) break;
      const windowRow = nextWindow.get(after, endId, COMPACT_SCAN_WINDOW) as {
        end_id: number | null;
      } | null;
      const windowEnd = windowRow?.end_id ?? null;
      if (windowEnd == null || windowEnd <= after) break;

      while (after < windowEnd) {
        if (isAborted(options?.cancel)) break;
        const batch = ids.all(
          after,
          windowEnd,
          MIN_FACTOR_RAW_BYTES,
          FACTORED_RAW_MAGIC,
          MIN_FACTOR_FIELD_BYTES,
          COMPACT_BATCH_SIZE,
        ) as { id: number }[];
        if (batch.length === 0) {
          after = windowEnd;
          options?.onCursor?.(after);
          break;
        }
        const batchLastId = batch[batch.length - 1]?.id ?? windowEnd;
        const nextAfter = batch.length < COMPACT_BATCH_SIZE ? windowEnd : batchLastId;
        let batchScanned = 0;
        let batchCompressed = 0;
        let batchSaved = 0;
        withImmediateTransaction(db, () => {
          for (const { id } of batch) {
            const row = read.get(id) as {
              raw: string | Uint8Array;
              raw_meta: string | null;
              raw_blob: Uint8Array;
            } | null;
            if (row == null) continue;
            if (typeof row.raw === "string") {
              batchScanned += 1;
              if (!bytesEqual(Buffer.from(row.raw, "utf8"), row.raw_blob)) continue;
              const blocks = loadFactorableBlocks(db, id);
              const encoded = encodeMessageRaw(row.raw, undefined, blocks);
              if (typeof encoded.raw === "string") continue;
              const decoded = decodeMessageRaw(encoded.raw, blocks);
              if (!bytesEqual(Buffer.from(decoded, "utf8"), row.raw_blob) || decoded !== row.raw) {
                throw new Error(`message ${id} failed lossless compression verification`);
              }
              update.run(encoded.raw, encoded.rawMeta, encoded.rawBytes, id);
              batchCompressed += 1;
              batchSaved +=
                row.raw_blob.byteLength -
                encoded.raw.byteLength -
                byteLength(encoded.rawMeta ?? "");
            } else if (!isFactoredMessageRaw(row.raw)) {
              batchScanned += 1;
              let original: string;
              let blocks: FactorableBlock[];
              try {
                original = decodeMessageRaw(row.raw);
                blocks = loadFactorableBlocks(db, id);
              } catch {
                continue;
              }
              if (blocks.length === 0) continue;
              const encoded = encodeMessageRaw(original, undefined, blocks);
              if (!isFactoredMessageRaw(encoded.raw) || typeof encoded.raw === "string") continue;
              const oldStoredBytes = row.raw.byteLength + byteLength(row.raw_meta ?? "");
              const newStoredBytes = encoded.raw.byteLength + byteLength(encoded.rawMeta ?? "");
              if (oldStoredBytes - newStoredBytes < MIN_FACTOR_UPGRADE_SAVINGS_BYTES) continue;
              const decoded = decodeMessageRaw(encoded.raw, blocks);
              if (decoded !== original) {
                throw new Error(`message ${id} failed lossless factoring verification`);
              }
              update.run(encoded.raw, encoded.rawMeta, encoded.rawBytes, id);
              batchCompressed += 1;
              batchSaved += oldStoredBytes - newStoredBytes;
            }
          }
          options?.onCursor?.(nextAfter);
        });
        result.scanned += batchScanned;
        result.compressed += batchCompressed;
        result.saved_bytes += batchSaved;
        after = nextAfter;
        onProgress?.({ ...result });
      }
    }
  } finally {
    nextWindow.finalize();
    ids.finalize();
    read.finalize();
    update.finalize();
  }
  return result;
}

export function compactBlockToolResultStorage(
  db: Database,
  onProgress?: (result: Readonly<CompactMessageStorageResult>) => void,
  options?: CompactStorageOptions,
): CompactMessageStorageResult {
  const result = { scanned: 0, compressed: 0, saved_bytes: 0 };
  const endId = options?.maxId ?? maxRowId(db, "block");
  let after = options?.startAfterId ?? 0;
  if (after >= endId) return result;
  const nextWindow = db.prepare(
    `SELECT MAX(id) AS end_id FROM (
       SELECT id FROM block WHERE id > ?1 AND id <= ?2 ORDER BY id LIMIT ?3
     )`,
  );
  const ids = db.prepare(
    `SELECT id FROM block WHERE id > ?1 AND id <= ?2 AND typeof(tool_result) = 'text'
       AND octet_length(tool_result) >= ?3 ORDER BY id LIMIT ?4`,
  );
  const read = db.prepare(
    "SELECT tool_result, CAST(tool_result AS BLOB) AS raw_blob FROM block WHERE id = ?1",
  );
  const update = db.prepare(
    "UPDATE block SET tool_result = ?1, tool_result_bytes = ?2 WHERE id = ?3",
  );
  try {
    while (after < endId) {
      if (isAborted(options?.cancel)) break;
      const windowRow = nextWindow.get(after, endId, COMPACT_SCAN_WINDOW) as {
        end_id: number | null;
      } | null;
      const windowEnd = windowRow?.end_id ?? null;
      if (windowEnd == null || windowEnd <= after) break;

      while (after < windowEnd) {
        if (isAborted(options?.cancel)) break;
        const batch = ids.all(after, windowEnd, MIN_COMPRESS_BYTES, COMPACT_BATCH_SIZE) as {
          id: number;
        }[];
        if (batch.length === 0) {
          after = windowEnd;
          options?.onCursor?.(after);
          break;
        }
        const batchLastId = batch[batch.length - 1]?.id ?? windowEnd;
        const nextAfter = batch.length < COMPACT_BATCH_SIZE ? windowEnd : batchLastId;
        let batchScanned = 0;
        let batchCompressed = 0;
        let batchSaved = 0;
        withImmediateTransaction(db, () => {
          for (const { id } of batch) {
            const row = read.get(id) as {
              tool_result: string | Uint8Array | null;
              raw_blob: Uint8Array | null;
            } | null;
            if (row == null || typeof row.tool_result !== "string" || row.raw_blob == null) {
              continue;
            }
            batchScanned += 1;
            if (!bytesEqual(Buffer.from(row.tool_result, "utf8"), row.raw_blob)) continue;
            const encoded = encodeBlockToolResult(row.tool_result);
            if (encoded.toolResult == null || typeof encoded.toolResult === "string") continue;
            const decompressed = zstdDecompressSync(encoded.toolResult);
            if (
              !bytesEqual(decompressed, row.raw_blob) ||
              STRICT_UTF8_DECODER.decode(decompressed) !== row.tool_result
            ) {
              throw new Error(`block ${id} failed lossless compression verification`);
            }
            update.run(encoded.toolResult, encoded.toolResultBytes, id);
            batchCompressed += 1;
            batchSaved += row.raw_blob.byteLength - encoded.toolResult.byteLength;
          }
          options?.onCursor?.(nextAfter);
        });
        result.scanned += batchScanned;
        result.compressed += batchCompressed;
        result.saved_bytes += batchSaved;
        after = nextAfter;
        onProgress?.({ ...result });
      }
    }
  } finally {
    nextWindow.finalize();
    ids.finalize();
    read.finalize();
    update.finalize();
  }
  return result;
}

export function storageCompactionPending(db: Database): boolean {
  if (
    readSyncStateInteger(db, SYNC_STATE_STORAGE_COMPACT_VERSION) >= CURRENT_STORAGE_COMPACT_VERSION
  ) {
    return false;
  }
  return (
    db.query("SELECT 1 FROM message LIMIT 1").get() != null ||
    db.query("SELECT 1 FROM block LIMIT 1").get() != null
  );
}

export function markStorageCompactionComplete(db: Database): void {
  withImmediateTransaction(db, () => {
    writeSyncStateInteger(db, SYNC_STATE_STORAGE_COMPACT_VERSION, CURRENT_STORAGE_COMPACT_VERSION);
    deleteSyncStateKeys(db, [
      SYNC_STATE_STORAGE_COMPACT_CURSOR_VERSION,
      SYNC_STATE_STORAGE_COMPACT_MESSAGE_CURSOR,
      SYNC_STATE_STORAGE_COMPACT_BLOCK_CURSOR,
    ]);
  });
}

export function compactPendingStorage(
  db: Database,
  cancel?: { aborted: boolean },
  onProgress?: (update: CompactPendingProgress) => void,
): CompactPendingStorageResult {
  const empty: CompactMessageStorageResult = { scanned: 0, compressed: 0, saved_bytes: 0 };
  if (
    readSyncStateInteger(db, SYNC_STATE_STORAGE_COMPACT_VERSION) >= CURRENT_STORAGE_COMPACT_VERSION
  ) {
    return { completed: true, messages: empty, toolResults: empty };
  }
  if (isAborted(cancel)) {
    return { completed: false, messages: empty, toolResults: empty };
  }
  const cursorVersion = readSyncStateInteger(db, SYNC_STATE_STORAGE_COMPACT_CURSOR_VERSION);
  if (cursorVersion !== CURRENT_STORAGE_COMPACT_VERSION) {
    withImmediateTransaction(db, () => {
      writeSyncStateInteger(
        db,
        SYNC_STATE_STORAGE_COMPACT_CURSOR_VERSION,
        CURRENT_STORAGE_COMPACT_VERSION,
      );
      deleteSyncStateKeys(db, [
        SYNC_STATE_STORAGE_COMPACT_MESSAGE_CURSOR,
        SYNC_STATE_STORAGE_COMPACT_BLOCK_CURSOR,
      ]);
    });
  }
  const messageCursor = readSyncStateInteger(db, SYNC_STATE_STORAGE_COMPACT_MESSAGE_CURSOR);
  const blockCursor = readSyncStateInteger(db, SYNC_STATE_STORAGE_COMPACT_BLOCK_CURSOR);
  const maxMessageId = maxRowId(db, "message");
  const maxBlockId = maxRowId(db, "block");
  const messages = compactMessageStorage(
    db,
    (result) => onProgress?.({ phase: "messages", result }),
    {
      startAfterId: messageCursor,
      maxId: maxMessageId,
      cancel,
      onCursor: (cursorId) =>
        writeSyncStateInteger(db, SYNC_STATE_STORAGE_COMPACT_MESSAGE_CURSOR, cursorId),
    },
  );
  if (isAborted(cancel)) {
    return { completed: false, messages, toolResults: empty };
  }
  const toolResults = compactBlockToolResultStorage(
    db,
    (result) => onProgress?.({ phase: "tool_results", result }),
    {
      startAfterId: blockCursor,
      maxId: maxBlockId,
      cancel,
      onCursor: (cursorId) =>
        writeSyncStateInteger(db, SYNC_STATE_STORAGE_COMPACT_BLOCK_CURSOR, cursorId),
    },
  );
  if (isAborted(cancel)) {
    return { completed: false, messages, toolResults };
  }
  markStorageCompactionComplete(db);
  return { completed: true, messages, toolResults };
}

export interface CopilotCompactionBackfillResult {
  repaired: number;
  unreadableMessageIds: number[];
}

const COMPACTION_NEEDS_REPAIR_SQL = `m.role = 'system'
  AND json_extract(${MESSAGE_METADATA_SQL}, '$.type') = 'session.compaction_complete'
  AND json_type(m.raw_meta, '$.data.preCompactionTokens') IS NULL`;

export function backfillCopilotCompactionMetadata(db: Database): CopilotCompactionBackfillResult {
  const candidates = db.prepare(`SELECT m.id FROM session s
    CROSS JOIN message m INDEXED BY idx_message_session ON m.session_id = s.id
    WHERE s.tool = 'copilot' AND ${COMPACTION_NEEDS_REPAIR_SQL}
    ORDER BY m.id`);
  const read = db.prepare(
    `SELECT m.raw, m.session_id FROM message m WHERE m.id = ?1 AND ${COMPACTION_NEEDS_REPAIR_SQL}`,
  );
  const update = db.prepare("UPDATE message SET raw_meta = ?1 WHERE id = ?2");
  const invalidate = db.prepare("UPDATE session SET peak_context_tokens = NULL WHERE id = ?1");
  const result: CopilotCompactionBackfillResult = { repaired: 0, unreadableMessageIds: [] };
  try {
    const pending = candidates.all() as { id: number }[];
    for (let start = 0; start < pending.length; start += COMPACT_BATCH_SIZE) {
      const batch = pending.slice(start, start + COMPACT_BATCH_SIZE);
      withImmediateTransaction(db, () => {
        for (const { id } of batch) {
          const row = read.get(id) as { raw: string | Uint8Array; session_id: number } | null;
          if (row == null) continue;
          let raw: Json;
          try {
            raw = JSON.parse(decodeStoredMessageRaw(db, id, row.raw)) as Json;
          } catch {
            result.unreadableMessageIds.push(id);
            continue;
          }
          update.run(rawMetadata(raw), id);
          invalidate.run(row.session_id);
          result.repaired += 1;
        }
      });
    }
  } finally {
    candidates.finalize();
    read.finalize();
    update.finalize();
    invalidate.finalize();
  }
  return result;
}
