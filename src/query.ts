import type { Database } from "bun:sqlite";
import {
  contextTokensFromUsage,
  isCompactBoundary,
  MESSAGE_RAW_META_SQL,
  parseMessageRawMeta,
} from "./context-window.ts";
import { dayRangePredicate, sessionDatePredicate } from "./date-filter.ts";
import { CONFIRMED_DOSU_SERVER_IDS } from "./dosu.ts";
import { decodeBlockToolResult, MESSAGE_METADATA_SQL } from "./message-storage.ts";
import type { CostSource, Tool } from "./model.ts";
import { canonicalModelId } from "./model-identity.ts";
import {
  MESSAGE_PROVIDERS_SQL,
  type ModelRoute,
  messageProviders,
  sessionModelRoutes,
  sessionProvider,
  sessionProvidersSql,
} from "./model-provider.ts";
import { costSourceFor } from "./model-usage.ts";
import { cachedRead, statementKey } from "./read-cache.ts";
import {
  bracketSearchMatches,
  buildFtsQuery,
  SEARCH_MATCH_END,
  SEARCH_MATCH_START,
} from "./search-query.ts";
import {
  directSessionUserStateExpression,
  type SessionUserState,
  sessionIsUserArchivedExpression,
  sessionUserStatePredicateForDatabase,
} from "./session-user-state.ts";
import { visibleSessionPredicate } from "./session-visibility.ts";
import { nearestRankPercentiles, sessionUsageAvailableSql } from "./stats.ts";
import { preview, previewHeadTail, regExpLiteral } from "./tools.ts";

export interface SessionSummary {
  id: number;
  tool: Tool;
  source_session_id: string;
  title: string | null;
  project_path: string | null;
  model: string | null;
  reasoning_effort: string | null;
  reasoning_effort_levels: string[];
  total_reasoning_tokens: number;
  reasoning_source: string | null;
  started_at: string | null;
  ended_at: string | null;
  message_count: number;
  total_input_tokens: number;
  total_output_tokens: number;
  usage_available: boolean;
  estimated_cost_usd: number;
  cost_source: CostSource;
  model_provider: string | null;
  /** Every provider the source recorded for `model`, busiest first. Null stands
   * for requests that named none beside others that did. */
  model_routes: ModelRoute[];
  user_state: SessionUserState | null;
  is_user_archived: boolean;
  is_archived: boolean;
  is_subagent: boolean;
  parent_session_id: number | null;
  spawn_tool_use_id: string | null;
  agent_id: string | null;
  agent_type: string | null;
  spawn_depth: number | null;
  context_window_tokens: number | null;
  peak_context_tokens: number | null;
  compaction_count: number;
  subagent_count: number;
  subagent_estimated_cost_usd: number;
  ingest_issue_count: number;
  informational_ingest_issue_count: number;
  dosu_mcp_direct_calls: number;
  dosu_mcp_tree_calls: number;
  subagents?: SessionSummary[];
}

export interface ListFilter {
  tool?: string | null;
  model?: string | null;
  project?: string | null;
  repo?: string | readonly string[] | null;
  includeSubagents?: boolean;
  includeNestedSubagents?: boolean;
  includeArchived?: boolean;
  limit?: number;
  offset?: number;
  from?: string | null;
  to?: string | null;
  utcDays?: boolean;
}

export interface SessionSearchIndexRow {
  id: number;
  title: string | null;
  project: string | null;
  tool: Tool;
  model: string | null;
  started_at: string | null;
}

interface SessionSummaryRow
  extends Omit<
    SessionSummary,
    | "is_archived"
    | "is_user_archived"
    | "is_subagent"
    | "reasoning_effort_levels"
    | "subagents"
    | "cost_source"
    | "model_provider"
    | "model_routes"
    | "usage_available"
  > {
  is_archived: number;
  is_user_archived: number;
  is_subagent: number;
  usage_available: number;
  reasoning_effort_levels_json: string | null;
  cost_usage_json: string;
  providers_json: string | null;
}

function sessionSummarySelect(subagentVisibility: string): string {
  return `
  SELECT s.id, s.tool, s.source_session_id, s.title, p.path AS project_path,
         s.model, s.reasoning_effort,
         s.reasoning_effort_levels AS reasoning_effort_levels_json,
         s.total_reasoning_tokens, s.reasoning_source,
         s.started_at, s.ended_at, s.message_count,
         s.total_input_tokens, s.total_output_tokens, s.estimated_cost_usd,
         ${sessionUsageAvailableSql("s")} AS usage_available,
         (SELECT json_object(
                   'reported', json_group_array(u.model)
                                 FILTER (WHERE u.reported_cost_usd IS NOT NULL),
                   'other', COUNT(*) FILTER (WHERE u.reported_cost_usd IS NULL),
                   'models', json_group_array(u.model))
            FROM session_model_usage u
           WHERE u.session_id = s.id) AS cost_usage_json,
         ${sessionProvidersSql("s")} AS providers_json,
         ${directSessionUserStateExpression("s")} AS user_state,
         ${sessionIsUserArchivedExpression("s")} AS is_user_archived,
         s.is_archived, s.is_subagent, s.parent_session_id, s.spawn_tool_use_id,
         s.agent_id, s.agent_type, s.spawn_depth,
         s.context_window_tokens, s.peak_context_tokens, s.compaction_count,
         COALESCE(sa.subagent_count, 0) AS subagent_count,
         COALESCE(sa.subagent_estimated_cost_usd, 0.0) AS subagent_estimated_cost_usd,
         (SELECT COUNT(*) FROM ingest_issue ii
          WHERE ii.source_path = s.source_path AND ii.code = 'unparsed_line')
           AS ingest_issue_count,
         (SELECT COUNT(*) FROM ingest_issue ii
          WHERE ii.source_path = s.source_path AND ii.code != 'unparsed_line')
           AS informational_ingest_issue_count,
         0 AS dosu_mcp_direct_calls,
         0 AS dosu_mcp_tree_calls
  FROM session s
  LEFT JOIN project p ON p.id = s.project_id
  LEFT JOIN (
    SELECT summary_child.parent_session_id, COUNT(*) AS subagent_count,
           COALESCE(SUM(summary_child.estimated_cost_usd), 0.0)
             AS subagent_estimated_cost_usd
    FROM session summary_child
    WHERE summary_child.is_subagent = 1
      AND summary_child.parent_session_id IS NOT NULL
      AND ${visibleSessionPredicate("summary_child")}
      AND ${subagentVisibility}
    GROUP BY summary_child.parent_session_id
  ) sa ON sa.parent_session_id = s.id`;
}

function recordedModelsMatching(db: Database, wanted: string): string[] {
  if (wanted.trim() === "") {
    return [""];
  }
  const id = canonicalModelId(wanted);
  const rows = db
    .query("SELECT DISTINCT model FROM session WHERE model IS NOT NULL AND model <> ''")
    .all() as { model: string }[];
  return rows.map((row) => row.model).filter((model) => canonicalModelId(model) === id);
}

