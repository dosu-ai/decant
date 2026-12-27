import { Database, type SQLQueryBindings } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  openSync,
  type Stats,
} from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { getDecantLogger } from "./logging.ts";
import { formatMcpServer, mcpServerOrigin } from "./mcp-names.ts";
import { decodeMessageRaw } from "./message-storage.ts";
import { canonicalModelId } from "./model-identity.ts";
import schemaSql from "./schema.sql" with { type: "text" };
import {
  buildSchemaManifest,
  compareSchemaManifests,
  type SchemaDifference,
  type SchemaManifest,
} from "./schema-manifest.ts";
import {
  beginEconomicsTransaction,
  bumpSyncStateGeneration,
  CURRENT_STORAGE_COMPACT_VERSION,
  commitEconomicsTransaction,
  rollbackEconomicsTransaction,
  SYNC_STATE_DERIVED_PENDING,
  SYNC_STATE_RECOMMENDATIONS_PENDING,
  SYNC_STATE_STORAGE_COMPACT_VERSION,
  writeSyncStateInteger,
} from "./sync-state.ts";

export const LATEST_SCHEMA_VERSION = 51;

const logger = getDecantLogger("db");
let expectedSchemaManifest: SchemaManifest | null = null;
const SQLITE_BUSY_RETRY_SIGNAL = new Int32Array(
  new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT),
);

export class SchemaDriftError extends Error {
  readonly code = "schema_drift";

  constructor(
    message: string,
    readonly expectedFingerprint: string,
    readonly actualFingerprint: string,
    readonly differences: SchemaDifference,
  ) {
    super(message);
    this.name = "SchemaDriftError";
  }
}

export class SchemaTooNewError extends Error {
  readonly code = "schema_too_new";

  constructor(readonly version: number) {
    super(
      `archive schema version ${version} is newer than this build supports ` +
        `(${LATEST_SCHEMA_VERSION}); upgrade Decant`,
    );
    this.name = "SchemaTooNewError";
  }
}

export class SchemaTooOldError extends Error {
  readonly code = "schema_too_old";

  constructor(readonly version: number) {
    super(
      `archive schema version ${version} predates this build's baseline ` +
        "(8); back up or move the archive aside before rebuilding it because " +
        "manual recommendation state and source-pruned sessions may exist only in the database; " +
        "then re-ingest from the source directories",
    );
    this.name = "SchemaTooOldError";
  }
}

function assertSupportedSchemaVersion(version: number): void {
  if (version > LATEST_SCHEMA_VERSION) {
    throw new SchemaTooNewError(version);
  }
  if (version < 8) {
    throw new SchemaTooOldError(version);
  }
}

const ARCHIVE_FILE_MODE = 0o600;

export const ARCHIVE_DIR_MODE = 0o700;

/**
 * Run a synchronous write atomically without retaining Bun's cached
 * transaction wrapper statements beyond the operation. Long-lived wrappers
 * can keep SQLite connections alive after Database.close(), so core write
 * paths use explicit transaction boundaries instead.
 */
export function withImmediateTransaction<T>(db: Database, operation: () => T): T {
  db.exec("BEGIN IMMEDIATE;");
  beginEconomicsTransaction(db);
  try {
    const result = operation();
    db.exec("COMMIT;");
    commitEconomicsTransaction(db);
    return result;
  } catch (error) {
    rollbackEconomicsTransaction(db);
    try {
      db.exec("ROLLBACK;");
    } catch {
      // Preserve the operation's original failure if SQLite already aborted
      // or closed the transaction.
    }
    throw error;
  }
}

export function withReadSnapshot<T>(db: Database, read: () => T): T {
  if (db.inTransaction) {
    return read();
  }
  db.exec("BEGIN;");
  try {
    return read();
  } finally {
    if (db.inTransaction) {
      db.exec("COMMIT;");
    }
  }
}

/**
 * Drop Bun's cached `db.query()` statements, then close the connection.
 *
 * Cached statements defer the native close until GC, so a worker that calls
 * `self.close()` right after `db.close()` tears down while SQLite still owns
 * callbacks (SQLITE_MISUSE). clearQueryCache() exists at runtime but is missing
 * from Bun's declarations. `close(false)` is intentional: a forced close reports
 * SQLITE_BUSY for a clean WAL connection after a large sync.
 */
export function closeDb(db: Database): void {
  (
    db as Database & {
      clearQueryCache: () => void;
    }
  ).clearQueryCache();
  db.close(false);
}

/**
 * Create a missing archive file owner-only before SQLite creates it at 0644.
 * `O_EXCL` fails on a symlink planted at the path instead of following it, and
 * the descriptor is for an inode this call just made, so closing it cannot drop
 * POSIX locks another connection in this process holds. Silent by design: the
 * file usually exists, and an unwritable directory is SQLite's error to report.
 */
function createArchiveFile(path: string): void {
  try {
    closeSync(
      openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, ARCHIVE_FILE_MODE),
    );
  } catch {}
}

/**
 * Best-effort permission tightening for an archive and its `-wal`/`-shm` sidecars.
 *
 * The `lstat` gate is not a security check. It exists because closing a
 * descriptor releases every POSIX lock this process holds on the file, which
 * would strip the locks a live SQLite connection depends on, so an already
 * owner-only file is never opened. The security guarantees are that the mode
 * change only reaches a descriptor opened with `O_NOFOLLOW` (a planted symlink
 * fails with ELOOP instead of redirecting the chmod), that type and ownership
 * are re-read with `fstat` on that descriptor, and that `O_NONBLOCK` keeps a
 * planted FIFO from parking the open. Silent by design: sidecars are absent on
 * a fresh archive, and a path owned by someone else is not decant's to touch.
 */
export function restrictArchiveFile(path: string): void {
  // Windows has neither POSIX mode bits nor O_NOFOLLOW; there is nothing safe
  // (or meaningful) to do there.
  if (typeof process.getuid !== "function" || typeof constants.O_NOFOLLOW !== "number") {
    return;
  }
  const uid = process.getuid();
  let current: Stats;
  try {
    current = lstatSync(path);
  } catch {
    return;
  }
  if (!isOwnedRegularFile(current, uid) || (current.mode & 0o7777) === ARCHIVE_FILE_MODE) {
    return;
  }
  let fd: number | null = null;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    if (isOwnedRegularFile(fstatSync(fd), uid)) {
      fchmodSync(fd, ARCHIVE_FILE_MODE);
    }
  } catch {
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Best effort, as above: a close that fails (EIO on a network or FUSE
        // mount) must not escape a helper the archive open path calls three
        // times before SQLite ever sees the file.
      }
    }
  }
}

function isOwnedRegularFile(stats: Stats, uid: number): boolean {
  return stats.isFile() && stats.uid === uid && stats.nlink === 1;
}

const WRITER_CACHE_SIZE_KB = -8_000;
const READER_CACHE_SIZE_KB = -4_000;
const WAL_AUTOCHECKPOINT_PAGES = 4_000;
const JOURNAL_SIZE_LIMIT_BYTES = 32 * 1024 * 1024;

export function configureConnectionPragmas(db: Database, mode: "rw" | "ro"): void {
  db.exec("PRAGMA mmap_size = 0;");
  db.exec(`PRAGMA cache_size = ${mode === "rw" ? WRITER_CACHE_SIZE_KB : READER_CACHE_SIZE_KB};`);
  db.exec("PRAGMA temp_store = MEMORY;");
  if (mode === "rw") {
    db.exec(`PRAGMA wal_autocheckpoint = ${WAL_AUTOCHECKPOINT_PAGES};`);
    db.exec(`PRAGMA journal_size_limit = ${JOURNAL_SIZE_LIMIT_BYTES};`);
  }
}

export function runDiskBackedVacuum(db: Database): void {
  // SQLite's VACUUM stages its rebuild copy in :memory: when temp_store=MEMORY.
  db.exec("PRAGMA temp_store = FILE;");
  try {
    db.exec("VACUUM;");
  } finally {
    db.exec("PRAGMA temp_store = MEMORY;");
  }
}

export function openDb(path: string): Database {
  // Own the file modes before SQLite touches the path: it creates a database at
  // 0644 and then copies the database file's mode onto every -wal/-shm sidecar
  // it makes, so an archive that starts owner-only stays owner-only throughout.
  createArchiveFile(path);
  restrictArchiveFile(path);
  restrictArchiveFile(`${path}-wal`);
  restrictArchiveFile(`${path}-shm`);
  const db = new Database(path, { create: true, strict: true });
  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    db.exec("PRAGMA foreign_keys = ON;");
    db.exec("PRAGMA synchronous = NORMAL;");
    negotiateWalMode(db);
    configureConnectionPragmas(db, "rw");
    ensureSchema(db);
  } catch (error) {
    closeDb(db);
    throw error;
  }
  return db;
}

/**
 * Analyze every table whose statistics are missing or stale, as SQLite advises
 * when a long-lived connection opens. Since SQLite 3.46 optimize caps its own
 * ANALYZE work, so this stays fast on multi-GB archives and does nothing when
 * the stored statistics are current.
 */
export function optimizeLongLivedConnection(db: Database): void {
  runAdvisoryStatistics(db, "PRAGMA optimize=0x10002;");
  raiseTinyFtsDataEstimate(db);
}

/**
 * Analyze the tables this connection has queried whose statistics are missing
 * or stale. It does nothing unless a table is unanalyzed or has grown 25x
 * since its last ANALYZE.
 */
export function refreshPlannerStatistics(db: Database): void {
  runAdvisoryStatistics(db, "PRAGMA optimize;");
  raiseTinyFtsDataEstimate(db);
}

// SQLite's row estimate for a table that has never been analyzed.
const UNANALYZED_ROW_ESTIMATE = 1_048_576;
// FTS5 deletes merged segments by rowid range. Under 9 recorded rows SQLite
// plans that delete as a scan of block_fts_data; 1,000 leaves a wide margin.
const FTS_DATA_MIN_RECORDED_ROWS = 1_000;

function raiseTinyFtsDataEstimate(db: Database): void {
  if (db.query("SELECT 1 FROM sqlite_schema WHERE name = 'sqlite_stat1'").get() == null) {
    return;
  }
  const tiny = db
    .query(
      `SELECT 1 FROM sqlite_stat1
        WHERE tbl = 'block_fts_data' AND idx IS NULL
          AND CAST(stat AS INTEGER) < ${FTS_DATA_MIN_RECORDED_ROWS}`,
    )
    .get();
  if (tiny == null) {
    return;
  }
  // Deleting the row would not help this connection: a reload applies the rows
  // it finds but keeps the estimate of a table whose row is gone.
  runAdvisoryStatistics(
    db,
    `UPDATE sqlite_stat1 SET stat = '${UNANALYZED_ROW_ESTIMATE}'
      WHERE tbl = 'block_fts_data' AND idx IS NULL;
     ANALYZE sqlite_schema;`,
  );
}

/**
 * Load the sqlite_stat1 rows another connection wrote. A connection reads
 * statistics only with the schema, so without this a long-lived reader keeps
 * the plans it chose before a sync worker analyzed the archive.
 */
export function reloadPlannerStatistics(db: Database): void {
  runAdvisoryStatistics(db, "ANALYZE sqlite_schema;");
}

function runAdvisoryStatistics(db: Database, statement: string): void {
  try {
    db.exec(statement);
  } catch (error) {
    if (!isSqliteContention(error) && !isSqliteReadonly(error)) {
      throw error;
    }
  }
}

function isSqliteReadonly(error: unknown): boolean {
  const code =
    typeof error === "object" && error != null && "code" in error
      ? String((error as { code?: unknown }).code).toUpperCase()
      : "";
  return code.startsWith("SQLITE_READONLY");
}

function negotiateWalMode(db: Database): void {
  try {
    const current = db.query("PRAGMA journal_mode;").get() as {
      journal_mode?: unknown;
    } | null;
    if (typeof current?.journal_mode === "string" && current.journal_mode.toLowerCase() === "wal") {
      return;
    }
  } catch {}

  const deadline = Date.now() + 5_000;
  while (true) {
    try {
      db.exec("PRAGMA journal_mode = WAL;");
      return;
    } catch (error) {
      if (!isSqliteContention(error) || Date.now() >= deadline) {
        throw error;
      }
      Atomics.wait(
        SQLITE_BUSY_RETRY_SIGNAL,
        0,
        0,
        Math.min(10, Math.max(1, deadline - Date.now())),
      );
    }
  }
}

function isSqliteContention(error: unknown): boolean {
  const code =
    typeof error === "object" && error != null && "code" in error
      ? String((error as { code?: unknown }).code).toUpperCase()
      : "";
  return code.startsWith("SQLITE_BUSY") || code.startsWith("SQLITE_LOCKED");
}

function ensureSchema(db: Database): void {
  const hasMigrations = db
    .query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'")
    .get();

  if (!hasMigrations) {
    db.exec("BEGIN IMMEDIATE;");
    try {
      if (hasTable(db, "schema_migrations")) {
        const versions = readMigrationHistory(db);
        const current = versions.at(-1) ?? 0;
        assertSupportedSchemaVersion(current);
        assertVersionSequence(db, versions, current);
        if (current === LATEST_SCHEMA_VERSION) {
          assertSchemaMatchesBaseline(db);
        }
        db.exec("COMMIT;");
        if (current < LATEST_SCHEMA_VERSION) {
          migrate(db, current);
        }
        return;
      }
      const existingObjects = schemaObjectNames(db);
      if (existingObjects.length > 0) {
        throwSchemaDrift(
          db,
          `schema_migrations is missing from a non-empty database (${summarize(existingObjects)})`,
        );
      }
      db.exec(schemaSql);
      const mark = db.prepare(
        "INSERT INTO schema_migrations (version, applied_at) VALUES (?1, datetime('now'))",
      );
      try {
        for (let version = 1; version <= LATEST_SCHEMA_VERSION; version += 1) {
          mark.run(version);
        }
      } finally {
        mark.finalize();
      }
      writeSyncStateInteger(
        db,
        SYNC_STATE_STORAGE_COMPACT_VERSION,
        CURRENT_STORAGE_COMPACT_VERSION,
      );
      assertSchemaMatchesBaseline(db);
      assertContiguousMigrationHistory(db, LATEST_SCHEMA_VERSION);
      db.exec("COMMIT;");
    } catch (error) {
      try {
        db.exec("ROLLBACK;");
      } catch {
        // A concurrent initializer may have committed before handing a
        // lower-version winner to migrate(); never mask that later error with
        // "cannot rollback - no transaction is active".
      }
      throw error;
    }
    return;
  }

  const versions = readMigrationHistory(db);
  const current = versions.at(-1) ?? 0;
  assertSupportedSchemaVersion(current);
  assertVersionSequence(db, versions, current);
  if (current < LATEST_SCHEMA_VERSION) {
    migrate(db, current);
    return;
  }
  assertSchemaMatchesBaseline(db);
}

