import type { Database } from "bun:sqlite";
import { zstdCompressSync, zstdDecompressSync } from "bun";
import { withImmediateTransaction } from "./db.ts";
import { byteLength, canonicalJson, get, JsonDepthError } from "./json.ts";
import type { Json, NormalizedBlock } from "./model.ts";
import { compareCodePoints } from "./order.ts";
import {
  CURRENT_STORAGE_COMPACT_VERSION,
  deleteSyncStateKeys,
  readSyncStateInteger,
  SYNC_STATE_STORAGE_COMPACT_BLOCK_CURSOR,
  SYNC_STATE_STORAGE_COMPACT_CHUNK_CURSOR,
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
const COMPACT_BATCH_MAX_BYTES = 4 * 1024 * 1024;
const COMPACT_SCAN_WINDOW = 4_096;
const CHUNK_MAX_MESSAGES = 64;
const CHUNK_MAX_UNCOMPRESSED_BYTES = 256 * 1024;
const CHUNK_MIN_SESSION_MESSAGES = 4;
const MIN_CHUNK_SAVINGS_BYTES = 64;
const STRICT_UTF8_DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

// 4-byte magic ("DCF1") + 1-byte codec flag (0 = UTF-8 JSON, 1 = Zstd UTF-8 JSON).
// Cannot collide with standard Zstd frame magic (28 B5 2F FD).
const FACTORED_RAW_MAGIC = Buffer.from([0x44, 0x43, 0x46, 0x31]);
const FACTORED_RAW_HEADER_BYTES = 5;
const FACTORED_RAW_PLAIN = 0;
const FACTORED_RAW_ZSTD = 1;
// 4-byte magic ("DCC1") + uint32BE chunk_id + uint16BE entry_index.
const CHUNKED_RAW_MAGIC = Buffer.from([0x44, 0x43, 0x43, 0x31]);
const CHUNKED_RAW_REF_BYTES = 10;
const CHUNK_ENTRY_RAW = 0;
const CHUNK_ENTRY_FACTORED = 1;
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

export function isChunkedMessageRaw(raw: string | Uint8Array | null | undefined): boolean {
  if (!(raw instanceof Uint8Array) || raw.byteLength !== CHUNKED_RAW_REF_BYTES) {
    return false;
  }
  return (
    raw[0] === CHUNKED_RAW_MAGIC[0] &&
    raw[1] === CHUNKED_RAW_MAGIC[1] &&
    raw[2] === CHUNKED_RAW_MAGIC[2] &&
    raw[3] === CHUNKED_RAW_MAGIC[3]
  );
}

export function parseChunkedMessageRawRef(raw: Uint8Array): {
  chunkId: number;
  entryIndex: number;
} {
  if (!isChunkedMessageRaw(raw)) {
    throw new Error("invalid chunked message source reference");
  }
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  return {
    chunkId: view.getUint32(4, false),
    entryIndex: view.getUint16(8, false),
  };
}

function encodeChunkedMessageRawRef(chunkId: number, entryIndex: number): Uint8Array {
  const out = new Uint8Array(CHUNKED_RAW_REF_BYTES);
  out.set(CHUNKED_RAW_MAGIC, 0);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  view.setUint32(4, chunkId, false);
  view.setUint16(8, entryIndex, false);
  return out;
}

type ChunkEntry = [0 | 1, string];

function decodeChunkEntries(payload: Uint8Array): ChunkEntry[] {
  const parsed = JSON.parse(STRICT_UTF8_DECODER.decode(zstdDecompressSync(payload))) as unknown;
  if (!Array.isArray(parsed)) {
    throw new Error("message raw chunk payload is not an array");
  }
  return parsed as ChunkEntry[];
}

function decodeChunkEntry(
  entry: ChunkEntry | undefined,
  loadBlocks: () => readonly FactorableBlock[],
): string {
  if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[1] !== "string") {
    throw new Error("message raw chunk entry is malformed");
  }
  const [kind, body] = entry;
  if (kind === CHUNK_ENTRY_RAW) {
    return body;
  }
  if (kind === CHUNK_ENTRY_FACTORED) {
    return canonicalJson(rehydrateMessageRawJson(JSON.parse(body) as Json, loadBlocks()));
  }
  throw new Error(`unsupported message raw chunk entry kind ${String(kind)}`);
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

function jsonNodeCount(value: unknown): number {
  let count = 0;
  const stack: unknown[] = [value];
  while (stack.length > 0) {
    const current = stack.pop();
    count += 1;
    if (current == null || typeof current !== "object") continue;
    if (Array.isArray(current)) {
      for (const item of current) stack.push(item);
    } else {
      for (const val of Object.values(current)) stack.push(val);
    }
  }
  return count;
}

function sortedKeySignature(obj: Record<string, unknown>): string {
  const keys = Object.keys(obj);
  if (keys.length <= 1) return keys[0] ?? "";
  return keys.sort(compareCodePoints).join("\0");
}

function factorMessageRawJson(
  value: Json,
  blocks: readonly FactorableBlock[],
): { skeleton: Json; refsReplaced: number } {
  const stringRefs = new Map<string, [number, FactorRefField]>();
  const objectRefs = new Map<string, [number, FactorRefField]>();
  const objectRefKeysByCount = new Map<number, Set<string>>();

  const registerObjectRef = (rawJson: string, ref: [number, FactorRefField]): void => {
    if (objectRefs.has(rawJson)) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawJson);
    } catch {
      return;
    }
    if (parsed == null || typeof parsed !== "object" || Array.isArray(parsed)) return;
    objectRefs.set(rawJson, ref);
    const count = jsonNodeCount(parsed);
    const sig = sortedKeySignature(parsed as Record<string, unknown>);
    let sigs = objectRefKeysByCount.get(count);
    if (sigs == null) {
      sigs = new Set();
      objectRefKeysByCount.set(count, sigs);
    }
    sigs.add(sig);
  };

  for (const block of blocks) {
    if (
      block.toolResult?.isWellFormed() &&
      byteLength(block.toolResult) >= MIN_FACTOR_FIELD_BYTES
    ) {
      if (!stringRefs.has(block.toolResult)) {
        stringRefs.set(block.toolResult, [block.ordinal, "tr"]);
      }
    }
    if (block.text?.isWellFormed() && byteLength(block.text) >= MIN_FACTOR_FIELD_BYTES) {
      if (!stringRefs.has(block.text)) {
        stringRefs.set(block.text, [block.ordinal, "tx"]);
      }
      if (block.type === "other") {
        registerObjectRef(block.text, [block.ordinal, "txo"]);
      }
    }
    if (block.toolInput?.isWellFormed() && byteLength(block.toolInput) >= MIN_FACTOR_FIELD_BYTES) {
      registerObjectRef(block.toolInput, [block.ordinal, "ti"]);
      if (!stringRefs.has(block.toolInput)) {
        stringRefs.set(block.toolInput, [block.ordinal, "tis"]);
      }
    }
  }
  if (stringRefs.size === 0 && objectRefs.size === 0) {
    return { skeleton: value, refsReplaced: 0 };
  }

  const walk = (node: Json): { out: Json; count: number; refs: number } => {
    if (typeof node === "string") {
      const hit = stringRefs.get(node);
      if (hit != null) {
        const ref = Object.create(null) as Record<string, Json>;
        ref[FACTOR_REF_KEY] = hit;
        return { out: ref, count: 1, refs: 1 };
      }
      return { out: node, count: 1, refs: 0 };
    }
    if (Array.isArray(node)) {
      let count = 1;
      let refs = 0;
      const out = new Array<Json>(node.length);
      for (let i = 0; i < node.length; i += 1) {
        const child = walk(node[i] as Json);
        out[i] = child.out;
        count += child.count;
        refs += child.refs;
      }
      return { out, count, refs };
    }
    if (node != null && typeof node === "object") {
      let count = 1;
      let refs = 0;
      const out = Object.create(null) as Record<string, Json>;
      let escaped: Record<string, Json> | null = null;
      for (const key of Object.keys(node)) {
        const child = walk(node[key] as Json);
        count += child.count;
        refs += child.refs;
        if (key === FACTOR_REF_KEY || key === FACTOR_ESC_KEY) {
          escaped ??= Object.create(null) as Record<string, Json>;
          escaped[key] = child.out;
        } else {
          out[key] = child.out;
        }
      }
      if (objectRefKeysByCount.size > 0) {
        const sigs = objectRefKeysByCount.get(count);
        if (sigs?.has(sortedKeySignature(node))) {
          const hit = objectRefs.get(canonicalJson(node));
          if (hit != null) {
            const ref = Object.create(null) as Record<string, Json>;
            ref[FACTOR_REF_KEY] = hit;
            return { out: ref, count, refs: 1 };
          }
        }
      }
      if (escaped != null) {
        out[FACTOR_ESC_KEY] = escaped;
      }
      return { out, count, refs };
    }
    return { out: node, count: 1, refs: 0 };
  };
  const walked = walk(value);
  return { skeleton: walked.out, refsReplaced: walked.refs };
}