export function listSessions(db: Database, filter: ListFilter = {}): SessionSummary[] {
  const limit = normalizeLimit(filter.limit, 50);
  const offset = normalizeOffset(filter.offset);
  const includeArchived = filter.includeArchived === true;
  const clauses: string[] = [];
  const params: (string | number)[] = [];
  if (filter.tool != null) {
    clauses.push("s.tool = ?");
    params.push(filter.tool);
  }
  if (filter.model != null) {
    const recorded = recordedModelsMatching(db, filter.model);
    clauses.push(`COALESCE(s.model, '') IN (${recorded.map(() => "?").join(", ")})`);
    params.push(...recorded);
  }
  if (filter.project != null) {
    clauses.push("COALESCE(p.path, '') = ?");
    params.push(filter.project);
  }
  if (filter.repo != null) {
    const repo = repoPredicate(filter.repo);
    clauses.push(repo.sql);
    params.push(...repo.params);
  }
  if (filter.includeSubagents !== true) {
    clauses.push("s.is_subagent = 0");
  }
  clauses.push(visibleSessionPredicate("s"));
  clauses.push(sessionUserStatePredicateForDatabase(db, "s", includeArchived));
  const date = sessionDatePredicate("s", filter);
  if (date.sql !== "") {
    clauses.push(date.sql);
    params.push(...date.params);
  }
  const where = clauses.length === 0 ? "" : ` WHERE ${clauses.join(" AND ")}`;
  const rows = db
    .query(
      `${sessionSummarySelect(
        sessionUserStatePredicateForDatabase(db, "summary_child", includeArchived),
      )}${where}
       ORDER BY s.started_at DESC LIMIT ? OFFSET ?`,
    )
    .all(...params, limit, offset) as SessionSummaryRow[];
  const summaries = withDisplayTitles(db, rows.map(mapSessionSummary));
  const nested =
    filter.includeNestedSubagents === true
      ? withNestedSubagents(db, summaries, includeArchived)
      : summaries;
  return withDosuMcpEvidence(db, nested, includeArchived);
}

export function sessionSearchIndex(
  db: Database,
  page: { limit?: number | null; offset?: number | null } = {},
): SessionSearchIndexRow[] {
  const limit = page.limit != null && page.limit > 0 ? Math.trunc(page.limit) : -1;
  const offset = normalizeOffset(page.offset);
  return db
    .query(
      `SELECT s.id, s.title, p.path AS project, s.tool, s.model, s.started_at
       FROM session s
       LEFT JOIN project p ON p.id = s.project_id
       WHERE ${visibleSessionPredicate("s")}
         AND s.is_subagent = 0
         AND ${sessionUserStatePredicateForDatabase(db, "s")}
       ORDER BY s.started_at DESC, s.id DESC
       LIMIT ? OFFSET ?`,
    )
    .all(limit, offset) as SessionSearchIndexRow[];
}

export interface SearchHit {
  session_id: number;
  session_title: string | null;
  tool: Tool;
  block_id: number;
  snippet: string;
  message_seq: number;
  timestamp: string | null;
  project: string | null;
  role: string;
  block_type: string;
  href: string;
}

export function search(
  db: Database,
  query: string,
  limitValue = 30,
  scope: Pick<
    SearchFilter,
    "tool" | "project" | "repo" | "from" | "to" | "utcDays" | "offset"
  > = {},
): SearchHit[] {
  const limit = normalizeLimit(limitValue, 30, 1000);
  const start = normalizeOffset(scope.offset);
  const results: SearchHit[] = [];
  let total: number | null = null;
  let totalIsCapped = false;
  while (results.length < limit) {
    const pageLimit = Math.min(100, limit - results.length);
    const page = searchPage(db, query, {
      ...scope,
      includeSubagents: true,
      includeTotal: total == null,
      limit: pageLimit,
      offset: start + results.length,
    });
    if (total == null) {
      total = page.total;
      totalIsCapped = page.total_is_capped;
    }
    results.push(...page.results);
    if (
      page.results.length < pageLimit ||
      (total != null && !totalIsCapped && start + results.length >= total)
    ) {
      break;
    }
  }
  return results.map((hit) => ({
    ...hit,
    snippet: bracketSearchMatches(hit.snippet),
  }));
}

export interface SearchFilter {
  tool?: string | null;
  project?: string | null;
  repo?: string | readonly string[] | null;
  includeSubagents?: boolean;
  includeTotal?: boolean;
  limit?: number | null;
  offset?: number | null;
  from?: string | null;
  to?: string | null;
  utcDays?: boolean;
}

export interface SearchPage {
  results: SearchHit[];
  total: number | null;
  total_is_capped: boolean;
  elapsed_ms: number;
}

interface SearchHitRow extends Omit<SearchHit, "href" | "snippet"> {
  text_snippet: string | null;
  tool_name_snippet: string | null;
  tool_input_snippet: string | null;
}

const SEARCH_MATCH_START_CODE_POINT = SEARCH_MATCH_START.codePointAt(0) ?? 0xe000;
const SEARCH_MATCH_END_CODE_POINT = SEARCH_MATCH_END.codePointAt(0) ?? 0xe001;