function migrate(db: Database, current: number): void {
  db.exec("BEGIN IMMEDIATE;");
  try {
    const lockedVersions = readMigrationHistory(db);
    const lockedCurrent = lockedVersions.at(-1) ?? 0;
    assertSupportedSchemaVersion(lockedCurrent);
    assertVersionSequence(db, lockedVersions, lockedCurrent);
    current = lockedCurrent;
    if (current < 9) {
      db.exec(`
        ALTER TABLE session ADD COLUMN is_subagent INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE session ADD COLUMN parent_session_id INTEGER REFERENCES session(id);
        ALTER TABLE session ADD COLUMN spawn_tool_use_id TEXT;
        ALTER TABLE session ADD COLUMN agent_id TEXT;
        ALTER TABLE session ADD COLUMN agent_type TEXT;
        ALTER TABLE session ADD COLUMN spawn_depth INTEGER;
        CREATE INDEX idx_session_parent ON session(parent_session_id);
        CREATE INDEX idx_session_spawn_tooluse ON session(spawn_tool_use_id);
      `);
      db.query(
        "INSERT INTO schema_migrations (version, applied_at) VALUES (9, datetime('now'))",
      ).run();
    }
    if (current < 10) {
      db.exec(`
        CREATE TABLE session_economics (
          session_id INTEGER PRIMARY KEY REFERENCES session(id) ON DELETE CASCADE,
          format_version INTEGER NOT NULL,
          vector_json TEXT NOT NULL,
          computed_at TEXT NOT NULL
        );
      `);
      db.query(
        "INSERT INTO schema_migrations (version, applied_at) VALUES (10, datetime('now'))",
      ).run();
    }
    if (current < 11) {
      db.exec(`
        ALTER TABLE session ADD COLUMN context_window_tokens INTEGER;
        ALTER TABLE session ADD COLUMN peak_context_tokens INTEGER;
      `);
      db.query(
        "INSERT INTO schema_migrations (version, applied_at) VALUES (11, datetime('now'))",
      ).run();
    }
    if (current < 12) {
      if (!hasColumn(db, "session", "total_cache_creation_1h_tokens")) {
        db.exec(
          "ALTER TABLE session ADD COLUMN total_cache_creation_1h_tokens INTEGER NOT NULL DEFAULT 0",
        );
      }
      db.query(
        "INSERT INTO schema_migrations (version, applied_at) VALUES (12, datetime('now'))",
      ).run();
    }
    if (current < 13) {
      if (!hasColumn(db, "session", "reasoning_effort")) {
        db.exec("ALTER TABLE session ADD COLUMN reasoning_effort TEXT");
      }
      if (!hasColumn(db, "session", "reasoning_effort_checked")) {
        db.exec(
          "ALTER TABLE session ADD COLUMN reasoning_effort_checked INTEGER NOT NULL DEFAULT 0",
        );
      }
      if (!hasColumn(db, "model_pricing", "cache_write_1h_per_mtok")) {
        db.exec("ALTER TABLE model_pricing ADD COLUMN cache_write_1h_per_mtok REAL");
      }
      db.exec(`
        UPDATE session
        SET context_window_tokens = NULL, peak_context_tokens = NULL
        WHERE tool = 'claude_code'
      `);
      db.query(
        "INSERT INTO schema_migrations (version, applied_at) VALUES (13, datetime('now'))",
      ).run();
    }
    if (current < 14) {
      if (!hasColumn(db, "session", "reasoning_effort_levels")) {
        db.exec(
          "ALTER TABLE session ADD COLUMN reasoning_effort_levels TEXT NOT NULL DEFAULT '[]'",
        );
      }
      db.exec(`
        UPDATE session
        SET reasoning_effort_levels = CASE
          WHEN reasoning_effort IS NULL
            OR TRIM(reasoning_effort) = ''
            OR LOWER(TRIM(reasoning_effort)) = 'mixed'
          THEN '[]'
          ELSE json_array(LOWER(TRIM(reasoning_effort)))
        END;

        UPDATE session
        SET reasoning_effort_checked = 0
        WHERE LOWER(TRIM(reasoning_effort)) = 'mixed';
      `);
      db.query(
        "INSERT INTO schema_migrations (version, applied_at) VALUES (14, datetime('now'))",
      ).run();
    }
    if (current < 15) {
      // Direct migrations use the corrected v14 step; only a v14 archive needs repair.
      if (current === 14) {
        db.exec(`
          UPDATE session
          SET reasoning_effort = CASE
                WHEN LOWER(TRIM(reasoning_effort)) = 'ultra' THEN 'max'
                ELSE reasoning_effort
              END,
              reasoning_effort_levels =
                REPLACE(reasoning_effort_levels, '"ultra"', '"max"')
          WHERE tool = 'claude_code'
            AND (
              LOWER(TRIM(reasoning_effort)) = 'ultra'
              OR reasoning_effort_levels LIKE '%"ultra"%'
            );
        `);
      }
      db.query(
        "INSERT INTO schema_migrations (version, applied_at) VALUES (15, datetime('now'))",
      ).run();
    }
    if (current < 16) {
      // Claude Code's dynamic-workflow runs write orchestration journals
      // (subagents/workflows/<runId>/journal.jsonl). Builds before v16 swept
      // them up as sessions with role-"other" messages; discovery now skips
      // them, and this drops the rows those builds created. Detach children
      // first: session.parent_session_id has no ON DELETE clause.
      db.exec(`
        UPDATE session SET parent_session_id = NULL
        WHERE parent_session_id IN (
          SELECT id FROM session
          WHERE source_path LIKE '%/journal.jsonl' OR source_path LIKE '%\\journal.jsonl'
        );
        DELETE FROM session
        WHERE source_path LIKE '%/journal.jsonl' OR source_path LIKE '%\\journal.jsonl';
        DELETE FROM ingest_issue
        WHERE source_path LIKE '%/journal.jsonl' OR source_path LIKE '%\\journal.jsonl';
        DELETE FROM ingest_source
        WHERE path LIKE '%/journal.jsonl' OR path LIKE '%\\journal.jsonl';
      `);
      db.query(
        "INSERT INTO schema_migrations (version, applied_at) VALUES (16, datetime('now'))",
      ).run();
    }
    if (current < 17) {
      if (!hasColumn(db, "ingest_issue", "code")) {
        // Every pre-v17 issue row was a parse failure by construction —
        // parsers emitted issues only from JSON.parse catch blocks.
        db.exec("ALTER TABLE ingest_issue ADD COLUMN code TEXT NOT NULL DEFAULT 'unparsed_line'");
      }
      db.exec("CREATE INDEX IF NOT EXISTS idx_ingest_issue_source ON ingest_issue(source_path)");
      db.query(
        "INSERT INTO schema_migrations (version, applied_at) VALUES (17, datetime('now'))",
      ).run();
    }
    if (current < 18) {
      if (hasTable(db, "block")) {
        db.exec("CREATE INDEX IF NOT EXISTS idx_block_tool_use ON block(session_id, tool_use_id)");
      }
      if (hasTable(db, "recommendation") && !hasColumn(db, "recommendation", "impact_label")) {
        db.exec("ALTER TABLE recommendation ADD COLUMN impact_label TEXT");
      }
      if (
        hasTable(db, "recommendation") &&
        !hasColumn(db, "recommendation", "impact_label_checked")
      ) {
        db.exec(
          "ALTER TABLE recommendation ADD COLUMN impact_label_checked INTEGER NOT NULL DEFAULT 0",
        );
      }
      if (hasTable(db, "block_fts") && hasTable(db, "block")) {
        const blockCount = (db.query("SELECT COUNT(*) AS n FROM block").get() as { n: number }).n;
        logger.info("Rebuilding the full-text index for prefix search.", {
          "event.name": "decant.schema.fts_rebuild",
          "schema.version": 18,
          "block.count": blockCount,
        });
        db.exec(`
          CREATE VIRTUAL TABLE block_fts_new USING fts5(
            text, tool_name, tool_input,
            content='block', content_rowid='id',
            prefix='2 3'
          );
          DROP TRIGGER IF EXISTS block_ai;
          DROP TRIGGER IF EXISTS block_ad;
          DROP TRIGGER IF EXISTS block_au;
          DROP TABLE block_fts;
          ALTER TABLE block_fts_new RENAME TO block_fts;
          CREATE TRIGGER block_ai AFTER INSERT ON block BEGIN
            INSERT INTO block_fts(rowid, text, tool_name, tool_input)
            VALUES (new.id, new.text, new.tool_name, new.tool_input);
          END;
          CREATE TRIGGER block_ad AFTER DELETE ON block BEGIN
            INSERT INTO block_fts(block_fts, rowid, text, tool_name, tool_input)
            VALUES ('delete', old.id, old.text, old.tool_name, old.tool_input);
          END;
          CREATE TRIGGER block_au AFTER UPDATE ON block BEGIN
            INSERT INTO block_fts(block_fts, rowid, text, tool_name, tool_input)
            VALUES ('delete', old.id, old.text, old.tool_name, old.tool_input);
            INSERT INTO block_fts(rowid, text, tool_name, tool_input)
            VALUES (new.id, new.text, new.tool_name, new.tool_input);
          END;
          INSERT INTO block_fts(block_fts) VALUES('rebuild');
        `);
      }
      if (hasTable(db, "tool_call")) {
        if (!hasColumn(db, "tool_call", "input_bytes")) {
          db.exec("ALTER TABLE tool_call ADD COLUMN input_bytes INTEGER");
        }
        if (!hasColumn(db, "tool_call", "has_result")) {
          db.exec("ALTER TABLE tool_call ADD COLUMN has_result INTEGER");
        }
        db.exec(`
          UPDATE tool_call
          SET input_bytes = length(CAST(input AS BLOB))
          WHERE input_bytes IS NULL
            AND input IS NOT NULL;
          UPDATE tool_call
          SET has_result = CASE WHEN result_block_id IS NULL THEN 0 ELSE 1 END
          WHERE has_result IS NULL;
        `);
        if (
          hasColumn(db, "tool_call", "duration_ms") &&
          hasTable(db, "block") &&
          hasTable(db, "message")
        ) {
          db.exec(`
            UPDATE tool_call
            SET duration_ms = (
              SELECT CASE
                WHEN result_message.timestamp IS NOT NULL
                  AND COALESCE(call_message.timestamp, tool_call.timestamp) IS NOT NULL
                  AND julianday(result_message.timestamp) >=
                    julianday(COALESCE(call_message.timestamp, tool_call.timestamp))
                THEN CAST(ROUND(
                  (julianday(result_message.timestamp) -
                    julianday(COALESCE(call_message.timestamp, tool_call.timestamp)))
                  * 86400000
                ) AS INTEGER)
                ELSE NULL
              END
              FROM block AS result_block
              JOIN message AS result_message ON result_message.id = result_block.message_id
              LEFT JOIN message AS call_message ON call_message.id = tool_call.message_id
              WHERE result_block.id = tool_call.result_block_id
            )
            WHERE duration_ms IS NULL
              AND result_block_id IS NOT NULL;
          `);
        }
      }
      db.query(
        "INSERT INTO schema_migrations (version, applied_at) VALUES (18, datetime('now'))",
      ).run();
    }
    if (current < 19) {
      if (hasTable(db, "block")) {
        db.exec("CREATE INDEX IF NOT EXISTS idx_block_tool_use ON block(session_id, tool_use_id)");
      }
      if (hasTable(db, "recommendation") && !hasColumn(db, "recommendation", "impact_label")) {
        db.exec("ALTER TABLE recommendation ADD COLUMN impact_label TEXT");
      }
      if (
        hasTable(db, "recommendation") &&
        !hasColumn(db, "recommendation", "impact_label_checked")
      ) {
        db.exec(
          "ALTER TABLE recommendation ADD COLUMN impact_label_checked INTEGER NOT NULL DEFAULT 0",
        );
      }
      if (
        hasTable(db, "tool_call") &&
        hasColumn(db, "tool_call", "duration_ms") &&
        hasTable(db, "block") &&
        hasTable(db, "message")
      ) {
        // The final v18 review also taught the duration backfill to fall back
        // to tool_call.timestamp when old rows have no linked call message.
        // Archives that stamped the earlier v18 need that repair replayed.
        db.exec(`
          UPDATE tool_call
          SET duration_ms = (
            SELECT CASE
              WHEN result_message.timestamp IS NOT NULL
                AND COALESCE(call_message.timestamp, tool_call.timestamp) IS NOT NULL
                AND julianday(result_message.timestamp) >=
                  julianday(COALESCE(call_message.timestamp, tool_call.timestamp))
              THEN CAST(ROUND(
                (julianday(result_message.timestamp) -
                  julianday(COALESCE(call_message.timestamp, tool_call.timestamp)))
                * 86400000
              ) AS INTEGER)
              ELSE NULL
            END
            FROM block AS result_block
            JOIN message AS result_message ON result_message.id = result_block.message_id
            LEFT JOIN message AS call_message ON call_message.id = tool_call.message_id
            WHERE result_block.id = tool_call.result_block_id
          )
          WHERE duration_ms IS NULL
            AND result_block_id IS NOT NULL
            AND EXISTS (
              SELECT 1
              FROM block AS result_block
              JOIN message AS result_message ON result_message.id = result_block.message_id
              LEFT JOIN message AS call_message ON call_message.id = tool_call.message_id
              WHERE result_block.id = tool_call.result_block_id
                AND result_message.timestamp IS NOT NULL
                AND COALESCE(call_message.timestamp, tool_call.timestamp) IS NOT NULL
                AND julianday(result_message.timestamp) >=
                  julianday(COALESCE(call_message.timestamp, tool_call.timestamp))
            );
        `);
      }
      db.query(
        "INSERT INTO schema_migrations (version, applied_at) VALUES (19, datetime('now'))",
      ).run();
    }
    if (current < 20) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS session_user_state (
          tool TEXT NOT NULL,
          source_session_id TEXT NOT NULL,
          state TEXT NOT NULL CHECK (state IN ('archived', 'deleted')),
          updated_at TEXT NOT NULL,
          PRIMARY KEY (tool, source_session_id)
        );
      `);
      db.query(
        "INSERT INTO schema_migrations (version, applied_at) VALUES (20, datetime('now'))",
      ).run();
    }
    if (current < 21) {
      // A never-merged variant of migration 11 left this column on dogfooding
      // archives; no committed build reads or writes it.
      if (hasColumn(db, "session", "context_compaction_count")) {
        db.exec("ALTER TABLE session DROP COLUMN context_compaction_count");
      }
      db.query(
        "INSERT INTO schema_migrations (version, applied_at) VALUES (21, datetime('now'))",
      ).run();
    }
    if (current < 22) {
      if (hasTable(db, "ingest_source") && !hasColumn(db, "ingest_source", "ingest_revision")) {
        db.exec("ALTER TABLE ingest_source ADD COLUMN ingest_revision INTEGER NOT NULL DEFAULT 0");
      }
      db.query(
        "INSERT INTO schema_migrations (version, applied_at) VALUES (22, datetime('now'))",
      ).run();
    }
    if (current < 23) {
      // Serves listToolCalls's ORDER BY so a page of 50 stops sorting the whole
      // table. test/db.test.ts asserts the plan.
      if (hasTable(db, "tool_call")) {
        db.exec(
          "CREATE INDEX IF NOT EXISTS idx_toolcall_timestamp ON tool_call(timestamp DESC, id DESC)",
        );
      }
      db.query(
        "INSERT INTO schema_migrations (version, applied_at) VALUES (23, datetime('now'))",
      ).run();
    }
    if (current < 24) {
      // Serves resolveSubagentParents's spawner lookup by tool_use_id alone;
      // idx_block_tool_use leads with session_id, so without this the planner
      // scanned idx_block_type. The other two duplicate the leading columns of
      // UNIQUE(tool, source_session_id). idx_message_parent stays even though
      // parent_id is never written: it is the foreign-key child index, and
      // without it every deleted message scans the whole message table.
      if (hasTable(db, "block")) {
        db.exec(
          "CREATE INDEX IF NOT EXISTS idx_block_call_tool_use_id ON block(tool_use_id) WHERE type = 'tool_use'",
        );
      }
      db.exec("DROP INDEX IF EXISTS idx_session_source");
      db.exec("DROP INDEX IF EXISTS idx_session_tool");
      db.query(
        "INSERT INTO schema_migrations (version, applied_at) VALUES (24, datetime('now'))",
      ).run();
    }
    if (current < 25) {
      // Rows are derived from stored messages; sync's backfill fills them, so
      // the migration only creates the table.
      db.exec(`CREATE TABLE IF NOT EXISTS session_model_usage (
  session_id INTEGER NOT NULL REFERENCES session(id) ON DELETE CASCADE,
  model TEXT NOT NULL,
  tier TEXT NOT NULL,
  requests INTEGER NOT NULL,
  input_tokens INTEGER NOT NULL,
  output_tokens INTEGER NOT NULL,
  cache_read_tokens INTEGER NOT NULL,
  cache_creation_tokens INTEGER NOT NULL,
  cache_creation_1h_tokens INTEGER NOT NULL,
  format_version INTEGER NOT NULL,
  PRIMARY KEY (session_id, model, tier)
) WITHOUT ROWID`);
      db.query(
        "INSERT INTO schema_migrations (version, applied_at) VALUES (25, datetime('now'))",
      ).run();
    }

    if (current < 26) {
      // OpenCode records a cost per request. It is kept on the usage row for
      // models Decant cannot price, so the archive shows the recorded figure
      // instead of zero. Existing rows stay NULL: they were priced by Decant.
      if (!hasColumn(db, "session_model_usage", "reported_cost_usd")) {
        db.exec("ALTER TABLE session_model_usage ADD COLUMN reported_cost_usd REAL");
      }
      db.query(
        "INSERT INTO schema_migrations (version, applied_at) VALUES (26, datetime('now'))",
      ).run();
    }
    if (current < 27) {
      // Large source records can be stored as zstd BLOBs. Metadata remains
      // ordinary JSON so analytics never need to decompress the transcript.
      if (!hasColumn(db, "message", "raw_meta")) {
        db.exec("ALTER TABLE message ADD COLUMN raw_meta TEXT");
      }
      if (!hasColumn(db, "message", "raw_bytes")) {
        db.exec("ALTER TABLE message ADD COLUMN raw_bytes INTEGER");
      }
      db.exec(`CREATE INDEX IF NOT EXISTS idx_toolcall_usage
        ON tool_call(session_id, tool_name, tool_kind, mcp_server, is_error, duration_ms, timestamp)`);
      db.query(
        "INSERT INTO schema_migrations (version, applied_at) VALUES (27, datetime('now'))",
      ).run();
    }
    if (current < 28) {
      // The peak now includes the context a compaction reports it cleared.
      // An ingest revision re-derives sessions whose sources still exist, so
      // clearing the stored peak lets the next sync recompute it from stored
      // rows for sessions whose transcripts are gone, as migration 13 did.
      db.exec("UPDATE session SET peak_context_tokens = NULL WHERE compaction_count > 0");
      db.query(
        "INSERT INTO schema_migrations (version, applied_at) VALUES (28, datetime('now'))",
      ).run();
    }
    if (current < 29) {
      // Search filters and ranks every full-text match before it keeps a page.
      // Reaching each match's session through the block row reads a page of
      // transcript text per match; this index answers it from a few MB.
      db.exec("CREATE INDEX IF NOT EXISTS idx_block_id_session ON block(id, session_id)");
      db.query(
        "INSERT INTO schema_migrations (version, applied_at) VALUES (29, datetime('now'))",
      ).run();
    }
    if (current < 30) {
      // A repository's remote names it the same way on every machine and in
      // every worktree, which a local path cannot. Sync fills it in from the
      // Git config on disk, so existing projects start out unset.
      if (!hasColumn(db, "project", "repo_remote")) {
        db.exec("ALTER TABLE project ADD COLUMN repo_remote TEXT");
      }
      db.query(
        "INSERT INTO schema_migrations (version, applied_at) VALUES (30, datetime('now'))",
      ).run();
    }
    if (current < 31) {
      // Names the session that bills each Claude Code API request, so a copy
      // of that request in a branched session is found without a scan. Sync
      // fills it from stored messages.
      db.exec(`CREATE TABLE IF NOT EXISTS billed_request (
  request_id TEXT PRIMARY KEY,
  session_id INTEGER NOT NULL REFERENCES session(id) ON DELETE CASCADE,
  message_id INTEGER NOT NULL
) WITHOUT ROWID`);
      db.exec(
        "CREATE INDEX IF NOT EXISTS idx_billed_request_session ON billed_request(session_id)",
      );
      // Keeps the usage taken off each copy, so the copy can bill the request
      // again exactly if the session that bills it is deleted.
      db.exec(`CREATE TABLE IF NOT EXISTS unbilled_request (
  session_id INTEGER NOT NULL REFERENCES session(id) ON DELETE CASCADE,
  message_id INTEGER NOT NULL,
  request_id TEXT NOT NULL,
  input_tokens INTEGER,
  output_tokens INTEGER,
  cache_read_tokens INTEGER,
  cache_creation_tokens INTEGER,
  cache_creation_1h_tokens INTEGER NOT NULL,
  totals_reduced INTEGER NOT NULL,
  PRIMARY KEY (session_id, message_id)
) WITHOUT ROWID`);
      db.exec(
        "CREATE INDEX IF NOT EXISTS idx_unbilled_request_request ON unbilled_request(request_id)",
      );
      db.query(
        "INSERT INTO schema_migrations (version, applied_at) VALUES (31, datetime('now'))",
      ).run();
    }
    if (current < 32) {
      db.exec(`CREATE TABLE IF NOT EXISTS ingest_checkpoint (
  path TEXT PRIMARY KEY REFERENCES ingest_source(path) ON DELETE CASCADE,
  parsed_offset INTEGER NOT NULL,
  parsed_line_count INTEGER NOT NULL,
  prefix_hash TEXT NOT NULL,
  state_blob BLOB NOT NULL
)`);
      if (!hasColumn(db, "session", "reply_count")) {
        db.exec("ALTER TABLE session ADD COLUMN reply_count INTEGER");
      }
      if (!hasColumn(db, "session", "tool_call_count")) {
        db.exec("ALTER TABLE session ADD COLUMN tool_call_count INTEGER");
      }
      if (!hasColumn(db, "session", "search_count")) {
        db.exec("ALTER TABLE session ADD COLUMN search_count INTEGER");
      }
      db.query(
        "INSERT INTO schema_migrations (version, applied_at) VALUES (32, datetime('now'))",
      ).run();
    }
    if (current < 33) {
      db.exec(`CREATE TABLE IF NOT EXISTS sync_state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
) WITHOUT ROWID`);
      db.query(
        "INSERT INTO schema_migrations (version, applied_at) VALUES (33, datetime('now'))",
      ).run();
    }
    if (current < 34) {
      if (!hasColumn(db, "block", "tool_result_bytes")) {
        db.exec("ALTER TABLE block ADD COLUMN tool_result_bytes INTEGER");
      }
      db.query(
        "INSERT INTO schema_migrations (version, applied_at) VALUES (34, datetime('now'))",
      ).run();
    }
    if (current < 35) {
      db.exec(`
        DROP TRIGGER IF EXISTS block_au;
        CREATE TRIGGER block_au AFTER UPDATE ON block
        WHEN old.text IS NOT new.text
          OR old.tool_name IS NOT new.tool_name
          OR old.tool_input IS NOT new.tool_input
        BEGIN
          INSERT INTO block_fts(block_fts, rowid, text, tool_name, tool_input)
          VALUES ('delete', old.id, old.text, old.tool_name, old.tool_input);
          INSERT INTO block_fts(rowid, text, tool_name, tool_input)
          VALUES (new.id, new.text, new.tool_name, new.tool_input);
        END;
      `);
      db.query(
        "INSERT INTO schema_migrations (version, applied_at) VALUES (35, datetime('now'))",
      ).run();
    }
    if (current < 36) {
      const repairedColumns: Record<string, string[]> = {
        session: ["id", "tool", "source_path", "raw_meta", "is_subagent", "peak_context_tokens"],
        ingest_source: ["path", "ingest_revision"],
        sync_state: ["key", "value"],
      };
      const canRepairContextWindows = Object.entries(repairedColumns).every(([table, columns]) =>
        columns.every((column) => hasColumn(db, table, column)),
      );
      if (canRepairContextWindows) {
        repairClaudeSubagentContextWindows(db);
      }
      db.query(
        "INSERT INTO schema_migrations (version, applied_at) VALUES (36, datetime('now'))",
      ).run();
    }
    if (current < 37) {
      const clearedColumns: Record<string, string[]> = {
        session: ["project_id"],
        session_user_state: ["state"],
        ingest_source: ["path", "session_id"],
        ingest_checkpoint: ["path"],
        ingest_issue: ["source_path"],
        project: ["id", "path", "root_path"],
        recommendation: ["kind", "status", "status_source", "note"],
        sync_state: ["key", "value"],
      };
      const canClearDeletedSessions = Object.entries(clearedColumns).every(([table, columns]) =>
        columns.every((column) => hasColumn(db, table, column)),
      );
      if (canClearDeletedSessions) {
        clearTextOfDeletedSessions(db);
      }
      db.query(
        "INSERT INTO schema_migrations (version, applied_at) VALUES (37, datetime('now'))",
      ).run();
    }
    const signalsBefore38 = current < 38 ? readSignals(db) : [];
    if (current < 38) {
      const comparedColumns: Record<string, string[]> = {
        session_user_state: ["state"],
        recommendation: ["key", "kind", "prompt"],
        file_ref: ["rel_path"],
        tool_call: ["tool_name", "mcp_server"],
        session_model_usage: ["model"],
        project: ["path", "root_path"],
      };
      const canCompareNames = Object.entries(comparedColumns).every(([table, columns]) =>
        columns.every((column) => hasColumn(db, table, column)),
      );
      if (canCompareNames) {
        clearMarkedSignalsOfDeletedSessions(db);
      }
      db.query(
        "INSERT INTO schema_migrations (version, applied_at) VALUES (38, datetime('now'))",
      ).run();
    }
    if (current < 39) {
      restoreSignalsOfArchivedSessions(db, signalsBefore38);
      db.query(
        "INSERT INTO schema_migrations (version, applied_at) VALUES (39, datetime('now'))",
      ).run();
    }
    if (current < 40) {
      const clearedColumns: Record<string, string[]> = {
        session_user_state: ["state"],
        ingest_source: ["path", "session_id"],
        ingest_checkpoint: ["path"],
        ingest_issue: ["source_path"],
        recommendation: ["key", "kind"],
        file_ref: ["rel_path"],
        tool_call: ["tool_name", "mcp_server"],
      };
      const canClearDeletedSessions = Object.entries(clearedColumns).every(([table, columns]) =>
        columns.every((column) => hasColumn(db, table, column)),
      );
      if (canClearDeletedSessions) {
        clearMovedSourcesAndKeysOfDeletedSessions(db);
      }
      db.query(
        "INSERT INTO schema_migrations (version, applied_at) VALUES (40, datetime('now'))",
      ).run();
    }
    if (current < 41) {
      const comparedColumns: Record<string, string[]> = {
        session_user_state: ["state"],
        recommendation: ["key", "kind", "title", "detail", "suggestion", "prompt"],
        session_model_usage: ["model"],
        session: ["model"],
      };
      const canCompareModels = Object.entries(comparedColumns).every(([table, columns]) =>
        columns.every((column) => hasColumn(db, table, column)),
      );
      if (canCompareModels) {
        keepModelSignalOfArchivedSessions(db, signalsBefore38);
      }
      db.query(
        "INSERT INTO schema_migrations (version, applied_at) VALUES (41, datetime('now'))",
      ).run();
    }
    if (current < 42) {
      const relinkColumns: Record<string, string[]> = {
        session: ["id", "tool", "source_path", "parent_session_id", "raw_meta"],
        sync_state: ["key", "value"],
      };
      const canRelinkAtif = Object.entries(relinkColumns).every(([table, columns]) =>
        columns.every((column) => hasColumn(db, table, column)),
      );
      if (canRelinkAtif) {
        clearMismatchedAtifParentLinks(db);
      }
      db.query(
        "INSERT INTO schema_migrations (version, applied_at) VALUES (42, datetime('now'))",
      ).run();
    }
    const atifBefore50 =
      current < 50 &&
      hasColumn(db, "session", "id") &&
      hasColumn(db, "session", "tool") &&
      hasColumn(db, "session", "parent_session_id") &&
      hasColumn(db, "session", "is_subagent") &&
      hasColumn(db, "session", "raw_meta")
        ? snapshotAtifBefore45(db)
        : null;
    if (current < 43) {
      const backfillColumns: Record<string, string[]> = {
        session: ["id", "tool", "source_path", "parent_session_id", "raw_meta"],
        message: ["session_id", "raw"],
        sync_state: ["key", "value"],
      };
      const canBackfillAtif = Object.entries(backfillColumns).every(([table, columns]) =>
        columns.every((column) => hasColumn(db, table, column)),
      );
      if (canBackfillAtif) {
        backfillAtifSubagentRefIds(db);
        clearMismatchedAtifParentLinks(db);
      }
      db.query(
        "INSERT INTO schema_migrations (version, applied_at) VALUES (43, datetime('now'))",
      ).run();
    }
    if (current < 44) {
      const verifyColumns: Record<string, string[]> = {
        session: ["id", "tool", "source_path", "parent_session_id", "raw_meta"],
        message: ["session_id", "raw"],
        sync_state: ["key", "value"],
      };
      const canVerifyAtif = Object.entries(verifyColumns).every(([table, columns]) =>
        columns.every((column) => hasColumn(db, table, column)),
      );
      if (canVerifyAtif) {
        verifyAndClearLegacyAtifParentLinks(db);
      }
      db.query(
        "INSERT INTO schema_migrations (version, applied_at) VALUES (44, datetime('now'))",
      ).run();
    }
    if (current < 45) {
      const repairColumns: Record<string, string[]> = {
        session: ["id", "tool", "source_path", "parent_session_id", "raw_meta"],
        message: ["session_id", "raw"],
        sync_state: ["key", "value"],
      };
      const canRepairAtif = Object.entries(repairColumns).every(([table, columns]) =>
        columns.every((column) => hasColumn(db, table, column)),
      );
      if (canRepairAtif) {
        repairAtifSubagentRefsAndLinks(db, atifBefore50);
      }
      db.query(
        "INSERT INTO schema_migrations (version, applied_at) VALUES (45, datetime('now'))",
      ).run();
    }
    if (current < 46) {
      const matchColumns: Record<string, string[]> = {
        session: [
          "id",
          "tool",
          "source_session_id",
          "source_path",
          "parent_session_id",
          "raw_meta",
        ],
        message: ["session_id", "raw"],
        session_user_state: ["tool", "source_session_id", "state"],
        sync_state: ["key", "value"],
      };
      const canMatchAtif = Object.entries(matchColumns).every(([table, columns]) =>
        columns.every((column) => hasColumn(db, table, column)),
      );
      if (canMatchAtif) {
        repairAtifSubagentRefsByCallId(db, atifBefore50);
      }
      db.query(
        "INSERT INTO schema_migrations (version, applied_at) VALUES (46, datetime('now'))",
      ).run();
    }
    if (current < 47) {
      const finalizeColumns: Record<string, string[]> = {
        session: [
          "id",
          "tool",
          "source_session_id",
          "source_path",
          "parent_session_id",
          "raw_meta",
        ],
        message: ["session_id", "raw"],
        sync_state: ["key", "value"],
      };
      const canFinalizeAtif = Object.entries(finalizeColumns).every(([table, columns]) =>
        columns.every((column) => hasColumn(db, table, column)),
      );
      if (canFinalizeAtif) {
        repairAtifSubagentRefsClean(db, atifBefore50);
      }
      db.query(
        "INSERT INTO schema_migrations (version, applied_at) VALUES (47, datetime('now'))",
      ).run();
    }
    if (current < 48) {
      const docCountColumns: Record<string, string[]> = {
        session: [
          "id",
          "tool",
          "source_session_id",
          "source_path",
          "parent_session_id",
          "raw_meta",
        ],
        message: ["session_id", "raw"],
        sync_state: ["key", "value"],
      };
      const canDocCountAtif = Object.entries(docCountColumns).every(([table, columns]) =>
        columns.every((column) => hasColumn(db, table, column)),
      );
      if (canDocCountAtif) {
        repairAtifSubagentRefsByDocCount(db, atifBefore50);
      }
      db.query(
        "INSERT INTO schema_migrations (version, applied_at) VALUES (48, datetime('now'))",
      ).run();
    }
    if (current < 49) {
      const embeddedTombstoneColumns: Record<string, string[]> = {
        session: [
          "id",
          "tool",
          "source_session_id",
          "source_path",
          "parent_session_id",
          "raw_meta",
        ],
        message: ["session_id", "raw"],
        ingest_source: ["path", "tool", "session_id", "status"],
        session_user_state: ["tool", "source_session_id", "state"],
        sync_state: ["key", "value"],
      };
      const canRepairV49 = Object.entries(embeddedTombstoneColumns).every(([table, columns]) =>
        columns.every((column) => hasColumn(db, table, column)),
      );
      if (canRepairV49) {
        repairAtifSubagentRefsV49(db, atifBefore50);
      }
      db.query(
        "INSERT INTO schema_migrations (version, applied_at) VALUES (49, datetime('now'))",
      ).run();
    }
    if (current < 50) {
      const v50Columns: Record<string, string[]> = {
        session: [
          "id",
          "tool",
          "source_session_id",
          "source_path",
          "parent_session_id",
          "is_subagent",
          "spawn_tool_use_id",
          "agent_id",
          "agent_type",
          "spawn_depth",
          "raw_meta",
        ],
        message: ["session_id", "raw"],
        ingest_source: ["path", "tool", "session_id", "status"],
        session_user_state: ["tool", "source_session_id", "state"],
        sync_state: ["key", "value"],
      };
      const canRepairV50 = Object.entries(v50Columns).every(([table, columns]) =>
        columns.every((column) => hasColumn(db, table, column)),
      );
      if (canRepairV50) {
        repairAtifSubagentRefsV50(db, atifBefore50, current);
      }
      db.query(
        "INSERT INTO schema_migrations (version, applied_at) VALUES (50, datetime('now'))",
      ).run();
    }
    if (current < 51) {
      db.exec(`CREATE TABLE IF NOT EXISTS message_raw_chunk (
  session_id INTEGER NOT NULL REFERENCES session(id) ON DELETE CASCADE,
  chunk_id INTEGER NOT NULL,
  payload BLOB NOT NULL,
  PRIMARY KEY (session_id, chunk_id)
) WITHOUT ROWID`);
      if (hasTable(db, "block_fts") && hasTable(db, "block")) {
        const ftsSql = (
          db
            .query("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'block_fts'")
            .get() as { sql: string | null } | null
        )?.sql;
        if (ftsSql != null && /\bprefix\s*=/i.test(ftsSql)) {
          const blockCount = (db.query("SELECT COUNT(*) AS n FROM block").get() as { n: number }).n;
          logger.info("Rebuilding the full-text index without redundant prefix tables.", {
            "event.name": "decant.schema.fts_rebuild",
            "schema.version": 51,
            "block.count": blockCount,
          });
          db.exec(`
            CREATE VIRTUAL TABLE block_fts_new USING fts5(
              text, tool_name, tool_input,
              content='block', content_rowid='id'
            );
            DROP TRIGGER IF EXISTS block_ai;
            DROP TRIGGER IF EXISTS block_ad;
            DROP TRIGGER IF EXISTS block_au;
            DROP TABLE block_fts;
            ALTER TABLE block_fts_new RENAME TO block_fts;
            CREATE TRIGGER block_ai AFTER INSERT ON block BEGIN
              INSERT INTO block_fts(rowid, text, tool_name, tool_input)
              VALUES (new.id, new.text, new.tool_name, new.tool_input);
            END;
            CREATE TRIGGER block_ad AFTER DELETE ON block BEGIN
              INSERT INTO block_fts(block_fts, rowid, text, tool_name, tool_input)
              VALUES ('delete', old.id, old.text, old.tool_name, old.tool_input);
            END;
            CREATE TRIGGER block_au AFTER UPDATE ON block
            WHEN old.text IS NOT new.text
              OR old.tool_name IS NOT new.tool_name
              OR old.tool_input IS NOT new.tool_input
            BEGIN
              INSERT INTO block_fts(block_fts, rowid, text, tool_name, tool_input)
              VALUES ('delete', old.id, old.text, old.tool_name, old.tool_input);
              INSERT INTO block_fts(rowid, text, tool_name, tool_input)
              VALUES (new.id, new.text, new.tool_name, new.tool_input);
            END;
            INSERT INTO block_fts(block_fts) VALUES('rebuild');
          `);
        }
      }
      db.query(
        "INSERT INTO schema_migrations (version, applied_at) VALUES (51, datetime('now'))",
      ).run();
    }
    assertSchemaMatchesBaseline(db);
    assertContiguousMigrationHistory(db, LATEST_SCHEMA_VERSION);
    db.exec("COMMIT;");
  } catch (error) {
    try {
      db.exec("ROLLBACK;");
    } catch {
      // Preserve the migration failure if SQLite already aborted or closed
      // the transaction, or if rollback itself encounters a secondary error.
    }
    throw error;
  }
}

function clearTextOfDeletedSessions(db: Database): void {
  if (db.query("SELECT 1 FROM session_user_state WHERE state = 'deleted' LIMIT 1").get() == null) {
    return;
  }
  const sourcesWithoutSession = "SELECT path FROM ingest_source WHERE session_id IS NULL";
  db.exec(`
    DELETE FROM ingest_checkpoint WHERE path IN (${sourcesWithoutSession});
    DELETE FROM ingest_issue WHERE source_path IN (${sourcesWithoutSession});
    DELETE FROM recommendation
     WHERE kind = 'signal' AND note IS NULL
       AND ((status = 'open' AND status_source IS NULL)
         OR (status = 'implemented' AND status_source = 'activity'));
  `);
  const deleteEmptyProjects = db.prepare(
    `DELETE FROM project
      WHERE NOT EXISTS (SELECT 1 FROM session WHERE session.project_id = project.id)
        AND NOT EXISTS (SELECT 1 FROM project worktree
                         WHERE worktree.root_path = project.path AND worktree.id != project.id)`,
  );
  try {
    while (deleteEmptyProjects.run().changes > 0) {}
  } finally {
    deleteEmptyProjects.finalize();
  }
  db.exec(`
    INSERT INTO sync_state(key, value)
    VALUES ('recommendations_pending', '1'), ('search_purge_pending', '1')
    ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT);
  `);
}

function clearMarkedSignalsOfDeletedSessions(db: Database): void {
  if (db.query("SELECT 1 FROM session_user_state WHERE state = 'deleted' LIMIT 1").get() == null) {
    return;
  }
  // This card names tools without the server prefix they are stored with.
  db.exec("DELETE FROM recommendation WHERE key = 'signal:error-tail'");
  const signals = db
    .query("SELECT key, prompt FROM recommendation WHERE kind = 'signal' AND prompt IS NOT NULL")
    .all() as { key: string; prompt: string }[];
  const isArchived = db.prepare(
    `SELECT EXISTS (SELECT 1 FROM file_ref WHERE rel_path = ?1)
         OR EXISTS (SELECT 1 FROM tool_call WHERE tool_name = ?1 OR mcp_server = ?1)
         OR EXISTS (SELECT 1 FROM session_model_usage WHERE model = ?1)
         OR EXISTS (SELECT 1 FROM project
                     WHERE path = ?1 OR root_path = ?1
                        OR '/' || ?1 = substr(rtrim(path, '/'), -length(?1) - 1)
                        OR '/' || ?1 = substr(rtrim(root_path, '/'), -length(?1) - 1)) AS found`,
  );
  const startsArchivedName = db.prepare(
    `SELECT EXISTS (SELECT 1 FROM file_ref WHERE substr(rel_path, 1, length(?1)) = ?1)
         OR EXISTS (SELECT 1 FROM tool_call WHERE substr(tool_name, 1, length(?1)) = ?1
                                               OR substr(mcp_server, 1, length(?1)) = ?1) AS found`,
  );
  const remove = db.prepare("DELETE FROM recommendation WHERE key = ?1");
  try {
    for (const { key, prompt } of signals) {
      const names = [...prompt.matchAll(/"([^"]*)"/g)].map((match) => match[1] ?? "");
      const allArchived = names.every((name) => {
        const row = name.endsWith("…")
          ? startsArchivedName.get(name.slice(0, -1))
          : isArchived.get(name);
        return (row as { found: number }).found === 1;
      });
      if (!allArchived) {
        remove.run(key);
      }
    }
  } finally {
    remove.finalize();
    startsArchivedName.finalize();
    isArchived.finalize();
  }
}

type StoredSignal = Record<string, SQLQueryBindings>;

function readSignals(db: Database): StoredSignal[] {
  return hasColumn(db, "recommendation", "kind")
    ? (db.query("SELECT * FROM recommendation WHERE kind = 'signal'").all() as StoredSignal[])
    : [];
}

/**
 * Migration 38 compared the names a recommendation prints with the names the
 * archive stores, and so also removed ones about sessions that still exist.
 */
function restoreSignalsOfArchivedSessions(db: Database, before: readonly StoredSignal[]): void {
  const left = new Set(readSignals(db).map(({ key }) => key));
  const removed = before.filter(({ key }) => !left.has(key));
  if (removed.length === 0) {
    return;
  }
  const printed = namesPrintedForArchivedSessions(db);
  for (const signal of removed) {
    const text = [signal.title, signal.detail, signal.suggestion, signal.prompt].join("\n");
    if ([...text.matchAll(/"([^"]*)"/g)].every(([, name = ""]) => printed.has(name))) {
      const columns = Object.keys(signal);
      db.query(
        `INSERT INTO recommendation(${columns.join(", ")})
         VALUES (${columns.map(() => "?").join(", ")})`,
      ).run(...Object.values(signal));
    }
  }
}

function namesPrintedForArchivedSessions(db: Database): Set<string> {
  const printed = new Set(["(unknown)"]);
  const add = (name: string): void => {
    const flat = name
      .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}"`]/gu, " ")
      .replace(/\s+/g, " ")
      .trim();
    const characters = [...flat];
    printed.add(characters.length > 120 ? `${characters.slice(0, 119).join("")}…` : flat);
  };
  const names = db.query<{ name: string }, []>(
    `SELECT rel_path AS name FROM file_ref WHERE rel_path IS NOT NULL
     UNION SELECT model FROM session_model_usage
     UNION SELECT model FROM session WHERE model IS NOT NULL
     UNION SELECT path FROM project
     UNION SELECT root_path FROM project WHERE root_path IS NOT NULL`,
  );
  for (const { name } of names.iterate()) {
    add(name);
  }
  const roots = db.query<{ root: string }, []>(
    "SELECT DISTINCT COALESCE(root_path, path) AS root FROM project",
  );
  for (const { root } of roots.iterate()) {
    const folders = root.split("/").filter(Boolean);
    add(folders.slice(-1).join("/"));
    add(folders.slice(-2).join("/"));
  }
  const tools = db.query<{ tool: string; server: string }, []>(
    `SELECT DISTINCT COALESCE(tool_name, '') AS tool, COALESCE(mcp_server, '') AS server
       FROM tool_call`,
  );
  for (const { tool, server } of tools.iterate()) {
    const prefix = `mcp__${server}__`;
    const serverName = formatMcpServer(server);
    add(tool);
    add(tool.startsWith(prefix) ? tool.slice(prefix.length) : tool);
    add(server);
    add(serverName);
    add(`${serverName} (${mcpServerOrigin(server)})`);
  }
  return printed;
}

