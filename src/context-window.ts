import type { Database } from "bun:sqlite";
import { withImmediateTransaction } from "./db.ts";
import { MESSAGE_METADATA_SQL } from "./message-storage.ts";
import { canonicalModelId } from "./model-identity.ts";
import { queryRow, queryRows, runStatement } from "./sqlite-statements.ts";

const DEFAULT_WINDOW_TOKENS = 200_000;
const EXTENDED_WINDOW_TOKENS = 1_000_000;
const ONE_MILLION_CLAUDE_FAMILIES = [
  /(?:^|-)opus-(?:5|4-(?:6|7|8))(?:-|$)/,
  /(?:^|-)sonnet-(?:5|4-6)(?:-|$)/,
  /(?:^|-)haiku-5-5(?:-|$)/,
  /(?:^|-)fable-5(?:-|$)/,
  /(?:^|-)mythos-(?:5|preview)(?:-|$)/,
];

const GEMINI_LONG_CONTEXT_TOKENS = 1_000_000;
const GEMINI_SMALL_CONTEXT_TOKENS = 128_000;

const ONE_MILLION_SETTING = /\[(?:[^\]]*\bcontext=)?1m[,\]]/i;

export function inferClaudeContextWindowTokens(model: string | null, maxSeen: number): number {
  if (maxSeen > DEFAULT_WINDOW_TOKENS) {
    return EXTENDED_WINDOW_TOKENS;
  }
  if (model == null) {
    return DEFAULT_WINDOW_TOKENS;
  }
  if (ONE_MILLION_SETTING.test(model)) {
    return EXTENDED_WINDOW_TOKENS;
  }
  // Drop a Vertex "@date" snapshot so every
  // spelling of one model reaches the same family pattern.
  const normalized = canonicalModelId(model)
    .toLowerCase()
    .replace(/[[@].*$/, "")
    .replace(/[._/:]/g, "-");
  return ONE_MILLION_CLAUDE_FAMILIES.some((pattern) => pattern.test(normalized))
    ? EXTENDED_WINDOW_TOKENS
    : DEFAULT_WINDOW_TOKENS;
}

function isClaudeModel(model: string | null): boolean {
  return model != null && /claude/i.test(model);
}

function isGeminiModel(model: string | null): boolean {
  return model != null && /gemini/i.test(model);
}

export function inferGeminiContextWindowTokens(model: string | null, maxSeen = 0): number {
  const normalized = (model ?? "").toLowerCase();
  if (
    maxSeen <= GEMINI_SMALL_CONTEXT_TOKENS &&
    (normalized.includes("flash-lite") || normalized.includes("image"))
  ) {
    return GEMINI_SMALL_CONTEXT_TOKENS;
  }
  return GEMINI_LONG_CONTEXT_TOKENS;
}

export interface ContextWindowPoint {
  seq: number;
  timestamp: string | null;
  turn: number;
  context_tokens: number;
  input_tokens: number;
  cache_read_tokens: number;
  cache_creation_tokens: number;
  output_tokens: number;
}

export interface ContextWindowCompaction {
  seq: number;
  timestamp: string | null;
  trigger: string | null;
  pre_tokens: number | null;
  post_tokens: number | null;
}

export interface ContextWindowTimeline {
  session_id: number;
  tool: string;
  window_tokens: number | null;
  window_inferred: boolean;
  peak_tokens: number;
  peak_pct: number | null;
  turn_count: number;
  points: ContextWindowPoint[];
  compactions: ContextWindowCompaction[];
}

export interface MessageRawMeta {
  isSidechain: boolean;
  subtype: string | null;
  rawType: string | null;
  isCompactSummary: boolean;
  compactTrigger: string | null;
  compactPreTokens: number | null;
}

export const MESSAGE_RAW_META_SQL = `CASE WHEN json_valid(${MESSAGE_METADATA_SQL}) THEN
  json_extract(${MESSAGE_METADATA_SQL}, '$.isSidechain', '$.subtype',
  '$.type', '$.isCompactSummary', '$.compactMetadata.trigger', '$.compactMetadata.preTokens',
  '$.agentId', '$.data.preCompactionTokens', '$.extra.context_management.type',
  '$._compressed_summary', '$.tokensBefore') END`;

export function parseMessageRawMeta(value: string | null, tool?: string): MessageRawMeta {
  const none: MessageRawMeta = {
    isSidechain: false,
    subtype: null,
    rawType: null,
    isCompactSummary: false,
    compactTrigger: null,
    compactPreTokens: null,
  };
  if (value == null) {
    return none;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return none;
  }
  if (!Array.isArray(parsed)) {
    return none;
  }
  const [
    sidechain,
    subtype,
    rawType,
    compactSummary,
    trigger,
    preTokens,
    agentId,
    copilotPreTokens,
    contextManagement,
    hermesSummary,
    piPreTokens,
  ] = parsed as unknown[];
  // Hermes Agent's in-place compaction writes one summary row, which is both
  // the boundary and the summary.
  const hermesCompaction = tool === "hermes" && hermesSummary === 1;
  const recordedPreTokens =
    tool === "copilot" ? copilotPreTokens : tool === "pi" ? piPreTokens : preTokens;
  return {
    // Copilot CLI marks a subagent's events in the parent journal with the
    // subagent's agentId instead of isSidechain.
    isSidechain: sidechain === true || (tool === "copilot" && typeof agentId === "string"),
    subtype: typeof subtype === "string" ? subtype : null,
    // An ATIF system step declares a compaction in `extra.context_management`
    // and has no record type of its own.
    rawType:
      typeof rawType === "string"
        ? rawType
        : contextManagement === "compaction" || hermesCompaction
          ? "compaction"
          : null,
    isCompactSummary: compactSummary === true || hermesCompaction,
    compactTrigger: typeof trigger === "string" ? trigger : null,
    compactPreTokens:
      typeof recordedPreTokens === "number" &&
      Number.isFinite(recordedPreTokens) &&
      recordedPreTokens >= 0
        ? recordedPreTokens
        : null,
  };
}

export function isCompactBoundary(meta: MessageRawMeta): boolean {
  // Claude writes subtype compact_boundary, Codex a `compacted` record,
  // OpenCode a `compaction` row, and Copilot CLI a
  // `session.compaction_complete` event.
  return (
    meta.subtype === "compact_boundary" ||
    meta.rawType === "compacted" ||
    meta.rawType === "compaction" ||
    meta.rawType === "session.compaction_complete"
  );
}

interface UsageColumns {
  input_tokens: number | null;
  cache_read_tokens: number | null;
  cache_creation_tokens: number | null;
}

export function contextTokensFromUsage(row: UsageColumns): number | null {
  if (
    row.input_tokens == null &&
    row.cache_read_tokens == null &&
    row.cache_creation_tokens == null
  ) {
    return null;
  }
  const total =
    (row.input_tokens ?? 0) + (row.cache_read_tokens ?? 0) + (row.cache_creation_tokens ?? 0);
  return total > 0 ? total : null;
}

interface TimelineRow {
  seq: number;
  timestamp: string | null;
  role: string | null;
  input_tokens: number | null;
  output_tokens: number | null;
  cache_read_tokens: number | null;
  cache_creation_tokens: number | null;
  raw_meta: string | null;
  has_text: number;
}

export const CONTEXT_WINDOW_USER_TEXT_PREDICATE_SQL = `EXISTS(
  SELECT 1 FROM block b INDEXED BY idx_block_message
  WHERE b.message_id = m.id AND b.type = 'text'
    AND TRIM(COALESCE(b.text, '')) != ''
    AND b.text NOT LIKE '[Request interrupted by user%'
    AND b.text NOT LIKE '%<command-name>%'
)`;

const ASCII_SPACE_TRIM = /^ +| +$/g;
const INTERRUPTION_PREFIX_LOWER = "[request interrupted by user";
const COMMAND_MARKER_LOWER = "<command-name>";

function asciiLower(value: string): string {
  let out = "";
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    out += code >= 0x41 && code <= 0x5a ? String.fromCharCode(code + 32) : value[i];
  }
  return out;
}