export function searchPage(db: Database, query: string, filter: SearchFilter = {}): SearchPage {
  const startedAt = performance.now();
  const ftsQuery = buildFtsQuery(query);
  const limit = normalizeLimit(filter.limit, 30, 100);
  const offset = normalizeOffset(filter.offset);
  const clauses = [
    "block_fts MATCH ?",
    visibleSessionPredicate("s"),
    sessionUserStatePredicateForDatabase(db, "s"),
  ];
  const params: (string | number)[] = [ftsQuery];
  if (filter.includeSubagents !== true) {
    clauses.push("s.is_subagent = 0");
  }
  if (filter.tool != null) {
    clauses.push("s.tool = ?");
    params.push(filter.tool);
  }
  if (filter.project != null) {
    clauses.push("COALESCE(p.path, '') = ?");
    params.push(filter.project);
  }
  if (filter.repo != null) {
    const repo = repoPredicate(filter.repo);
    clauses.push(repo.sql);
    params.push(...repo.params);
  }
  const date = sessionDatePredicate("s", filter);
  if (date.sql !== "") {
    clauses.push(date.sql);
    params.push(...date.params);
  }
  const matches = `
    FROM block_fts
    JOIN block b INDEXED BY idx_block_id_session ON b.id = block_fts.rowid
    JOIN session s ON s.id = b.session_id
    ${filter.project != null || filter.repo != null ? "LEFT JOIN project p ON p.id = s.project_id" : ""}
    WHERE ${clauses.join(" AND ")}`;
  let total: number | null = null;
  let totalIsCapped = false;
  if (filter.includeTotal !== false) {
    const cappedCount = (
      db.query(`SELECT COUNT(*) AS count FROM (SELECT 1 ${matches} LIMIT 1001)`).get(...params) as {
        count: number;
      }
    ).count;
    totalIsCapped = cappedCount > 1000;
    total = Math.min(cappedCount, 1000);
  }
  // Only the page's rows read messages, transcript text, and snippets. CROSS
  // JOIN pins the join order: left to choose, the planner drives this from the
  // MATCH and reads every match's block and message again.
  const rows = db
    .query(
      `WITH page AS (
         SELECT block_fts.rowid AS id, bm25(block_fts, 4.0, 2.0, 1.0) AS score
         ${matches}
         ORDER BY score, b.id
         LIMIT ? OFFSET ?
       )
       SELECT b.session_id, s.title AS session_title, s.tool, b.id AS block_id,
              m.seq AS message_seq, m.timestamp, p.path AS project,
              m.role, b.type AS block_type,
              snippet(block_fts, 0, char(${SEARCH_MATCH_START_CODE_POINT}),
                      char(${SEARCH_MATCH_END_CODE_POINT}), '…', 12) AS text_snippet,
              snippet(block_fts, 1, char(${SEARCH_MATCH_START_CODE_POINT}),
                      char(${SEARCH_MATCH_END_CODE_POINT}), '…', 12) AS tool_name_snippet,
              snippet(block_fts, 2, char(${SEARCH_MATCH_START_CODE_POINT}),
                      char(${SEARCH_MATCH_END_CODE_POINT}), '…', 12) AS tool_input_snippet
       FROM page
       CROSS JOIN block_fts ON block_fts.rowid = page.id AND block_fts MATCH ?
       CROSS JOIN block b ON b.id = page.id
       CROSS JOIN message m ON m.id = b.message_id
       CROSS JOIN session s ON s.id = b.session_id
       LEFT JOIN project p ON p.id = s.project_id
       ORDER BY page.score, page.id`,
    )
    .all(...params, limit, offset, ftsQuery) as SearchHitRow[];
  return {
    results: rows.map((row) => ({
      session_id: row.session_id,
      session_title: row.session_title,
      tool: row.tool,
      block_id: row.block_id,
      snippet: matchingSnippet(row),
      message_seq: row.message_seq,
      timestamp: row.timestamp,
      project: row.project,
      role: row.role,
      block_type: row.block_type,
      href: `/sessions/${row.session_id}#message-${row.message_seq}`,
    })),
    total,
    total_is_capped: totalIsCapped,
    elapsed_ms: Math.round((performance.now() - startedAt) * 100) / 100,
  };
}

function matchingSnippet(row: SearchHitRow): string {
  const snippets = [row.text_snippet, row.tool_name_snippet, row.tool_input_snippet];
  const snippet =
    snippets.find((candidate) => candidate?.includes(SEARCH_MATCH_START)) ??
    snippets.find((candidate) => candidate != null) ??
    "";
  return snippet;
}

export interface ToolCallFilter {
  tool?: string | null;
  server?: string | null;
  errorsOnly?: boolean;
  sessionId?: number | null;
  project?: string | null;
  from?: string | null;
  to?: string | null;
  minMs?: number | null;
  limit?: number | null;
  offset?: number | null;
}

export interface ToolCallRow {
  id: number;
  session_id: number;
  session_title: string | null;
  project: string | null;
  tool_name: string | null;
  tool_kind: string | null;
  mcp_server: string | null;
  input_preview: string | null;
  input_bytes: number | null;
  output_preview: string | null;
  output_bytes: number | null;
  is_error: boolean | null;
  has_result: boolean | null;
  duration_ms: number | null;
  timestamp: string | null;
  seq: number | null;
}

export interface ToolCallPage {
  calls: ToolCallRow[];
  total: number;
  limit: number;
  offset: number;
  summary: ToolCallSummary | null;
}

export interface ToolCallSummary {
  calls: number;
  errors: number;
  p50_ms: number | null;
  p95_ms: number | null;
}

interface ToolCallDbRow extends Omit<ToolCallRow, "input_preview" | "is_error" | "has_result"> {
  input: string | null;
  is_error: number | null;
  has_result: number | null;
}

export function listToolCalls(db: Database, filter: ToolCallFilter = {}): ToolCallPage {
  const limit = normalizeLimit(filter.limit, 50, 100);
  const offset = normalizeOffset(filter.offset);
  const scopeClauses: string[] = [
    visibleSessionPredicate("s"),
    sessionUserStatePredicateForDatabase(db, "s"),
  ];
  const scopeParams: (string | number)[] = [];
  if (filter.tool != null) {
    scopeClauses.push("t.tool_name = ?");
    scopeParams.push(filter.tool);
  }
  if (filter.server != null) {
    scopeClauses.push("t.mcp_server = ?");
    scopeParams.push(filter.server);
  }
  if (filter.sessionId != null) {
    scopeClauses.push("t.session_id = ?");
    scopeParams.push(filter.sessionId);
  }
  if (filter.project != null) {
    scopeClauses.push("p.path = ?");
    scopeParams.push(filter.project);
  }
  const clauses = [...scopeClauses];
  const params = [...scopeParams];
  if (filter.errorsOnly === true) {
    clauses.push("t.is_error = 1");
  }
  const date = dayRangePredicate("t.timestamp", filter.from, filter.to);
  if (date.sql !== "") {
    clauses.push(date.sql);
    params.push(...date.params);
  }
  if (filter.minMs != null) {
    clauses.push("t.duration_ms >= ?");
    params.push(Math.max(0, filter.minMs));
  }
  const summaryDate = sessionDatePredicate("s", filter);
  const summaryClauses = [...scopeClauses, summaryDate.sql].filter((clause) => clause !== "");
  const summaryParams = [...scopeParams, ...summaryDate.params];
  const scanJoins = `
    FROM tool_call t INDEXED BY idx_toolcall_usage
    JOIN session s ON s.id = t.session_id
    ${filter.project == null ? "" : "LEFT JOIN project p ON p.id = s.project_id"}`;
  const pageJoins = `
    FROM tool_call t
    JOIN session s ON s.id = t.session_id
    ${filter.project == null ? "" : "LEFT JOIN project p ON p.id = s.project_id"}`;
  const where = `WHERE ${clauses.join(" AND ")}`;
  const summarySql = `SELECT t.is_error, t.duration_ms
    ${scanJoins}
    WHERE ${summaryClauses.join(" AND ")}`;
  const summary =
    offset === 0
      ? {
          ...cachedRead(db, statementKey(summarySql, summaryParams), () =>
            toolCallSummary(db, summarySql, summaryParams),
          ),
        }
      : null;
  const rowOnlyFilter = filter.errorsOnly === true || date.sql !== "" || filter.minMs != null;
  const total =
    summary != null && !rowOnlyFilter
      ? summary.calls
      : (
          db.query(`SELECT COUNT(*) AS total ${scanJoins} ${where}`).get(...params) as {
            total: number;
          }
        ).total;
  const rows = db
    .query(
      `WITH page AS MATERIALIZED (
         SELECT t.id ${pageJoins} ${where}
         ORDER BY t.timestamp DESC, t.id DESC
         LIMIT ? OFFSET ?
       )
       SELECT t.id, t.session_id, s.title AS session_title, p.path AS project,
              t.tool_name, t.tool_kind,
              t.mcp_server, t.input, t.input_bytes, t.output_preview, t.output_bytes,
              t.is_error, t.has_result, t.duration_ms, t.timestamp, m.seq
       FROM page
       JOIN tool_call t ON t.id = page.id
       JOIN session s ON s.id = t.session_id
       LEFT JOIN project p ON p.id = s.project_id
       LEFT JOIN message m ON m.id = t.message_id
       ORDER BY t.timestamp DESC, t.id DESC`,
    )
    .all(...params, limit, offset) as ToolCallDbRow[];
  return {
    calls: rows.map(({ input, is_error, has_result, ...row }) => ({
      ...row,
      input_preview: input == null ? null : previewHeadTail(input, 500),
      is_error: is_error == null ? null : is_error === 1,
      has_result: has_result == null ? null : has_result === 1,
    })),
    total,
    limit,
    offset,
    summary,
  };
}

