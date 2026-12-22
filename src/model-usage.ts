import type { Database } from "bun:sqlite";
import {
  type CostParts,
  defaultPricing,
  estimateCostParts,
  isPriceable,
  isPriceTier,
  type Price,
  type PriceTier,
  requestPriceTier,
} from "./cost.ts";
import { withImmediateTransaction } from "./db.ts";
import { asInteger, asString, isObject } from "./json.ts";
import { MESSAGE_METADATA_SQL } from "./message-storage.ts";
import { type CostSource, emptyUsage, type Json, type TokenUsage } from "./model.ts";
import { isRecordedModel, mostUsedModel } from "./model-identity.ts";
import { compareCodePoints } from "./order.ts";
import { queryRow, queryRows, runStatement } from "./sqlite-statements.ts";

// Bump when a rate is removed or when requestPriceTier assigns a different tier
// to a recorded request. Repricing reuses the stored rows, tier included, and
// incremental checkpoints written under another version are discarded.
export const MODEL_USAGE_FORMAT_VERSION = 5;

export interface ModelUsageRow {
  model: string;
  tier: PriceTier;
  requests: number;
  usage: TokenUsage;
  reportedCostUsd: number | null;
}

interface SessionTotalsRow {
  tool: string;
  model: string | null;
  raw_meta: string | null;
  total_input_tokens: number;
  total_output_tokens: number;
  total_cache_read_tokens: number;
  total_cache_creation_tokens: number;
  total_cache_creation_1h_tokens: number;
}

interface BilledMessageRow {
  model: string | null;
  input_tokens: number | null;
  output_tokens: number | null;
  cache_read_tokens: number | null;
  cache_creation_tokens: number | null;
  usage_json: string | null;
  reported_cost: number | null;
}

export function deriveModelUsage(db: Database, sessionId: number): ModelUsageRow[] | null {
  const session = queryRow<SessionTotalsRow>(
    db,
    `SELECT tool, model, raw_meta, total_input_tokens, total_output_tokens, total_cache_read_tokens,
            total_cache_creation_tokens, total_cache_creation_1h_tokens
       FROM session WHERE id = ?1`,
    [sessionId],
  );
  if (session == null) {
    return null;
  }
  const sessionModel = session.model ?? "";
  const totals = sessionTotals(session);
  if (session.tool === "copilot" || session.tool === "hermes") {
    // Copilot records input and cache usage only as per-model session
    // totals, and Hermes records all of its usage that way, so the parser
    // keeps them in raw_meta.modelUsage. Splitting them from per-response
    // output would charge every model's input to one.
    const rows = copilotModelUsage(session.raw_meta);
    if (rows != null) {
      return rows;
    }
  }
  const messages = queryRows<BilledMessageRow>(
    db,
    `SELECT model, input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens,
            CASE WHEN ?2 = 'claude_code' THEN json_extract(${MESSAGE_METADATA_SQL}, '$.message.usage')
                 WHEN ?2 = 'pi' AND json_valid(${MESSAGE_METADATA_SQL}) THEN json_object(
                   'cache_creation', json_object('ephemeral_1h_input_tokens', COALESCE(
                     json_extract(${MESSAGE_METADATA_SQL}, '$.message.usage.cacheWrite1h'),
                     json_extract(${MESSAGE_METADATA_SQL}, '$.usage.cacheWrite1h'), 0)))
            END AS usage_json,
            CASE WHEN ?2 = 'opencode' AND json_valid(${MESSAGE_METADATA_SQL}) THEN json_extract(${MESSAGE_METADATA_SQL}, '$.cost')
                 WHEN ?2 = 'atif' AND json_valid(${MESSAGE_METADATA_SQL}) THEN json_extract(${MESSAGE_METADATA_SQL}, '$.metrics.cost_usd')
                 WHEN ?2 = 'pi' AND json_valid(${MESSAGE_METADATA_SQL}) THEN COALESCE(
                   json_extract(${MESSAGE_METADATA_SQL}, '$.message.usage.cost.total'),
                   json_extract(${MESSAGE_METADATA_SQL}, '$.usage.cost.total'))
            END AS reported_cost
       FROM message m
      WHERE session_id = ?1
        AND (input_tokens IS NOT NULL OR output_tokens IS NOT NULL
             OR cache_read_tokens IS NOT NULL OR cache_creation_tokens IS NOT NULL
             -- An ATIF step can record a cost without token counts.
             OR (?2 = 'atif' AND json_valid(${MESSAGE_METADATA_SQL})
                 AND json_extract(${MESSAGE_METADATA_SQL}, '$.metrics.cost_usd') IS NOT NULL))
      ORDER BY seq`,
    [sessionId, session.tool],
  );

  const groups = new Map<string, ModelUsageRow>();
  const reportedByGroup = new Map<string, number>();
  const billed = emptyUsage();
  let unpricedReportedTotal = 0;
  let sawReported = false;
  for (const message of messages) {
    const recorded = parseUsageJson(message.usage_json);
    const cacheCreation = message.cache_creation_tokens ?? 0;
    const usage: TokenUsage = {
      input: message.input_tokens ?? 0,
      output: message.output_tokens ?? 0,
      cacheRead: message.cache_read_tokens ?? 0,
      cacheCreation,
      cacheCreation1h: Math.min(Math.max(0, recorded.cacheCreation1h), Math.max(0, cacheCreation)),
      reasoning: 0,
    };
    const model = isRecordedModel(message.model) ? message.model : sessionModel;
    const tier = requestPriceTier(model, usage, recorded.speed);
    addUsage(groups, model, tier, usage, 1);
    addTokens(billed, usage);
    const reported =
      typeof message.reported_cost === "number" && message.reported_cost > 0
        ? message.reported_cost
        : 0;
    sawReported ||= reported > 0;
    if (!isPriceableModel(model)) {
      unpricedReportedTotal += reported;
    }
    reportedByGroup.set(key(model, tier), (reportedByGroup.get(key(model, tier)) ?? 0) + reported);
  }

  const residual = subtractUsage(totals, billed);
  const single =
    groups.size === 0 || (groups.size === 1 && groups.has(key(sessionModel, "standard")));
  if (single || !isNonNegative(residual)) {
    const runCost = session.tool === "atif" && !sawReported ? atifRunCost(session.raw_meta) : 0;
    return [
      {
        model: sessionModel,
        tier: "standard",
        requests: messages.length,
        usage: totals,
        reportedCostUsd: reportedFallback(sessionModel, unpricedReportedTotal || runCost),
      },
    ];
  }
  if (!isZero(residual)) {
    addUsage(groups, sessionModel, "standard", residual, 0);
  }
  return [...groups.values()]
    .map((row) => ({
      ...row,
      reportedCostUsd: reportedFallback(
        row.model,
        reportedByGroup.get(key(row.model, row.tier)) ?? 0,
      ),
    }))
    .sort(compareRows);
}