function tryFactorSkeletonJson(
  value: Json,
  blocks: readonly FactorableBlock[],
): { skeleton: Json; skeletonJson: string } | null {
  const { skeleton, refsReplaced } = factorMessageRawJson(value, blocks);
  if (refsReplaced === 0) return null;
  try {
    return { skeleton, skeletonJson: canonicalJson(skeleton) };
  } catch (error) {
    if (error instanceof JsonDepthError) return null;
    throw error;
  }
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
    const factored = tryFactorSkeletonJson(value, blocks);
    if (factored != null) {
      const factoredBlob = encodeFactoredEnvelope(factored.skeletonJson);
      const factoredTotal = factoredBlob.byteLength + metaBytes;
      const beatsPlain = factoredTotal + MIN_RAW_SAVINGS_BYTES < bytes;
      const beatsV1 = bestBlob == null || factoredBlob.byteLength < bestBlob.byteLength;
      if (beatsPlain && beatsV1) {
        const restored = canonicalJson(rehydrateMessageRawJson(factored.skeleton, blocks));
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
  if (isChunkedMessageRaw(raw)) {
    throw new Error(
      "chunked message source record requires database lookup; use decodeStoredMessageRaw",
    );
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

export type MessageRawChunkCache = Map<number, ChunkEntry[]>;

/**
 * Decodes an already-fetched `message.raw` value. Callers must fetch `raw` and
 * invoke this helper within the same SQLite transaction snapshot so concurrent
 * writes cannot modify referenced blocks or chunks in between; use
 * `readStoredMessageRaw` when starting from a `messageId`.
 */
export function decodeStoredMessageRaw(
  db: Database,
  messageId: number,
  raw: string | Uint8Array,
  blocksOverride?: () => readonly FactorableBlock[],
  chunkCache?: MessageRawChunkCache,
): string {
  if (typeof raw === "string") return raw;
  const getBlocks = blocksOverride ?? (() => loadFactorableBlocks(db, messageId));
  if (isChunkedMessageRaw(raw)) {
    const { chunkId, entryIndex } = parseChunkedMessageRawRef(raw);
    let entries = chunkCache?.get(chunkId);
    if (entries == null) {
      const chunk = db
        .query(
          `SELECT c.payload
             FROM message m
             JOIN message_raw_chunk c ON c.session_id = m.session_id AND c.chunk_id = ?2
            WHERE m.id = ?1`,
        )
        .get(messageId, chunkId) as { payload: Uint8Array } | null;
      if (chunk == null) {
        throw new Error(`missing message_raw_chunk ${chunkId} for message ${messageId}`);
      }
      entries = decodeChunkEntries(chunk.payload);
      chunkCache?.set(chunkId, entries);
    }
    return decodeChunkEntry(entries[entryIndex], getBlocks);
  }
  if (isFactoredMessageRaw(raw)) {
    return decodeMessageRaw(raw, getBlocks());
  }
  return decodeMessageRaw(raw);
}

/**
 * Reads and decodes a stored message source record within one SQLite read
 * snapshot so factored block lookups and chunk reads stay consistent under
 * concurrent writes.
 */
export function readStoredMessageRaw(db: Database, messageId: number): string | null {
  const readOnce = (): string | null => {
    const row = db.query("SELECT raw FROM message WHERE id = ?1").get(messageId) as {
      raw: string | Uint8Array;
    } | null;
    if (row == null) return null;
    return decodeStoredMessageRaw(db, messageId, row.raw);
  };
  if (db.inTransaction) return readOnce();
  db.exec("BEGIN DEFERRED;");
  try {
    const decoded = readOnce();
    db.exec("COMMIT;");
    return decoded;
  } catch (error) {
    try {
      db.exec("ROLLBACK;");
    } catch {
      // Preserve the original read error if SQLite already rolled back.
    }
    throw error;
  }
}

/**
 * Unpacks surviving chunked messages back to inline storage before deleting any
 * modified or partially-deleted chunks, so no edited or deleted text lingers.
 */
export function unpackMessageRawChunks(
  db: Database,
  sessionId: number,
  chunkIds: ReadonlySet<number>,
): void {
  if (chunkIds.size === 0) return;
  const readChunk = db.prepare(
    "SELECT payload FROM message_raw_chunk WHERE session_id = ?1 AND chunk_id = ?2",
  );
  const readRefs = db.prepare(
    `SELECT id, raw FROM message
      WHERE session_id = ?1 AND typeof(raw) = 'blob' AND substr(raw, 1, 8) = ?2`,
  );
  const updateMsg = db.prepare(
    "UPDATE message SET raw = ?1, raw_meta = ?2, raw_bytes = ?3 WHERE id = ?4",
  );
  const deleteChunk = db.prepare(
    "DELETE FROM message_raw_chunk WHERE session_id = ?1 AND chunk_id = ?2",
  );
  try {
    for (const chunkId of chunkIds) {
      const chunk = readChunk.get(sessionId, chunkId) as { payload: Uint8Array } | null;
      if (chunk != null) {
        const prefix = encodeChunkedMessageRawRef(chunkId, 0).subarray(0, 8);
        const refs = readRefs.all(sessionId, prefix) as { id: number; raw: Uint8Array }[];
        if (refs.length > 0) {
          const entries = decodeChunkEntries(chunk.payload);
          for (const ref of refs) {
            const { entryIndex } = parseChunkedMessageRawRef(ref.raw);
            const blocks = loadFactorableBlocks(db, ref.id);
            const original = decodeChunkEntry(entries[entryIndex], () => blocks);
            const inline = encodeMessageRaw(original, undefined, blocks);
            updateMsg.run(inline.raw, inline.rawMeta, inline.rawBytes, ref.id);
          }
        }
      }
      deleteChunk.run(sessionId, chunkId);
    }
  } finally {
    readChunk.finalize();
    readRefs.finalize();
    updateMsg.finalize();
    deleteChunk.finalize();
  }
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
  chunks: CompactMessageStorageResult;
}

export interface CompactPendingProgress {
  phase: "messages" | "tool_results" | "chunks";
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
            AND substr(raw, 1, 4) != ?7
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
          CHUNKED_RAW_MAGIC,
        ) as { id: number }[];
        if (batch.length === 0) {
          after = windowEnd;
          options?.onCursor?.(after);
          break;
        }
        const batchLastId = batch[batch.length - 1]?.id ?? windowEnd;
        let nextAfter = batch.length < COMPACT_BATCH_SIZE ? windowEnd : batchLastId;
        let batchScanned = 0;
        let batchCompressed = 0;
        let batchSaved = 0;
        withImmediateTransaction(db, () => {
          let batchBytes = 0;
          for (let i = 0; i < batch.length; i += 1) {
            const entry = batch[i];
            if (entry == null) continue;
            const { id } = entry;
            const row = read.get(id) as {
              raw: string | Uint8Array;
              raw_meta: string | null;
              raw_blob: Uint8Array;
            } | null;
            if (row == null) continue;
            if (typeof row.raw === "string") {
              batchScanned += 1;
              batchBytes += row.raw_blob.byteLength;
              if (bytesEqual(Buffer.from(row.raw, "utf8"), row.raw_blob)) {
                const blocks = loadFactorableBlocks(db, id);
                const encoded = encodeMessageRaw(row.raw, undefined, blocks);
                if (typeof encoded.raw !== "string") {
                  const decoded = decodeMessageRaw(encoded.raw, blocks);
                  if (
                    !bytesEqual(Buffer.from(decoded, "utf8"), row.raw_blob) ||
                    decoded !== row.raw
                  ) {
                    throw new Error(`message ${id} failed lossless compression verification`);
                  }
                  update.run(encoded.raw, encoded.rawMeta, encoded.rawBytes, id);
                  batchCompressed += 1;
                  batchSaved +=
                    row.raw_blob.byteLength -
                    encoded.raw.byteLength -
                    byteLength(encoded.rawMeta ?? "");
                }
              }
            } else if (!isFactoredMessageRaw(row.raw) && !isChunkedMessageRaw(row.raw)) {
              batchScanned += 1;
              let original: string | null = null;
              let blocks: FactorableBlock[] = [];
              try {
                original = decodeMessageRaw(row.raw);
                blocks = loadFactorableBlocks(db, id);
              } catch {
                original = null;
              }
              if (original != null) {
                batchBytes += byteLength(original);
                if (blocks.length > 0) {
                  const encoded = encodeMessageRaw(original, undefined, blocks);
                  if (isFactoredMessageRaw(encoded.raw) && typeof encoded.raw !== "string") {
                    const oldStoredBytes = row.raw.byteLength + byteLength(row.raw_meta ?? "");
                    const newStoredBytes =
                      encoded.raw.byteLength + byteLength(encoded.rawMeta ?? "");
                    if (oldStoredBytes - newStoredBytes >= MIN_FACTOR_UPGRADE_SAVINGS_BYTES) {
                      const decoded = decodeMessageRaw(encoded.raw, blocks);
                      if (decoded !== original) {
                        throw new Error(`message ${id} failed lossless factoring verification`);
                      }
                      update.run(encoded.raw, encoded.rawMeta, encoded.rawBytes, id);
                      batchCompressed += 1;
                      batchSaved += oldStoredBytes - newStoredBytes;
                    }
                  }
                }
              }
            }
            if (batchBytes >= COMPACT_BATCH_MAX_BYTES && i + 1 < batch.length) {
              nextAfter = id;
              break;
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
        let nextAfter = batch.length < COMPACT_BATCH_SIZE ? windowEnd : batchLastId;
        let batchScanned = 0;
        let batchCompressed = 0;
        let batchSaved = 0;
        withImmediateTransaction(db, () => {
          let batchBytes = 0;
          for (let i = 0; i < batch.length; i += 1) {
            const entry = batch[i];
            if (entry == null) continue;
            const { id } = entry;
            const row = read.get(id) as {
              tool_result: string | Uint8Array | null;
              raw_blob: Uint8Array | null;
            } | null;
            if (row == null || typeof row.tool_result !== "string" || row.raw_blob == null) {
              continue;
            }
            batchScanned += 1;
            batchBytes += row.raw_blob.byteLength;
            if (bytesEqual(Buffer.from(row.tool_result, "utf8"), row.raw_blob)) {
              const encoded = encodeBlockToolResult(row.tool_result);
              if (encoded.toolResult != null && typeof encoded.toolResult !== "string") {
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
            }
            if (batchBytes >= COMPACT_BATCH_MAX_BYTES && i + 1 < batch.length) {
              nextAfter = id;
              break;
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

interface PreparedChunkMsg {
  id: number;
  originalBytes: number;
  rawMeta: string;
  oldStoredBytes: number;
  entry: ChunkEntry;
}

interface RawChunkCandidateRow {
  id: number;
  raw: string | Uint8Array;
  raw_meta: string | null;
  raw_bytes: number | null;
  raw_blob: Uint8Array;
}

function prepareChunkMessage(db: Database, row: RawChunkCandidateRow): PreparedChunkMsg | null {
  if (typeof row.raw === "string") {
    if (row.raw_blob.byteLength > CHUNK_MAX_UNCOMPRESSED_BYTES) return null;
    if (!bytesEqual(Buffer.from(row.raw, "utf8"), row.raw_blob)) return null;
    let parsed: Json;
    try {
      parsed = JSON.parse(row.raw) as Json;
    } catch {
      return null;
    }
    const blocks = loadFactorableBlocks(db, row.id);
    const rawMeta = rawMetadata(parsed);
    let entry: ChunkEntry = [CHUNK_ENTRY_RAW, row.raw];
    if (blocks.length > 0 && row.raw_blob.byteLength >= MIN_FACTOR_RAW_BYTES) {
      const factored = tryFactorSkeletonJson(parsed, blocks);
      if (
        factored != null &&
        byteLength(factored.skeletonJson) < row.raw_blob.byteLength &&
        canonicalJson(rehydrateMessageRawJson(factored.skeleton, blocks)) === row.raw
      ) {
        entry = [CHUNK_ENTRY_FACTORED, factored.skeletonJson];
      }
    }
    return {
      id: row.id,
      originalBytes: row.raw_blob.byteLength,
      rawMeta,
      oldStoredBytes: row.raw_blob.byteLength + byteLength(row.raw_meta ?? ""),
      entry,
    };
  }
  if (isFactoredMessageRaw(row.raw)) {
    let skeletonJson: string;
    let rawMeta: string;
    let originalBytes: number;
    try {
      skeletonJson = decodeFactoredSkeleton(row.raw);
      if (byteLength(skeletonJson) > CHUNK_MAX_UNCOMPRESSED_BYTES) return null;
      const parsedSkeleton = JSON.parse(skeletonJson) as Json;
      if (row.raw_meta != null && row.raw_bytes != null) {
        rawMeta = row.raw_meta;
        originalBytes = row.raw_bytes;
      } else {
        const blocks = loadFactorableBlocks(db, row.id);
        const original = canonicalJson(rehydrateMessageRawJson(parsedSkeleton, blocks));
        rawMeta = row.raw_meta ?? rawMetadata(JSON.parse(original) as Json);
        originalBytes = row.raw_bytes ?? byteLength(original);
      }
    } catch {
      return null;
    }
    return {
      id: row.id,
      originalBytes,
      rawMeta,
      oldStoredBytes: row.raw.byteLength + byteLength(row.raw_meta ?? ""),
      entry: [CHUNK_ENTRY_FACTORED, skeletonJson],
    };
  }
  if (!isChunkedMessageRaw(row.raw)) {
    if ((row.raw_bytes ?? 0) > CHUNK_MAX_UNCOMPRESSED_BYTES) return null;
    let original: string;
    let parsed: Json;
    try {
      original = decodeMessageRaw(row.raw);
      if (byteLength(original) > CHUNK_MAX_UNCOMPRESSED_BYTES) return null;
      parsed = JSON.parse(original) as Json;
    } catch {
      return null;
    }
    const blocks = loadFactorableBlocks(db, row.id);
    const rawMeta = row.raw_meta ?? rawMetadata(parsed);
    const origBytes = row.raw_bytes ?? byteLength(original);
    let entry: ChunkEntry = [CHUNK_ENTRY_RAW, original];
    if (blocks.length > 0 && origBytes >= MIN_FACTOR_RAW_BYTES) {
      const factored = tryFactorSkeletonJson(parsed, blocks);
      if (
        factored != null &&
        byteLength(factored.skeletonJson) < origBytes &&
        canonicalJson(rehydrateMessageRawJson(factored.skeleton, blocks)) === original
      ) {
        entry = [CHUNK_ENTRY_FACTORED, factored.skeletonJson];
      }
    }
    return {
      id: row.id,
      originalBytes: origBytes,
      rawMeta,
      oldStoredBytes: row.raw.byteLength + byteLength(row.raw_meta ?? ""),
      entry,
    };
  }
  return null;
}

export function compactSessionRawChunks(
  db: Database,
  onProgress?: (result: Readonly<CompactMessageStorageResult>) => void,
  options?: CompactStorageOptions,
): CompactMessageStorageResult {
  const result = { scanned: 0, compressed: 0, saved_bytes: 0 };
  const maxSessionRow = db.query("SELECT COALESCE(MAX(id), 0) AS max_id FROM session").get() as {
    max_id: number;
  };
  const endSessionId = options?.maxId ?? maxSessionRow.max_id;
  let afterSession = options?.startAfterId ?? 0;
  if (afterSession >= endSessionId) return result;

  const listSessions = db.prepare(
    "SELECT id FROM session WHERE id > ?1 AND id <= ?2 ORDER BY id LIMIT ?3",
  );
  const listMessageIds = db.prepare(
    `SELECT id, seq
       FROM message INDEXED BY idx_message_session
      WHERE session_id = ?1
        AND (seq, id) > (?2, ?3)
        AND NOT (typeof(raw) = 'blob' AND substr(raw, 1, 4) = ?4)
      ORDER BY seq, id
      LIMIT ?5`,
  );
  const readMsg = db.prepare(
    `SELECT id, raw, raw_meta, raw_bytes, CAST(raw AS BLOB) AS raw_blob
       FROM message
      WHERE id = ?1 AND session_id = ?2`,
  );
  const nextChunkIdStmt = db.prepare(
    "SELECT COALESCE(MAX(chunk_id), 0) AS max_chunk_id FROM message_raw_chunk WHERE session_id = ?1",
  );
  const insertChunk = db.prepare(
    "INSERT INTO message_raw_chunk(session_id, chunk_id, payload) VALUES (?1, ?2, ?3)",
  );
  const updateMsg = db.prepare(
    "UPDATE message SET raw = ?1, raw_meta = ?2, raw_bytes = ?3 WHERE id = ?4",
  );

  try {
    while (afterSession < endSessionId) {
      if (isAborted(options?.cancel)) break;
      const sessions = listSessions.all(afterSession, endSessionId, 64) as { id: number }[];
      if (sessions.length === 0) break;

      for (const { id: sessionId } of sessions) {
        if (isAborted(options?.cancel)) break;
        let afterSeq = Number.MIN_SAFE_INTEGER;
        let afterMsgId = 0;
        let sessionCompleted = true;
        let cursorRecorded = false;

        while (true) {
          if (isAborted(options?.cancel)) {
            sessionCompleted = false;
            break;
          }
          const page = listMessageIds.all(
            sessionId,
            afterSeq,
            afterMsgId,
            CHUNKED_RAW_MAGIC,
            CHUNK_MAX_MESSAGES,
          ) as { id: number; seq: number }[];
          if (page.length === 0) break;
          const lastEntry = page[page.length - 1];
          if (lastEntry == null) break;
          afterSeq = lastEntry.seq;
          afterMsgId = lastEntry.id;

          const isFinalPage = page.length < CHUNK_MAX_MESSAGES;
          if (page.length < CHUNK_MIN_SESSION_MESSAGES) {
            if (isFinalPage) break;
            continue;
          }

          let pageScanned = 0;
          let pageCompressed = 0;
          let pageSaved = 0;
          withImmediateTransaction(db, () => {
            let nextChunkId =
              (nextChunkIdStmt.get(sessionId) as { max_chunk_id: number }).max_chunk_id + 1;
            let currentGroup: PreparedChunkMsg[] = [];
            let currentBytes = 0;

            const flushGroup = (): void => {
              if (currentGroup.length === 0) return;
              pageScanned += currentGroup.length;
              if (currentGroup.length >= CHUNK_MIN_SESSION_MESSAGES) {
                const entries: ChunkEntry[] = currentGroup.map((item) => item.entry);
                const payload = zstdCompressSync(JSON.stringify(entries), { level: 3 });
                const oldStored = currentGroup.reduce((acc, item) => acc + item.oldStoredBytes, 0);
                const newStored =
                  payload.byteLength +
                  currentGroup.length * CHUNKED_RAW_REF_BYTES +
                  currentGroup.reduce((acc, item) => acc + byteLength(item.rawMeta), 0);
                if (oldStored - newStored >= MIN_CHUNK_SAVINGS_BYTES) {
                  const verifiedEntries = decodeChunkEntries(payload);
                  if (verifiedEntries.length !== currentGroup.length) {
                    throw new Error(`session ${sessionId} chunk verification count mismatch`);
                  }
                  for (let idx = 0; idx < currentGroup.length; idx += 1) {
                    const item = currentGroup[idx];
                    const verified = verifiedEntries[idx];
                    if (
                      item == null ||
                      verified == null ||
                      verified[0] !== item.entry[0] ||
                      verified[1] !== item.entry[1]
                    ) {
                      throw new Error(
                        `message ${item?.id ?? idx} failed lossless chunk verification`,
                      );
                    }
                  }
                  const chunkId = nextChunkId++;
                  insertChunk.run(sessionId, chunkId, payload);
                  for (let idx = 0; idx < currentGroup.length; idx += 1) {
                    const item = currentGroup[idx];
                    if (item == null) continue;
                    updateMsg.run(
                      encodeChunkedMessageRawRef(chunkId, idx),
                      item.rawMeta,
                      item.originalBytes,
                      item.id,
                    );
                  }
                  pageCompressed += currentGroup.length;
                  pageSaved += oldStored - newStored;
                }
              }
              currentGroup = [];
              currentBytes = 0;
            };

            for (const { id } of page) {
              const row = readMsg.get(id, sessionId) as RawChunkCandidateRow | null;
              if (row == null || isChunkedMessageRaw(row.raw)) continue;
              const item = prepareChunkMessage(db, row);
              if (item == null) continue;
              const itemBytes = byteLength(item.entry[1]) + 8;
              if (itemBytes > CHUNK_MAX_UNCOMPRESSED_BYTES) continue;
              if (
                currentGroup.length > 0 &&
                currentBytes + itemBytes > CHUNK_MAX_UNCOMPRESSED_BYTES
              ) {
                flushGroup();
              }
              currentGroup.push(item);
              currentBytes += itemBytes;
            }
            flushGroup();
            if (isFinalPage) {
              options?.onCursor?.(sessionId);
              cursorRecorded = true;
            }
          });
          result.scanned += pageScanned;
          result.compressed += pageCompressed;
          result.saved_bytes += pageSaved;
          if (pageScanned > 0 || pageCompressed > 0) {
            onProgress?.({ ...result });
          }
          if (isFinalPage) break;
        }

        if (sessionCompleted) {
          if (!cursorRecorded) {
            options?.onCursor?.(sessionId);
          }
          afterSession = sessionId;
        }
      }
    }
  } finally {
    listSessions.finalize();
    listMessageIds.finalize();
    readMsg.finalize();
    nextChunkIdStmt.finalize();
    insertChunk.finalize();
    updateMsg.finalize();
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
      SYNC_STATE_STORAGE_COMPACT_CHUNK_CURSOR,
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
    return { completed: true, messages: empty, toolResults: empty, chunks: empty };
  }
  if (isAborted(cancel)) {
    return { completed: false, messages: empty, toolResults: empty, chunks: empty };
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
        SYNC_STATE_STORAGE_COMPACT_CHUNK_CURSOR,
      ]);
    });
  }
  const messageCursor = readSyncStateInteger(db, SYNC_STATE_STORAGE_COMPACT_MESSAGE_CURSOR);
  const blockCursor = readSyncStateInteger(db, SYNC_STATE_STORAGE_COMPACT_BLOCK_CURSOR);
  const chunkCursor = readSyncStateInteger(db, SYNC_STATE_STORAGE_COMPACT_CHUNK_CURSOR);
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
    return { completed: false, messages, toolResults: empty, chunks: empty };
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
    return { completed: false, messages, toolResults, chunks: empty };
  }
  const chunks = compactSessionRawChunks(
    db,
    (result) => onProgress?.({ phase: "chunks", result }),
    {
      startAfterId: chunkCursor,
      cancel,
      onCursor: (cursorId) =>
        writeSyncStateInteger(db, SYNC_STATE_STORAGE_COMPACT_CHUNK_CURSOR, cursorId),
    },
  );
  if (isAborted(cancel)) {
    return { completed: false, messages, toolResults, chunks };
  }
  markStorageCompactionComplete(db);
  return { completed: true, messages, toolResults, chunks };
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