function clearMovedSourcesAndKeysOfDeletedSessions(db: Database): void {
  if (db.query("SELECT 1 FROM session_user_state WHERE state = 'deleted' LIMIT 1").get() == null) {
    return;
  }
  const sourcesWithoutSession = "SELECT path FROM ingest_source WHERE session_id IS NULL";
  db.exec(`
    DELETE FROM ingest_checkpoint WHERE path IN (${sourcesWithoutSession});
    DELETE FROM ingest_issue WHERE source_path IN (${sourcesWithoutSession});
  `);
  const named = readSignals(db).flatMap((signal) => {
    const key = String(signal.key);
    const name = /^signal:(?:error|heavy-server|heavy-tool|hot-context|churn):(.+)$/s.exec(
      key,
    )?.[1];
    return name == null ? [] : [{ key, name }];
  });
  if (named.length === 0) {
    return;
  }
  const archived = new Set<string>();
  const names = db.query<{ name: string }, []>(
    `SELECT rel_path AS name FROM file_ref WHERE rel_path IS NOT NULL
     UNION SELECT tool_name FROM tool_call WHERE tool_name IS NOT NULL
     UNION SELECT mcp_server FROM tool_call WHERE mcp_server IS NOT NULL`,
  );
  for (const { name } of names.iterate()) {
    const cleaned = name
      .replace(/[^A-Za-z0-9._:/-]+/g, "-")
      .slice(0, 120)
      .replace(/^-+|-+$/g, "");
    archived.add(
      cleaned === name && !/\.h[0-9a-f]{16}$/.test(name)
        ? name
        : `${cleaned}.h${createHash("sha256").update(name, "utf16le").digest("hex").slice(0, 16)}`,
    );
  }
  for (const { key, name } of named) {
    if (!archived.has(name) && !archived.has(name.replace(/\.[hp][0-9a-f]{16}$/, ""))) {
      db.query("DELETE FROM recommendation WHERE key = ?1").run(key);
    }
  }
}

