import type { Database } from "bun:sqlite";
import { zstdCompressSync, zstdDecompressSync } from "bun";
import { withImmediateTransaction } from "./db.ts";
import { byteLength, canonicalJson, get } from "./json.ts";
import type { Json } from "./model.ts";
import {
  CURRENT_STORAGE_COMPACT_VERSION,
  deleteSyncStateKeys,
  readSyncStateInteger,
  SYNC_STATE_STORAGE_COMPACT_BLOCK_CURSOR,
  SYNC_STATE_STORAGE_COMPACT_MESSAGE_CURSOR,
  SYNC_STATE_STORAGE_COMPACT_VERSION,
  writeSyncStateInteger,
} from "./sync-state.ts";

const MIN_COMPRESS_BYTES = 1024;
const MIN_TOOL_RESULT_SAVINGS_BYTES = 32;
const COMPACT_BATCH_SIZE = 128;
const COMPACT_SCAN_WINDOW = 4_096;
const STRICT_UTF8_DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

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

export function encodeMessageRaw(raw: string, parsed?: Json): StoredMessageRaw {
  const bytes = byteLength(raw);
  if (bytes < MIN_COMPRESS_BYTES) return { raw, rawMeta: null, rawBytes: null };
  let value = parsed;
  if (value === undefined) {
    try {
      value = JSON.parse(raw) as Json;
    } catch {
      return { raw, rawMeta: null, rawBytes: null };
    }
  }
  const rawMeta = rawMetadata(value);
  const compressed = zstdCompressSync(raw, { level: 3 });
  if (compressed.byteLength + byteLength(rawMeta) + 64 >= bytes) {
    return { raw, rawMeta: null, rawBytes: null };
  }
  return { raw: compressed, rawMeta, rawBytes: bytes };
}

export function decodeMessageRaw(raw: string | Uint8Array): string {
  if (typeof raw === "string") return raw;
  if (raw.byteLength === 0) {
    throw new Error("compressed message source record is empty");
  }
  return STRICT_UTF8_DECODER.decode(zstdDecompressSync(raw));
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
    `SELECT id FROM message WHERE id > ?1 AND id <= ?2 AND typeof(raw) = 'text'
       AND octet_length(raw) >= ?3 ORDER BY id LIMIT ?4`,
  );
  const read = db.prepare("SELECT raw, CAST(raw AS BLOB) AS raw_blob FROM message WHERE id = ?1");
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
            const row = read.get(id) as { raw: string | Uint8Array; raw_blob: Uint8Array } | null;
            if (row == null || typeof row.raw !== "string") continue;
            batchScanned += 1;
            if (!bytesEqual(Buffer.from(row.raw, "utf8"), row.raw_blob)) continue;
            const encoded = encodeMessageRaw(row.raw);
            if (typeof encoded.raw === "string") continue;
            const decompressed = zstdDecompressSync(encoded.raw);
            if (
              !bytesEqual(decompressed, row.raw_blob) ||
              STRICT_UTF8_DECODER.decode(decompressed) !== row.raw
            ) {
              throw new Error(`message ${id} failed lossless compression verification`);
            }
            update.run(encoded.raw, encoded.rawMeta, encoded.rawBytes, id);
            batchCompressed += 1;
            batchSaved +=
              row.raw_blob.byteLength - encoded.raw.byteLength - byteLength(encoded.rawMeta ?? "");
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
            raw = JSON.parse(decodeMessageRaw(row.raw)) as Json;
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
