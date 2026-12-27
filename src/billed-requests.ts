import type { Database } from "bun:sqlite";
import { materializeContextWindow } from "./context-window.ts";
import { asInteger, asString, get, isObject } from "./json.ts";
import { decodeStoredMessageRaw, MESSAGE_METADATA_SQL } from "./message-storage.ts";
import { emptyUsage, type Json, type TokenUsage } from "./model.ts";
import { materializeModelUsage, sessionCostParts, totalCost } from "./model-usage.ts";
import { inferredReasoningTokens, type StoredReply } from "./sources/claude.ts";
import { queryRow, queryRows, runStatement } from "./sqlite-statements.ts";
import { materializeSessionEconomics } from "./token-economics.ts";

interface RequestClaim {
  sourceSessionId: string;
  startedAt: string | null;
  /** The session Claude Code names in `forkedFrom` on a record `/branch` copied. */
  copiedFrom: string | null;
  /** The record is older than its session's first record. `--fork-session`
   * writes new records first and the copied history after them. */
  predatesSession: boolean;
}

function isCopy(claim: RequestClaim): boolean {
  return claim.copiedFrom != null || claim.predatesSession;
}

interface BilledRow {
  id: number;
  request_id: unknown;
}

interface OwnerRow {
  session_id: number;
  message_id: number;
}

interface UnbilledCopy {
  messageId: number;
  requestId: string;
  input: number | null;
  output: number | null;
  cacheRead: number | null;
  cacheCreation: number | null;
}

interface Removal {
  usage: TokenUsage;
  copies: UnbilledCopy[];
}

interface CopyRow {
  request_id: string;
  seq: number;
  session_id: number;
  message_id: number;
  input_tokens: number | null;
  output_tokens: number | null;
  cache_read_tokens: number | null;
  cache_creation_tokens: number | null;
  cache_creation_1h_tokens: number;
  totals_reduced: number;
}

interface HeldRow {
  messageId: number;
  seq: number;
}

/** A transcript can repeat one `message.id` under several request IDs, and each
 * of those rows carries its own usage. */
interface Holder {
  sessionId: number;
  first: HeldRow;
  copies: CopyRow[];
  claim: RequestClaim;
}

interface Changes {
  removed: Map<number, Removal>;
  restored: Map<number, TokenUsage>;
  billedRows: Map<number, Map<string, number[]>>;
}

interface FreshRows {
  sessionId: number;
  messageIds: readonly number[];
}

function noChanges(): Changes {
  return { removed: new Map(), restored: new Map(), billedRows: new Map() };
}

function changedPeers(changes: Changes, own: ReadonlySet<number>): number[] {
  return [...new Set([...changes.removed.keys(), ...changes.restored.keys()])].filter(
    (id) => !own.has(id),
  );
}

const CLAIM_REQUEST = `INSERT INTO billed_request(request_id, session_id, message_id)
  VALUES (?1, ?2, ?3)
  ON CONFLICT(request_id) DO UPDATE SET session_id = ?2, message_id = ?3`;

const REQUEST_ID = `json_extract(${MESSAGE_METADATA_SQL}, '$.message.id')`;

const BILLED = `(m.input_tokens IS NOT NULL OR m.output_tokens IS NOT NULL
  OR m.cache_read_tokens IS NOT NULL OR m.cache_creation_tokens IS NOT NULL)`;

const NO_SESSIONS: ReadonlySet<number> = new Set();

export interface ReconcileBilledRequestsOptions {
  refreshReconciledSession: boolean;
  unsettled?: Iterable<string>;
}

