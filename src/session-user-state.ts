import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, sep } from "node:path";
import { releaseBilledRequests } from "./billed-requests.ts";
import { withImmediateTransaction } from "./db.ts";
import { requestSearchPurge } from "./search-purge.ts";
import { deleteSignalsWithoutSource } from "./signal-names.ts";
import {
  bumpEconomicsSeq,
  bumpSyncStateGeneration,
  SYNC_STATE_RECOMMENDATIONS_PENDING,
} from "./sync-state.ts";

export type SessionUserState = "archived" | "deleted";
export type SessionUserStateUpdate = SessionUserState | "visible";

interface SessionIdentity {
  id: number;
  tool: string;
  source_session_id: string;
  source_path: string | null;
}

interface ProviderLineageSessionIdentity extends SessionIdentity {
  is_subagent: number;
  parent_session_id: number | null;
  spawn_tool_use_id: string | null;
  raw_meta: string | null;
}

interface ClaudeSpawnRow {
  session_id: number;
  raw_meta: string | null;
  tool_use_id: string;
}

export interface DeletedSessionLineageContext {
  rootSourceSessionId?: string | null;
  spawnToolUseId?: string | null;
  ownedSpawnToolUseIds?: readonly string[];
  atifSubagentFiles?: readonly AtifSubagentFile[];
}

interface AtifIds {
  trajectoryId: string | null;
  sessionId: string | null;
  legacyIds?: readonly string[];
}

/** A file and the IDs that the trajectory naming it gives for its content. */
interface AtifSubagentFile extends AtifIds {
  path: string;
}

export interface AtifFile {
  path: string;
  size: number;
  hash: string;
  hasOwnId: boolean;
  rawMeta: unknown;
}

export interface SessionUserStateMutationOptions {
  confirmDelete?: (sessionIds: readonly number[]) => boolean;
  afterApply?: () => void;
}

const CLAUDE_SPAWN_TOMBSTONE_TOOL = "__decant_internal_claude_spawn__";
const ATIF_FILE_TOMBSTONE_TOOL = "__decant_internal_atif_file__";
const DELETED_SHA256_TAG = "sha256:";

export function hashDeletedFile(path: string): string | null {
  try {
    const content = readFileSync(path);
    if (content.byteLength === 0) {
      return null;
    }
    return createHash("sha256").update(content).digest("hex");
  } catch {
    return null;
  }
}

export function hashDeletedContent(content: string | Uint8Array): string | null {
  if (content.length === 0) {
    return null;
  }
  return createHash("sha256").update(content).digest("hex");
}

export function deletedSha256(hash: string | null | undefined): string | null {
  if (hash == null) {
    return null;
  }
  const index = hash.indexOf(DELETED_SHA256_TAG);
  if (index < 0) {
    return null;
  }
  const hex = hash.slice(index + DELETED_SHA256_TAG.length, index + DELETED_SHA256_TAG.length + 64);
  return /^[0-9a-f]{64}$/.test(hex) ? hex : null;
}

export function withDeletedSha256(
  baseHash: string | null | undefined,
  digest: string | null,
): string | null {
  if (digest == null) {
    return baseHash ?? null;
  }
  if (baseHash == null || baseHash === "") {
    return `${DELETED_SHA256_TAG}${digest}`;
  }
  if (deletedSha256(baseHash) === digest) {
    return baseHash;
  }
  return `${baseHash}|${DELETED_SHA256_TAG}${digest}`;
}

function stateLineageIds(states: string): string {
  return `WITH RECURSIVE state_lineage(id) AS (
    SELECT state_session.id
    FROM session_user_state lineage_user_state
    JOIN session state_session
      ON state_session.tool = lineage_user_state.tool
     AND state_session.source_session_id = lineage_user_state.source_session_id
    WHERE lineage_user_state.state IN (${states})
    UNION
    SELECT lineage_child.id
    FROM session lineage_child
    JOIN state_lineage ON lineage_child.parent_session_id = state_lineage.id
  )
  SELECT id FROM state_lineage`;
}

export function sessionUserStatePredicate(alias: string, includeArchived = false): string {
  const hiddenStates = includeArchived ? "'deleted'" : "'archived', 'deleted'";
  return `${alias}.id NOT IN (${stateLineageIds(hiddenStates)})`;
}

export function sessionUserStatePredicateForDatabase(
  db: Database,
  alias: string,
  includeArchived = false,
): string {
  const relevantState =
    db
      .query(
        includeArchived
          ? `SELECT 1 FROM session_user_state WHERE state = 'deleted' LIMIT 1`
          : "SELECT 1 FROM session_user_state LIMIT 1",
      )
      .get() != null;
  return relevantState ? sessionUserStatePredicate(alias, includeArchived) : "1";
}

export function sessionIsUserArchivedExpression(alias: string): string {
  return `(${alias}.id IN (${stateLineageIds("'archived'")}))`;
}

export function directSessionUserStateExpression(alias: string): string {
  return `(SELECT direct_user_state.state
    FROM session_user_state direct_user_state
    WHERE direct_user_state.tool = ${alias}.tool
      AND direct_user_state.source_session_id = ${alias}.source_session_id
    LIMIT 1
  )`;
}