export function isContextWindowRealUserText(text: string | null | undefined): boolean {
  if (text == null || text.replace(ASCII_SPACE_TRIM, "") === "") {
    return false;
  }
  // SQLite's LIKE stops at embedded NUL bytes while TRIM scans the full string.
  const nulIndex = text.indexOf("\u0000");
  const likeInput = nulIndex < 0 ? text : text.slice(0, nulIndex);
  const lower = asciiLower(likeInput);
  return !lower.startsWith(INTERRUPTION_PREFIX_LOWER) && !lower.includes(COMMAND_MARKER_LOWER);
}

export function contextWindowForSession(
  db: Database,
  sessionId: number,
): ContextWindowTimeline | null {
  const session = queryRow<{
    id: number;
    tool: string;
    parsed_as_subagent: number;
    model: string | null;
    explicit_window: number | null;
  }>(
    db,
    `SELECT id, tool,
              CASE WHEN tool = 'claude_code'
                   THEN COALESCE(json_extract(raw_meta, '$.isSubagent'), is_subagent)
                   ELSE is_subagent END AS parsed_as_subagent,
              model,
              json_extract(raw_meta, '$.model_context_window') AS explicit_window
       FROM session WHERE id = ?1`,
    [sessionId],
  );
  if (session == null) {
    return null;
  }
  const explicitWindow =
    typeof session.explicit_window === "number" && session.explicit_window > 0
      ? session.explicit_window
      : null;

  // has_text mirrors enrich's hasRealText turn rule (a text block that is not
  // an interruption marker and not a slash-command wrapper) so per-point turn
  // numbers line up with the session's stored turn_count. INDEXED BY keeps the
  // lookup per message: a first sync has no planner statistics, and SQLite
  // would otherwise scan every text block in the archive for each message.
  const rows = queryRows<TimelineRow>(
    db,
    `SELECT m.seq, m.timestamp, m.role,
              m.input_tokens, m.output_tokens, m.cache_read_tokens, m.cache_creation_tokens,
              ${MESSAGE_RAW_META_SQL} AS raw_meta,
              ${CONTEXT_WINDOW_USER_TEXT_PREDICATE_SQL} AS has_text
       FROM message m
       WHERE m.session_id = ?1 AND m.role IN ('assistant', 'system', 'user')
       ORDER BY m.seq`,
    [sessionId],
  );

  const points: ContextWindowPoint[] = [];
  const compactions: ContextWindowCompaction[] = [];
  let turn = 0;
  let lastContextSinceCompaction: number | null = null;
  for (const row of rows) {
    const meta = parseMessageRawMeta(row.raw_meta, session.tool);
    // Main Claude transcripts can contain copied sidechain rows that belong to
    // a child agent, so exclude those from the parent's curve. In a standalone
    // subagent archive those same isSidechain rows are the session's primary
    // thread and must remain visible.
    if (meta.isSidechain && session.parsed_as_subagent === 0) {
      continue;
    }
    if (row.role === "user") {
      if (row.has_text !== 0 && !meta.isCompactSummary) {
        turn += 1;
      }
      continue;
    }
    if (row.role === "system") {
      if (isCompactBoundary(meta)) {
        compactions.push({
          seq: row.seq,
          timestamp: row.timestamp,
          trigger: meta.compactTrigger,
          pre_tokens: meta.compactPreTokens ?? lastContextSinceCompaction,
          post_tokens: null,
        });
        lastContextSinceCompaction = null;
      }
      continue;
    }
    const context = contextTokensFromUsage(row);
    if (context == null) {
      continue;
    }
    const point: ContextWindowPoint = {
      seq: row.seq,
      timestamp: row.timestamp,
      turn: Math.max(1, turn),
      context_tokens: context,
      input_tokens: row.input_tokens ?? 0,
      cache_read_tokens: row.cache_read_tokens ?? 0,
      cache_creation_tokens: row.cache_creation_tokens ?? 0,
      output_tokens: row.output_tokens ?? 0,
    };
    const pending = compactions.at(-1);
    if (pending != null && pending.post_tokens == null && pending.seq < point.seq) {
      pending.post_tokens = point.context_tokens;
    }
    points.push(point);
    lastContextSinceCompaction = point.context_tokens;
  }

  let peak = 0;
  for (const point of points) {
    peak = Math.max(peak, point.context_tokens);
  }
  let maxSeen = peak;
  for (const compaction of compactions) {
    maxSeen = Math.max(maxSeen, compaction.pre_tokens ?? 0);
  }
  peak = maxSeen;
  const inferredWindow =
    maxSeen <= 0
      ? null
      : session.tool === "claude_code" || (session.tool === "atif" && isClaudeModel(session.model))
        ? inferClaudeContextWindowTokens(session.model, maxSeen)
        : session.tool === "gemini" || (session.tool === "atif" && isGeminiModel(session.model))
          ? inferGeminiContextWindowTokens(session.model, maxSeen)
          : null;
  const window = explicitWindow ?? inferredWindow;
  const displayTurnCount = Math.max(turn, points.length > 0 ? 1 : 0);

  return {
    session_id: session.id,
    tool: session.tool,
    window_tokens: window,
    window_inferred: explicitWindow == null && window != null,
    peak_tokens: peak,
    peak_pct: window == null ? null : peak / window,
    turn_count: displayTurnCount,
    points,
    compactions,
  };
}