function toolCallSummary(
  db: Database,
  sql: string,
  params: readonly (string | number)[],
): ToolCallSummary {
  let calls = 0;
  let errors = 0;
  const durations: number[] = [];
  for (const row of db.query(sql).iterate(...params) as IterableIterator<{
    is_error: number | null;
    duration_ms: number | null;
  }>) {
    calls += 1;
    if (row.is_error === 1) {
      errors += 1;
    }
    if (row.duration_ms != null) {
      durations.push(row.duration_ms);
    }
  }
  return { calls, errors, ...nearestRankPercentiles(Float64Array.from(durations).sort()) };
}

export interface BlockView {
  ordinal: number;
  block_type: string;
  text: string | null;
  tool_name: string | null;
  tool_use_id: string | null;
  tool_input: string | null;
  tool_result: string | null;
}

export interface MessageView {
  seq: number;
  role: string;
  timestamp: string | null;
  model: string | null;
  /** The provider the source recorded for this message, when it says. */
  model_provider: string | null;
  context_tokens: number | null;
  output_tokens: number | null;
  is_sidechain: boolean;
  is_compact_boundary: boolean;
  compact_trigger: string | null;
  compact_pre_tokens: number | null;
  is_compact_summary: boolean;
  blocks: BlockView[];
}

export interface SessionTotals {
  reply_count: number;
  tool_call_count: number;
}

export interface SessionDetail {
  summary: SessionSummary;
  messages: MessageView[];
  subagents: SubagentDetail[];
  totals?: SessionTotals;
  message_offset?: number;
  message_limit?: number | null;
  has_more_messages?: boolean;
}

export interface SubagentDetail extends SessionDetail {
  spawn_tool_use_id: string | null;
  agent_id: string | null;
  agent_type: string | null;
  spawn_depth: number | null;
}

export interface SessionReadOptions {
  messageLimit?: number | null;
  messageOffset?: number | null;
}

export interface SessionOutlineItem {
  seq: number;
  text: string;
  kind: "prompt" | "dosu";
  ordinal: number;
}

interface SessionPromptOutlineRow {
  seq: number;
  text: string;
  raw_meta: string | null;
}

interface SessionDosuOutlineRow {
  seq: number;
  text: string;
  ordinal: number;
}

interface MessageBlockRow {
  message_id: number;
  seq: number;
  role: string | null;
  timestamp: string | null;
  model: string | null;
  providers_json: string | null;
  input_tokens: number | null;
  output_tokens: number | null;
  cache_read_tokens: number | null;
  cache_creation_tokens: number | null;
  raw_meta: string | null;
  block_ordinal: number | null;
  block_type: string | null;
  text: string | null;
  tool_name: string | null;
  tool_use_id: string | null;
  tool_input: string | null;
  tool_result: string | Uint8Array | null;
  tool_result_bytes: number | null;
}

const RESOLVED_BLOCK_TOOL_NAME_SQL = `COALESCE(
  b.tool_name,
  CASE WHEN b.type = 'tool_result' THEN (
    SELECT call.tool_name FROM tool_call call
    WHERE call.session_id = b.session_id AND call.result_block_id = b.id
    LIMIT 1
  ) END
)`;

function sessionSummaryRow(db: Database, id: number): SessionSummaryRow | null {
  return db
    .query(
      `${sessionSummarySelect(
        sessionUserStatePredicateForDatabase(db, "summary_child", true),
      )} WHERE s.id = ?1`,
    )
    .get(id) as SessionSummaryRow | null;
}

function sessionTreeSummaries(
  db: Database,
  id: number,
  summaryRow: SessionSummaryRow,
): SessionSummary[] {
  const descendantRows = db
    .query(
      `${sessionSummarySelect(sessionUserStatePredicateForDatabase(db, "summary_child", true))}
       WHERE s.id IN (
         WITH RECURSIVE subtree(id, depth) AS (
           SELECT detail_child.id, 1
           FROM session detail_child
           WHERE detail_child.parent_session_id = ?1
             AND ${visibleSessionPredicate("detail_child")}
             AND ${sessionUserStatePredicateForDatabase(db, "detail_child", true)}
           UNION ALL
           SELECT child.id, subtree.depth + 1
           FROM session child
           JOIN subtree ON subtree.id = child.parent_session_id
           WHERE subtree.depth < 5
             AND ${visibleSessionPredicate("child")}
             AND ${sessionUserStatePredicateForDatabase(db, "child", true)}
         )
         SELECT id FROM subtree
       )
       ORDER BY COALESCE(s.spawn_depth, 0), s.started_at, s.id`,
    )
    .all(id) as SessionSummaryRow[];
  const titled = withDisplayTitles(db, [summaryRow, ...descendantRows].map(mapSessionSummary));
  return withDosuMcpEvidence(db, titled, true);
}

export interface SessionRefMatch {
  id: number;
  tool: Tool;
  started_at: string | null;
}

export interface SessionRefMatches {
  byId: SessionRefMatch | null;
  bySourceId: SessionRefMatch[];
}

const DECIMAL_ID_ALLOWING_LEGACY_PLUS_SIGN = /^\+?\d+$/;

export function findSessionsByRef(db: Database, ref: string): SessionRefMatches {
  const select = "SELECT id, tool, started_at FROM session";
  const trimmed = ref.trim();
  const id = DECIMAL_ID_ALLOWING_LEGACY_PLUS_SIGN.test(trimmed) ? Number(trimmed) : null;
  return {
    byId:
      id != null && Number.isSafeInteger(id)
        ? (db.query(`${select} WHERE id = ?1`).get(id) as SessionRefMatch | null)
        : null,
    bySourceId: db
      .query(`${select} WHERE source_session_id = ?1 ORDER BY id`)
      .all(ref) as SessionRefMatch[],
  };
}

export function getSessionSummary(db: Database, id: number): SessionSummary | null {
  const summaryRow = sessionSummaryRow(db, id);
  if (summaryRow == null) {
    return null;
  }
  return sessionTreeSummaries(db, id, summaryRow)[0] ?? mapSessionSummary(summaryRow);
}