function isDeletedSessionIdentity(db: Database, tool: string, sourceSessionId: string): boolean {
  return (
    db
      .query(
        `SELECT 1
         FROM session_user_state
         WHERE tool = ?1 AND source_session_id = ?2 AND state = 'deleted'
         LIMIT 1`,
      )
      .get(tool, sourceSessionId) != null
  );
}

/**
 * A log that lost its header is read under an identity made from its path. When
 * the session last read from that path was deleted, that identity is deleted too.
 */
export function extendTombstoneToPathIdentity(
  db: Database,
  file: { path: string; size?: number; mtime?: number | null },
  identity: { tool: string; source_session_id: string },
): void {
  const isDeletedSource =
    db
      .query(
        `SELECT 1 FROM ingest_source
          WHERE path = ?1 AND session_id IS NULL AND status = 'skipped_deleted'
            AND NOT EXISTS (SELECT 1 FROM session WHERE tool = ?2 AND source_session_id = ?3)`,
      )
      .get(file.path, identity.tool, identity.source_session_id) != null ||
    movedDeletedSourcePath(db, file, identity) != null;
  if (isDeletedSource) {
    upsertSessionStateIdentities(db, [identity], "deleted");
  }
}

function movedDeletedSourcePath(
  db: Database,
  file: { path: string; size?: number; mtime?: number | null },
  identity: { tool: string; source_session_id: string },
): string | null {
  if (identity.tool === "atif" || file.size == null || file.size <= 0) {
    return null;
  }
  const rows = db
    .query(
      `SELECT path, hash FROM ingest_source
        WHERE tool = ?1 AND session_id IS NULL AND status = 'skipped_deleted'
          AND size = ?2 AND path != ?3 AND hash IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM session WHERE tool = ?1 AND source_session_id = ?4)`,
    )
    .all(identity.tool, file.size, file.path, identity.source_session_id) as {
    path: string;
    hash: string | null;
  }[];
  const vanished = rows.filter((row) => deletedSha256(row.hash) != null && !existsSync(row.path));
  if (vanished.length === 0) {
    return null;
  }
  const digest = hashDeletedFile(file.path);
  if (digest == null) {
    return null;
  }
  const origin = vanished.find((row) => deletedSha256(row.hash) === digest);
  if (origin == null) {
    return null;
  }
  db.query("DELETE FROM ingest_source WHERE path = ?1").run(origin.path);
  return origin.path;
}

/**
 * Whether a file still holds a deleted session although it now gives another
 * ID, as a fork does once only its replayed parent header is left. Codex moves
 * its files between folders, and the ID that ends their names stays.
 */
export function isRenamedDeletedSession(
  db: Database,
  file: { path: string; stem: string },
  identity: { tool: string; source_session_id: string },
): boolean {
  const { tool, source_session_id } = identity;
  if (tool === "atif" || isDeletedSessionIdentity(db, tool, source_session_id)) {
    return false;
  }
  return (
    db
      .query(
        `SELECT 1 FROM ingest_source
          WHERE path = ?1 AND session_id IS NULL AND status = 'skipped_deleted'
         UNION ALL
         SELECT 1 FROM session_user_state
          WHERE ?2 = 'codex' AND tool = 'codex' AND state = 'deleted'
            AND substr(?3, -length(source_session_id) - 1) = '-' || source_session_id
         LIMIT 1`,
      )
      .get(file.path, tool, file.stem) != null
  );
}

/**
 * Whether an ATIF file holds a deleted session under an ID that was not
 * deleted itself. A new run can overwrite an ATIF file, so its path alone does
 * not tell.
 */
export function isDeletedAtifFile(db: Database, file: AtifFile): boolean {
  const ids = atifIds(file.rawMeta);
  const isDeletedRunOf = (path: string): boolean =>
    ids.sessionId != null &&
    isDeletedSessionIdentity(db, ATIF_FILE_TOMBSTONE_TOOL, atifRunKey(path, ids.sessionId));
  return (
    isDeletedRunOf(file.path) ||
    (!file.hasOwnId && isDeletedAtifPath(db, file.path)) ||
    deletedAtifPathsWithSameContent(db, file).some(
      (other) =>
        (other.contentMatched && !existsSync(other.path)) ||
        (file.hasOwnId && isDeletedRunOf(other.path)),
    ) ||
    (deletedAtifSubagents(db, file.path).some((deleted) => isSameTrajectory(deleted, ids)) &&
      !isNamedAsAtifSubagent(db, file.path, ids))
  );
}

function isDeletedAtifPath(db: Database, path: string): boolean {
  return (
    db
      .query(
        `SELECT 1 FROM ingest_source
          WHERE path = ?1 AND session_id IS NULL AND status = 'skipped_deleted'`,
      )
      .get(path) != null
  );
}