export function writeModelUsageRows(
  db: Database,
  sessionId: number,
  rows: readonly ModelUsageRow[],
): void {
  runStatement(db, "DELETE FROM session_model_usage WHERE session_id = ?1", [sessionId]);
  const insert = db.prepare(
    `INSERT INTO session_model_usage(
       session_id, model, tier, requests, input_tokens, output_tokens, cache_read_tokens,
       cache_creation_tokens, cache_creation_1h_tokens, format_version, reported_cost_usd
     )
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)`,
  );
  try {
    for (const row of rows) {
      insert.run(
        sessionId,
        row.model,
        row.tier,
        row.requests,
        row.usage.input,
        row.usage.output,
        row.usage.cacheRead,
        row.usage.cacheCreation,
        row.usage.cacheCreation1h,
        MODEL_USAGE_FORMAT_VERSION,
        row.reportedCostUsd,
      );
    }
  } finally {
    insert.finalize();
  }
}

export function materializeModelUsage(db: Database, sessionId: number): ModelUsageRow[] {
  const rows = deriveModelUsage(db, sessionId) ?? [];
  writeModelUsageRows(db, sessionId, rows);
  return rows;
}

function relabelClaudeSession(db: Database, sessionId: number): void {
  const requests = queryRows<{ model: string; requests: number }>(
    db,
    `SELECT m.model, COUNT(DISTINCT COALESCE(
              CASE WHEN json_valid(${MESSAGE_METADATA_SQL})
                THEN json_extract(${MESSAGE_METADATA_SQL}, '$.message.id') END, m.id)) AS requests
       FROM message m JOIN session s ON s.id = m.session_id
      WHERE m.session_id = ?1 AND s.tool = 'claude_code' AND m.model IS NOT NULL
      GROUP BY m.model`,
    [sessionId],
  );
  const model = mostUsedModel(requests.map((row) => [row.model, row.requests]));
  if (model != null) {
    runStatement(
      db,
      "UPDATE session SET model = ?2, peak_context_tokens = NULL WHERE id = ?1 AND model IS NOT ?2",
      [sessionId, model],
    );
  }
}