/**
 * Migrations 38 and 39 compared exact model IDs. Remaining sessions can have the
 * same model under another ID, and then the signal stays without the deleted one.
 */
function keepModelSignalOfArchivedSessions(db: Database, before: readonly StoredSignal[]): void {
  const isModelSignal = ({ key }: StoredSignal): boolean => key === "signal:cost-concentration";
  const signal = readSignals(db).find(isModelSignal) ?? before.find(isModelSignal);
  if (
    signal == null ||
    db.query("SELECT 1 FROM session_user_state WHERE state = 'deleted' LIMIT 1").get() == null
  ) {
    return;
  }
  const recorded = db
    .query<{ model: string }, []>(
      `SELECT model FROM session_model_usage
       UNION SELECT model FROM session WHERE model IS NOT NULL`,
    )
    .all()
    .map(({ model }) => model);
  const archived = new Set([...recorded, ...recorded.map(canonicalModelId)]);
  const kept = { ...signal };
  for (const column of ["title", "detail", "suggestion", "prompt"]) {
    const text = signal[column];
    if (typeof text !== "string") {
      continue;
    }
    for (const [, name = ""] of text.matchAll(/"([^"]*)"/g)) {
      const model = archived.has(name) ? name : canonicalModelId(name);
      if (!archived.has(model)) {
        return;
      }
      kept[column] = String(kept[column]).replaceAll(`"${name}"`, () => `"${model}"`);
    }
  }
  const columns = Object.keys(kept);
  db.query(
    `INSERT OR REPLACE INTO recommendation(${columns.join(", ")})
     VALUES (${columns.map(() => "?").join(", ")})`,
  ).run(...Object.values(kept));
}

interface AtifSnapshotRow {
  id: number;
  raw_meta: string | null;
  parent_session_id: number | null;
  is_subagent: number;
  spawn_tool_use_id: string | null;
  agent_id: string | null;
  agent_type: string | null;
  spawn_depth: number | null;
}

function snapshotAtifBefore45(db: Database): Map<number, AtifSnapshotRow> {
  const rows = db
    .query<AtifSnapshotRow, []>(
      `SELECT id, raw_meta, parent_session_id, is_subagent,
              spawn_tool_use_id, agent_id, agent_type, spawn_depth
         FROM session WHERE tool = 'atif'`,
    )
    .all();
  return new Map(rows.map((row) => [row.id, row]));
}