/** The other paths where a deleted file had this one's content. */
function deletedAtifPathsWithSameContent(
  db: Database,
  { path, size, hash }: AtifFile,
): { path: string; contentMatched: boolean }[] {
  const baseHash = hash.split("|")[0] ?? hash;
  const deleted = db
    .query(
      `SELECT path, hash FROM ingest_source
        WHERE session_id IS NULL AND tool = 'atif' AND status = 'skipped_deleted'
          AND size = ?1 AND path != ?2
          AND NOT EXISTS (SELECT 1 FROM ingest_source
                           WHERE path = ?2 AND session_id IS NOT NULL
                             AND size = ?1 AND (hash = ?3 OR hash = ?4))`,
    )
    .all(size, path, hash, baseHash) as { path: string; hash: string | null }[];
  if (deleted.length === 0) {
    return [];
  }
  const digest = size > 0 ? hashDeletedFile(path) : null;
  const matched: { path: string; contentMatched: boolean }[] = [];
  for (const old of deleted) {
    const oldDigest = deletedSha256(old.hash);
    if (oldDigest != null) {
      if (digest != null && oldDigest === digest) {
        matched.push({ path: old.path, contentMatched: true });
      }
    } else if (old.hash === baseHash) {
      matched.push({ path: old.path, contentMatched: false });
    }
  }
  return matched;
}

/** A reference that gives no IDs names whichever file is at its path. */
function isNamedAsAtifSubagent(db: Database, path: string, ids: AtifIds): boolean {
  const refs = db
    .query(
      `SELECT ref.value AS ref FROM session s, json_each(s.raw_meta, '$.subagentFileRefs') ref
        WHERE s.tool = 'atif' AND s.raw_meta IS NOT NULL
          AND json_extract(ref.value, '$.path') = ?1`,
    )
    .all(path) as { ref: string }[];
  return refs
    .map(({ ref }) => atifReferenceIds(JSON.parse(ref)))
    .some(
      (named) =>
        (named.trajectoryId == null &&
          named.sessionId == null &&
          (named.legacyIds?.length ?? 0) === 0) ||
        isSameTrajectory(named, ids),
    );
}

export function isEmbeddedAtifMeta(rawMeta: unknown): boolean {
  return stringValue(recordValue(rawMeta)?.parentSessionId) != null;
}

export function tombstoneAtifRun(db: Database, path: string, rawMeta: unknown): void {
  const { sessionId } = atifIds(rawMeta);
  if (sessionId != null && !isEmbeddedAtifMeta(rawMeta)) {
    tombstoneAtifKeys(db, [atifRunKey(path, sessionId)]);
  }
}

function atifIds(rawMeta: unknown): AtifIds {
  const meta = recordValue(rawMeta);
  return {
    trajectoryId: stringValue(meta?.trajectory_id),
    sessionId: stringValue(meta?.session_id),
  };
}

function atifReferenceIds(ref: unknown): AtifIds {
  const record = recordValue(ref);
  const trajectoryId = stringValue(record?.trajectoryId);
  const sessionId = stringValue(record?.sessionId);
  if (trajectoryId != null || sessionId != null) {
    return { trajectoryId, sessionId };
  }
  const rawLegacy = record?.ids;
  const legacyIds = Array.isArray(rawLegacy)
    ? rawLegacy.map(stringValue).filter((value): value is string => value != null)
    : [];
  return legacyIds.length > 0
    ? { trajectoryId: null, sessionId: null, legacyIds }
    : { trajectoryId: null, sessionId: null };
}

/** Several trajectories can share a `session_id`, so it decides only when one side lacks a `trajectory_id`. */
function isSameTrajectory(named: AtifIds, file: AtifIds): boolean {
  if (named.legacyIds != null && named.legacyIds.length > 0) {
    return named.legacyIds.some((id) => id === file.trajectoryId || id === file.sessionId);
  }
  return named.trajectoryId != null && file.trajectoryId != null
    ? named.trajectoryId === file.trajectoryId
    : named.sessionId != null && named.sessionId === file.sessionId;
}

/** An embedded trajectory's path is its file's path, `#`, and a key. */
export function atifDocumentPath(sourcePath: string): string {
  const base = basename(sourcePath);
  if (base.toLowerCase().endsWith(".json") && !base.includes("#")) {
    return sourcePath;
  }
  const index = sourcePath.toLowerCase().lastIndexOf(".json#");
  return index >= 0 ? sourcePath.slice(0, index + 5) : sourcePath;
}

/** Returns false, and changes nothing, when a session in the archive has the ID. */
export function tombstoneUnusedIdentity(
  db: Database,
  identity: { tool: string; source_session_id: string },
): boolean {
  const inUse =
    db
      .query("SELECT 1 FROM session WHERE tool = ?1 AND source_session_id = ?2")
      .get(identity.tool, identity.source_session_id) != null;
  if (!inUse) {
    upsertSessionStateIdentities(db, [identity], "deleted");
  }
  return !inUse;
}

/**
 * The subagent files a trajectory names in its own folder. A file can name any
 * path, and deleting its session must not reach sessions stored elsewhere.
 */