export function reconcileBilledRequests(
  db: Database,
  sessionId: number,
  { refreshReconciledSession, unsettled = [] }: ReconcileBilledRequestsOptions,
): number[] {
  const session = queryRow<{ tool: string }>(db, "SELECT tool FROM session WHERE id = ?1", [
    sessionId,
  ]);
  if (session?.tool !== "claude_code") {
    return [];
  }
  const billed = billedRowsByRequest(db, sessionId);
  const pending = new Set(unsettled);
  if (billed.size === 0 && pending.size === 0) {
    return [];
  }

  const changes = noChanges();
  const findOwner = db.prepare<OwnerRow, [string]>(
    "SELECT session_id, message_id FROM billed_request WHERE request_id = ?1",
  );
  const claim = db.prepare(CLAIM_REQUEST);
  try {
    for (const [requestId, messageIds] of billed) {
      const first = messageIds[0];
      if (first == null) {
        continue;
      }
      const wasPending = pending.delete(requestId);
      const owner = findOwner.get(requestId);
      if (!wasPending && (owner == null || owner.session_id === sessionId)) {
        if (owner?.message_id !== first) {
          claim.run(requestId, sessionId, first);
        }
        continue;
      }
      settle(db, requestId, { sessionId, messageIds }, NO_SESSIONS, changes);
    }
  } finally {
    claim.finalize();
    findOwner.finalize();
  }
  for (const requestId of pending) {
    settle(db, requestId, null, NO_SESSIONS, changes);
  }
  applyChanges(db, changes, (affected) => affected !== sessionId || refreshReconciledSession);
  if (refreshReconciledSession && splitOneHourWrites(db, sessionId)) {
    refreshDerivedUsage(db, sessionId);
  }
  return changedPeers(changes, new Set([sessionId]));
}

function billedRowsByRequest(db: Database, sessionId: number): Map<string, number[]> {
  const byRequest = new Map<string, number[]>();
  for (const { id, request_id } of queryRows<BilledRow>(
    db,
    `SELECT m.id, ${REQUEST_ID} AS request_id
       FROM message m
      WHERE m.session_id = ?1 AND ${BILLED}
      ORDER BY m.seq`,
    [sessionId],
  )) {
    if (typeof request_id !== "string" || request_id === "") {
      continue;
    }
    const ids = byRequest.get(request_id);
    if (ids == null) {
      byRequest.set(request_id, [id]);
    } else {
      ids.push(id);
    }
  }
  return byRequest;
}

export interface IncrementalBilledEntry {
  messageId: number;
  requestId: string;
}

export interface IncrementalBilledResult {
  ownSessionModified: boolean;
  affectedSessionIds: number[];
}

export function reconcileBilledRequestsIncremental(
  db: Database,
  sessionId: number,
  entries: readonly IncrementalBilledEntry[],
  replacedOldMessageIds: ReadonlySet<number>,
): IncrementalBilledResult {
  if (entries.length === 0 && replacedOldMessageIds.size === 0) {
    return { ownSessionModified: false, affectedSessionIds: [] };
  }
  const changes = noChanges();
  const rowsByRequest = new Map<string, number[]>();
  for (const { requestId, messageId } of entries) {
    if (requestId === "") {
      continue;
    }
    const ids = rowsByRequest.get(requestId);
    if (ids == null) {
      rowsByRequest.set(requestId, [messageId]);
    } else {
      ids.push(messageId);
    }
  }
  const findOwner = db.prepare<OwnerRow, [string]>(
    "SELECT session_id, message_id FROM billed_request WHERE request_id = ?1",
  );
  const claim = db.prepare(CLAIM_REQUEST);
  const delUnbilled = db.prepare(
    "DELETE FROM unbilled_request WHERE session_id = ?1 AND message_id = ?2",
  );
  try {
    for (const oldId of replacedOldMessageIds) {
      delUnbilled.run(sessionId, oldId);
    }
    for (const [requestId, messageIds] of rowsByRequest) {
      const first = messageIds[0];
      if (first == null) {
        continue;
      }
      const owner = findOwner.get(requestId);
      if (owner == null) {
        claim.run(requestId, sessionId, first);
      } else if (owner.session_id !== sessionId) {
        settle(db, requestId, { sessionId, messageIds }, NO_SESSIONS, changes);
      } else if (replacedOldMessageIds.has(owner.message_id)) {
        const next = nextBilledRow(db, sessionId, requestId, owner.message_id, first);
        claim.run(requestId, sessionId, next);
        if (hasCopies(db, requestId)) {
          settle(db, requestId, null, NO_SESSIONS, changes);
        }
      }
    }
  } finally {
    delUnbilled.finalize();
    claim.finalize();
    findOwner.finalize();
  }
  applyChanges(db, changes, (affected) => affected !== sessionId);
  return {
    ownSessionModified: changes.removed.has(sessionId) || changes.restored.has(sessionId),
    affectedSessionIds: changedPeers(changes, new Set([sessionId])),
  };
}