export function getSession(
  db: Database,
  id: number,
  options: SessionReadOptions = {},
): SessionDetail | null {
  const summaryRow = sessionSummaryRow(db, id);
  if (summaryRow == null) {
    return null;
  }

  const providerOf = messageProviders(summaryRow);
  const messages: MessageView[] = [];
  const messageLimit =
    options.messageLimit != null && options.messageLimit > 0 ? options.messageLimit : null;
  const messageOffset = normalizeOffset(options.messageOffset);
  const rows =
    messageLimit == null
      ? (db
          .query(
            `SELECT m.id AS message_id, m.seq, m.role, m.timestamp, m.model,
                    m.input_tokens, m.output_tokens, m.cache_read_tokens, m.cache_creation_tokens,
                    ${MESSAGE_RAW_META_SQL} AS raw_meta,
                    ${MESSAGE_PROVIDERS_SQL} AS providers_json,
                    b.ordinal AS block_ordinal, b.type AS block_type, b.text,
                    ${RESOLVED_BLOCK_TOOL_NAME_SQL} AS tool_name,
                    b.tool_use_id, b.tool_input, b.tool_result, b.tool_result_bytes
             FROM message m
             LEFT JOIN block b ON b.message_id = m.id
             WHERE m.session_id = ?1
             ORDER BY m.seq, b.ordinal`,
          )
          .all(id) as MessageBlockRow[])
      : (db
          .query(
            `WITH page_message AS (
               SELECT id
               FROM message
               WHERE session_id = ?1
               ORDER BY seq
               LIMIT ?2 OFFSET ?3
             )
             SELECT m.id AS message_id, m.seq, m.role, m.timestamp, m.model,
                    m.input_tokens, m.output_tokens, m.cache_read_tokens, m.cache_creation_tokens,
                    ${MESSAGE_RAW_META_SQL} AS raw_meta,
                    ${MESSAGE_PROVIDERS_SQL} AS providers_json,
                    b.ordinal AS block_ordinal, b.type AS block_type, b.text,
                    ${RESOLVED_BLOCK_TOOL_NAME_SQL} AS tool_name,
                    b.tool_use_id, b.tool_input, b.tool_result, b.tool_result_bytes
             FROM page_message pm
             JOIN message m ON m.id = pm.id
             LEFT JOIN block b ON b.message_id = m.id
             ORDER BY m.seq, b.ordinal`,
          )
          .all(id, messageLimit, messageOffset) as MessageBlockRow[]);

  let currentMessageId: number | null = null;
  for (const row of rows) {
    if (currentMessageId !== row.message_id) {
      currentMessageId = row.message_id;
      const rawMeta = parseMessageRawMeta(row.raw_meta, summaryRow.tool);
      messages.push({
        seq: row.seq,
        role: row.role ?? "unknown",
        timestamp: row.timestamp,
        model: row.model,
        model_provider: providerOf(row.model, row.providers_json),
        context_tokens: contextTokensFromUsage(row),
        output_tokens: row.output_tokens,
        is_sidechain: rawMeta.isSidechain,
        is_compact_boundary: isCompactBoundary(rawMeta),
        compact_trigger: rawMeta.compactTrigger,
        compact_pre_tokens: rawMeta.compactPreTokens,
        is_compact_summary: rawMeta.isCompactSummary,
        blocks: [],
      });
    }
    if (row.block_type != null) {
      messages.at(-1)?.blocks.push({
        ordinal: row.block_ordinal ?? 0,
        block_type: row.block_type,
        text: row.text,
        tool_name: row.tool_name,
        tool_use_id: row.tool_use_id,
        tool_input: row.tool_input,
        tool_result: decodeBlockToolResult(row.tool_result, row.tool_result_bytes),
      });
    }
  }

  const evidenced = sessionTreeSummaries(db, id, summaryRow);
  const rootSummary = evidenced[0] ?? mapSessionSummary(summaryRow);
  const childrenByParent = new Map<number, SessionSummary[]>();
  for (const child of evidenced.slice(1)) {
    if (child.parent_session_id == null) {
      continue;
    }
    const siblings = childrenByParent.get(child.parent_session_id);
    if (siblings == null) {
      childrenByParent.set(child.parent_session_id, [child]);
    } else {
      siblings.push(child);
    }
  }

  return {
    summary: rootSummary,
    messages,
    subagents: buildSubagentDetails(childrenByParent, id, 0, new Set([id])),
    totals: getSessionTotals(db, id),
    message_offset: messageLimit != null ? messageOffset : undefined,
    message_limit: messageLimit,
    has_more_messages:
      messageLimit != null ? messageOffset + messages.length < summaryRow.message_count : undefined,
  };
}

function getSessionTotals(db: Database, id: number): SessionTotals {
  const stored = db
    .query("SELECT reply_count, tool_call_count FROM session WHERE id = ?1")
    .get(id) as { reply_count: number | null; tool_call_count: number | null } | null;
  if (stored != null && stored.reply_count != null && stored.tool_call_count != null) {
    return {
      reply_count: stored.reply_count,
      tool_call_count: stored.tool_call_count,
    };
  }
  const cached = cachedRead(db, statementKey("sessionTotals", [id]), () => {
    const row = db
      .query(
        `SELECT
           (SELECT COUNT(*) FROM message m
             WHERE m.session_id = ?1 AND m.role = 'assistant'
               AND EXISTS (
                 SELECT 1 FROM block b
                 WHERE b.message_id = m.id
                   AND (b.type IN ('tool_use', 'tool_result')
                        OR (b.type IN ('text', 'thinking') AND TRIM(COALESCE(b.text, '')) <> ''))
               )
           ) AS reply_count,
           (SELECT COUNT(*) FROM block b
             WHERE b.session_id = ?1 AND b.type = 'tool_use'
           ) AS tool_call_count`,
      )
      .get(id) as { reply_count: number; tool_call_count: number } | null;
    return {
      reply_count: row?.reply_count ?? 0,
      tool_call_count: row?.tool_call_count ?? 0,
    };
  });
  return { ...cached };
}