export function atifSubagentFiles(rawMeta: unknown, sourcePath: string): AtifSubagentFile[] {
  const refs = recordValue(rawMeta)?.subagentFileRefs;
  const docPath = isEmbeddedAtifMeta(rawMeta) ? atifDocumentPath(sourcePath) : sourcePath;
  const folder = `${dirname(docPath)}${sep}`;
  return (Array.isArray(refs) ? refs : []).flatMap((ref) => {
    const path = stringValue(recordValue(ref)?.path);
    return path?.startsWith(folder) && !path.split(sep).includes("..")
      ? [{ path, ...atifReferenceIds(ref) }]
      : [];
  });
}

/**
 * Clears what a deleted session can leave when no tombstone records it, as
 * after the documented recovery without the source files.
 */
export function clearTextOfForgottenSessions(db: Database): void {
  db.exec("DELETE FROM ingest_issue WHERE source_path NOT IN (SELECT path FROM ingest_source)");
  requestSearchPurge(db);
}

export function inheritDeletedSessionTombstone(
  db: Database,
  tool: string,
  sourceSessionId: string,
  parentSourceSessionId: string | null,
  context: DeletedSessionLineageContext = {},
): boolean {
  const alreadyDeleted = isDeletedSessionIdentity(db, tool, sourceSessionId);
  const inheritsDeletion =
    parentSourceSessionId != null &&
    parentSourceSessionId !== sourceSessionId &&
    isDeletedSessionIdentity(db, tool, parentSourceSessionId);
  const claudeRootSourceSessionId =
    tool === "claude_code" ? (context.rootSourceSessionId ?? null) : null;
  const inheritsClaudeSpawnDeletion =
    claudeRootSourceSessionId != null &&
    context.spawnToolUseId != null &&
    isDeletedSessionIdentity(
      db,
      CLAUDE_SPAWN_TOMBSTONE_TOOL,
      claudeSpawnTombstoneKey(claudeRootSourceSessionId, context.spawnToolUseId),
    );
  if (!alreadyDeleted && !inheritsDeletion && !inheritsClaudeSpawnDeletion) {
    return false;
  }

  upsertSessionStateIdentities(db, [{ tool, source_session_id: sourceSessionId }], "deleted");
  bumpEconomicsSeq(db);
  const ownedClaudeSpawnTombstones = claudeSpawnTombstoneIdentities(
    claudeRootSourceSessionId,
    context.ownedSpawnToolUseIds ?? [],
  );
  if (ownedClaudeSpawnTombstones.length > 0) {
    upsertSessionStateIdentities(db, ownedClaudeSpawnTombstones, "deleted");
  }
  const existingLineage = providerLineageDescendants(db, tool, sourceSessionId, {
    claudeRootSourceSessionId,
    claudeSpawnToolUseIds: context.ownedSpawnToolUseIds ?? [],
    atifSubagentFiles: context.atifSubagentFiles ?? [],
  });
  if (existingLineage.length > 0) {
    upsertSessionStateIdentities(db, existingLineage, "deleted");
    const descendantSpawnTombstones = claudeSpawnTombstonesForSessions(db, existingLineage);
    if (descendantSpawnTombstones.length > 0) {
      upsertSessionStateIdentities(db, descendantSpawnTombstones, "deleted");
    }
    deleteSessionIdentities(db, existingLineage);
  }
  tombstoneAtifSubagentFiles(db, context.atifSubagentFiles ?? []);
  return true;
}

const SUBTREE_CTE = `WITH RECURSIVE subtree(id) AS (
   SELECT id FROM session WHERE id = ?1
   UNION
   SELECT child.id
   FROM session child
   JOIN subtree parent ON child.parent_session_id = parent.id
 )`;

export function setSessionUserState(
  db: Database,
  sessionId: number,
  state: SessionUserStateUpdate,
  options: SessionUserStateMutationOptions = {},
): boolean {
  return withImmediateTransaction(db, () => {
    const identities = db
      .query(
        `${SUBTREE_CTE}
         SELECT s.id, s.tool, s.source_session_id, s.source_path
         FROM session s
         JOIN subtree ON subtree.id = s.id
         ORDER BY s.id`,
      )
      .all(sessionId) as SessionIdentity[];
    if (identities.length === 0) {
      return false;
    }

    if (state === "visible") {
      const selected = identities.find((identity) => identity.id === sessionId);
      if (selected == null) {
        return false;
      }
      db.query(
        `DELETE FROM session_user_state
         WHERE tool = ?1 AND source_session_id = ?2`,
      ).run(selected.tool, selected.source_session_id);
      bumpEconomicsSeq(db);
      options.afterApply?.();
      return true;
    }

    const selected = identities.find((identity) => identity.id === sessionId);
    if (selected == null) {
      return false;
    }
    const targets = state === "deleted" ? identities : [selected];
    if (
      state === "deleted" &&
      options.confirmDelete != null &&
      !options.confirmDelete(identities.map((identity) => identity.id))
    ) {
      return false;
    }
    upsertSessionStateIdentities(db, targets, state);
    bumpEconomicsSeq(db);

    if (state === "deleted") {
      const spawnTombstones = claudeSpawnTombstonesForSessions(db, identities);
      if (spawnTombstones.length > 0) {
        upsertSessionStateIdentities(db, spawnTombstones, "deleted");
      }
      deleteSessionIdentities(db, identities);
    }
    options.afterApply?.();
    return true;
  });
}