function nextBilledRow(
  db: Database,
  sessionId: number,
  requestId: string,
  replacedId: number,
  appendedId: number,
): number {
  const next = queryRow<{ id: number }>(
    db,
    `SELECT m.id FROM message m
      WHERE m.session_id = ?1
        AND m.seq > (SELECT seq FROM message WHERE id = ?3)
        AND m.seq < (SELECT seq FROM message WHERE id = ?4)
        AND ${BILLED} AND ${REQUEST_ID} = ?2
      ORDER BY m.seq LIMIT 1`,
    [sessionId, requestId, replacedId, appendedId],
  );
  return next?.id ?? appendedId;
}

function hasCopies(db: Database, requestId: string): boolean {
  return (
    queryRow(db, "SELECT 1 FROM unbilled_request WHERE request_id = ?1 LIMIT 1", [requestId]) !=
    null
  );
}

export function releaseBilledRequests(db: Database, sessionIds: readonly number[]): number[] {
  const gone = new Set(sessionIds);
  const requests = new Set<string>();
  for (const id of gone) {
    for (const requestId of unsettledRequests(db, id)) {
      requests.add(requestId);
    }
  }
  const changes = noChanges();
  for (const requestId of requests) {
    settle(db, requestId, null, gone, changes);
  }
  applyChanges(db, changes, () => true);
  return changedPeers(changes, gone);
}

export function unsettledRequests(db: Database, sessionId: number): string[] {
  return queryRows<{ request_id: string }>(
    db,
    `SELECT b.request_id FROM billed_request b
      WHERE b.session_id = ?1
        AND EXISTS (SELECT 1 FROM unbilled_request u WHERE u.request_id = b.request_id)
     UNION
     SELECT request_id FROM unbilled_request WHERE session_id = ?1`,
    [sessionId],
  ).map((row) => row.request_id);
}

function settle(
  db: Database,
  requestId: string,
  fresh: FreshRows | null,
  gone: ReadonlySet<number>,
  changes: Changes,
): void {
  const owner = queryRow<OwnerRow>(
    db,
    "SELECT session_id, message_id FROM billed_request WHERE request_id = ?1",
    [requestId],
  );
  const copies = queryRows<CopyRow>(
    db,
    `SELECT u.request_id, m.seq, u.session_id, u.message_id, u.input_tokens, u.output_tokens,
            u.cache_read_tokens, u.cache_creation_tokens, u.cache_creation_1h_tokens,
            u.totals_reduced
       FROM unbilled_request u JOIN message m ON m.id = u.message_id
      WHERE u.request_id = ?1`,
    [requestId],
  );
  const holders = holdersOf(db, owner, copies, fresh, gone);
  const winner = firstHolder(holders);
  if (winner == null) {
    return;
  }
  if (owner != null && owner.session_id !== winner.sessionId && !gone.has(owner.session_id)) {
    for (const messageId of billedRows(db, owner.session_id, requestId, changes)) {
      unbill(db, messageId, owner.session_id, requestId, changes.removed);
    }
  }
  if (
    fresh != null &&
    fresh.sessionId !== winner.sessionId &&
    fresh.sessionId !== owner?.session_id
  ) {
    for (const messageId of fresh.messageIds) {
      unbill(db, messageId, fresh.sessionId, requestId, changes.removed);
    }
  }
  for (const copy of winner.copies) {
    restore(db, copy, changes.restored);
  }
  if (owner?.message_id !== winner.first.messageId) {
    runStatement(db, CLAIM_REQUEST, [requestId, winner.sessionId, winner.first.messageId]);
  }
}

function billedRows(
  db: Database,
  sessionId: number,
  requestId: string,
  changes: Changes,
): readonly number[] {
  let rows = changes.billedRows.get(sessionId);
  if (rows == null) {
    rows = billedRowsByRequest(db, sessionId);
    changes.billedRows.set(sessionId, rows);
  }
  return rows.get(requestId) ?? [];
}