export function materializeMissingModelUsage(
  db: Database,
  prepare?: (sessionId: number) => void,
): number {
  const stale = (): number[] =>
    queryRows<{ id: number }>(
      db,
      `SELECT s.id FROM session s
        WHERE NOT EXISTS (
          SELECT 1 FROM session_model_usage u
           WHERE u.session_id = s.id AND u.format_version = ?1
        )
        ORDER BY s.id`,
      [MODEL_USAGE_FORMAT_VERSION],
    ).map((row) => row.id);
  if (stale().length === 0) {
    return 0;
  }
  return withImmediateTransaction(db, () => {
    const ids = stale();
    if (prepare != null) {
      for (const id of ids) {
        prepare(id);
      }
    }
    for (const id of ids) {
      relabelClaudeSession(db, id);
      materializeModelUsage(db, id);
    }
    return ids.length;
  });
}

export function modelUsageForScope(
  db: Database,
  scopeCte: string,
  params: (string | number)[],
): Map<number, ModelUsageRow[]> {
  const rows = queryRows<{
    session_id: number;
    model: string;
    tier: string;
    requests: number;
    input_tokens: number;
    output_tokens: number;
    cache_read_tokens: number;
    cache_creation_tokens: number;
    cache_creation_1h_tokens: number;
    reported_cost_usd: number | null;
  }>(
    db,
    `${scopeCte}
       SELECT u.session_id, u.model, u.tier, u.requests, u.input_tokens, u.output_tokens,
              u.cache_read_tokens, u.cache_creation_tokens, u.cache_creation_1h_tokens,
              u.reported_cost_usd
         FROM scoped_session fs
         JOIN session_model_usage u ON u.session_id = fs.id`,
    params,
  );
  const bySession = new Map<number, ModelUsageRow[]>();
  for (const row of rows) {
    const list = bySession.get(row.session_id) ?? [];
    list.push({
      model: row.model,
      tier: isPriceTier(row.tier) ? row.tier : "standard",
      requests: row.requests,
      usage: {
        input: row.input_tokens,
        output: row.output_tokens,
        cacheRead: row.cache_read_tokens,
        cacheCreation: row.cache_creation_tokens,
        cacheCreation1h: row.cache_creation_1h_tokens,
        reasoning: 0,
      },
      reportedCostUsd: row.reported_cost_usd,
    });
    bySession.set(row.session_id, list);
  }
  return bySession;
}

export interface SessionCostParts extends CostParts {
  reported: number;
}

export function sessionCostParts(
  rows: ModelUsageRow[] | undefined,
  fallback: { model: string | null; usage: TokenUsage },
  pricing: ReadonlyMap<string, Price> = defaultPricing(),
): SessionCostParts {
  if (rows == null || rows.length === 0) {
    return { ...estimateCostParts(fallback.model, fallback.usage, pricing), reported: 0 };
  }
  const total: SessionCostParts = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheCreation: 0,
    reported: 0,
  };
  for (const row of rows) {
    const parts = estimateCostParts(
      row.model === "" && row.reportedCostUsd == null ? fallback.model : row.model || null,
      row.usage,
      pricing,
      row.tier,
    );
    total.input += parts.input;
    total.output += parts.output;
    total.cacheRead += parts.cacheRead;
    total.cacheCreation += parts.cacheCreation;
    if (reportedCostApplies(row.model, row.reportedCostUsd)) {
      total.reported += row.reportedCostUsd;
    }
  }
  return total;
}

export function reportedCostApplies(
  model: string,
  reportedCostUsd: number | null,
): reportedCostUsd is number {
  return reportedCostUsd != null && !isPriceableModel(model);
}

export function costSourceFor(reportedModels: readonly string[], otherRows: number): CostSource {
  const reported = reportedModels.filter((model) => reportedCostApplies(model, 0)).length;
  const decant = otherRows + (reportedModels.length - reported);
  if (reported === 0) {
    return "decant";
  }
  return decant === 0 ? "reported" : "mixed";
}

export function totalCost(parts: SessionCostParts): number {
  return parts.input + parts.output + parts.cacheRead + parts.cacheCreation + parts.reported;
}

function copilotModelUsage(rawMeta: string | null): ModelUsageRow[] | null {
  if (rawMeta == null) {
    return null;
  }
  let parsed: Json;
  try {
    parsed = JSON.parse(rawMeta) as Json;
  } catch {
    return null;
  }
  const entries = isObject(parsed) ? parsed.modelUsage : undefined;
  if (!Array.isArray(entries) || entries.length === 0) {
    return null;
  }
  const rows: ModelUsageRow[] = [];
  for (const entry of entries) {
    if (!isObject(entry)) {
      return null;
    }
    rows.push({
      model: asString(entry.model) ?? "",
      tier: "standard",
      requests: asInteger(entry.requests) ?? 0,
      usage: {
        input: asInteger(entry.input) ?? 0,
        output: asInteger(entry.output) ?? 0,
        cacheRead: asInteger(entry.cacheRead) ?? 0,
        cacheCreation: asInteger(entry.cacheCreation) ?? 0,
        cacheCreation1h: 0,
        reasoning: 0,
      },
      reportedCostUsd: null,
    });
  }
  return rows.sort(compareRows);
}