function upsertSessionStateIdentities(
  db: Database,
  identities: readonly Pick<SessionIdentity, "tool" | "source_session_id">[],
  state: SessionUserState,
): void {
  const upsert = db.prepare(
    `INSERT INTO session_user_state(tool, source_session_id, state, updated_at)
     VALUES (?1, ?2, ?3, datetime('now'))
     ON CONFLICT(tool, source_session_id) DO UPDATE SET
       state = excluded.state,
       updated_at = excluded.updated_at`,
  );
  try {
    for (const identity of identities) {
      upsert.run(identity.tool, identity.source_session_id, state);
    }
  } finally {
    upsert.finalize();
  }
}

function deleteSessionIdentities(db: Database, identities: readonly SessionIdentity[]): void {
  const sessionIds = identities.map((identity) => identity.id);
  const ids = JSON.stringify(sessionIds);
  const ownedPaths = db
    .query("SELECT path FROM ingest_source WHERE session_id IN (SELECT value FROM json_each(?1))")
    .all(ids) as { path: string }[];
  const recordedPaths = identities.flatMap(({ source_path }) => source_path ?? []);
  const { subagentFiles: atifFiles, embeddedPaths } = tombstoneAtifRuns(db, ids);
  db.query(
    `UPDATE session
     SET parent_session_id = NULL
     WHERE parent_session_id IN (SELECT value FROM json_each(?1))`,
  ).run(ids);
  releaseBilledRequests(db, sessionIds);
  db.query("DELETE FROM session WHERE id IN (SELECT value FROM json_each(?1))").run(ids);
  tombstoneAtifSubagentFiles(db, atifFiles);
  clearUnownedSources(db, [...ownedPaths.map(({ path }) => path), ...recordedPaths], embeddedPaths);
  deleteEmptyProjects(db);
  deleteSignalsWithoutSource(db);
  bumpSyncStateGeneration(db, SYNC_STATE_RECOMMENDATIONS_PENDING);
  requestSearchPurge(db);
}

/** Returns the files the sessions name as their subagents', plus embedded ATIF source paths. */
function tombstoneAtifRuns(
  db: Database,
  sessionIds: string,
): { subagentFiles: AtifSubagentFile[]; embeddedPaths: Set<string> } {
  const rows = db
    .query(
      `SELECT source_path, raw_meta FROM session
        WHERE tool = 'atif' AND raw_meta IS NOT NULL
          AND id IN (SELECT value FROM json_each(?1))`,
    )
    .all(sessionIds) as { source_path: string | null; raw_meta: string }[];
  const embeddedPaths = new Set<string>();
  const subagentFiles = rows.flatMap(({ source_path, raw_meta }) => {
    if (source_path == null) {
      return [];
    }
    const meta = JSON.parse(raw_meta) as unknown;
    if (isEmbeddedAtifMeta(meta)) {
      embeddedPaths.add(source_path);
    }
    tombstoneAtifRun(db, source_path, meta);
    return atifSubagentFiles(meta, source_path);
  });
  return { subagentFiles, embeddedPaths };
}

function tombstoneAtifSubagentFiles(db: Database, files: readonly AtifSubagentFile[]): void {
  tombstoneAtifKeys(
    db,
    files.flatMap((file) => {
      if (file.trajectoryId != null || file.sessionId != null) {
        return [atifSubagentKey(file)];
      }
      return (file.legacyIds ?? []).map((id) => JSON.stringify(["subagent", file.path, id]));
    }),
  );
}

function tombstoneAtifKeys(db: Database, keys: readonly string[]): void {
  upsertSessionStateIdentities(
    db,
    keys.map((key) => ({ tool: ATIF_FILE_TOMBSTONE_TOOL, source_session_id: key })),
    "deleted",
  );
}

function atifSubagentKey({ path, trajectoryId, sessionId }: AtifSubagentFile): string {
  return JSON.stringify(["subagent", path, trajectoryId, sessionId]);
}

function deletedAtifSubagents(db: Database, path: string): AtifIds[] {
  const prefix = `${JSON.stringify(["subagent", path]).slice(0, -1)},`;
  const keys = db
    .query(
      `SELECT source_session_id AS key FROM session_user_state
        WHERE tool = ?1 AND state = 'deleted'
          AND source_session_id >= ?2 AND source_session_id < ?2 || char(0x10ffff)`,
    )
    .all(ATIF_FILE_TOMBSTONE_TOOL, prefix) as { key: string }[];
  return keys.map(({ key }) => {
    const parsed = JSON.parse(key) as (string | null)[];
    if (parsed.length === 3) {
      const legacy = stringValue(parsed[2]);
      return {
        trajectoryId: null,
        sessionId: null,
        ...(legacy != null ? { legacyIds: [legacy] } : {}),
      };
    }
    return { trajectoryId: parsed[2] ?? null, sessionId: parsed[3] ?? null };
  });
}