function holdersOf(
  db: Database,
  owner: OwnerRow | null,
  copies: readonly CopyRow[],
  fresh: FreshRows | null,
  gone: ReadonlySet<number>,
): Holder[] {
  const held = new Map<number, { first: HeldRow; copies: CopyRow[] }>();
  const hold = (sessionId: number, row: HeldRow | null): void => {
    if (row == null || gone.has(sessionId)) {
      return;
    }
    const known = held.get(sessionId);
    if (known == null) {
      held.set(sessionId, { first: row, copies: [] });
    } else if (row.seq < known.first.seq) {
      known.first = row;
    }
  };
  if (owner != null) {
    hold(owner.session_id, heldRow(db, owner.message_id));
  }
  for (const copy of copies) {
    hold(copy.session_id, { messageId: copy.message_id, seq: copy.seq });
    held.get(copy.session_id)?.copies.push(copy);
  }
  if (fresh?.messageIds[0] != null) {
    hold(fresh.sessionId, heldRow(db, fresh.messageIds[0]));
  }
  const holders: Holder[] = [];
  for (const [sessionId, { first, copies: ownCopies }] of held) {
    const claim = requestClaim(db, first.messageId);
    if (claim != null) {
      holders.push({ sessionId, first, copies: ownCopies, claim });
    }
  }
  return holders;
}

function heldRow(db: Database, messageId: number): HeldRow | null {
  const row = queryRow<{ seq: number }>(db, "SELECT seq FROM message WHERE id = ?1", [messageId]);
  return row == null ? null : { messageId, seq: row.seq };
}

function firstHolder(holders: readonly Holder[]): Holder | null {
  const bySource = new Map(holders.map((holder) => [holder.claim.sourceSessionId, holder]));
  let best: { holder: Holder; copy: boolean; depth: number } | null = null;
  for (const holder of holders) {
    const ranked = {
      holder,
      copy: isCopy(holder.claim),
      depth: lineageDepth(holder, bySource),
    };
    if (best == null || ranksBefore(ranked, best)) {
      best = ranked;
    }
  }
  return best?.holder ?? null;
}

function lineageDepth(holder: Holder, bySource: ReadonlyMap<string, Holder>): number {
  const seen = new Set<Holder>([holder]);
  let current = holder;
  for (;;) {
    const from = current.claim.copiedFrom;
    const parent = from == null ? undefined : bySource.get(from);
    if (parent == null || seen.has(parent)) {
      return seen.size;
    }
    seen.add(parent);
    current = parent;
  }
}

function ranksBefore(
  a: { holder: Holder; copy: boolean; depth: number },
  b: { holder: Holder; copy: boolean; depth: number },
): boolean {
  if (a.copy !== b.copy) {
    return !a.copy;
  }
  if (a.depth !== b.depth) {
    return a.depth < b.depth;
  }
  const aStart = a.holder.claim.startedAt;
  const bStart = b.holder.claim.startedAt;
  if (aStart !== bStart) {
    return bStart == null || (aStart != null && aStart < bStart);
  }
  return a.holder.claim.sourceSessionId < b.holder.claim.sourceSessionId;
}

function requestClaim(db: Database, messageId: number): RequestClaim | null {
  const row = queryRow<{
    raw: string | Uint8Array;
    timestamp: string | null;
    started_at: string | null;
    source_session_id: string;
  }>(
    db,
    `SELECT m.raw, m.timestamp, s.started_at, s.source_session_id
       FROM message m JOIN session s ON s.id = m.session_id
      WHERE m.id = ?1`,
    [messageId],
  );
  if (row == null) {
    return null;
  }
  let record: Json | undefined;
  try {
    record = JSON.parse(decodeStoredMessageRaw(db, messageId, row.raw)) as Json;
  } catch {
    record = undefined;
  }
  return {
    sourceSessionId: row.source_session_id,
    startedAt: row.started_at,
    copiedFrom: asString(get(get(record, "forkedFrom"), "sessionId")),
    predatesSession:
      row.timestamp != null && row.started_at != null && row.timestamp < row.started_at,
  };
}

function restore(db: Database, copy: CopyRow, restored: Map<number, TokenUsage>): void {
  runStatement(
    db,
    `UPDATE message
        SET input_tokens = ?2, output_tokens = ?3,
            cache_read_tokens = ?4, cache_creation_tokens = ?5
      WHERE id = ?1`,
    [
      copy.message_id,
      copy.input_tokens,
      copy.output_tokens,
      copy.cache_read_tokens,
      copy.cache_creation_tokens,
    ],
  );
  runStatement(db, "DELETE FROM unbilled_request WHERE session_id = ?1 AND message_id = ?2", [
    copy.session_id,
    copy.message_id,
  ]);
  const usage = restored.get(copy.session_id) ?? emptyUsage();
  if (copy.totals_reduced !== 0) {
    usage.input += copy.input_tokens ?? 0;
    usage.output += copy.output_tokens ?? 0;
    usage.cacheRead += copy.cache_read_tokens ?? 0;
    usage.cacheCreation += copy.cache_creation_tokens ?? 0;
    usage.cacheCreation1h += copy.cache_creation_1h_tokens;
  }
  restored.set(copy.session_id, usage);
}