export function getSessionOutline(db: Database, id: number): SessionOutlineItem[] | null {
  const session = db.query("SELECT 1 AS present FROM session WHERE id = ?1").get(id);
  if (session == null) {
    return null;
  }
  const promptRows = db
    .query(
      `SELECT m.seq,
              (
                SELECT SUBSTR(b.text, 1, 240)
                FROM block b
                WHERE b.message_id = m.id AND b.type = 'text'
                  AND TRIM(COALESCE(b.text, '')) != ''
                ORDER BY b.ordinal
                LIMIT 1
              ) AS text,
              ${MESSAGE_RAW_META_SQL} AS raw_meta
       FROM message m
       WHERE m.session_id = ?1 AND m.role = 'user'
         AND EXISTS (
           SELECT 1
           FROM block b
           WHERE b.message_id = m.id AND b.type = 'text'
             AND TRIM(COALESCE(b.text, '')) != ''
         )
       ORDER BY m.seq`,
    )
    .all(id) as SessionPromptOutlineRow[];
  const serverPlaceholders = CONFIRMED_DOSU_SERVER_IDS.map(() => "?").join(", ");
  const dosuRows = db
    .query(
      `SELECT m.seq, COALESCE(NULLIF(tc.tool_base_name, ''), tc.tool_name) AS text, tc.ordinal
       FROM tool_call tc
       JOIN message m ON m.id = tc.message_id
       WHERE tc.session_id = ?1
         AND tc.tool_kind = 'mcp'
         AND tc.mcp_server IN (${serverPlaceholders})
       ORDER BY m.seq, tc.ordinal`,
    )
    .all(id, ...CONFIRMED_DOSU_SERVER_IDS) as SessionDosuOutlineRow[];
  const prompts: SessionOutlineItem[] = promptRows
    .filter((row) => !parseMessageRawMeta(row.raw_meta).isCompactSummary)
    .map(({ seq, text }) => ({ seq, text, kind: "prompt", ordinal: -1 }));
  const dosuCalls: SessionOutlineItem[] = dosuRows.map(({ seq, text, ordinal }) => ({
    seq,
    text,
    kind: "dosu",
    ordinal,
  }));
  return [...prompts, ...dosuCalls].sort(
    (left, right) => left.seq - right.seq || left.ordinal - right.ordinal,
  );
}

export interface SessionIngestIssue {
  id: number;
  code: string;
  line_no: number | null;
  error: string;
  raw_line: string | null;
  created_at: string | null;
}

export function sessionIngestIssues(db: Database, sessionId: number): SessionIngestIssue[] | null {
  const session = db.query("SELECT source_path FROM session WHERE id = ?1").get(sessionId) as {
    source_path: string | null;
  } | null;
  if (session == null) {
    return null;
  }
  if (session.source_path == null) {
    return [];
  }
  return db
    .query(
      `SELECT id, code, line_no, error, raw_line, created_at
       FROM ingest_issue WHERE source_path = ?1 ORDER BY id`,
    )
    .all(session.source_path) as SessionIngestIssue[];
}

function buildSubagentDetails(
  childrenByParent: Map<number, SessionSummary[]>,
  parentId: number,
  depth: number,
  seen: Set<number>,
): SubagentDetail[] {
  if (depth >= 5) {
    return [];
  }
  const details: SubagentDetail[] = [];
  for (const summary of childrenByParent.get(parentId) ?? []) {
    if (seen.has(summary.id)) {
      continue;
    }
    const nextSeen = new Set(seen);
    nextSeen.add(summary.id);
    details.push({
      summary,
      messages: [],
      subagents: buildSubagentDetails(childrenByParent, summary.id, depth + 1, nextSeen),
      spawn_tool_use_id: summary.spawn_tool_use_id,
      agent_id: summary.agent_id,
      agent_type: summary.agent_type,
      spawn_depth: summary.spawn_depth,
    });
  }
  return details;
}

export interface ProjectSummary {
  id: number;
  path: string;
  name: string | null;
  sessions: number;
  usage_sessions: number;
  estimated_cost_usd: number;
  last_seen_at: string | null;
  is_worktree: boolean;
  root_path: string | null;
  worktree_label: string | null;
  worktree_tool: string | null;
  root_source: string | null;
  worktree_count: number;
  session_tools: string[];
}

interface ProjectSummaryRow extends Omit<ProjectSummary, "is_worktree" | "session_tools"> {
  is_worktree: number;
  session_tools: string | null;
}

export function listProjects(db: Database): ProjectSummary[] {
  const visibleSession = sessionUserStatePredicateForDatabase(db, "s");
  const rows = db
    .query(
      `SELECT p.id, p.path, p.name,
              COALESCE(SUM(CASE WHEN s.is_subagent = 0 THEN 1 ELSE 0 END), 0) AS sessions,
              COALESCE(SUM(CASE WHEN s.is_subagent = 0 AND ${sessionUsageAvailableSql("s")}
                                THEN 1 ELSE 0 END), 0) AS usage_sessions,
              COALESCE(SUM(s.estimated_cost_usd), 0.0) AS estimated_cost_usd,
              MAX(s.ended_at) AS last_seen_at,
              p.is_worktree, p.root_path, p.worktree_label, p.worktree_tool, p.root_source,
              (SELECT COUNT(*)
               FROM project child
               WHERE child.is_worktree = 1 AND child.root_path = p.path) AS worktree_count,
              GROUP_CONCAT(DISTINCT s.tool) AS session_tools
       FROM project p
       LEFT JOIN session s
         ON s.project_id = p.id
        AND ${visibleSessionPredicate("s")}
        AND ${visibleSession}
       GROUP BY p.id, p.path, p.name
       ORDER BY sessions DESC, p.path ASC`,
    )
    .all() as ProjectSummaryRow[];
  return rows.map((row) => ({
    ...row,
    is_worktree: row.is_worktree !== 0,
    session_tools:
      row.session_tools
        ?.split(",")
        .map((tool) => tool.trim())
        .filter((tool) => tool !== "")
        .sort() ?? [],
  }));
}

function mapSessionSummary(row: SessionSummaryRow): SessionSummary {
  const {
    reasoning_effort_levels_json: levelsJson,
    cost_usage_json: costUsage,
    providers_json: _providers,
    ...summary
  } = row;
  const usage = JSON.parse(costUsage) as { reported: string[]; other: number; models: string[] };
  return {
    ...summary,
    cost_source: costSourceFor(usage.reported, usage.other),
    model_provider: sessionProvider(row),
    model_routes: sessionModelRoutes(row, usage.models),
    reasoning_effort_levels: parseReasoningEffortLevels(levelsJson),
    usage_available: row.usage_available !== 0,
    is_user_archived: row.is_user_archived !== 0,
    is_archived: row.is_archived !== 0,
    is_subagent: row.is_subagent !== 0,
  };
}

interface DosuMcpEvidenceRow {
  root_id: number;
  direct_calls: number;
  tree_calls: number;
}