function atifRunKey(path: string, runId: string): string {
  return JSON.stringify(["run", path, runId]);
}

function clearUnownedSources(
  db: Database,
  paths: readonly string[],
  embeddedPaths: ReadonlySet<string>,
): void {
  const unowned = "SELECT path FROM ingest_source WHERE session_id IS NULL";
  db.query(`DELETE FROM ingest_checkpoint WHERE path IN (${unowned})`).run();
  db.query(`DELETE FROM ingest_issue WHERE source_path IN (${unowned})`).run();
  const deletedPaths = "SELECT value FROM json_each(?1)";
  db.query(
    `DELETE FROM ingest_issue
     WHERE source_path IN (${deletedPaths})
       AND source_path NOT IN (SELECT path FROM ingest_source)`,
  ).run(JSON.stringify(paths));
  const targetRows = db
    .query(
      `SELECT path, tool, size, mtime, hash FROM ingest_source
        WHERE session_id IS NULL AND path IN (${deletedPaths})`,
    )
    .all(JSON.stringify(paths)) as {
    path: string;
    tool: string;
    size: number;
    mtime: number | null;
    hash: string | null;
  }[];
  const update = db.prepare(
    `UPDATE ingest_source
     SET status = 'skipped_deleted',
         error = NULL,
         hash = ?2,
         last_ingested_at = datetime('now')
     WHERE path = ?1`,
  );
  try {
    for (const row of targetRows) {
      let nextHash = row.hash;
      if (
        deletedSha256(row.hash) == null &&
        row.size > 0 &&
        row.tool !== "opencode" &&
        row.tool !== "hermes" &&
        row.tool !== "cursor" &&
        !embeddedPaths.has(row.path)
      ) {
        const digest = hashUnchangedDeletedFile(row);
        nextHash = withDeletedSha256(row.hash, digest);
      }
      update.run(row.path, nextHash);
    }
  } finally {
    update.finalize();
  }
}

function hashUnchangedDeletedFile(row: {
  path: string;
  tool: string;
  size: number;
  mtime: number | null;
  hash: string | null;
}): string | null {
  try {
    const st = statSync(row.path);
    if (st.size !== row.size) {
      return null;
    }
    if (row.mtime != null && Math.floor(st.mtimeMs / 1000) !== row.mtime) {
      return null;
    }
    if (
      row.tool === "atif" &&
      row.hash?.startsWith("mtime-ms:") === true &&
      row.hash !== `mtime-ms:${st.mtimeMs}`
    ) {
      return null;
    }
    return hashDeletedFile(row.path);
  } catch {
    return null;
  }
}

function deleteEmptyProjects(db: Database): void {
  const remove = db.query(
    `DELETE FROM project
     WHERE NOT EXISTS (SELECT 1 FROM session WHERE session.project_id = project.id)
       AND NOT EXISTS (
         SELECT 1 FROM project worktree
         WHERE worktree.root_path = project.path AND worktree.id != project.id
       )`,
  );
  while (remove.run().changes > 0) {}
}