function sessionTotals(session: SessionTotalsRow): TokenUsage {
  return {
    input: session.total_input_tokens,
    output: session.total_output_tokens,
    cacheRead: session.total_cache_read_tokens,
    cacheCreation: session.total_cache_creation_tokens,
    cacheCreation1h: session.total_cache_creation_1h_tokens,
    reasoning: 0,
  };
}

function atifRunCost(rawMeta: string | null): number {
  let meta: unknown;
  try {
    meta = rawMeta == null ? null : JSON.parse(rawMeta);
  } catch {
    return 0;
  }
  if (!isObject(meta) || !isObject(meta.final_metrics)) {
    return 0;
  }
  const final = meta.final_metrics;
  const extra = isObject(final.extra) ? final.extra : {};
  const positive = (value: unknown): number =>
    typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
  if (isObject(extra.session_metrics)) {
    return positive(extra.session_metrics.total_cost_usd);
  }
  if (
    extra.includes_subagents === true ||
    meta.embeddedSubagents != null ||
    meta.subagentFileRefs != null
  ) {
    return 0;
  }
  return positive(final.total_cost_usd);
}

/** The source's recorded cost stands in only where Decant has no rate. A
 * recorded zero is a subscription placeholder (OpenCode writes 0 for
 * coding-plan routes), not a free model, so it stays unpriced. */
function reportedFallback(model: string, reported: number): number | null {
  if (isPriceableModel(model)) {
    return null;
  }
  return reported > 0 ? reported : null;
}

function isPriceableModel(model: string): boolean {
  return model !== "" && isPriceable(model);
}

function parseUsageJson(value: string | null): { cacheCreation1h: number; speed: string | null } {
  if (value == null) {
    return { cacheCreation1h: 0, speed: null };
  }
  let parsed: Json;
  try {
    parsed = JSON.parse(value) as Json;
  } catch {
    return { cacheCreation1h: 0, speed: null };
  }
  if (!isObject(parsed)) {
    return { cacheCreation1h: 0, speed: null };
  }
  const creation = parsed.cache_creation;
  return {
    cacheCreation1h: isObject(creation) ? (asInteger(creation.ephemeral_1h_input_tokens) ?? 0) : 0,
    speed: asString(parsed.speed),
  };
}

function key(model: string, tier: PriceTier): string {
  return `${model}\0${tier}`;
}

function addUsage(
  groups: Map<string, ModelUsageRow>,
  model: string,
  tier: PriceTier,
  usage: TokenUsage,
  requests: number,
): void {
  const id = key(model, tier);
  const row = groups.get(id) ?? {
    model,
    tier,
    requests: 0,
    usage: emptyUsage(),
    reportedCostUsd: null,
  };
  row.requests += requests;
  addTokens(row.usage, usage);
  groups.set(id, row);
}

function addTokens(target: TokenUsage, usage: TokenUsage): void {
  target.input += usage.input;
  target.output += usage.output;
  target.cacheRead += usage.cacheRead;
  target.cacheCreation += usage.cacheCreation;
  target.cacheCreation1h += usage.cacheCreation1h;
}

function subtractUsage(left: TokenUsage, right: TokenUsage): TokenUsage {
  return {
    input: left.input - right.input,
    output: left.output - right.output,
    cacheRead: left.cacheRead - right.cacheRead,
    cacheCreation: left.cacheCreation - right.cacheCreation,
    cacheCreation1h: left.cacheCreation1h - right.cacheCreation1h,
    reasoning: 0,
  };
}

function isNonNegative(usage: TokenUsage): boolean {
  return (
    usage.input >= 0 &&
    usage.output >= 0 &&
    usage.cacheRead >= 0 &&
    usage.cacheCreation >= 0 &&
    usage.cacheCreation1h >= 0
  );
}

function isZero(usage: TokenUsage): boolean {
  return (
    usage.input === 0 &&
    usage.output === 0 &&
    usage.cacheRead === 0 &&
    usage.cacheCreation === 0 &&
    usage.cacheCreation1h === 0
  );
}

function compareRows(left: ModelUsageRow, right: ModelUsageRow): number {
  return compareCodePoints(left.model, right.model) || compareCodePoints(left.tier, right.tier);
}