function applyChanges(
  db: Database,
  changes: Changes,
  refreshDerived: (sessionId: number) => boolean,
): void {
  for (const [sessionId, usage] of changes.restored) {
    runStatement(
      db,
      `UPDATE session
          SET total_input_tokens = total_input_tokens + ?2,
              total_output_tokens = total_output_tokens + ?3,
              total_cache_read_tokens = total_cache_read_tokens + ?4,
              total_cache_creation_tokens = total_cache_creation_tokens + ?5,
              total_cache_creation_1h_tokens = total_cache_creation_1h_tokens + ?6
        WHERE id = ?1`,
      [
        sessionId,
        usage.input,
        usage.output,
        usage.cacheRead,
        usage.cacheCreation,
        usage.cacheCreation1h,
      ],
    );
  }
  for (const [sessionId, removal] of changes.removed) {
    const totalsReduced = subtractFromTotals(db, sessionId, removal.usage);
    recordUnbilled(db, sessionId, removal.copies, totalsReduced);
  }
  for (const sessionId of new Set([...changes.restored.keys(), ...changes.removed.keys()])) {
    splitOneHourWrites(db, sessionId);
    refreshReasoningEstimate(db, sessionId, !changes.restored.has(sessionId));
    if (refreshDerived(sessionId)) {
      refreshDerivedUsage(db, sessionId);
    }
  }
}

function unbill(
  db: Database,
  messageId: number,
  sessionId: number,
  requestId: string,
  removed: Map<number, Removal>,
): void {
  const row = queryRow<{
    input_tokens: number | null;
    output_tokens: number | null;
    cache_read_tokens: number | null;
    cache_creation_tokens: number | null;
  }>(
    db,
    `SELECT input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens
       FROM message WHERE id = ?1`,
    [messageId],
  );
  if (row == null) {
    return;
  }
  const removal = removed.get(sessionId) ?? { usage: emptyUsage(), copies: [] };
  const { usage } = removal;
  usage.input += row.input_tokens ?? 0;
  usage.output += row.output_tokens ?? 0;
  usage.cacheRead += row.cache_read_tokens ?? 0;
  usage.cacheCreation += row.cache_creation_tokens ?? 0;
  removal.copies.push({
    messageId,
    requestId,
    input: row.input_tokens,
    output: row.output_tokens,
    cacheRead: row.cache_read_tokens,
    cacheCreation: row.cache_creation_tokens,
  });
  removed.set(sessionId, removal);
  runStatement(
    db,
    `UPDATE message
        SET input_tokens = NULL, output_tokens = NULL,
            cache_read_tokens = NULL, cache_creation_tokens = NULL
      WHERE id = ?1`,
    [messageId],
  );
}

function recordUnbilled(
  db: Database,
  sessionId: number,
  copies: readonly UnbilledCopy[],
  totalsReduced: boolean,
): void {
  const insert = db.prepare(
    `INSERT OR REPLACE INTO unbilled_request(
       session_id, message_id, request_id, input_tokens, output_tokens,
       cache_read_tokens, cache_creation_tokens, cache_creation_1h_tokens, totals_reduced)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 0, ?8)`,
  );
  try {
    for (const copy of copies) {
      insert.run(
        sessionId,
        copy.messageId,
        copy.requestId,
        copy.input,
        copy.output,
        copy.cacheRead,
        copy.cacheCreation,
        totalsReduced ? 1 : 0,
      );
    }
  } finally {
    insert.finalize();
  }
}

/** Splits the one-hour writes a session recorded between its totals and its
 * copies. A `result` record can report more of them than its replies do, so the
 * split covers every copy at once and does not depend on the order they left. */