function providerLineageDescendants(
  db: Database,
  tool: string,
  sourceSessionId: string,
  boundary: {
    claudeRootSourceSessionId: string | null;
    claudeSpawnToolUseIds: readonly string[];
    atifSubagentFiles: readonly AtifSubagentFile[];
  },
): SessionIdentity[] {
  const rows = db
    .query(
      `SELECT id, tool, source_session_id, source_path, is_subagent,
              parent_session_id, spawn_tool_use_id, raw_meta
       FROM session
       WHERE tool = ?1`,
    )
    .all(tool) as ProviderLineageSessionIdentity[];
  const byProviderParent = new Map<string, ProviderLineageSessionIdentity[]>();
  const bySessionParent = new Map<number, ProviderLineageSessionIdentity[]>();
  const byClaudeSpawnTombstone = new Map<string, ProviderLineageSessionIdentity[]>();
  const byAtifSourcePath = new Map<string, ProviderLineageSessionIdentity[]>();
  const parsedMetaByRowId = new Map<number, unknown>();
  const allAtifRefsByRowId = new Map<number, { path: string; ids: AtifIds }[]>();
  for (const row of rows) {
    const providerParent = providerParentSourceSessionId(row);
    if (providerParent != null) {
      appendMapValue(byProviderParent, providerParent, row);
    }
    if (row.parent_session_id != null) {
      appendMapValue(bySessionParent, row.parent_session_id, row);
    }
    if (row.tool === "claude_code" && providerParent != null && row.spawn_tool_use_id != null) {
      appendMapValue(
        byClaudeSpawnTombstone,
        claudeSpawnTombstoneKey(providerParent, row.spawn_tool_use_id),
        row,
      );
    }
    if (row.tool === "atif" && row.raw_meta != null) {
      const meta = JSON.parse(row.raw_meta) as unknown;
      parsedMetaByRowId.set(row.id, meta);
      if (row.parent_session_id == null && row.source_path != null) {
        appendMapValue(byAtifSourcePath, row.source_path, row);
      }
      const rawRefs = recordValue(meta)?.subagentFileRefs;
      if (Array.isArray(rawRefs) && rawRefs.length > 0) {
        const parsedRefs: { path: string; ids: AtifIds }[] = [];
        for (const rawRef of rawRefs) {
          const refPath = stringValue(recordValue(rawRef)?.path);
          if (refPath != null) {
            parsedRefs.push({ path: refPath, ids: atifReferenceIds(rawRef) });
          }
        }
        if (parsedRefs.length > 0) {
          allAtifRefsByRowId.set(row.id, parsedRefs);
        }
      }
    }
  }
  const ownedClaudeSpawnIds =
    tool === "claude_code" ? claudeSpawnToolUseIdsBySession(db) : new Map<number, string[]>();

  const found: ProviderLineageSessionIdentity[] = [];
  const seenIds = new Set<number>();
  const seenClaudeSpawnTombstones = new Set<string>();
  const pendingSources = [sourceSessionId];
  const pendingIds: number[] = [];
  const pendingClaudeSpawnTombstones = claudeSpawnTombstoneKeys(
    boundary.claudeRootSourceSessionId,
    boundary.claudeSpawnToolUseIds,
  );
  const collectedAtifRefs: AtifSubagentFile[] = [...boundary.atifSubagentFiles];
  const add = (row: ProviderLineageSessionIdentity): void => {
    if (seenIds.has(row.id)) {
      return;
    }
    seenIds.add(row.id);
    found.push(row);
    pendingSources.push(row.source_session_id);
    pendingIds.push(row.id);
    const rootSourceSessionId =
      row.tool === "claude_code" ? providerParentSourceSessionId(row) : null;
    pendingClaudeSpawnTombstones.push(
      ...claudeSpawnTombstoneKeys(rootSourceSessionId, ownedClaudeSpawnIds.get(row.id) ?? []),
    );
    if (row.tool === "atif" && row.source_path != null && row.raw_meta != null) {
      collectedAtifRefs.push(...atifSubagentFiles(parsedMetaByRowId.get(row.id), row.source_path));
    }
  };
  const idsOf = (row: ProviderLineageSessionIdentity): AtifIds =>
    atifIds(parsedMetaByRowId.get(row.id) ?? null);
  const isNamedBySurvivingAtifParent = (child: ProviderLineageSessionIdentity): boolean => {
    if (child.source_path == null) {
      return false;
    }
    const childIds = idsOf(child);
    for (const [ownerId, refs] of allAtifRefsByRowId) {
      if (seenIds.has(ownerId) || ownerId === child.id) {
        continue;
      }
      for (const ref of refs) {
        if (ref.path !== child.source_path) {
          continue;
        }
        if (
          (ref.ids.trajectoryId == null &&
            ref.ids.sessionId == null &&
            (ref.ids.legacyIds?.length ?? 0) === 0) ||
          isSameTrajectory(ref.ids, childIds)
        ) {
          return true;
        }
      }
    }
    return false;
  };
  for (const row of rows) {
    if (row.source_session_id === sourceSessionId) {
      add(row);
    }
  }
  let changed = true;
  while (changed) {
    changed = false;
    while (
      pendingSources.length > 0 ||
      pendingIds.length > 0 ||
      pendingClaudeSpawnTombstones.length > 0
    ) {
      const parentSource = pendingSources.shift();
      if (parentSource != null) {
        for (const child of byProviderParent.get(parentSource) ?? []) {
          add(child);
        }
      }
      const parentId = pendingIds.shift();
      if (parentId != null) {
        for (const child of bySessionParent.get(parentId) ?? []) {
          add(child);
        }
      }
      const spawnTombstone = pendingClaudeSpawnTombstones.shift();
      if (spawnTombstone != null && !seenClaudeSpawnTombstones.has(spawnTombstone)) {
        seenClaudeSpawnTombstones.add(spawnTombstone);
        for (const child of byClaudeSpawnTombstone.get(spawnTombstone) ?? []) {
          add(child);
        }
      }
    }
    if (tool === "atif" && collectedAtifRefs.length > 0) {
      for (const named of [...collectedAtifRefs]) {
        for (const child of byAtifSourcePath.get(named.path) ?? []) {
          if (
            !seenIds.has(child.id) &&
            isSameTrajectory(named, idsOf(child)) &&
            !isNamedBySurvivingAtifParent(child)
          ) {
            add(child);
            changed = true;
          }
        }
      }
    }
  }
  return found.sort((left, right) => left.id - right.id);
}