function withDosuMcpEvidence(
  db: Database,
  sessions: SessionSummary[],
  includeArchived: boolean,
): SessionSummary[] {
  const flattened = flattenSessionSummaries(sessions);
  if (flattened.length === 0) {
    return sessions;
  }
  const ids = [...new Set(flattened.map((session) => session.id))];
  const serverPlaceholders = CONFIRMED_DOSU_SERVER_IDS.map(() => "?").join(", ");
  const rootVisibility = sessionUserStatePredicateForDatabase(db, "s", includeArchived);
  const childVisibility = sessionUserStatePredicateForDatabase(db, "child", includeArchived);
  const rows = db
    .query(
      `WITH RECURSIVE subtree(root_id, session_id, depth) AS (
         SELECT s.id, s.id, 0
         FROM session s
         WHERE s.id IN (SELECT value FROM json_each(?))
           AND ${visibleSessionPredicate("s")}
           AND ${rootVisibility}
         UNION ALL
         SELECT subtree.root_id, child.id, subtree.depth + 1
         FROM session child
         JOIN subtree ON child.parent_session_id = subtree.session_id
         WHERE subtree.depth < 5
           AND ${visibleSessionPredicate("child")}
           AND ${childVisibility}
       ),
       evidence AS (
         SELECT subtree.root_id, subtree.depth
         FROM subtree
         JOIN tool_call tc ON tc.session_id = subtree.session_id
         WHERE tc.tool_kind = 'mcp'
           AND tc.mcp_server IN (${serverPlaceholders})
       )
       SELECT root_id,
              SUM(CASE WHEN depth = 0 THEN 1 ELSE 0 END) AS direct_calls,
              COUNT(*) AS tree_calls
       FROM evidence
       GROUP BY root_id`,
    )
    .all(JSON.stringify(ids), ...CONFIRMED_DOSU_SERVER_IDS) as DosuMcpEvidenceRow[];
  const byId = new Map(rows.map((row) => [row.root_id, row]));

  const enrich = (session: SessionSummary): SessionSummary => {
    const evidence = byId.get(session.id);
    const subagents = session.subagents?.map(enrich);
    return {
      ...session,
      dosu_mcp_direct_calls: evidence?.direct_calls ?? 0,
      dosu_mcp_tree_calls: evidence?.tree_calls ?? 0,
      ...(subagents == null ? {} : { subagents }),
    };
  };
  return sessions.map(enrich);
}

function flattenSessionSummaries(sessions: SessionSummary[]): SessionSummary[] {
  const flattened: SessionSummary[] = [];
  const visit = (session: SessionSummary) => {
    flattened.push(session);
    for (const subagent of session.subagents ?? []) {
      visit(subagent);
    }
  };
  for (const session of sessions) {
    visit(session);
  }
  return flattened;
}

function parseReasoningEffortLevels(value: string | null | undefined): string[] {
  if (value == null || value.trim() === "") {
    return [];
  }
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((level): level is string => typeof level === "string" && level !== "")
      : [];
  } catch {
    return [];
  }
}

function withDisplayTitles(db: Database, sessions: SessionSummary[]): SessionSummary[] {
  if (sessions.length === 0) {
    return sessions;
  }
  const placeholders = sessions.map(() => "?").join(", ");
  const ids = sessions.map((session) => session.id);
  // Pass 1 takes only the first plausible candidate per session. CROSS JOIN +
  // INDEXED BY pin the plan to messages -> blocks; otherwise SQLite starts from
  // every text block in the archive.
  const firstCandidates = db
    .query(
      `SELECT s.id AS session_id, s.is_subagent,
              (SELECT b.text
               FROM message m
               CROSS JOIN block b INDEXED BY idx_block_message ON b.message_id = m.id
               WHERE m.session_id = s.id
                 AND m.role = 'user'
                 AND ${HUMAN_TITLE_MESSAGE_SQL}
                 AND b.type = 'text'
                 AND b.text IS NOT NULL
                 AND TRIM(b.text) != ''
                 AND NOT (${AGENT_CONTEXT_SQL})
               ORDER BY m.seq, b.ordinal
               LIMIT 1) AS text
       FROM session s
       WHERE s.id IN (${placeholders})`,
    )
    .all(...ids) as { session_id: number; is_subagent: number; text: string | null }[];
  const titleBySession = new Map<number, string>();
  const needFullScan: number[] = [];
  for (const row of firstCandidates) {
    if (row.text == null) {
      continue;
    }
    const title = readableUserTitle(row.text, row.is_subagent !== 0);
    if (title != null) {
      titleBySession.set(row.session_id, title);
    } else {
      needFullScan.push(row.session_id);
    }
  }
  if (needFullScan.length > 0) {
    const scanPlaceholders = needFullScan.map(() => "?").join(", ");
    const rows = db
      .query(
        `SELECT m.session_id AS session_id, s.is_subagent, b.text
         FROM message m
         JOIN session s ON s.id = m.session_id
         CROSS JOIN block b INDEXED BY idx_block_message ON b.message_id = m.id
         WHERE m.session_id IN (${scanPlaceholders})
           AND m.role = 'user'
           AND ${HUMAN_TITLE_MESSAGE_SQL}
           AND b.type = 'text'
           AND b.text IS NOT NULL
           AND TRIM(b.text) != ''
         ORDER BY m.session_id, m.seq, b.ordinal`,
      )
      .all(...needFullScan) as { session_id: number; is_subagent: number; text: string }[];
    for (const row of rows) {
      if (titleBySession.has(row.session_id)) {
        continue;
      }
      const title = readableUserTitle(row.text, row.is_subagent !== 0);
      if (title != null) {
        titleBySession.set(row.session_id, title);
      }
    }
  }
  return sessions.map((session) => {
    const title =
      titleBySession.get(session.id) ?? readableUserTitle(session.title, session.is_subagent);
    // Always replace the parser fallback. In Codex logs the first normalized
    // "user" row can be a developer prompt rather than something a human typed.
    return { ...session, title };
  });
}

function readableUserTitle(text: string | null | undefined, isSubagent: boolean): string | null {
  if (text == null) {
    return null;
  }
  const trimmed = stripAnsi(text).trim();
  if (trimmed === "") {
    return null;
  }
  if (isSubagent) {
    const task = subagentTaskTitle(trimmed);
    if (task != null) {
      return task;
    }
  }
  if (isAgentContextText(trimmed)) {
    return null;
  }
  const prompt = CURSOR_USER_QUERY.exec(trimmed)?.[1] ?? trimmed;
  return prompt === "" ? null : preview(prompt.replace(/\s+/g, " "), 180);
}

const CURSOR_USER_QUERY =
  /^(?:<timestamp>[^<]*<\/timestamp>\s*)?<user_query>\s*([\s\S]*?)\s*<\/user_query>/;

function subagentTaskTitle(text: string): string | null {
  if (/^<teammate-message\b/i.test(text)) {
    const summary = tagAttribute(text, "summary");
    return summary == null ? null : preview(summary.replace(/\s+/g, " ").trim(), 180);
  }
  if (!/^<fork-boilerplate>/i.test(text)) {
    return null;
  }
  const marker = /Your directive:\s*/i.exec(text);
  if (marker == null) {
    return null;
  }
  const directive = text.slice(marker.index + marker[0].length).trim();
  const firstSection = directive.split(/\n\s*\n(?=[A-Z][A-Z /-]{2,}:)/)[0] ?? directive;
  const normalized = firstSection.replace(/\s+/g, " ").trim();
  return normalized === "" ? null : preview(normalized, 180);
}

// Codex stores developer messages as user rows, so check the raw payload role.
// Claude parent files can hold copied sidechain rows that belong to child
// agents, and compact summaries are machine continuations, not prompts.
const HUMAN_TITLE_MESSAGE_SQL = `
  COALESCE(json_extract(${MESSAGE_METADATA_SQL}, '$.payload.role'), 'user') = 'user'
  AND COALESCE(json_extract(${MESSAGE_METADATA_SQL}, '$.isCompactSummary'), 0) != 1
  AND (
    s.is_subagent = 1
    OR COALESCE(json_extract(${MESSAGE_METADATA_SQL}, '$.isSidechain'), 0) != 1
  )
`;