function splitOneHourWrites(db: Database, sessionId: number): boolean {
  const copies = queryRows<{
    message_id: number;
    writes: number;
    share: number;
    usage_json: string | null;
  }>(
    db,
    `SELECT u.message_id, COALESCE(u.cache_creation_tokens, 0) AS writes,
            u.cache_creation_1h_tokens AS share,
            json_extract(${MESSAGE_METADATA_SQL}, '$.message.usage') AS usage_json
       FROM unbilled_request u JOIN message m ON m.id = u.message_id
      WHERE u.session_id = ?1 AND u.totals_reduced = 1
      ORDER BY m.seq`,
    [sessionId],
  );
  const session = queryRow<{ writes: number; one_hour: number }>(
    db,
    `SELECT total_cache_creation_tokens AS writes, total_cache_creation_1h_tokens AS one_hour
       FROM session WHERE id = ?1`,
    [sessionId],
  );
  if (session == null || copies.length === 0) {
    return false;
  }
  const reported = copies.map((copy) =>
    Math.min(Math.max(0, oneHourWrites(copy.usage_json)), copy.writes),
  );
  const recorded = session.one_hour + copies.reduce((sum, copy) => sum + copy.share, 0);
  const kept = Math.min(
    Math.max(0, recorded - reported.reduce((sum, writes) => sum + writes, 0)),
    session.writes,
  );
  let left = recorded - kept;
  const own = reported.map((writes) => {
    const share = Math.min(writes, left);
    left -= share;
    return share;
  });
  for (const [index, copy] of copies.entries()) {
    const ownShare = own[index] ?? 0;
    const extra = Math.min(copy.writes - ownShare, left);
    left -= extra;
    if (ownShare + extra !== copy.share) {
      runStatement(
        db,
        `UPDATE unbilled_request SET cache_creation_1h_tokens = ?3
          WHERE session_id = ?1 AND message_id = ?2`,
        [sessionId, copy.message_id, ownShare + extra],
      );
    }
  }
  if (kept === session.one_hour) {
    return false;
  }
  runStatement(db, "UPDATE session SET total_cache_creation_1h_tokens = ?2 WHERE id = ?1", [
    sessionId,
    kept,
  ]);
  return true;
}

function oneHourWrites(usageJson: string | null): number {
  if (usageJson == null) {
    return 0;
  }
  let parsed: Json;
  try {
    parsed = JSON.parse(usageJson) as Json;
  } catch {
    return 0;
  }
  const creation = isObject(parsed) ? parsed.cache_creation : undefined;
  return isObject(creation) ? (asInteger(creation.ephemeral_1h_input_tokens) ?? 0) : 0;
}

/** Take the copied usage out of the session's totals, and return whether anything
 * came off. `splitOneHourWrites` takes the one-hour part. Totals from an SDK `result`
 * record can describe the new run alone; they are left as recorded unless they
 * cover every request the transcript billed. */
function subtractFromTotals(db: Database, sessionId: number, removed: TokenUsage): boolean {
  const row = queryRow<{
    input: number;
    output: number;
    cache_read: number;
    cache_creation: number;
    billed_input: number;
    billed_output: number;
    billed_cache_read: number;
    billed_cache_creation: number;
  }>(
    db,
    `SELECT s.total_input_tokens AS input, s.total_output_tokens AS output,
            s.total_cache_read_tokens AS cache_read,
            s.total_cache_creation_tokens AS cache_creation,
            COALESCE(SUM(m.input_tokens), 0) + u.input AS billed_input,
            COALESCE(SUM(m.output_tokens), 0) + u.output AS billed_output,
            COALESCE(SUM(m.cache_read_tokens), 0) + u.cache_read AS billed_cache_read,
            COALESCE(SUM(m.cache_creation_tokens), 0) + u.cache_creation AS billed_cache_creation
       FROM session s LEFT JOIN message m ON m.session_id = s.id
            -- Copies taken earlier without reducing the totals still count as
            -- billed, so the answer does not depend on how removals were batched.
            CROSS JOIN (
              SELECT COALESCE(SUM(input_tokens), 0) AS input,
                     COALESCE(SUM(output_tokens), 0) AS output,
                     COALESCE(SUM(cache_read_tokens), 0) AS cache_read,
                     COALESCE(SUM(cache_creation_tokens), 0) AS cache_creation
                FROM unbilled_request WHERE session_id = ?1 AND totals_reduced = 0
            ) u
      WHERE s.id = ?1
      GROUP BY s.id`,
    [sessionId],
  );
  if (
    row == null ||
    row.input < row.billed_input + removed.input ||
    row.output < row.billed_output + removed.output ||
    row.cache_read < row.billed_cache_read + removed.cacheRead ||
    row.cache_creation < row.billed_cache_creation + removed.cacheCreation
  ) {
    return false;
  }
  runStatement(
    db,
    `UPDATE session
        SET total_input_tokens = ?2, total_output_tokens = ?3, total_cache_read_tokens = ?4,
            total_cache_creation_tokens = ?5
      WHERE id = ?1`,
    [
      sessionId,
      row.input - removed.input,
      row.output - removed.output,
      row.cache_read - removed.cacheRead,
      row.cache_creation - removed.cacheCreation,
    ],
  );
  return true;
}