function providerParentSourceSessionId(row: ProviderLineageSessionIdentity): string | null {
  if (row.is_subagent === 0 || row.raw_meta == null) {
    return null;
  }
  let meta: unknown;
  try {
    meta = JSON.parse(row.raw_meta) as unknown;
  } catch {
    return null;
  }
  if (!isRecord(meta)) {
    return null;
  }
  switch (row.tool) {
    case "claude_code":
      return claudeRootSourceSessionId(meta);
    case "codex": {
      const subagent = recordValue(recordValue(meta.source)?.subagent);
      return (
        stringValue(meta.parent_thread_id) ??
        stringValue(recordValue(subagent?.thread_spawn)?.parent_thread_id) ??
        stringValue(meta.parentSessionId)
      );
    }
    case "cursor": {
      const subagent = recordValue(recordValue(meta.store)?.subagentInfo);
      return stringValue(subagent?.rootParentAgentId) ?? stringValue(subagent?.parentAgentId);
    }
    default:
      return stringValue(meta.parentSessionId);
  }
}

function claudeSpawnTombstonesForSessions(
  db: Database,
  identities: readonly SessionIdentity[],
): Pick<SessionIdentity, "tool" | "source_session_id">[] {
  const claudeSessionIds = identities
    .filter((identity) => identity.tool === "claude_code")
    .map((identity) => identity.id);
  if (claudeSessionIds.length === 0) {
    return [];
  }
  const rows = db
    .query(
      `SELECT s.id AS session_id, s.raw_meta, b.tool_use_id
       FROM session s
       JOIN block b ON b.session_id = s.id
       WHERE s.id IN (SELECT value FROM json_each(?1))
         AND s.tool = 'claude_code'
         AND b.type = 'tool_use'
         AND b.tool_name IN ('Task', 'Agent')
         AND b.tool_use_id IS NOT NULL`,
    )
    .all(JSON.stringify(claudeSessionIds)) as ClaudeSpawnRow[];
  const tombstones = new Map<string, Pick<SessionIdentity, "tool" | "source_session_id">>();
  for (const row of rows) {
    const rootSourceSessionId = claudeRootSourceSessionIdFromRawMeta(row.raw_meta);
    if (rootSourceSessionId == null) {
      continue;
    }
    const identity = claudeSpawnTombstoneIdentity(rootSourceSessionId, row.tool_use_id);
    tombstones.set(identity.source_session_id, identity);
  }
  return [...tombstones.values()];
}

function claudeSpawnToolUseIdsBySession(db: Database): Map<number, string[]> {
  const rows = db
    .query(
      `SELECT s.id AS session_id, s.raw_meta, b.tool_use_id
       FROM session s
       JOIN block b ON b.session_id = s.id
       WHERE s.tool = 'claude_code'
         AND b.type = 'tool_use'
         AND b.tool_name IN ('Task', 'Agent')
         AND b.tool_use_id IS NOT NULL`,
    )
    .all() as ClaudeSpawnRow[];
  const bySession = new Map<number, string[]>();
  for (const row of rows) {
    appendMapValue(bySession, row.session_id, row.tool_use_id);
  }
  return bySession;
}

function claudeSpawnTombstoneIdentities(
  rootSourceSessionId: string | null,
  spawnToolUseIds: readonly string[],
): Pick<SessionIdentity, "tool" | "source_session_id">[] {
  return claudeSpawnTombstoneKeys(rootSourceSessionId, spawnToolUseIds).map((sourceSessionId) => ({
    tool: CLAUDE_SPAWN_TOMBSTONE_TOOL,
    source_session_id: sourceSessionId,
  }));
}

function claudeSpawnTombstoneKeys(
  rootSourceSessionId: string | null,
  spawnToolUseIds: readonly string[],
): string[] {
  if (rootSourceSessionId == null) {
    return [];
  }
  return [
    ...new Set(
      spawnToolUseIds
        .filter((spawnToolUseId) => spawnToolUseId !== "")
        .map((spawnToolUseId) => claudeSpawnTombstoneKey(rootSourceSessionId, spawnToolUseId)),
    ),
  ];
}

function claudeSpawnTombstoneIdentity(
  rootSourceSessionId: string,
  spawnToolUseId: string,
): Pick<SessionIdentity, "tool" | "source_session_id"> {
  return {
    tool: CLAUDE_SPAWN_TOMBSTONE_TOOL,
    source_session_id: claudeSpawnTombstoneKey(rootSourceSessionId, spawnToolUseId),
  };
}

function claudeSpawnTombstoneKey(rootSourceSessionId: string, spawnToolUseId: string): string {
  return JSON.stringify([rootSourceSessionId, spawnToolUseId]);
}

function claudeRootSourceSessionIdFromRawMeta(rawMeta: string | null): string | null {
  if (rawMeta == null) {
    return null;
  }
  let meta: unknown;
  try {
    meta = JSON.parse(rawMeta) as unknown;
  } catch {
    return null;
  }
  return isRecord(meta) ? claudeRootSourceSessionId(meta) : null;
}

function claudeRootSourceSessionId(meta: Record<string, unknown>): string | null {
  return stringValue(meta.sessionId);
}

function appendMapValue<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const values = map.get(key);
  if (values == null) {
    map.set(key, [value]);
  } else {
    values.push(value);
  }
}

function recordValue(value: unknown): Record<string, unknown> | null {
  return isRecord(value) ? value : null;
}

function stringValue(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === "object" && !Array.isArray(value);
}