type AgentContextMarker =
  | { match: "prefix"; text: string }
  | { match: "casePrefix"; text: string }
  | { match: "contains"; text: string };

const AGENT_CONTEXT_MARKERS: readonly AgentContextMarker[] = [
  { match: "prefix", text: "<permissions instructions>" },
  { match: "prefix", text: "<local-command-caveat>" },
  { match: "prefix", text: "<local-command-stdout>" },
  { match: "prefix", text: "<local-command-stderr>" },
  { match: "prefix", text: "<local-command-output>" },
  { match: "prefix", text: "<command-name>" },
  { match: "contains", text: "<environment_context>" },
  { match: "casePrefix", text: "# AGENTS.md instructions" },
  { match: "contains", text: "<INSTRUCTIONS>" },
  { match: "prefix", text: "The following is the Codex agent history" },
  { match: "prefix", text: "Use prior reviews as context" },
  { match: "prefix", text: "<system_reminder>" },
];

const AGENT_CONTEXT_PATTERNS_NOT_SKIPPED_IN_SQL: readonly RegExp[] = [
  /^<teammate-message\b/i,
  /^<fork-boilerplate>/i,
  /^You are\s+[`'"]?\/?root[`'"]?,\s+the primary agent\b/i,
  /^<(?:multi_agent_mode|collaboration_mode|skills_instructions|apps_instructions|plugins_instructions|recommended_plugins)>/i,
];

export const AGENT_CONTEXT_SQL = AGENT_CONTEXT_MARKERS.map(agentContextMarkerSql).join(" OR ");

function agentContextMarkerSql(marker: AgentContextMarker): string {
  switch (marker.match) {
    case "prefix":
      return `LTRIM(b.text) LIKE '${sqlLikeLiteral(marker.text)}%' ESCAPE '\\'`;
    case "casePrefix":
      return `LTRIM(b.text) GLOB '${sqlGlobLiteral(marker.text)}*'`;
    case "contains":
      return `b.text GLOB '*${sqlGlobLiteral(marker.text)}*'`;
  }
}

function sqlLikeLiteral(text: string): string {
  return text.replace(/'/g, "''").replace(/[\\%_]/g, "\\$&");
}

function sqlGlobLiteral(text: string): string {
  return text.replace(/'/g, "''").replace(/[*?[]/g, "[$&]");
}

const agentContextMarkerMatchers = AGENT_CONTEXT_MARKERS.map(agentContextMarkerMatcher);

function agentContextMarkerMatcher(marker: AgentContextMarker): (text: string) => boolean {
  switch (marker.match) {
    case "prefix": {
      const pattern = new RegExp(`^${regExpLiteral(marker.text)}`, "i");
      return (text) => pattern.test(text);
    }
    case "casePrefix":
      return (text) => text.startsWith(marker.text);
    case "contains":
      return (text) => text.includes(marker.text);
  }
}

export function isAgentContextText(text: string): boolean {
  const trimmed = text.trimStart();
  return (
    agentContextMarkerMatchers.some((matches) => matches(trimmed)) ||
    AGENT_CONTEXT_PATTERNS_NOT_SKIPPED_IN_SQL.some((pattern) => pattern.test(trimmed))
  );
}

function stripAnsi(value: string): string {
  const pattern = `${String.fromCharCode(27)}\\[[0-?]*[ -/]*[@-~]`;
  return value.replace(new RegExp(pattern, "g"), "");
}

function tagAttribute(value: string, name: string): string | null {
  const escapedName = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`${escapedName}="([^"]*)"`, "i");
  return value.match(pattern)?.[1] ?? null;
}

function withNestedSubagents(
  db: Database,
  sessions: SessionSummary[],
  includeArchived: boolean,
): SessionSummary[] {
  if (sessions.length === 0) {
    return sessions;
  }
  const placeholders = sessions.map(() => "?").join(", ");
  const summaryVisibility = sessionUserStatePredicateForDatabase(
    db,
    "summary_child",
    includeArchived,
  );
  const nestedVisibility = sessionUserStatePredicateForDatabase(
    db,
    "nested_child",
    includeArchived,
  );
  const childVisibility = sessionUserStatePredicateForDatabase(db, "child", includeArchived);
  const rows = db
    .query(
      `${sessionSummarySelect(summaryVisibility)}
       WHERE s.id IN (
         WITH RECURSIVE subtree(id) AS (
           SELECT nested_child.id
           FROM session nested_child
           WHERE nested_child.is_subagent = 1
             AND nested_child.parent_session_id IN (${placeholders})
             AND ${visibleSessionPredicate("nested_child")}
             AND ${nestedVisibility}
           UNION ALL
           SELECT child.id
           FROM session child
           JOIN subtree parent ON parent.id = child.parent_session_id
           WHERE child.is_subagent = 1
             AND ${visibleSessionPredicate("child")}
             AND ${childVisibility}
         )
         SELECT id FROM subtree
       )
       ORDER BY COALESCE(s.spawn_depth, 0), s.started_at, s.id`,
    )
    .all(...sessions.map((session) => session.id)) as SessionSummaryRow[];
  if (rows.length === 0) {
    return sessions;
  }

  const childrenByParent = new Map<number, SessionSummary[]>();
  for (const child of withDisplayTitles(db, rows.map(mapSessionSummary))) {
    if (child.parent_session_id == null) {
      continue;
    }
    const siblings = childrenByParent.get(child.parent_session_id);
    if (siblings == null) {
      childrenByParent.set(child.parent_session_id, [child]);
    } else {
      siblings.push(child);
    }
  }

  const attach = (session: SessionSummary, depth: number, seen: Set<number>): SessionSummary => {
    if (depth >= 5 || seen.has(session.id)) {
      return session;
    }
    const nextSeen = new Set(seen);
    nextSeen.add(session.id);
    const children = (childrenByParent.get(session.id) ?? []).map((child) =>
      attach(child, depth + 1, nextSeen),
    );
    return children.length === 0 ? session : { ...session, subagents: children };
  };

  return sessions.map((session) => attach(session, 0, new Set()));
}

function repoPredicate(repo: string | readonly string[]): { sql: string; params: string[] } {
  const key = "COALESCE(p.root_path, p.path, '')";
  if (typeof repo === "string") {
    return { sql: `${key} = ?`, params: [repo] };
  }
  return repo.length === 0
    ? { sql: "0", params: [] }
    : { sql: `${key} IN (${repo.map(() => "?").join(", ")})`, params: [...repo] };
}

function normalizeLimit(
  value: number | null | undefined,
  fallback: number,
  maximum = Number.MAX_SAFE_INTEGER,
): number {
  return value != null && Number.isFinite(value) && value > 0
    ? Math.min(Math.floor(value), maximum)
    : fallback;
}

function normalizeOffset(value: number | null | undefined): number {
  return value != null && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}