function repairAtifSubagentRefsV50(
  db: Database,
  before50: ReadonlyMap<number, AtifSnapshotRow> | null,
  startedAtVersion: number,
): void {
  if (before50 != null && before50.size > 0) {
    const restore = db.prepare(
      `UPDATE session
       SET raw_meta = ?2,
           parent_session_id = ?3,
           is_subagent = ?4,
           spawn_tool_use_id = ?5,
           agent_id = ?6,
           agent_type = ?7,
           spawn_depth = ?8
       WHERE id = ?1`,
    );
    try {
      for (const snap of before50.values()) {
        restore.run(
          snap.id,
          snap.raw_meta,
          snap.parent_session_id,
          snap.is_subagent,
          snap.spawn_tool_use_id,
          snap.agent_id,
          snap.agent_type,
          snap.spawn_depth,
        );
      }
    } finally {
      restore.finalize();
    }
  }
  const rows = db
    .query<
      {
        id: number;
        source_session_id: string;
        source_path: string | null;
        parent_session_id: number | null;
        spawn_depth: number | null;
        raw_meta: string | null;
      },
      []
    >(
      "SELECT id, source_session_id, source_path, parent_session_id, spawn_depth, raw_meta FROM session WHERE tool = 'atif'",
    )
    .all();
  if (rows.length === 0) {
    return;
  }
  const str = (value: unknown): string | null =>
    typeof value === "string" && value !== "" ? value : null;
  const obj = (value: unknown): Record<string, unknown> | null =>
    value != null && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  const parse = (raw: string | null): Record<string, unknown> | null => {
    if (raw == null) {
      return null;
    }
    try {
      return obj(JSON.parse(raw) as unknown);
    } catch {
      return null;
    }
  };
  const bySourceSessionId = new Map(rows.map((row) => [row.source_session_id, row]));
  const byId = new Map(rows.map((row) => [row.id, row]));
  const rootRowOf = (row: (typeof rows)[number]): (typeof rows)[number] => {
    let current = row;
    const seen = new Set<number>();
    while (!seen.has(current.id)) {
      seen.add(current.id);
      const parentSid = str(parse(current.raw_meta)?.parentSessionId);
      if (parentSid == null) {
        return current;
      }
      const parent = bySourceSessionId.get(parentSid);
      if (parent == null) {
        return current;
      }
      current = parent;
    }
    return row;
  };
  const rootDocPath = (row: (typeof rows)[number]): string | null => {
    const root = rootRowOf(row);
    const parentSid = str(parse(root.raw_meta)?.parentSessionId);
    if (parentSid == null) {
      return root.source_path;
    }
    const sp = root.source_path;
    if (sp == null) {
      return null;
    }
    const index = sp.toLowerCase().lastIndexOf(".json#");
    return index >= 0 ? sp.slice(0, index + 5) : sp;
  };
  const resolveRefPath = (refPath: string, docPath: string | null): string => {
    if (docPath == null || isAbsolute(refPath) || /^[a-z][a-z0-9+.-]*:\/\//i.test(refPath)) {
      return refPath;
    }
    return join(dirname(docPath), refPath);
  };

  // Separate unambiguous embedded IDs (live rows + non-suffixed deleted keys) from
  // ambiguous deleted keys (suffixes like `#2` or generated `subagent-N`).
  const unambiguousEmbeddedByRootId = new Map<number, Set<string>>();
  const ambiguousDeletedEmbeddedByRootId = new Map<number, Set<string>>();
  const declaredEmbeddedByRootId = new Map<number, number>();
  const liveEmbeddedByRootId = new Map<number, number>();
  const uniqueRoots = new Map<number, (typeof rows)[number]>();
  const addToSetMap = (map: Map<number, Set<string>>, rootId: number, value: string): void => {
    let set = map.get(rootId);
    if (set == null) {
      set = new Set();
      map.set(rootId, set);
    }
    set.add(value);
  };
  for (const row of rows) {
    const meta = parse(row.raw_meta);
    const root = rootRowOf(row);
    uniqueRoots.set(root.id, root);
    const declared = typeof meta?.embeddedSubagents === "number" ? meta.embeddedSubagents : 0;
    if (declared > 0) {
      declaredEmbeddedByRootId.set(
        root.id,
        (declaredEmbeddedByRootId.get(root.id) ?? 0) + declared,
      );
    }
    if (str(meta?.parentSessionId) != null) {
      liveEmbeddedByRootId.set(root.id, (liveEmbeddedByRootId.get(root.id) ?? 0) + 1);
      const tid = str(meta?.trajectory_id);
      if (tid != null) {
        addToSetMap(unambiguousEmbeddedByRootId, root.id, tid);
      }
    }
  }

  const deletedEmbeddedCountByRootId = new Map<number, number>();
  const hasAnyDeclaredEmbedded = [...declaredEmbeddedByRootId.values()].some((count) => count > 0);
  if (hasAnyDeclaredEmbedded) {
    const deletedAtifPaths = db
      .query<{ path: string }, []>(
        "SELECT path FROM ingest_source WHERE tool = 'atif' AND session_id IS NULL AND status = 'skipped_deleted'",
      )
      .all()
      .map((row) => row.path);
    if (deletedAtifPaths.length > 0) {
      const deletedAtifSids = new Set<string>();
      for (const { source_session_id: sid } of db
        .query<{ source_session_id: string }, []>(
          "SELECT source_session_id FROM session_user_state WHERE tool = 'atif' AND state = 'deleted'",
        )
        .all()) {
        deletedAtifSids.add(sid);
        const baseSid = sid.replace(/#\d+$/, "");
        if (baseSid !== sid) {
          deletedAtifSids.add(baseSid);
        }
      }
      if (deletedAtifSids.size > 0) {
        for (const root of uniqueRoots.values()) {
          if ((declaredEmbeddedByRootId.get(root.id) ?? 0) === 0) {
            continue;
          }
          const docPath = rootDocPath(root);
          if (docPath == null) {
            continue;
          }
          const prefix = `${docPath}#`;
          const rootPrefix = `${root.source_session_id}:`;
          for (const deletedPath of deletedAtifPaths) {
            if (!deletedPath.startsWith(prefix)) {
              continue;
            }
            const key = deletedPath.slice(prefix.length);
            if (key === "") {
              continue;
            }
            const expectedSid = key.startsWith(rootPrefix) ? key : `${rootPrefix}${key}`;
            if (!deletedAtifSids.has(expectedSid)) {
              continue;
            }
            deletedEmbeddedCountByRootId.set(
              root.id,
              (deletedEmbeddedCountByRootId.get(root.id) ?? 0) + 1,
            );
            if (/#\d+$/.test(key) || /^subagent-\d+$/.test(key)) {
              let cursor = key;
              while (cursor !== "") {
                addToSetMap(ambiguousDeletedEmbeddedByRootId, root.id, cursor);
                const stripped = cursor.replace(/#\d+$/, "");
                if (stripped === cursor) {
                  break;
                }
                cursor = stripped;
              }
            } else {
              addToSetMap(unambiguousEmbeddedByRootId, root.id, key);
            }
          }
        }
      }
    }
  }

  const mayHaveDroppedRefsInIntermediate = startedAtVersion >= 44 && startedAtVersion < 50;
  const readMessages = db.prepare("SELECT raw FROM message WHERE session_id = ?1");
  const updateRawMeta = db.prepare("UPDATE session SET raw_meta = ?2 WHERE id = ?1");
  const unverifiedPathsByParent = new Map<number, Set<string>>();
  const repairedParentIds = new Set<number>();
  try {
    for (const row of rows) {
      const meta = parse(row.raw_meta);
      if (meta == null) {
        continue;
      }
      const refs = Array.isArray(meta.subagentFileRefs) ? meta.subagentFileRefs : [];
      if (refs.length === 0 && !mayHaveDroppedRefsInIntermediate) {
        continue;
      }
      const root = rootRowOf(row);
      const unambiguousIds = unambiguousEmbeddedByRootId.get(root.id);
      const ambiguousIds = ambiguousDeletedEmbeddedByRootId.get(root.id);
      const hasUnaccountedMissingEmbedded =
        (declaredEmbeddedByRootId.get(root.id) ?? 0) >
        (liveEmbeddedByRootId.get(root.id) ?? 0) + (deletedEmbeddedCountByRootId.get(root.id) ?? 0);

      const needsRepair =
        mayHaveDroppedRefsInIntermediate ||
        refs.some((ref) => {
          const record = obj(ref);
          if (record == null) {
            return false;
          }
          const hasTyped =
            Object.hasOwn(record, "trajectoryId") || Object.hasOwn(record, "sessionId");
          const tid = str(record.trajectoryId);
          return (
            !hasTyped ||
            (tid != null && (unambiguousIds?.has(tid) === true || ambiguousIds?.has(tid) === true))
          );
        });
      if (!needsRepair) {
        continue;
      }

      const doc = rootDocPath(row);
      const extractedByKey = new Map<
        string,
        {
          resolved: string;
          callId: string | null;
          trajectoryId: string | null;
          sessionId: string | null;
        }[]
      >();
      const messages = readMessages.all(row.id) as { raw: string | Uint8Array | null }[];
      for (const message of messages) {
        if (message.raw == null) {
          continue;
        }
        let step: Record<string, unknown> | null = null;
        try {
          step = obj(JSON.parse(decodeMessageRaw(message.raw)) as unknown);
        } catch {
          continue;
        }
        const results = obj(step?.observation)?.results;
        if (!Array.isArray(results)) {
          continue;
        }
        for (const result of results) {
          const resultObj = obj(result);
          const callId = str(resultObj?.source_call_id);
          const rawRefs = resultObj?.subagent_trajectory_ref;
          const refList = Array.isArray(rawRefs) ? rawRefs : obj(rawRefs) != null ? [rawRefs] : [];
          for (const rawRef of refList) {
            const refObj = obj(rawRef);
            const rawPath = str(refObj?.trajectory_path);
            const tid = str(refObj?.trajectory_id);
            if (rawPath == null || (tid != null && unambiguousIds?.has(tid))) {
              continue;
            }
            const resolved = resolveRefPath(rawPath, doc);
            const key = JSON.stringify([resolved, callId]);
            const entry = {
              resolved,
              callId,
              trajectoryId: tid,
              sessionId: str(refObj?.session_id),
            };
            const list = extractedByKey.get(key);
            if (list == null) {
              extractedByKey.set(key, [entry]);
            } else {
              list.push(entry);
            }
          }
        }
      }

      const totalRefsPerKey = new Map<string, number>();
      for (const ref of refs) {
        const record = obj(ref);
        const path = str(record?.path);
        if (path != null) {
          const key = JSON.stringify([path, str(record?.spawnToolUseId)]);
          totalRefsPerKey.set(key, (totalRefsPerKey.get(key) ?? 0) + 1);
        }
      }

      const seenPerKey = new Map<string, number>();
      let changed = false;
      const nextRefs: unknown[] = [];
      for (const ref of refs) {
        const record = obj(ref);
        if (record == null) {
          nextRefs.push(ref);
          continue;
        }
        const path = str(record.path);
        if (path == null) {
          nextRefs.push(ref);
          continue;
        }
        const callId = str(record.spawnToolUseId);
        const key = JSON.stringify([path, callId]);
        const idx = seenPerKey.get(key) ?? 0;
        seenPerKey.set(key, idx + 1);
        const hasTyped =
          Object.hasOwn(record, "trajectoryId") || Object.hasOwn(record, "sessionId");
        const tid = str(record.trajectoryId);
        const rawList = extractedByKey.get(key);
        const countForKey = totalRefsPerKey.get(key) ?? 0;
        const isPollutedUnambiguous = tid != null && unambiguousIds?.has(tid) === true;
        const isPollutedAmbiguous =
          tid != null &&
          ambiguousIds?.has(tid) === true &&
          (callId == null || rawList == null || rawList.length !== countForKey);

        if (hasTyped && !isPollutedUnambiguous && !isPollutedAmbiguous) {
          nextRefs.push(ref);
          continue;
        }

        let matchedList: typeof rawList;
        if (callId != null) {
          // Every callId != null observation is archived; exact count equality proves no entry was skipped as embedded.
          if (rawList != null && rawList.length === countForKey) {
            matchedList = rawList;
          } else if (rawList != null && rawList.length > countForKey) {
            const filtered = rawList.filter(
              (entry) => entry.trajectoryId == null || !ambiguousIds?.has(entry.trajectoryId),
            );
            if (filtered.length === countForKey) {
              matchedList = filtered;
            }
          }
        } else if (rawList != null) {
          const filtered = rawList.filter(
            (entry) => entry.trajectoryId == null || !ambiguousIds?.has(entry.trajectoryId),
          );
          if (filtered.length === countForKey) {
            matchedList = filtered;
          }
        }
        const candidate = matchedList != null ? matchedList[idx] : undefined;
        const found =
          candidate != null &&
          !(hasUnaccountedMissingEmbedded && callId == null && candidate.trajectoryId != null)
            ? candidate
            : undefined;
        if (found != null) {
          changed = true;
          const { ids: _legacyIds, trajectoryId: _oldTid, sessionId: _oldSid, ...rest } = record;
          nextRefs.push({
            ...rest,
            trajectoryId: found.trajectoryId,
            sessionId: found.sessionId,
          });
          continue;
        }

        changed = true;
        let unverified = unverifiedPathsByParent.get(row.id);
        if (unverified == null) {
          unverified = new Set();
          unverifiedPathsByParent.set(row.id, unverified);
        }
        unverified.add(path);
      }

      if (mayHaveDroppedRefsInIntermediate) {
        const presentRefKeys = new Set(
          nextRefs.flatMap((ref) => {
            const record = obj(ref);
            const path = str(record?.path);
            if (path == null) {
              return [];
            }
            return [
              JSON.stringify([
                path,
                str(record?.spawnToolUseId),
                str(record?.trajectoryId),
                str(record?.sessionId),
              ]),
            ];
          }),
        );
        for (const entries of extractedByKey.values()) {
          for (const entry of entries) {
            const canRestore =
              (entry.trajectoryId == null && (entry.sessionId != null || entry.callId != null)) ||
              (entry.callId != null &&
                entry.trajectoryId != null &&
                !ambiguousIds?.has(entry.trajectoryId) &&
                !hasUnaccountedMissingEmbedded);
            if (!canRestore) {
              continue;
            }
            const refKey = JSON.stringify([
              entry.resolved,
              entry.callId,
              entry.trajectoryId,
              entry.sessionId,
            ]);
            if (presentRefKeys.has(refKey)) {
              continue;
            }
            presentRefKeys.add(refKey);
            nextRefs.push({
              path: entry.resolved,
              spawnToolUseId: entry.callId,
              trajectoryId: entry.trajectoryId,
              sessionId: entry.sessionId,
            });
            changed = true;
          }
        }
      }

      if (changed) {
        repairedParentIds.add(row.id);
        const nextMeta = { ...meta };
        if (nextRefs.length > 0) {
          nextMeta.subagentFileRefs = nextRefs;
        } else {
          delete nextMeta.subagentFileRefs;
        }
        const nextJson = JSON.stringify(nextMeta);
        updateRawMeta.run(row.id, nextJson);
        row.raw_meta = nextJson;
      }
    }
  } finally {
    readMessages.finalize();
    updateRawMeta.finalize();
  }

  clearMismatchedAtifParentLinks(db);
  if (unverifiedPathsByParent.size > 0) {
    const clear = db.prepare(
      `UPDATE session
       SET is_subagent = 0, parent_session_id = NULL, spawn_tool_use_id = NULL,
           agent_id = NULL, agent_type = NULL, spawn_depth = NULL
       WHERE id = ?1`,
    );
    try {
      for (const child of rows) {
        if (child.parent_session_id == null || child.source_path == null) {
          continue;
        }
        const childMeta = parse(child.raw_meta);
        if (str(childMeta?.parentSessionId) != null) {
          continue;
        }
        if (unverifiedPathsByParent.get(child.parent_session_id)?.has(child.source_path)) {
          const parent = byId.get(child.parent_session_id);
          const refs = parse(parent?.raw_meta ?? null)?.subagentFileRefs;
          const childTid = str(childMeta?.trajectory_id);
          const childSid = str(childMeta?.session_id);
          const stillMatched =
            Array.isArray(refs) &&
            refs.some((ref) => {
              const r = obj(ref);
              if (r == null || str(r.path) !== child.source_path) {
                return false;
              }
              const rTid = str(r.trajectoryId);
              const rSid = str(r.sessionId);
              if (rTid != null || rSid != null) {
                return rTid != null && childTid != null
                  ? rTid === childTid
                  : rSid != null && rSid === childSid;
              }
              return true;
            });
          if (!stillMatched) {
            clear.run(child.id);
            child.parent_session_id = null;
          }
        }
      }
    } finally {
      clear.finalize();
    }
  }

  // Re-link any unlinked external ATIF children matched by repaired or restored typed refs.
  if (repairedParentIds.size > 0) {
    const refreshedParents = new Map<number, number | null>(
      db
        .query<{ id: number; parent_session_id: number | null }, []>(
          "SELECT id, parent_session_id FROM session WHERE tool = 'atif'",
        )
        .all()
        .map((r) => [r.id, r.parent_session_id]),
    );
    for (const row of rows) {
      row.parent_session_id = refreshedParents.get(row.id) ?? null;
    }
    const refsByChildPath = new Map<
      string,
      {
        parent: (typeof rows)[number];
        spawnToolUseId: string | null;
        trajectoryId: string | null;
        sessionId: string | null;
      }[]
    >();
    for (const parent of rows) {
      if (!repairedParentIds.has(parent.id)) {
        continue;
      }
      const refs = parse(parent.raw_meta)?.subagentFileRefs;
      if (!Array.isArray(refs)) {
        continue;
      }
      for (const ref of refs) {
        const record = obj(ref);
        const path = str(record?.path);
        if (path == null) {
          continue;
        }
        const hasTyped =
          Object.hasOwn(record as Record<string, unknown>, "trajectoryId") ||
          Object.hasOwn(record as Record<string, unknown>, "sessionId");
        if (!hasTyped) {
          continue;
        }
        const entry = {
          parent,
          spawnToolUseId: str(record?.spawnToolUseId),
          trajectoryId: str(record?.trajectoryId),
          sessionId: str(record?.sessionId),
        };
        const list = refsByChildPath.get(path);
        if (list == null) {
          refsByChildPath.set(path, [entry]);
        } else {
          list.push(entry);
        }
      }
    }
    const wouldCycle = (childId: number, candidateParentId: number): boolean => {
      let cur: number | null = candidateParentId;
      const seen = new Set<number>();
      while (cur != null && !seen.has(cur)) {
        if (cur === childId) {
          return true;
        }
        seen.add(cur);
        cur = byId.get(cur)?.parent_session_id ?? null;
      }
      return false;
    };
    const depthOf = (parentId: number): number => {
      let depth = 1;
      let cur: number | null = parentId;
      const seen = new Set<number>();
      while (cur != null && !seen.has(cur)) {
        seen.add(cur);
        const nextParent: number | null = byId.get(cur)?.parent_session_id ?? null;
        if (nextParent == null) {
          break;
        }
        depth += 1;
        cur = nextParent;
      }
      return depth;
    };
    const link = db.prepare(
      `UPDATE session
       SET is_subagent = 1,
           parent_session_id = ?2,
           spawn_tool_use_id = COALESCE(spawn_tool_use_id, ?3),
           agent_id = COALESCE(agent_id, ?4),
           agent_type = COALESCE(agent_type, ?5),
           spawn_depth = ?6
       WHERE id = ?1`,
    );
    try {
      for (const child of rows) {
        if (child.parent_session_id != null || child.source_path == null) {
          continue;
        }
        const childMeta = parse(child.raw_meta);
        if (str(childMeta?.parentSessionId) != null) {
          continue;
        }
        const candidates = refsByChildPath.get(child.source_path);
        if (candidates == null || candidates.length === 0) {
          continue;
        }
        const childTid = str(childMeta?.trajectory_id);
        const childSid = str(childMeta?.session_id);
        const match =
          candidates.find((ref) => {
            if (ref.parent.id === child.id || wouldCycle(child.id, ref.parent.id)) {
              return false;
            }
            if (ref.trajectoryId != null || ref.sessionId != null) {
              return ref.trajectoryId != null && childTid != null
                ? ref.trajectoryId === childTid
                : ref.sessionId != null && ref.sessionId === childSid;
            }
            return false;
          }) ??
          candidates.find(
            (ref) =>
              ref.parent.id !== child.id &&
              !wouldCycle(child.id, ref.parent.id) &&
              ref.trajectoryId == null &&
              ref.sessionId == null,
          );
        if (match == null) {
          continue;
        }
        const depth = depthOf(match.parent.id);
        link.run(
          child.id,
          match.parent.id,
          match.spawnToolUseId,
          childSid ?? child.source_session_id,
          str(obj(childMeta?.agent)?.name),
          depth,
        );
        child.parent_session_id = match.parent.id;
        child.spawn_depth = depth;
      }
    } finally {
      link.finalize();
    }
  }
  bumpSyncStateGeneration(db, SYNC_STATE_DERIVED_PENDING);
}

function repairAtifSubagentRefsV49(
  db: Database,
  before49: ReadonlyMap<number, AtifSnapshotRow> | null,
): void {
  if (before49 != null && before49.size > 0) {
    const restore = db.prepare(
      `UPDATE session
       SET raw_meta = ?2,
           parent_session_id = ?3,
           is_subagent = ?4,
           spawn_tool_use_id = ?5,
           agent_id = ?6,
           agent_type = ?7,
           spawn_depth = ?8
       WHERE id = ?1`,
    );
    try {
      for (const snap of before49.values()) {
        restore.run(
          snap.id,
          snap.raw_meta,
          snap.parent_session_id,
          snap.is_subagent,
          snap.spawn_tool_use_id,
          snap.agent_id,
          snap.agent_type,
          snap.spawn_depth,
        );
      }
    } finally {
      restore.finalize();
    }
  }
  const rows = db
    .query<
      {
        id: number;
        source_session_id: string;
        source_path: string | null;
        parent_session_id: number | null;
        raw_meta: string | null;
      },
      []
    >(
      "SELECT id, source_session_id, source_path, parent_session_id, raw_meta FROM session WHERE tool = 'atif'",
    )
    .all();
  if (rows.length === 0) {
    return;
  }
  const str = (value: unknown): string | null =>
    typeof value === "string" && value !== "" ? value : null;
  const obj = (value: unknown): Record<string, unknown> | null =>
    value != null && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  const parse = (raw: string | null): Record<string, unknown> | null => {
    if (raw == null) {
      return null;
    }
    try {
      return obj(JSON.parse(raw) as unknown);
    } catch {
      return null;
    }
  };
  const bySourceSessionId = new Map(rows.map((row) => [row.source_session_id, row]));
  const rootRowOf = (row: (typeof rows)[number]): (typeof rows)[number] => {
    let current = row;
    const seen = new Set<number>();
    while (!seen.has(current.id)) {
      seen.add(current.id);
      const parentSid = str(parse(current.raw_meta)?.parentSessionId);
      if (parentSid == null) {
        return current;
      }
      const parent = bySourceSessionId.get(parentSid);
      if (parent == null) {
        return current;
      }
      current = parent;
    }
    return row;
  };
  const rootDocPath = (row: (typeof rows)[number]): string | null => {
    const root = rootRowOf(row);
    const parentSid = str(parse(root.raw_meta)?.parentSessionId);
    if (parentSid == null) {
      return root.source_path;
    }
    const sp = root.source_path;
    if (sp == null) {
      return null;
    }
    const index = sp.toLowerCase().lastIndexOf(".json#");
    return index >= 0 ? sp.slice(0, index + 5) : sp;
  };
  const resolveRefPath = (refPath: string, docPath: string | null): string => {
    if (docPath == null || isAbsolute(refPath) || /^[a-z][a-z0-9+.-]*:\/\//i.test(refPath)) {
      return refPath;
    }
    return join(dirname(docPath), refPath);
  };

  // Collect live embedded trajectory IDs and counts per document root.
  const embeddedByRootId = new Map<number, Set<string>>();
  const declaredEmbeddedByRootId = new Map<number, number>();
  const liveEmbeddedByRootId = new Map<number, number>();
  const uniqueRoots = new Map<number, (typeof rows)[number]>();
  for (const row of rows) {
    const meta = parse(row.raw_meta);
    const root = rootRowOf(row);
    uniqueRoots.set(root.id, root);
    const declared = typeof meta?.embeddedSubagents === "number" ? meta.embeddedSubagents : 0;
    if (declared > 0) {
      declaredEmbeddedByRootId.set(
        root.id,
        (declaredEmbeddedByRootId.get(root.id) ?? 0) + declared,
      );
    }
    if (str(meta?.parentSessionId) != null) {
      liveEmbeddedByRootId.set(root.id, (liveEmbeddedByRootId.get(root.id) ?? 0) + 1);
      const tid = str(meta?.trajectory_id);
      if (tid != null) {
        let set = embeddedByRootId.get(root.id);
        if (set == null) {
          set = new Set();
          embeddedByRootId.set(root.id, set);
        }
        set.add(tid);
      }
    }
  }

  // Recover deleted embedded trajectory IDs from ingest_source (<docPath>#<key> skipped_deleted)
  // paired with session_user_state (<rootSid>:<key> or root-prefixed <key> deleted).
  const deletedEmbeddedCountByRootId = new Map<number, number>();
  const hasAnyDeclaredEmbedded = [...declaredEmbeddedByRootId.values()].some((count) => count > 0);
  if (hasAnyDeclaredEmbedded) {
    const deletedAtifPaths = db
      .query<{ path: string }, []>(
        "SELECT path FROM ingest_source WHERE tool = 'atif' AND session_id IS NULL AND status = 'skipped_deleted'",
      )
      .all()
      .map((row) => row.path);
    if (deletedAtifPaths.length > 0) {
      const deletedAtifSids = new Set<string>();
      for (const { source_session_id: sid } of db
        .query<{ source_session_id: string }, []>(
          "SELECT source_session_id FROM session_user_state WHERE tool = 'atif' AND state = 'deleted'",
        )
        .all()) {
        deletedAtifSids.add(sid);
        const baseSid = sid.replace(/#\d+$/, "");
        if (baseSid !== sid) {
          deletedAtifSids.add(baseSid);
        }
      }
      if (deletedAtifSids.size > 0) {
        for (const root of uniqueRoots.values()) {
          if ((declaredEmbeddedByRootId.get(root.id) ?? 0) === 0) {
            continue;
          }
          const docPath = rootDocPath(root);
          if (docPath == null) {
            continue;
          }
          const prefix = `${docPath}#`;
          const rootPrefix = `${root.source_session_id}:`;
          for (const deletedPath of deletedAtifPaths) {
            if (!deletedPath.startsWith(prefix)) {
              continue;
            }
            const key = deletedPath.slice(prefix.length);
            if (key === "") {
              continue;
            }
            const expectedSid = key.startsWith(rootPrefix) ? key : `${rootPrefix}${key}`;
            if (!deletedAtifSids.has(expectedSid)) {
              continue;
            }
            let set = embeddedByRootId.get(root.id);
            if (set == null) {
              set = new Set();
              embeddedByRootId.set(root.id, set);
            }
            set.add(key);
            deletedEmbeddedCountByRootId.set(
              root.id,
              (deletedEmbeddedCountByRootId.get(root.id) ?? 0) + 1,
            );
          }
        }
      }
    }
  }

  const readMessages = db.prepare("SELECT raw FROM message WHERE session_id = ?1");
  const updateRawMeta = db.prepare("UPDATE session SET raw_meta = ?2 WHERE id = ?1");
  const unverifiedPathsByParent = new Map<number, Set<string>>();
  try {
    for (const row of rows) {
      const meta = parse(row.raw_meta);
      const refs = meta?.subagentFileRefs;
      if (meta == null || !Array.isArray(refs) || refs.length === 0) {
        continue;
      }
      const root = rootRowOf(row);
      const embeddedIds = embeddedByRootId.get(root.id);
      const hasUnaccountedMissingEmbedded =
        (declaredEmbeddedByRootId.get(root.id) ?? 0) >
        (liveEmbeddedByRootId.get(root.id) ?? 0) + (deletedEmbeddedCountByRootId.get(root.id) ?? 0);

      const needsRepair = refs.some((ref) => {
        const record = obj(ref);
        if (record == null) {
          return false;
        }
        const hasTyped =
          Object.hasOwn(record, "trajectoryId") || Object.hasOwn(record, "sessionId");
        const tid = str(record.trajectoryId);
        return !hasTyped || (tid != null && embeddedIds?.has(tid) === true);
      });
      if (!needsRepair) {
        continue;
      }

      const doc = rootDocPath(row);
      const extractedByKey = new Map<
        string,
        { trajectoryId: string | null; sessionId: string | null }[]
      >();
      const messages = readMessages.all(row.id) as { raw: string | Uint8Array | null }[];
      for (const message of messages) {
        if (message.raw == null) {
          continue;
        }
        let step: Record<string, unknown> | null = null;
        try {
          step = obj(JSON.parse(decodeMessageRaw(message.raw)) as unknown);
        } catch {
          continue;
        }
        const results = obj(step?.observation)?.results;
        if (!Array.isArray(results)) {
          continue;
        }
        for (const result of results) {
          const resultObj = obj(result);
          const callId = str(resultObj?.source_call_id);
          const rawRefs = resultObj?.subagent_trajectory_ref;
          const refList = Array.isArray(rawRefs) ? rawRefs : obj(rawRefs) != null ? [rawRefs] : [];
          for (const rawRef of refList) {
            const refObj = obj(rawRef);
            const rawPath = str(refObj?.trajectory_path);
            const tid = str(refObj?.trajectory_id);
            if (rawPath == null || (tid != null && embeddedIds?.has(tid))) {
              continue;
            }
            const resolved = resolveRefPath(rawPath, doc);
            const key = JSON.stringify([resolved, callId]);
            const entry = { trajectoryId: tid, sessionId: str(refObj?.session_id) };
            const list = extractedByKey.get(key);
            if (list == null) {
              extractedByKey.set(key, [entry]);
            } else {
              list.push(entry);
            }
          }
        }
      }

      const totalRefsPerKey = new Map<string, number>();
      for (const ref of refs) {
        const record = obj(ref);
        const path = str(record?.path);
        if (path != null) {
          const key = JSON.stringify([path, str(record?.spawnToolUseId)]);
          totalRefsPerKey.set(key, (totalRefsPerKey.get(key) ?? 0) + 1);
        }
      }

      const seenPerKey = new Map<string, number>();
      let changed = false;
      const nextRefs: unknown[] = [];
      for (const ref of refs) {
        const record = obj(ref);
        if (record == null) {
          nextRefs.push(ref);
          continue;
        }
        const path = str(record.path);
        if (path == null) {
          nextRefs.push(ref);
          continue;
        }
        const callId = str(record.spawnToolUseId);
        const key = JSON.stringify([path, callId]);
        const idx = seenPerKey.get(key) ?? 0;
        seenPerKey.set(key, idx + 1);
        const hasTyped =
          Object.hasOwn(record, "trajectoryId") || Object.hasOwn(record, "sessionId");
        const tid = str(record.trajectoryId);
        const isPollutedEmbedded = tid != null && embeddedIds?.has(tid) === true;

        if (hasTyped && !isPollutedEmbedded) {
          nextRefs.push(ref);
          continue;
        }

        const list = extractedByKey.get(key);
        const countForKey = totalRefsPerKey.get(key) ?? 0;
        const candidate = list != null && list.length === countForKey ? list[idx] : undefined;
        // Session-only / ID-less refs (trajectoryId == null) are never skipped as embedded by the parser.
        const found =
          candidate != null &&
          !(hasUnaccountedMissingEmbedded && callId == null && candidate.trajectoryId != null)
            ? candidate
            : undefined;
        if (found != null) {
          changed = true;
          const { ids: _legacyIds, trajectoryId: _oldTid, sessionId: _oldSid, ...rest } = record;
          nextRefs.push({
            ...rest,
            trajectoryId: found.trajectoryId,
            sessionId: found.sessionId,
          });
          continue;
        }

        changed = true;
        let unverified = unverifiedPathsByParent.get(row.id);
        if (unverified == null) {
          unverified = new Set();
          unverifiedPathsByParent.set(row.id, unverified);
        }
        unverified.add(path);
      }
      if (changed) {
        const nextMeta = { ...meta };
        if (nextRefs.length > 0) {
          nextMeta.subagentFileRefs = nextRefs;
        } else {
          delete nextMeta.subagentFileRefs;
        }
        const nextJson = JSON.stringify(nextMeta);
        updateRawMeta.run(row.id, nextJson);
        row.raw_meta = nextJson;
      }
    }
  } finally {
    readMessages.finalize();
    updateRawMeta.finalize();
  }

  clearMismatchedAtifParentLinks(db);
  if (unverifiedPathsByParent.size > 0) {
    const clear = db.prepare(
      `UPDATE session
       SET is_subagent = 0, parent_session_id = NULL, spawn_tool_use_id = NULL,
           agent_id = NULL, agent_type = NULL, spawn_depth = NULL
       WHERE id = ?1`,
    );
    try {
      for (const child of rows) {
        if (child.parent_session_id == null || child.source_path == null) {
          continue;
        }
        const childMeta = parse(child.raw_meta);
        if (str(childMeta?.parentSessionId) != null) {
          continue;
        }
        if (unverifiedPathsByParent.get(child.parent_session_id)?.has(child.source_path)) {
          const parent = rows.find((candidate) => candidate.id === child.parent_session_id);
          const refs = parse(parent?.raw_meta ?? null)?.subagentFileRefs;
          const childTid = str(childMeta?.trajectory_id);
          const childSid = str(childMeta?.session_id);
          const stillMatched =
            Array.isArray(refs) &&
            refs.some((ref) => {
              const r = obj(ref);
              if (r == null || str(r.path) !== child.source_path) {
                return false;
              }
              const rTid = str(r.trajectoryId);
              const rSid = str(r.sessionId);
              if (rTid != null || rSid != null) {
                return rTid != null && childTid != null
                  ? rTid === childTid
                  : rSid != null && rSid === childSid;
              }
              return true;
            });
          if (!stillMatched) {
            clear.run(child.id);
          }
        }
      }
    } finally {
      clear.finalize();
    }
  }
  bumpSyncStateGeneration(db, SYNC_STATE_DERIVED_PENDING);
}

function repairAtifSubagentRefsByDocCount(
  db: Database,
  before48: ReadonlyMap<number, AtifSnapshotRow> | null,
): void {
  if (before48 != null && before48.size > 0) {
    const restore = db.prepare(
      `UPDATE session
       SET raw_meta = ?2,
           parent_session_id = ?3,
           is_subagent = ?4,
           spawn_tool_use_id = ?5,
           agent_id = ?6,
           agent_type = ?7,
           spawn_depth = ?8
       WHERE id = ?1`,
    );
    try {
      for (const snap of before48.values()) {
        restore.run(
          snap.id,
          snap.raw_meta,
          snap.parent_session_id,
          snap.is_subagent,
          snap.spawn_tool_use_id,
          snap.agent_id,
          snap.agent_type,
          snap.spawn_depth,
        );
      }
    } finally {
      restore.finalize();
    }
  }
  const rows = db
    .query<
      {
        id: number;
        source_session_id: string;
        source_path: string | null;
        parent_session_id: number | null;
        raw_meta: string | null;
      },
      []
    >(
      "SELECT id, source_session_id, source_path, parent_session_id, raw_meta FROM session WHERE tool = 'atif'",
    )
    .all();
  if (rows.length === 0) {
    return;
  }
  const str = (value: unknown): string | null =>
    typeof value === "string" && value !== "" ? value : null;
  const obj = (value: unknown): Record<string, unknown> | null =>
    value != null && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  const parse = (raw: string | null): Record<string, unknown> | null => {
    if (raw == null) {
      return null;
    }
    try {
      return obj(JSON.parse(raw) as unknown);
    } catch {
      return null;
    }
  };
  const bySourceSessionId = new Map(rows.map((row) => [row.source_session_id, row]));
  const rootRowOf = (row: (typeof rows)[number]): (typeof rows)[number] => {
    let current = row;
    const seen = new Set<number>();
    while (!seen.has(current.id)) {
      seen.add(current.id);
      const parentSid = str(parse(current.raw_meta)?.parentSessionId);
      if (parentSid == null) {
        return current;
      }
      const parent = bySourceSessionId.get(parentSid);
      if (parent == null) {
        return current;
      }
      current = parent;
    }
    return row;
  };
  const rootDocPath = (row: (typeof rows)[number]): string | null => {
    const root = rootRowOf(row);
    const parentSid = str(parse(root.raw_meta)?.parentSessionId);
    if (parentSid == null) {
      return root.source_path;
    }
    const sp = root.source_path;
    if (sp == null) {
      return null;
    }
    const index = sp.toLowerCase().indexOf(".json#");
    return index >= 0 ? sp.slice(0, index + 5) : sp;
  };
  const resolveRefPath = (refPath: string, docPath: string | null): string => {
    if (docPath == null || isAbsolute(refPath) || /^[a-z][a-z0-9+.-]*:\/\//i.test(refPath)) {
      return refPath;
    }
    return join(dirname(docPath), refPath);
  };

  // Sum declared embeddedSubagents and count live embedded rows per document root so
  // reparenting between embedded siblings never triggers false missing-embedded mismatches.
  const embeddedByRootId = new Map<number, Set<string>>();
  const declaredEmbeddedByRootId = new Map<number, number>();
  const liveEmbeddedByRootId = new Map<number, number>();
  for (const row of rows) {
    const meta = parse(row.raw_meta);
    const root = rootRowOf(row);
    const declared = typeof meta?.embeddedSubagents === "number" ? meta.embeddedSubagents : 0;
    if (declared > 0) {
      declaredEmbeddedByRootId.set(
        root.id,
        (declaredEmbeddedByRootId.get(root.id) ?? 0) + declared,
      );
    }
    if (str(meta?.parentSessionId) != null) {
      liveEmbeddedByRootId.set(root.id, (liveEmbeddedByRootId.get(root.id) ?? 0) + 1);
      const tid = str(meta?.trajectory_id);
      if (tid != null) {
        let set = embeddedByRootId.get(root.id);
        if (set == null) {
          set = new Set();
          embeddedByRootId.set(root.id, set);
        }
        set.add(tid);
      }
    }
  }

  const readMessages = db.prepare("SELECT raw FROM message WHERE session_id = ?1");
  const updateRawMeta = db.prepare("UPDATE session SET raw_meta = ?2 WHERE id = ?1");
  const unverifiedPathsByParent = new Map<number, Set<string>>();
  try {
    for (const row of rows) {
      const meta = parse(row.raw_meta);
      const refs = meta?.subagentFileRefs;
      if (meta == null || !Array.isArray(refs) || refs.length === 0) {
        continue;
      }
      const root = rootRowOf(row);
      const embeddedIds = embeddedByRootId.get(root.id);
      const hasMissingEmbeddedInDoc =
        (declaredEmbeddedByRootId.get(root.id) ?? 0) > (liveEmbeddedByRootId.get(root.id) ?? 0);

      const needsRepair = refs.some((ref) => {
        const record = obj(ref);
        if (record == null) {
          return false;
        }
        const hasTyped =
          Object.hasOwn(record, "trajectoryId") || Object.hasOwn(record, "sessionId");
        const tid = str(record.trajectoryId);
        return !hasTyped || (tid != null && embeddedIds?.has(tid) === true);
      });
      if (!needsRepair) {
        continue;
      }

      const doc = rootDocPath(row);
      const extractedByKey = new Map<
        string,
        { trajectoryId: string | null; sessionId: string | null }[]
      >();
      const messages = readMessages.all(row.id) as { raw: string | Uint8Array | null }[];
      for (const message of messages) {
        if (message.raw == null) {
          continue;
        }
        let step: Record<string, unknown> | null = null;
        try {
          step = obj(JSON.parse(decodeMessageRaw(message.raw)) as unknown);
        } catch {
          continue;
        }
        const results = obj(step?.observation)?.results;
        if (!Array.isArray(results)) {
          continue;
        }
        for (const result of results) {
          const resultObj = obj(result);
          const callId = str(resultObj?.source_call_id);
          const rawRefs = resultObj?.subagent_trajectory_ref;
          const refList = Array.isArray(rawRefs) ? rawRefs : obj(rawRefs) != null ? [rawRefs] : [];
          for (const rawRef of refList) {
            const refObj = obj(rawRef);
            const rawPath = str(refObj?.trajectory_path);
            const tid = str(refObj?.trajectory_id);
            if (rawPath == null || (tid != null && embeddedIds?.has(tid))) {
              continue;
            }
            const resolved = resolveRefPath(rawPath, doc);
            const key = JSON.stringify([resolved, callId]);
            const entry = { trajectoryId: tid, sessionId: str(refObj?.session_id) };
            const list = extractedByKey.get(key);
            if (list == null) {
              extractedByKey.set(key, [entry]);
            } else {
              list.push(entry);
            }
          }
        }
      }

      const totalRefsPerKey = new Map<string, number>();
      for (const ref of refs) {
        const record = obj(ref);
        const path = str(record?.path);
        if (path != null) {
          const key = JSON.stringify([path, str(record?.spawnToolUseId)]);
          totalRefsPerKey.set(key, (totalRefsPerKey.get(key) ?? 0) + 1);
        }
      }

      const seenPerKey = new Map<string, number>();
      let changed = false;
      const nextRefs: unknown[] = [];
      for (const ref of refs) {
        const record = obj(ref);
        if (record == null) {
          nextRefs.push(ref);
          continue;
        }
        const path = str(record.path);
        if (path == null) {
          nextRefs.push(ref);
          continue;
        }
        const callId = str(record.spawnToolUseId);
        const key = JSON.stringify([path, callId]);
        const idx = seenPerKey.get(key) ?? 0;
        seenPerKey.set(key, idx + 1);
        const hasTyped =
          Object.hasOwn(record, "trajectoryId") || Object.hasOwn(record, "sessionId");
        const tid = str(record.trajectoryId);
        const isPollutedEmbedded = tid != null && embeddedIds?.has(tid) === true;

        if (hasTyped && !isPollutedEmbedded) {
          nextRefs.push(ref);
          continue;
        }

        const list =
          hasMissingEmbeddedInDoc && callId == null ? undefined : extractedByKey.get(key);
        const countForKey = totalRefsPerKey.get(key) ?? 0;
        const found = list != null && list.length === countForKey ? list[idx] : undefined;
        if (found != null) {
          changed = true;
          const { ids: _legacyIds, trajectoryId: _oldTid, sessionId: _oldSid, ...rest } = record;
          nextRefs.push({
            ...rest,
            trajectoryId: found.trajectoryId,
            sessionId: found.sessionId,
          });
          continue;
        }

        changed = true;
        let unverified = unverifiedPathsByParent.get(row.id);
        if (unverified == null) {
          unverified = new Set();
          unverifiedPathsByParent.set(row.id, unverified);
        }
        unverified.add(path);
      }
      if (changed) {
        const nextMeta = { ...meta };
        if (nextRefs.length > 0) {
          nextMeta.subagentFileRefs = nextRefs;
        } else {
          delete nextMeta.subagentFileRefs;
        }
        const nextJson = JSON.stringify(nextMeta);
        updateRawMeta.run(row.id, nextJson);
        row.raw_meta = nextJson;
      }
    }
  } finally {
    readMessages.finalize();
    updateRawMeta.finalize();
  }

  clearMismatchedAtifParentLinks(db);
  if (unverifiedPathsByParent.size > 0) {
    const clear = db.prepare(
      `UPDATE session
       SET is_subagent = 0, parent_session_id = NULL, spawn_tool_use_id = NULL,
           agent_id = NULL, agent_type = NULL, spawn_depth = NULL
       WHERE id = ?1`,
    );
    try {
      for (const child of rows) {
        if (child.parent_session_id == null || child.source_path == null) {
          continue;
        }
        const childMeta = parse(child.raw_meta);
        if (str(childMeta?.parentSessionId) != null) {
          continue;
        }
        if (unverifiedPathsByParent.get(child.parent_session_id)?.has(child.source_path)) {
          const parent = rows.find((candidate) => candidate.id === child.parent_session_id);
          const refs = parse(parent?.raw_meta ?? null)?.subagentFileRefs;
          const childTid = str(childMeta?.trajectory_id);
          const childSid = str(childMeta?.session_id);
          const stillMatched =
            Array.isArray(refs) &&
            refs.some((ref) => {
              const r = obj(ref);
              if (r == null || str(r.path) !== child.source_path) {
                return false;
              }
              const rTid = str(r.trajectoryId);
              const rSid = str(r.sessionId);
              if (rTid != null || rSid != null) {
                return rTid != null && childTid != null
                  ? rTid === childTid
                  : rSid != null && rSid === childSid;
              }
              return true;
            });
          if (!stillMatched) {
            clear.run(child.id);
          }
        }
      }
    } finally {
      clear.finalize();
    }
  }
  bumpSyncStateGeneration(db, SYNC_STATE_DERIVED_PENDING);
}

function repairAtifSubagentRefsClean(
  db: Database,
  before47: ReadonlyMap<number, AtifSnapshotRow> | null,
): void {
  if (before47 != null && before47.size > 0) {
    const restore = db.prepare(
      `UPDATE session
       SET raw_meta = ?2,
           parent_session_id = ?3,
           is_subagent = ?4,
           spawn_tool_use_id = ?5,
           agent_id = ?6,
           agent_type = ?7,
           spawn_depth = ?8
       WHERE id = ?1`,
    );
    try {
      for (const snap of before47.values()) {
        restore.run(
          snap.id,
          snap.raw_meta,
          snap.parent_session_id,
          snap.is_subagent,
          snap.spawn_tool_use_id,
          snap.agent_id,
          snap.agent_type,
          snap.spawn_depth,
        );
      }
    } finally {
      restore.finalize();
    }
  }
  const rows = db
    .query<
      {
        id: number;
        source_session_id: string;
        source_path: string | null;
        parent_session_id: number | null;
        raw_meta: string | null;
      },
      []
    >(
      "SELECT id, source_session_id, source_path, parent_session_id, raw_meta FROM session WHERE tool = 'atif'",
    )
    .all();
  if (rows.length === 0) {
    return;
  }
  const str = (value: unknown): string | null =>
    typeof value === "string" && value !== "" ? value : null;
  const obj = (value: unknown): Record<string, unknown> | null =>
    value != null && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  const parse = (raw: string | null): Record<string, unknown> | null => {
    if (raw == null) {
      return null;
    }
    try {
      return obj(JSON.parse(raw) as unknown);
    } catch {
      return null;
    }
  };
  const bySourceSessionId = new Map(rows.map((row) => [row.source_session_id, row]));
  const rootRowOf = (row: (typeof rows)[number]): (typeof rows)[number] => {
    let current = row;
    const seen = new Set<number>();
    while (!seen.has(current.id)) {
      seen.add(current.id);
      const parentSid = str(parse(current.raw_meta)?.parentSessionId);
      if (parentSid == null) {
        return current;
      }
      const parent = bySourceSessionId.get(parentSid);
      if (parent == null) {
        return current;
      }
      current = parent;
    }
    return row;
  };
  const rootDocPath = (row: (typeof rows)[number]): string | null => {
    const root = rootRowOf(row);
    const parentSid = str(parse(root.raw_meta)?.parentSessionId);
    if (parentSid == null) {
      return root.source_path;
    }
    const sp = root.source_path;
    if (sp == null) {
      return null;
    }
    const index = sp.toLowerCase().indexOf(".json#");
    return index >= 0 ? sp.slice(0, index + 5) : sp;
  };
  const resolveRefPath = (refPath: string, docPath: string | null): string => {
    if (docPath == null || isAbsolute(refPath) || /^[a-z][a-z0-9+.-]*:\/\//i.test(refPath)) {
      return refPath;
    }
    return join(dirname(docPath), refPath);
  };

  // Collect live embedded trajectory IDs per document root and live embedded counts per parent.
  const embeddedByRootId = new Map<number, Set<string>>();
  const liveEmbeddedChildrenByParentSid = new Map<string, number>();
  for (const row of rows) {
    const meta = parse(row.raw_meta);
    const parentSid = str(meta?.parentSessionId);
    if (parentSid == null) {
      continue;
    }
    liveEmbeddedChildrenByParentSid.set(
      parentSid,
      (liveEmbeddedChildrenByParentSid.get(parentSid) ?? 0) + 1,
    );
    const tid = str(meta?.trajectory_id);
    if (tid == null) {
      continue;
    }
    const root = rootRowOf(row);
    let set = embeddedByRootId.get(root.id);
    if (set == null) {
      set = new Set();
      embeddedByRootId.set(root.id, set);
    }
    set.add(tid);
  }

  const readMessages = db.prepare("SELECT raw FROM message WHERE session_id = ?1");
  const updateRawMeta = db.prepare("UPDATE session SET raw_meta = ?2 WHERE id = ?1");
  const unverifiedPathsByParent = new Map<number, Set<string>>();
  try {
    for (const row of rows) {
      const meta = parse(row.raw_meta);
      const refs = meta?.subagentFileRefs;
      if (meta == null || !Array.isArray(refs) || refs.length === 0) {
        continue;
      }
      const root = rootRowOf(row);
      const embeddedIds = embeddedByRootId.get(root.id);
      const declaredEmbedded =
        typeof meta.embeddedSubagents === "number" ? meta.embeddedSubagents : 0;
      const liveEmbedded = liveEmbeddedChildrenByParentSid.get(row.source_session_id) ?? 0;
      const hasMissingEmbeddedChild = declaredEmbedded > liveEmbedded;

      // Only repair untyped refs (lacking trajectoryId and sessionId) or refs polluted with a
      // live embedded trajectory ID. Valid typed external refs are never overwritten.
      const needsRepair = refs.some((ref) => {
        const record = obj(ref);
        if (record == null) {
          return false;
        }
        const hasTyped =
          Object.hasOwn(record, "trajectoryId") || Object.hasOwn(record, "sessionId");
        const tid = str(record.trajectoryId);
        return !hasTyped || (tid != null && embeddedIds?.has(tid) === true);
      });
      if (!needsRepair) {
        continue;
      }

      const doc = rootDocPath(row);
      const extractedByKey = new Map<
        string,
        { trajectoryId: string | null; sessionId: string | null }[]
      >();
      const messages = readMessages.all(row.id) as { raw: string | Uint8Array | null }[];
      for (const message of messages) {
        if (message.raw == null) {
          continue;
        }
        let step: Record<string, unknown> | null = null;
        try {
          step = obj(JSON.parse(decodeMessageRaw(message.raw)) as unknown);
        } catch {
          continue;
        }
        const results = obj(step?.observation)?.results;
        if (!Array.isArray(results)) {
          continue;
        }
        for (const result of results) {
          const resultObj = obj(result);
          const callId = str(resultObj?.source_call_id);
          const rawRefs = resultObj?.subagent_trajectory_ref;
          const refList = Array.isArray(rawRefs) ? rawRefs : obj(rawRefs) != null ? [rawRefs] : [];
          for (const rawRef of refList) {
            const refObj = obj(rawRef);
            const rawPath = str(refObj?.trajectory_path);
            const tid = str(refObj?.trajectory_id);
            if (rawPath == null || (tid != null && embeddedIds?.has(tid))) {
              continue;
            }
            const resolved = resolveRefPath(rawPath, doc);
            const key = JSON.stringify([resolved, callId]);
            const entry = { trajectoryId: tid, sessionId: str(refObj?.session_id) };
            const list = extractedByKey.get(key);
            if (list == null) {
              extractedByKey.set(key, [entry]);
            } else {
              list.push(entry);
            }
          }
        }
      }

      const totalRefsPerKey = new Map<string, number>();
      for (const ref of refs) {
        const record = obj(ref);
        const path = str(record?.path);
        if (path != null) {
          const key = JSON.stringify([path, str(record?.spawnToolUseId)]);
          totalRefsPerKey.set(key, (totalRefsPerKey.get(key) ?? 0) + 1);
        }
      }

      const seenPerKey = new Map<string, number>();
      let changed = false;
      const nextRefs: unknown[] = [];
      for (const ref of refs) {
        const record = obj(ref);
        if (record == null) {
          nextRefs.push(ref);
          continue;
        }
        const path = str(record.path);
        if (path == null) {
          nextRefs.push(ref);
          continue;
        }
        const callId = str(record.spawnToolUseId);
        const key = JSON.stringify([path, callId]);
        const idx = seenPerKey.get(key) ?? 0;
        seenPerKey.set(key, idx + 1);
        const hasTyped =
          Object.hasOwn(record, "trajectoryId") || Object.hasOwn(record, "sessionId");
        const tid = str(record.trajectoryId);
        const isPollutedEmbedded = tid != null && embeddedIds?.has(tid) === true;

        if (hasTyped && !isPollutedEmbedded) {
          nextRefs.push(ref);
          continue;
        }

        // If this parent had an embedded subagent that was already deleted, an observation with
        // no source_call_id could belong to that deleted embedded subagent rather than an
        // unarchived external ref; treat it as unverified rather than risk linking an unrelated child.
        const list =
          hasMissingEmbeddedChild && callId == null ? undefined : extractedByKey.get(key);
        const countForKey = totalRefsPerKey.get(key) ?? 0;
        const found = list != null && list.length === countForKey ? list[idx] : undefined;
        if (found != null) {
          changed = true;
          const { ids: _legacyIds, trajectoryId: _oldTid, sessionId: _oldSid, ...rest } = record;
          nextRefs.push({
            ...rest,
            trajectoryId: found.trajectoryId,
            sessionId: found.sessionId,
          });
          continue;
        }

        changed = true;
        let unverified = unverifiedPathsByParent.get(row.id);
        if (unverified == null) {
          unverified = new Set();
          unverifiedPathsByParent.set(row.id, unverified);
        }
        unverified.add(path);
      }
      if (changed) {
        const nextMeta = { ...meta };
        if (nextRefs.length > 0) {
          nextMeta.subagentFileRefs = nextRefs;
        } else {
          delete nextMeta.subagentFileRefs;
        }
        const nextJson = JSON.stringify(nextMeta);
        updateRawMeta.run(row.id, nextJson);
        row.raw_meta = nextJson;
      }
    }
  } finally {
    readMessages.finalize();
    updateRawMeta.finalize();
  }

  clearMismatchedAtifParentLinks(db);
  if (unverifiedPathsByParent.size > 0) {
    const clear = db.prepare(
      `UPDATE session
       SET is_subagent = 0, parent_session_id = NULL, spawn_tool_use_id = NULL,
           agent_id = NULL, agent_type = NULL, spawn_depth = NULL
       WHERE id = ?1`,
    );
    try {
      for (const child of rows) {
        if (child.parent_session_id == null || child.source_path == null) {
          continue;
        }
        const childMeta = parse(child.raw_meta);
        if (str(childMeta?.parentSessionId) != null) {
          continue;
        }
        if (unverifiedPathsByParent.get(child.parent_session_id)?.has(child.source_path)) {
          const parent = rows.find((candidate) => candidate.id === child.parent_session_id);
          const refs = parse(parent?.raw_meta ?? null)?.subagentFileRefs;
          const childTid = str(childMeta?.trajectory_id);
          const childSid = str(childMeta?.session_id);
          const stillMatched =
            Array.isArray(refs) &&
            refs.some((ref) => {
              const r = obj(ref);
              if (r == null || str(r.path) !== child.source_path) {
                return false;
              }
              const rTid = str(r.trajectoryId);
              const rSid = str(r.sessionId);
              if (rTid != null || rSid != null) {
                return rTid != null && childTid != null
                  ? rTid === childTid
                  : rSid != null && rSid === childSid;
              }
              return true;
            });
          if (!stillMatched) {
            clear.run(child.id);
          }
        }
      }
    } finally {
      clear.finalize();
    }
  }
  bumpSyncStateGeneration(db, SYNC_STATE_DERIVED_PENDING);
}

function repairAtifSubagentRefsByCallId(
  db: Database,
  before46: ReadonlyMap<number, AtifSnapshotRow> | null,
): void {
  if (before46 != null && before46.size > 0) {
    const restore = db.prepare(
      `UPDATE session
       SET raw_meta = ?2,
           parent_session_id = ?3,
           is_subagent = ?4,
           spawn_tool_use_id = ?5,
           agent_id = ?6,
           agent_type = ?7,
           spawn_depth = ?8
       WHERE id = ?1`,
    );
    try {
      for (const snap of before46.values()) {
        restore.run(
          snap.id,
          snap.raw_meta,
          snap.parent_session_id,
          snap.is_subagent,
          snap.spawn_tool_use_id,
          snap.agent_id,
          snap.agent_type,
          snap.spawn_depth,
        );
      }
    } finally {
      restore.finalize();
    }
  }
  const rows = db
    .query<
      {
        id: number;
        source_session_id: string;
        source_path: string | null;
        parent_session_id: number | null;
        raw_meta: string | null;
      },
      []
    >(
      "SELECT id, source_session_id, source_path, parent_session_id, raw_meta FROM session WHERE tool = 'atif'",
    )
    .all();
  if (rows.length === 0) {
    return;
  }
  const str = (value: unknown): string | null =>
    typeof value === "string" && value !== "" ? value : null;
  const obj = (value: unknown): Record<string, unknown> | null =>
    value != null && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  const parse = (raw: string | null): Record<string, unknown> | null => {
    if (raw == null) {
      return null;
    }
    try {
      return obj(JSON.parse(raw) as unknown);
    } catch {
      return null;
    }
  };
  const bySourceSessionId = new Map(rows.map((row) => [row.source_session_id, row]));
  const rootDocPath = (row: {
    source_path: string | null;
    raw_meta: string | null;
  }): string | null => {
    let current: { source_path: string | null; raw_meta: string | null } | undefined = row;
    const seen = new Set<object>();
    while (current != null && !seen.has(current)) {
      seen.add(current);
      const parentSid = str(parse(current.raw_meta)?.parentSessionId);
      if (parentSid == null) {
        return current.source_path;
      }
      const parent = bySourceSessionId.get(parentSid);
      if (parent == null) {
        const sp = current.source_path;
        if (sp == null) {
          return null;
        }
        const index = sp.toLowerCase().indexOf(".json#");
        return index >= 0 ? sp.slice(0, index + 5) : sp;
      }
      current = parent;
    }
    return row.source_path;
  };
  const resolveRefPath = (refPath: string, docPath: string | null): string => {
    if (docPath == null || isAbsolute(refPath) || /^[a-z][a-z0-9+.-]*:\/\//i.test(refPath)) {
      return refPath;
    }
    return join(dirname(docPath), refPath);
  };

  // Collect embedded trajectory IDs per parent (both live and deleted in session_user_state).
  const embeddedByParentSid = new Map<string, Set<string>>();
  const addEmbedded = (parentSid: string, tid: string): void => {
    let set = embeddedByParentSid.get(parentSid);
    if (set == null) {
      set = new Set();
      embeddedByParentSid.set(parentSid, set);
    }
    set.add(tid);
  };
  for (const row of rows) {
    const meta = parse(row.raw_meta);
    const parentSid = str(meta?.parentSessionId);
    const tid = str(meta?.trajectory_id);
    if (parentSid != null && tid != null) {
      addEmbedded(parentSid, tid);
    }
  }
  const deletedAtifSids = db
    .query<{ source_session_id: string }, []>(
      "SELECT source_session_id FROM session_user_state WHERE tool = 'atif' AND state = 'deleted'",
    )
    .all();
  for (const parent of rows) {
    const prefix = `${parent.source_session_id}:`;
    for (const deleted of deletedAtifSids) {
      if (deleted.source_session_id.startsWith(prefix)) {
        const suffix = deleted.source_session_id.slice(prefix.length);
        if (suffix !== "") {
          addEmbedded(parent.source_session_id, suffix);
        }
      }
    }
  }

  const readMessages = db.prepare("SELECT raw FROM message WHERE session_id = ?1");
  const updateRawMeta = db.prepare("UPDATE session SET raw_meta = ?2 WHERE id = ?1");
  const unverifiedPathsByParent = new Map<number, Set<string>>();
  try {
    for (const row of rows) {
      const meta = parse(row.raw_meta);
      const refs = meta?.subagentFileRefs;
      if (meta == null || !Array.isArray(refs) || refs.length === 0) {
        continue;
      }
      const embeddedIds = embeddedByParentSid.get(row.source_session_id);
      const needsRepair = refs.some((ref) => {
        const record = obj(ref);
        if (record == null) {
          return false;
        }
        const hasTyped =
          Object.hasOwn(record, "trajectoryId") || Object.hasOwn(record, "sessionId");
        const tid = str(record.trajectoryId);
        return !hasTyped || (tid != null && embeddedIds?.has(tid) === true);
      });
      if (!needsRepair) {
        continue;
      }

      const doc = rootDocPath(row);
      const extractedByKey = new Map<
        string,
        { trajectoryId: string | null; sessionId: string | null }[]
      >();
      const messages = readMessages.all(row.id) as { raw: string | Uint8Array | null }[];
      for (const message of messages) {
        if (message.raw == null) {
          continue;
        }
        let step: Record<string, unknown> | null = null;
        try {
          step = obj(JSON.parse(decodeMessageRaw(message.raw)) as unknown);
        } catch {
          continue;
        }
        const results = obj(step?.observation)?.results;
        if (!Array.isArray(results)) {
          continue;
        }
        for (const result of results) {
          const resultObj = obj(result);
          const callId = str(resultObj?.source_call_id);
          const rawRefs = resultObj?.subagent_trajectory_ref;
          const refList = Array.isArray(rawRefs) ? rawRefs : obj(rawRefs) != null ? [rawRefs] : [];
          for (const rawRef of refList) {
            const refObj = obj(rawRef);
            const rawPath = str(refObj?.trajectory_path);
            const tid = str(refObj?.trajectory_id);
            if (rawPath == null || (tid != null && embeddedIds?.has(tid))) {
              continue;
            }
            const resolved = resolveRefPath(rawPath, doc);
            const key = JSON.stringify([resolved, callId]);
            const entry = { trajectoryId: tid, sessionId: str(refObj?.session_id) };
            const list = extractedByKey.get(key);
            if (list == null) {
              extractedByKey.set(key, [entry]);
            } else {
              list.push(entry);
            }
          }
        }
      }

      const totalRefsPerKey = new Map<string, number>();
      for (const ref of refs) {
        const record = obj(ref);
        const path = str(record?.path);
        if (path != null) {
          const key = JSON.stringify([path, str(record?.spawnToolUseId)]);
          totalRefsPerKey.set(key, (totalRefsPerKey.get(key) ?? 0) + 1);
        }
      }

      const seenPerKey = new Map<string, number>();
      let changed = false;
      const nextRefs: unknown[] = [];
      for (const ref of refs) {
        const record = obj(ref);
        if (record == null) {
          nextRefs.push(ref);
          continue;
        }
        const path = str(record.path);
        if (path == null) {
          nextRefs.push(ref);
          continue;
        }
        const key = JSON.stringify([path, str(record.spawnToolUseId)]);
        const idx = seenPerKey.get(key) ?? 0;
        seenPerKey.set(key, idx + 1);
        const hasTyped =
          Object.hasOwn(record, "trajectoryId") || Object.hasOwn(record, "sessionId");
        const tid = str(record.trajectoryId);
        const isPollutedEmbedded = tid != null && embeddedIds?.has(tid) === true;

        if (hasTyped && !isPollutedEmbedded) {
          nextRefs.push(ref);
          continue;
        }

        const list = extractedByKey.get(key);
        const countForKey = totalRefsPerKey.get(key) ?? 0;
        const found = list != null && list.length === countForKey ? list[idx] : undefined;
        if (found != null) {
          changed = true;
          const { ids: _legacyIds, trajectoryId: _oldTid, sessionId: _oldSid, ...rest } = record;
          nextRefs.push({
            ...rest,
            trajectoryId: found.trajectoryId,
            sessionId: found.sessionId,
          });
          continue;
        }

        changed = true;
        let unverified = unverifiedPathsByParent.get(row.id);
        if (unverified == null) {
          unverified = new Set();
          unverifiedPathsByParent.set(row.id, unverified);
        }
        unverified.add(path);
      }
      if (changed) {
        const nextMeta = { ...meta };
        if (nextRefs.length > 0) {
          nextMeta.subagentFileRefs = nextRefs;
        } else {
          delete nextMeta.subagentFileRefs;
        }
        const nextJson = JSON.stringify(nextMeta);
        updateRawMeta.run(row.id, nextJson);
        row.raw_meta = nextJson;
      }
    }
  } finally {
    readMessages.finalize();
    updateRawMeta.finalize();
  }

  clearMismatchedAtifParentLinks(db);
  if (unverifiedPathsByParent.size > 0) {
    const clear = db.prepare(
      `UPDATE session
       SET is_subagent = 0, parent_session_id = NULL, spawn_tool_use_id = NULL,
           agent_id = NULL, agent_type = NULL, spawn_depth = NULL
       WHERE id = ?1`,
    );
    try {
      for (const child of rows) {
        if (child.parent_session_id == null || child.source_path == null) {
          continue;
        }
        const childMeta = parse(child.raw_meta);
        if (str(childMeta?.parentSessionId) != null) {
          continue;
        }
        if (unverifiedPathsByParent.get(child.parent_session_id)?.has(child.source_path)) {
          // Only detach if no remaining verified ref on this parent still matches the child.
          const parent = rows.find((candidate) => candidate.id === child.parent_session_id);
          const refs = parse(parent?.raw_meta ?? null)?.subagentFileRefs;
          const childTid = str(childMeta?.trajectory_id);
          const childSid = str(childMeta?.session_id);
          const stillMatched =
            Array.isArray(refs) &&
            refs.some((ref) => {
              const r = obj(ref);
              if (r == null || str(r.path) !== child.source_path) {
                return false;
              }
              const rTid = str(r.trajectoryId);
              const rSid = str(r.sessionId);
              if (rTid != null || rSid != null) {
                return rTid != null && childTid != null
                  ? rTid === childTid
                  : rSid != null && rSid === childSid;
              }
              return true;
            });
          if (!stillMatched) {
            clear.run(child.id);
          }
        }
      }
    } finally {
      clear.finalize();
    }
  }
  bumpSyncStateGeneration(db, SYNC_STATE_DERIVED_PENDING);
}

function repairAtifSubagentRefsAndLinks(
  db: Database,
  before45: ReadonlyMap<number, AtifSnapshotRow> | null,
): void {
  if (before45 != null && before45.size > 0) {
    const restore = db.prepare(
      `UPDATE session
       SET raw_meta = ?2,
           parent_session_id = ?3,
           is_subagent = ?4,
           spawn_tool_use_id = ?5,
           agent_id = ?6,
           agent_type = ?7,
           spawn_depth = ?8
       WHERE id = ?1`,
    );
    try {
      for (const snap of before45.values()) {
        restore.run(
          snap.id,
          snap.raw_meta,
          snap.parent_session_id,
          snap.is_subagent,
          snap.spawn_tool_use_id,
          snap.agent_id,
          snap.agent_type,
          snap.spawn_depth,
        );
      }
    } finally {
      restore.finalize();
    }
  }
  const rows = db
    .query<
      {
        id: number;
        source_path: string | null;
        parent_session_id: number | null;
        raw_meta: string | null;
      },
      []
    >("SELECT id, source_path, parent_session_id, raw_meta FROM session WHERE tool = 'atif'")
    .all();
  if (rows.length === 0) {
    return;
  }
  const str = (value: unknown): string | null =>
    typeof value === "string" && value !== "" ? value : null;
  const obj = (value: unknown): Record<string, unknown> | null =>
    value != null && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  const parse = (raw: string | null): Record<string, unknown> | null => {
    if (raw == null) {
      return null;
    }
    try {
      return obj(JSON.parse(raw) as unknown);
    } catch {
      return null;
    }
  };
  const docPath = (sourcePath: string, rawMeta: Record<string, unknown> | null): string => {
    if (str(rawMeta?.parentSessionId) == null) {
      return sourcePath;
    }
    const index = sourcePath.toLowerCase().lastIndexOf(".json#");
    return index >= 0 ? sourcePath.slice(0, index + 5) : sourcePath;
  };
  const resolveRefPath = (
    refPath: string,
    sourcePath: string | null,
    rawMeta: Record<string, unknown> | null,
  ): string => {
    if (sourcePath == null || isAbsolute(refPath) || /^[a-z][a-z0-9+.-]*:\/\//i.test(refPath)) {
      return refPath;
    }
    return join(dirname(docPath(sourcePath, rawMeta)), refPath);
  };

  // Collect embedded trajectory IDs per ATIF document path using ground-truth parentSessionId.
  const embeddedByDoc = new Map<string, Set<string>>();
  for (const row of rows) {
    if (row.source_path == null) {
      continue;
    }
    const meta = parse(row.raw_meta);
    if (str(meta?.parentSessionId) == null) {
      continue;
    }
    const tid = str(meta?.trajectory_id);
    if (tid == null) {
      continue;
    }
    const doc = docPath(row.source_path, meta);
    let set = embeddedByDoc.get(doc);
    if (set == null) {
      set = new Set();
      embeddedByDoc.set(doc, set);
    }
    set.add(tid);
  }

  const readMessages = db.prepare("SELECT raw FROM message WHERE session_id = ?1");
  const updateRawMeta = db.prepare("UPDATE session SET raw_meta = ?2 WHERE id = ?1");
  const unverifiedPathsByParent = new Map<number, Set<string>>();
  try {
    for (const row of rows) {
      const originalRaw = row.raw_meta;
      const meta = parse(originalRaw);
      const refs = meta?.subagentFileRefs;
      if (meta == null || !Array.isArray(refs) || refs.length === 0) {
        continue;
      }
      const embeddedIds =
        row.source_path == null ? undefined : embeddedByDoc.get(docPath(row.source_path, meta));

      // Check if any ref needs repair: untyped (missing trajectoryId & sessionId) OR
      // polluted with an embedded trajectory ID.
      const needsRepair = refs.some((ref) => {
        const record = obj(ref);
        if (record == null) {
          return false;
        }
        const hasTyped =
          Object.hasOwn(record, "trajectoryId") || Object.hasOwn(record, "sessionId");
        const tid = str(record.trajectoryId);
        return !hasTyped || (tid != null && embeddedIds?.has(tid) === true);
      });
      if (!needsRepair && originalRaw === row.raw_meta) {
        continue;
      }

      const extracted = new Map<
        string,
        { trajectoryId: string | null; sessionId: string | null }[]
      >();
      if (needsRepair) {
        const messages = readMessages.all(row.id) as { raw: string | Uint8Array | null }[];
        for (const message of messages) {
          if (message.raw == null) {
            continue;
          }
          let step: Record<string, unknown> | null = null;
          try {
            step = obj(JSON.parse(decodeMessageRaw(message.raw)) as unknown);
          } catch {
            continue;
          }
          const results = obj(step?.observation)?.results;
          if (!Array.isArray(results)) {
            continue;
          }
          for (const result of results) {
            const rawRefs = obj(result)?.subagent_trajectory_ref;
            const refList = Array.isArray(rawRefs)
              ? rawRefs
              : obj(rawRefs) != null
                ? [rawRefs]
                : [];
            for (const rawRef of refList) {
              const refObj = obj(rawRef);
              const rawPath = str(refObj?.trajectory_path);
              const tid = str(refObj?.trajectory_id);
              if (rawPath == null || (tid != null && embeddedIds?.has(tid))) {
                continue;
              }
              const resolved = resolveRefPath(rawPath, row.source_path, meta);
              const entry = { trajectoryId: tid, sessionId: str(refObj?.session_id) };
              const list = extracted.get(resolved);
              if (list == null) {
                extracted.set(resolved, [entry]);
              } else {
                list.push(entry);
              }
            }
          }
        }
      }

      // Count total refs per path to verify exact 1-to-1 correspondence before backfilling.
      const totalRefsPerPath = new Map<string, number>();
      for (const ref of refs) {
        const path = str(obj(ref)?.path);
        if (path != null) {
          totalRefsPerPath.set(path, (totalRefsPerPath.get(path) ?? 0) + 1);
        }
      }

      const seenPerPath = new Map<string, number>();
      let changed = originalRaw !== row.raw_meta;
      const nextRefs: unknown[] = [];
      for (const ref of refs) {
        const record = obj(ref);
        if (record == null) {
          nextRefs.push(ref);
          continue;
        }
        const path = str(record.path);
        if (path == null) {
          nextRefs.push(ref);
          continue;
        }
        const idx = seenPerPath.get(path) ?? 0;
        seenPerPath.set(path, idx + 1);
        const hasTyped =
          Object.hasOwn(record, "trajectoryId") || Object.hasOwn(record, "sessionId");
        const tid = str(record.trajectoryId);
        const isPollutedEmbedded = tid != null && embeddedIds?.has(tid) === true;

        // Preserve valid typed references verbatim — never overwrite them from partial messages.
        if (hasTyped && !isPollutedEmbedded) {
          nextRefs.push(ref);
          continue;
        }

        const list = extracted.get(path);
        const countForPath = totalRefsPerPath.get(path) ?? 0;
        const found = list != null && list.length === countForPath ? list[idx] : undefined;
        if (found != null) {
          changed = true;
          const { ids: _legacyIds, trajectoryId: _oldTid, sessionId: _oldSid, ...rest } = record;
          nextRefs.push({
            ...rest,
            trajectoryId: found.trajectoryId,
            sessionId: found.sessionId,
          });
          continue;
        }

        // Cannot verify this legacy/polluted ref from archived messages: drop it and detach child.
        changed = true;
        let unverified = unverifiedPathsByParent.get(row.id);
        if (unverified == null) {
          unverified = new Set();
          unverifiedPathsByParent.set(row.id, unverified);
        }
        unverified.add(path);
      }
      if (changed) {
        const nextMeta = { ...meta };
        if (nextRefs.length > 0) {
          nextMeta.subagentFileRefs = nextRefs;
        } else {
          delete nextMeta.subagentFileRefs;
        }
        const nextJson = JSON.stringify(nextMeta);
        updateRawMeta.run(row.id, nextJson);
        row.raw_meta = nextJson;
      }
    }
  } finally {
    readMessages.finalize();
    updateRawMeta.finalize();
  }

  clearMismatchedAtifParentLinks(db);
  if (unverifiedPathsByParent.size > 0) {
    const clear = db.prepare(
      `UPDATE session
       SET is_subagent = 0, parent_session_id = NULL, spawn_tool_use_id = NULL,
           agent_id = NULL, agent_type = NULL, spawn_depth = NULL
       WHERE id = ?1`,
    );
    try {
      for (const child of rows) {
        if (child.parent_session_id == null || child.source_path == null) {
          continue;
        }
        const childMeta = parse(child.raw_meta);
        if (str(childMeta?.parentSessionId) != null) {
          continue;
        }
        if (unverifiedPathsByParent.get(child.parent_session_id)?.has(child.source_path)) {
          clear.run(child.id);
        }
      }
    } finally {
      clear.finalize();
    }
  }
  bumpSyncStateGeneration(db, SYNC_STATE_DERIVED_PENDING);
}

function verifyAndClearLegacyAtifParentLinks(db: Database): void {
  const rows = db
    .query<
      {
        id: number;
        source_path: string | null;
        parent_session_id: number | null;
        raw_meta: string | null;
      },
      []
    >("SELECT id, source_path, parent_session_id, raw_meta FROM session WHERE tool = 'atif'")
    .all();
  if (rows.length === 0) {
    return;
  }
  const str = (value: unknown): string | null =>
    typeof value === "string" && value !== "" ? value : null;
  const obj = (value: unknown): Record<string, unknown> | null =>
    value != null && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  const parse = (raw: string | null): Record<string, unknown> | null => {
    if (raw == null) {
      return null;
    }
    try {
      return obj(JSON.parse(raw) as unknown);
    } catch {
      return null;
    }
  };
  const docPath = (sourcePath: string): string => {
    const base = basename(sourcePath);
    if (base.toLowerCase().endsWith(".json") && !base.includes("#")) {
      return sourcePath;
    }
    const index = sourcePath.toLowerCase().lastIndexOf(".json#");
    return index >= 0 ? sourcePath.slice(0, index + 5) : sourcePath;
  };
  const resolveRefPath = (refPath: string, sourcePath: string | null): string => {
    if (sourcePath == null || isAbsolute(refPath) || /^[a-z][a-z0-9+.-]*:\/\//i.test(refPath)) {
      return refPath;
    }
    return join(dirname(docPath(sourcePath)), refPath);
  };
  // Collect embedded trajectory IDs per ATIF document path so embedded refs are skipped.
  const embeddedByDoc = new Map<string, Set<string>>();
  for (const row of rows) {
    if (row.source_path == null) {
      continue;
    }
    const doc = docPath(row.source_path);
    if (doc === row.source_path) {
      continue;
    }
    const tid = str(parse(row.raw_meta)?.trajectory_id);
    if (tid == null) {
      continue;
    }
    let set = embeddedByDoc.get(doc);
    if (set == null) {
      set = new Set();
      embeddedByDoc.set(doc, set);
    }
    set.add(tid);
  }

  const readMessages = db.prepare("SELECT raw FROM message WHERE session_id = ?1");
  const updateRawMeta = db.prepare("UPDATE session SET raw_meta = ?2 WHERE id = ?1");
  const unverifiedPathsByParent = new Map<number, Set<string>>();
  try {
    for (const row of rows) {
      const meta = parse(row.raw_meta);
      const refs = meta?.subagentFileRefs;
      if (meta == null || !Array.isArray(refs) || refs.length === 0) {
        continue;
      }
      const embeddedIds =
        row.source_path == null ? undefined : embeddedByDoc.get(docPath(row.source_path));
      const extracted = new Map<
        string,
        { trajectoryId: string | null; sessionId: string | null }[]
      >();
      const messages = readMessages.all(row.id) as { raw: string | Uint8Array | null }[];
      for (const message of messages) {
        if (message.raw == null) {
          continue;
        }
        let step: Record<string, unknown> | null = null;
        try {
          step = obj(JSON.parse(decodeMessageRaw(message.raw)) as unknown);
        } catch {
          continue;
        }
        const results = obj(step?.observation)?.results;
        if (!Array.isArray(results)) {
          continue;
        }
        for (const result of results) {
          const rawRefs = obj(result)?.subagent_trajectory_ref;
          const refList = Array.isArray(rawRefs) ? rawRefs : obj(rawRefs) != null ? [rawRefs] : [];
          for (const rawRef of refList) {
            const refObj = obj(rawRef);
            const rawPath = str(refObj?.trajectory_path);
            const tid = str(refObj?.trajectory_id);
            if (rawPath == null || (tid != null && embeddedIds?.has(tid))) {
              continue;
            }
            const resolved = resolveRefPath(rawPath, row.source_path);
            const entry = { trajectoryId: tid, sessionId: str(refObj?.session_id) };
            const list = extracted.get(resolved);
            if (list == null) {
              extracted.set(resolved, [entry]);
            } else {
              list.push(entry);
            }
          }
        }
      }

      const seenPerPath = new Map<string, number>();
      let changed = false;
      const nextRefs: unknown[] = [];
      for (const ref of refs) {
        const record = obj(ref);
        if (record == null) {
          nextRefs.push(ref);
          continue;
        }
        const path = str(record.path);
        if (path == null) {
          nextRefs.push(ref);
          continue;
        }
        const list = extracted.get(path);
        const idx = seenPerPath.get(path) ?? 0;
        const found = list?.[idx] ?? list?.[0];
        seenPerPath.set(path, idx + 1);
        const hasTypedFields =
          Object.hasOwn(record, "trajectoryId") || Object.hasOwn(record, "sessionId");
        if (found != null) {
          if (
            str(record.trajectoryId) !== found.trajectoryId ||
            str(record.sessionId) !== found.sessionId ||
            Object.hasOwn(record, "ids")
          ) {
            changed = true;
            const { ids: _legacyIds, trajectoryId: _oldTid, sessionId: _oldSid, ...rest } = record;
            nextRefs.push({
              ...rest,
              trajectoryId: found.trajectoryId,
              sessionId: found.sessionId,
            });
          } else {
            nextRefs.push(ref);
          }
          continue;
        }
        if (!hasTypedFields) {
          changed = true;
          let unverified = unverifiedPathsByParent.get(row.id);
          if (unverified == null) {
            unverified = new Set();
            unverifiedPathsByParent.set(row.id, unverified);
          }
          unverified.add(path);
          continue;
        }
        nextRefs.push(ref);
      }
      if (changed) {
        const nextMeta = { ...meta };
        if (nextRefs.length > 0) {
          nextMeta.subagentFileRefs = nextRefs;
        } else {
          delete nextMeta.subagentFileRefs;
        }
        const nextJson = JSON.stringify(nextMeta);
        updateRawMeta.run(row.id, nextJson);
        row.raw_meta = nextJson;
      }
    }
  } finally {
    readMessages.finalize();
    updateRawMeta.finalize();
  }

  clearMismatchedAtifParentLinks(db);
  if (unverifiedPathsByParent.size > 0) {
    const clear = db.prepare(
      `UPDATE session
       SET is_subagent = 0, parent_session_id = NULL, spawn_tool_use_id = NULL,
           agent_id = NULL, agent_type = NULL, spawn_depth = NULL
       WHERE id = ?1`,
    );
    try {
      for (const child of rows) {
        if (child.parent_session_id == null || child.source_path == null) {
          continue;
        }
        const childMeta = parse(child.raw_meta);
        if (str(childMeta?.parentSessionId) != null) {
          continue;
        }
        if (unverifiedPathsByParent.get(child.parent_session_id)?.has(child.source_path)) {
          clear.run(child.id);
        }
      }
    } finally {
      clear.finalize();
    }
  }
  bumpSyncStateGeneration(db, SYNC_STATE_DERIVED_PENDING);
}

function backfillAtifSubagentRefIds(db: Database): void {
  const rows = db
    .query<{ id: number; source_path: string | null; raw_meta: string | null }, []>(
      "SELECT id, source_path, raw_meta FROM session WHERE tool = 'atif' AND raw_meta IS NOT NULL",
    )
    .all();
  if (rows.length === 0) {
    return;
  }
  const str = (value: unknown): string | null =>
    typeof value === "string" && value !== "" ? value : null;
  const obj = (value: unknown): Record<string, unknown> | null =>
    value != null && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  const parse = (raw: string | null): Record<string, unknown> | null => {
    if (raw == null) {
      return null;
    }
    try {
      return obj(JSON.parse(raw) as unknown);
    } catch {
      return null;
    }
  };
  const docPath = (sourcePath: string): string =>
    /^(.*?\.json)#/s.exec(sourcePath)?.[1] ?? sourcePath;
  const resolveRefPath = (refPath: string, sourcePath: string | null): string => {
    if (sourcePath == null || isAbsolute(refPath) || /^[a-z][a-z0-9+.-]*:\/\//i.test(refPath)) {
      return refPath;
    }
    return join(dirname(docPath(sourcePath)), refPath);
  };
  const readMessages = db.prepare("SELECT raw FROM message WHERE session_id = ?1");
  const updateRawMeta = db.prepare("UPDATE session SET raw_meta = ?2 WHERE id = ?1");
  try {
    for (const row of rows) {
      const meta = parse(row.raw_meta);
      const refs = meta?.subagentFileRefs;
      if (meta == null || !Array.isArray(refs) || refs.length === 0) {
        continue;
      }
      const needsBackfill = refs.some((ref) => {
        const record = obj(ref);
        return record != null && str(record.trajectoryId) == null && str(record.sessionId) == null;
      });
      if (!needsBackfill) {
        continue;
      }
      const extracted = new Map<
        string,
        { trajectoryId: string | null; sessionId: string | null }[]
      >();
      const messages = readMessages.all(row.id) as { raw: string | Uint8Array | null }[];
      for (const message of messages) {
        if (message.raw == null) {
          continue;
        }
        let step: Record<string, unknown> | null = null;
        try {
          step = obj(JSON.parse(decodeMessageRaw(message.raw)) as unknown);
        } catch {
          continue;
        }
        const results = obj(step?.observation)?.results;
        if (!Array.isArray(results)) {
          continue;
        }
        for (const result of results) {
          const rawRefs = obj(result)?.subagent_trajectory_ref;
          const refList = Array.isArray(rawRefs) ? rawRefs : obj(rawRefs) != null ? [rawRefs] : [];
          for (const rawRef of refList) {
            const refObj = obj(rawRef);
            const rawPath = str(refObj?.trajectory_path);
            if (rawPath == null) {
              continue;
            }
            const resolved = resolveRefPath(rawPath, row.source_path);
            const entry = {
              trajectoryId: str(refObj?.trajectory_id),
              sessionId: str(refObj?.session_id),
            };
            const list = extracted.get(resolved);
            if (list == null) {
              extracted.set(resolved, [entry]);
            } else {
              list.push(entry);
            }
          }
        }
      }
      if (extracted.size === 0) {
        continue;
      }
      const seenPerPath = new Map<string, number>();
      let changed = false;
      const nextRefs = refs.map((ref) => {
        const record = obj(ref);
        if (record == null) {
          return ref;
        }
        const path = str(record.path);
        if (path == null || str(record.trajectoryId) != null || str(record.sessionId) != null) {
          return ref;
        }
        const list = extracted.get(path);
        const idx = seenPerPath.get(path) ?? 0;
        const found = list?.[idx] ?? list?.[0];
        seenPerPath.set(path, idx + 1);
        if (found == null || (found.trajectoryId == null && found.sessionId == null)) {
          return ref;
        }
        changed = true;
        const { ids: _legacyIds, ...rest } = record;
        return {
          ...rest,
          ...(found.trajectoryId != null ? { trajectoryId: found.trajectoryId } : {}),
          ...(found.sessionId != null ? { sessionId: found.sessionId } : {}),
        };
      });
      if (changed) {
        updateRawMeta.run(row.id, JSON.stringify({ ...meta, subagentFileRefs: nextRefs }));
      }
    }
  } finally {
    readMessages.finalize();
    updateRawMeta.finalize();
  }
}

function clearMismatchedAtifParentLinks(db: Database): void {
  const rows = db
    .query<
      {
        id: number;
        source_path: string | null;
        parent_session_id: number | null;
        raw_meta: string | null;
      },
      []
    >("SELECT id, source_path, parent_session_id, raw_meta FROM session WHERE tool = 'atif'")
    .all();
  if (rows.length === 0) {
    return;
  }
  const byId = new Map(rows.map((row) => [row.id, row]));
  const str = (value: unknown): string | null =>
    typeof value === "string" && value !== "" ? value : null;
  const parse = (raw: string | null): Record<string, unknown> | null => {
    if (raw == null) {
      return null;
    }
    try {
      const parsed = JSON.parse(raw) as unknown;
      return parsed != null && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  };
  const clear = db.prepare(
    `UPDATE session
     SET is_subagent = 0, parent_session_id = NULL, spawn_tool_use_id = NULL,
         agent_id = NULL, agent_type = NULL, spawn_depth = NULL
     WHERE id = ?1`,
  );
  try {
    for (const child of rows) {
      if (child.parent_session_id == null || child.source_path == null) {
        continue;
      }
      const childMeta = parse(child.raw_meta);
      if (str(childMeta?.parentSessionId) != null) {
        continue;
      }
      const parent = byId.get(child.parent_session_id);
      const refs = parse(parent?.raw_meta ?? null)?.subagentFileRefs;
      if (!Array.isArray(refs)) {
        continue;
      }
      const forPath = refs.filter(
        (ref): ref is Record<string, unknown> =>
          ref != null &&
          typeof ref === "object" &&
          !Array.isArray(ref) &&
          str((ref as Record<string, unknown>).path) === child.source_path,
      );
      if (forPath.length === 0) {
        continue;
      }
      const childTrajectoryId = str(childMeta?.trajectory_id);
      const childSessionId = str(childMeta?.session_id);
      const matches = forPath.some((ref) => {
        const refTrajectoryId = str(ref.trajectoryId);
        const refSessionId = str(ref.sessionId);
        if (refTrajectoryId != null || refSessionId != null) {
          return refTrajectoryId != null && childTrajectoryId != null
            ? refTrajectoryId === childTrajectoryId
            : refSessionId != null && refSessionId === childSessionId;
        }
        const legacyIds = Array.isArray(ref.ids)
          ? ref.ids.map(str).filter((value): value is string => value != null)
          : [];
        if (legacyIds.length > 0) {
          return legacyIds.some((id) => id === childTrajectoryId || id === childSessionId);
        }
        return true;
      });
      if (!matches) {
        clear.run(child.id);
      }
    }
  } finally {
    clear.finalize();
  }
  bumpSyncStateGeneration(db, SYNC_STATE_DERIVED_PENDING);
}

function repairClaudeSubagentContextWindows(db: Database): void {
  const parsedAsMain = db
    .query<{ id: number; source_path: string | null; is_subagent: number }, []>(
      `SELECT id, source_path, is_subagent FROM session
        WHERE tool = 'claude_code'
          AND CASE WHEN json_valid(raw_meta)
                   THEN json_extract(raw_meta, '$.isSubagent') = 0 END`,
    )
    .all();
  const clearPeak = db.prepare("UPDATE session SET peak_context_tokens = NULL WHERE id = ?1");
  const markSubagent = db.prepare(
    `UPDATE session SET is_subagent = 1,
                        raw_meta = json_set(raw_meta, '$.isSubagent', json('true'))
      WHERE id = ?1`,
  );
  const rereadSource = db.prepare("UPDATE ingest_source SET ingest_revision = 0 WHERE path = ?1");
  let reclassifiedAny = false;
  try {
    for (const session of parsedAsMain) {
      const isAgentFile = /(?:^|\/)agent-[^/]*\.jsonl$/.test(session.source_path ?? "");
      if (isAgentFile) {
        markSubagent.run(session.id);
        rereadSource.run(session.source_path);
        reclassifiedAny = true;
      }
      if (isAgentFile || session.is_subagent === 1) {
        clearPeak.run(session.id);
      }
    }
  } finally {
    clearPeak.finalize();
    markSubagent.finalize();
    rereadSource.finalize();
  }
  if (reclassifiedAny) {
    bumpSyncStateGeneration(db, SYNC_STATE_DERIVED_PENDING);
    bumpSyncStateGeneration(db, SYNC_STATE_RECOMMENDATIONS_PENDING);
  }
}

function hasTable(db: Database, table: string): boolean {
  return (
    db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1 LIMIT 1").get(table) !=
    null
  );
}

function hasColumn(db: Database, table: string, column: string): boolean {
  return (
    db.query("SELECT 1 FROM pragma_table_info(?1) WHERE name = ?2 LIMIT 1").get(table, column) !=
    null
  );
}

function readMigrationHistory(db: Database): number[] {
  try {
    return (
      db.query("SELECT version, applied_at FROM schema_migrations ORDER BY version").all() as {
        version: number;
        applied_at: string;
      }[]
    ).map((row) => row.version);
  } catch {
    throwSchemaDrift(db, "schema_migrations is malformed or unreadable");
  }
}

function assertVersionSequence(db: Database, versions: number[], current: number): void {
  const expected = Array.from({ length: current }, (_, index) => index + 1);
  if (
    versions.length !== expected.length ||
    versions.some((version, index) => version !== expected[index])
  ) {
    throwSchemaDrift(
      db,
      `schema_migrations is non-contiguous; expected versions 1..${current}, found ${summarize(
        versions.map(String),
      )}`,
    );
  }
}

function assertContiguousMigrationHistory(db: Database, current: number): void {
  assertVersionSequence(db, readMigrationHistory(db), current);
}

function assertSchemaMatchesBaseline(db: Database): void {
  const expected = getExpectedSchemaManifest();
  const actual = buildSchemaManifest(db);
  if (actual.fingerprint === expected.fingerprint) {
    return;
  }
  const differences = compareSchemaManifests(expected, actual);
  const hasFatalDifference =
    differences.missingObjects.length > 0 ||
    differences.changedObjects.length > 0 ||
    differences.missingColumns.length > 0 ||
    differences.unexpectedColumns.length > 0;
  if (!hasFatalDifference && differences.unexpectedObjects.length > 0) {
    logger.warning("Archive includes additive operator-owned schema objects.", {
      "event.name": "decant.schema.additive_drift",
      "schema.version": LATEST_SCHEMA_VERSION,
      "schema.fingerprint.expected": expected.fingerprint,
      "schema.fingerprint.actual": actual.fingerprint,
      "schema.drift.unexpected_objects": summarize(differences.unexpectedObjects),
    });
    return;
  }
  throwSchemaDrift(
    db,
    `owned schema objects differ from the v${LATEST_SCHEMA_VERSION} baseline`,
    expected,
    actual,
  );
}

function getExpectedSchemaManifest(): SchemaManifest {
  if (expectedSchemaManifest != null) {
    return expectedSchemaManifest;
  }
  const expectedDb = new Database(":memory:", { strict: true });
  try {
    expectedDb.exec(schemaSql);
    expectedSchemaManifest = buildSchemaManifest(expectedDb);
    return expectedSchemaManifest;
  } finally {
    expectedDb.close();
  }
}

function throwSchemaDrift(
  db: Database,
  reason: string,
  expected = getExpectedSchemaManifest(),
  actual = buildSchemaManifest(db),
): never {
  const differences = compareSchemaManifests(expected, actual);
  const detail = [
    reason,
    describeDifference("missing columns", differences.missingColumns),
    describeDifference("unexpected columns", differences.unexpectedColumns),
    describeDifference("missing objects", differences.missingObjects),
    describeDifference("unexpected objects", differences.unexpectedObjects),
    describeDifference("changed objects", differences.changedObjects),
  ]
    .filter((part): part is string => part != null)
    .join("; ");
  const recovery =
    "Back up or move the archive aside before recovery because manual recommendation state and " +
    "source-pruned sessions may exist only in the database. If the source transcripts are complete, " +
    "rebuild by moving the archive aside and re-ingesting them.";
  const message = `archive schema drift at version ${LATEST_SCHEMA_VERSION}: ${detail}. ${recovery}`;
  const error = new SchemaDriftError(
    message,
    expected.fingerprint,
    actual.fingerprint,
    differences,
  );
  logger.error("Archive schema does not match this build.", {
    "event.name": "decant.schema.drift",
    "schema.version": LATEST_SCHEMA_VERSION,
    "schema.fingerprint.expected": expected.fingerprint,
    "schema.fingerprint.actual": actual.fingerprint,
    "schema.drift.reason": reason,
    "schema.drift.missing_columns": summarize(differences.missingColumns),
    "schema.drift.unexpected_columns": summarize(differences.unexpectedColumns),
    "schema.drift.missing_objects": summarize(differences.missingObjects),
    "schema.drift.unexpected_objects": summarize(differences.unexpectedObjects),
    "schema.drift.changed_objects": summarize(differences.changedObjects),
    "error.type": error.name,
    "error.message": error.message,
    "recovery.action": "back_up_then_rebuild_from_complete_sources",
  });
  throw error;
}

function schemaObjectNames(db: Database): string[] {
  return (
    db
      .query(
        `SELECT type || ':' || name AS object
         FROM sqlite_master
         WHERE name NOT LIKE 'sqlite\\_%' ESCAPE '\\'
         ORDER BY type, name`,
      )
      .all() as { object: string }[]
  ).map((row) => row.object);
}

function describeDifference(label: string, values: string[]): string | null {
  return values.length === 0 ? null : `${label}: ${summarize(values)}`;
}

function summarize(values: string[], limit = 8): string {
  const shown = values.slice(0, limit).map(sanitizeDiagnosticItem);
  const suffix = values.length > limit ? `, and ${values.length - limit} more` : "";
  return truncateDiagnostic(`${shown.join(", ")}${suffix}`, 384);
}

function sanitizeDiagnosticItem(value: string): string {
  return truncateDiagnostic(value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "�"), 96);
}

function truncateDiagnostic(value: string, limit: number): string {
  const characters = [...value];
  if (characters.length <= limit) {
    return value;
  }
  return `${characters.slice(0, Math.max(0, limit - 1)).join("")}…`;
}