const CONTEXT_WINDOW_NOT_MATERIALIZED_SQL = "peak_context_tokens IS NULL";

/** Marks a stored Claude window for recalculation when its model now implies
 * another size. */
export function invalidateStaleClaudeWindow(db: Database, sessionId: number): void {
  const session = queryRow<{
    tool: string;
    model: string | null;
    peak: number | null;
    window: number | null;
  }>(
    db,
    `SELECT tool, model, peak_context_tokens AS peak, context_window_tokens AS window
       FROM session WHERE id = ?1`,
    [sessionId],
  );
  if (
    session == null ||
    (session.peak ?? 0) <= 0 ||
    !(session.tool === "claude_code" || (session.tool === "atif" && isClaudeModel(session.model)))
  ) {
    return;
  }
  if (inferClaudeContextWindowTokens(session.model, session.peak ?? 0) !== session.window) {
    runStatement(db, "UPDATE session SET peak_context_tokens = NULL WHERE id = ?1", [sessionId]);
  }
}

export function materializeContextWindow(db: Database, sessionId: number): boolean {
  const timeline = contextWindowForSession(db, sessionId);
  if (timeline == null) {
    return false;
  }
  runStatement(
    db,
    `UPDATE session
     SET context_window_tokens = ?2, peak_context_tokens = ?3,
         compaction_count = ?4, turn_count = ?5
     WHERE id = ?1`,
    [
      sessionId,
      timeline.window_tokens,
      timeline.peak_tokens,
      timeline.compactions.length,
      timeline.turn_count,
    ],
  );
  return true;
}

export function materializeMissingContextWindows(db: Database): number {
  const rows = queryRows<{ id: number }>(
    db,
    `SELECT id FROM session WHERE ${CONTEXT_WINDOW_NOT_MATERIALIZED_SQL}`,
  );
  if (rows.length === 0) {
    return 0;
  }
  return withImmediateTransaction(db, () => {
    let materialized = 0;
    for (const row of rows) {
      if (materializeContextWindow(db, row.id)) {
        materialized += 1;
      }
    }
    return materialized;
  });
}