export function refreshForkReasoningEstimate(db: Database, sessionId: number): void {
  const copy = queryRow(db, "SELECT 1 FROM unbilled_request WHERE session_id = ?1 LIMIT 1", [
    sessionId,
  ]);
  if (copy != null && refreshReasoningEstimate(db, sessionId, false)) {
    refreshDerivedUsage(db, sessionId);
  }
}

export function refreshReasoningEstimate(
  db: Database,
  sessionId: number,
  lostTurns: boolean,
): boolean {
  const session = queryRow<{ output: number; estimate: number }>(
    db,
    "SELECT total_output_tokens AS output, est_reasoning_tokens AS estimate FROM session WHERE id = ?1",
    [sessionId],
  );
  if (session == null || (lostTurns && session.estimate === 0)) {
    return false;
  }
  const copied = new Set(
    queryRows<{ request_id: string }>(
      db,
      "SELECT request_id FROM unbilled_request WHERE session_id = ?1",
      [sessionId],
    ).map((row) => row.request_id),
  );
  const replies = db.prepare<StoredReplyRow, [number]>(
    `SELECT m.id, m.raw, json_extract(${MESSAGE_METADATA_SQL}, '$.message.id') AS request_id,
            ${BILLED} AS billed
       FROM message m
      WHERE m.session_id = ?1 AND m.role = 'assistant'
      ORDER BY m.seq`,
  );
  let estimate: number;
  try {
    estimate = inferredReasoningTokens(
      storedReplies(db, replies.iterate(sessionId), copied),
      session.output,
    );
  } finally {
    replies.finalize();
  }
  if (estimate === session.estimate) {
    return false;
  }
  runStatement(db, "UPDATE session SET est_reasoning_tokens = ?2 WHERE id = ?1", [
    sessionId,
    estimate,
  ]);
  return true;
}

interface StoredReplyRow {
  id: number;
  raw: string | Uint8Array;
  request_id: unknown;
  billed: number;
}

function* storedReplies(
  db: Database,
  rows: Iterable<StoredReplyRow>,
  copied: ReadonlySet<string>,
): Generator<StoredReply> {
  for (const row of rows) {
    if (typeof row.request_id === "string" && copied.has(row.request_id)) {
      continue;
    }
    let record: Json;
    try {
      record = JSON.parse(decodeStoredMessageRaw(db, row.id, row.raw)) as Json;
    } catch {
      continue;
    }
    yield { record, billed: row.billed !== 0 };
  }
}

function refreshDerivedUsage(db: Database, sessionId: number): void {
  const session = queryRow<{
    model: string | null;
    input: number;
    output: number;
    cache_read: number;
    cache_creation: number;
    cache_creation_1h: number;
  }>(
    db,
    `SELECT model, total_input_tokens AS input, total_output_tokens AS output,
            total_cache_read_tokens AS cache_read, total_cache_creation_tokens AS cache_creation,
            total_cache_creation_1h_tokens AS cache_creation_1h
       FROM session WHERE id = ?1`,
    [sessionId],
  );
  if (session == null) {
    return;
  }
  const rows = materializeModelUsage(db, sessionId);
  const usage: TokenUsage = {
    input: session.input,
    output: session.output,
    cacheRead: session.cache_read,
    cacheCreation: session.cache_creation,
    cacheCreation1h: session.cache_creation_1h,
    reasoning: 0,
  };
  runStatement(db, "UPDATE session SET estimated_cost_usd = ?1 WHERE id = ?2", [
    totalCost(sessionCostParts(rows, { model: session.model, usage })),
    sessionId,
  ]);
  materializeSessionEconomics(db, sessionId);
  materializeContextWindow(db, sessionId);
}
