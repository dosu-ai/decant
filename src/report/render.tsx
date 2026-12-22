import { renderToStaticMarkup } from "react-dom/server";
import { buildDaySeries } from "../day-series.ts";
import { mcpServerLabel, mcpServerLabels } from "../mcp-names.ts";
import { modelLabel, modelRowLabel } from "../model-identity.ts";
import { sharePercentLabel } from "../share-percent.ts";
import { sessionSourceLabel } from "../source-filter.ts";
import type { TokenEconomics, TokenEconomicsBucket } from "../token-economics.ts";
import { DECANT_VERSION } from "../version.ts";
import {
  renderContextWindowChart,
  renderCostByDayChart,
  renderSessionsByDayChart,
} from "./charts.ts";
import type { AnalyticsReportData, SessionReportData, SessionToolReportRow } from "./data.ts";
import { DosuOptimizedMark, reportDosuLink } from "./dosu.tsx";
import { reportFontCss } from "./fonts.ts";
import { REPORT_CSS } from "./styles.ts";

export interface ReportRenderOptions {
  generatedAt?: Date;
  version?: string;
  fontCss?: string;
}

interface NormalizedRenderOptions {
  generatedAt: Date;
  version: string;
  fontCss: string;
}

export function renderAnalyticsReport(
  data: AnalyticsReportData,
  options: ReportRenderOptions = {},
): string {
  const normalized = normalizeOptions(options);
  const scoped = data.range.from != null || data.range.to != null || data.source != null;
  const range = formatRange(data.range.from, data.range.to);
  const source = data.source == null ? null : sessionSourceLabel(data.source);
  const series = buildDaySeries(data.sessionsByDay, data.range);
  const sessionsSvg = renderSessionsByDayChart(series, { width: 380, height: 220 });
  const costSvg = renderCostByDayChart(series, { width: 380, height: 220 });
  const period = series.granularity === "week" ? "UTC week (starting Monday)" : "UTC day";
  const promptTokens =
    data.totals.input_tokens + data.totals.cache_read_tokens + data.totals.cache_creation_tokens;
  const completed = data.byOutcome.find((row) => row.key === "completed")?.sessions ?? 0;
  const usageUnavailable = data.totals.sessions > 0 && data.totals.usage_sessions === 0;
  const body = (
    <main className="report">
      <ReportHeader
        eyebrow="Session analytics"
        lede="A local-first view of how coding-agent time, context, tools, and cost were allocated."
        meta={[range, ...(source == null ? [] : [source]), `${data.activity.timezone} timezone`]}
        title="Agent activity report"
      />

      <section className="section">
        <h2>At a glance</h2>
        <div className="stat-grid stat-grid-four">
          <Stat label="Sessions" value={formatInteger(data.totals.sessions)} />
          <Stat label="Messages" value={formatInteger(data.totals.messages)} />
          <Stat label="Tool calls" value={formatInteger(data.totals.tool_calls)} />
          <Stat
            label="Per completed session"
            value={
              usageUnavailable || completed === 0
                ? "-"
                : formatCurrency(data.totals.estimated_cost_usd / completed)
            }
          />
          <Stat
            label="Input tokens"
            value={usageUnavailable ? "Unavailable" : formatCompact(data.totals.input_tokens)}
          />
          <Stat
            label="Cache reads"
            value={
              usageUnavailable
                ? "Unavailable"
                : promptTokens > 0
                  ? `${formatCompact(data.totals.cache_read_tokens)} (${Math.round(
                      (data.totals.cache_read_tokens / promptTokens) * 100,
                    )}%)`
                  : formatCompact(data.totals.cache_read_tokens)
            }
          />
          <Stat
            label="Output tokens"
            value={usageUnavailable ? "Unavailable" : formatCompact(data.totals.output_tokens)}
          />
          <Stat
            label="Estimated cost"
            value={reportCost(
              data.totals.estimated_cost_usd,
              data.totals.sessions,
              data.totals.usage_sessions,
              "Unavailable",
            )}
          />
        </div>
        <p className="empty">
          Costs are estimates: recorded token usage priced at current API list prices. They are not
          an invoice, and subscription plans bill differently. Cache reads are prompt tokens served
          from the provider's cache, shown with their share of all prompt tokens. Per completed
          session divides all estimated cost by the sessions whose transcript ended on an assistant
          reply.
        </p>
        <UsageGapNote missing={data.totals.sessions - data.totals.usage_sessions} />
      </section>

      <section className="section">
        <h2>Working rhythm</h2>
        <dl className="activity-note">
          <div>
            <dt>Busiest hour</dt>
            <dd>{formatPeakHour(data.activity.peak_hour)}</dd>
          </div>
          <div>
            <dt>Busiest day</dt>
            <dd>{formatWeekday(data.activity.peak_weekday)}</dd>
          </div>
        </dl>
      </section>

      <EconomicsSection
        costAvailable={data.totals.sessions === 0 || data.totals.usage_sessions > 0}
        economics={data.economics}
      />

      <section className="section">
        <h2>Activity over time</h2>
        <div className="figure-grid">
          {series.observedDays === 0 ? (
            <p className="empty">No sessions in this range.</p>
          ) : (
            <>
              <ReportFigure caption={`Sessions per ${period}`} chart={0} />
              <ReportFigure
                caption={`Estimated cost per ${period}, for sessions with usage data`}
                chart={1}
              />
            </>
          )}
        </div>
      </section>

      <section className="section">
        <h2>Models</h2>
        <DimensionTable rows={data.byModel} />
      </section>

      <section className="section">
        <h2>How sessions ended</h2>
        <OutcomeTable rows={data.byOutcome} />
      </section>

      <section className="section">
        <h2>Repositories</h2>
        <p className="empty">Worktrees count toward the repository they came from.</p>
        <DimensionTable path rows={data.byRepo} />
      </section>

      <section className="section">
        <h2>Open insights</h2>
        {scoped ? (
          <p className="empty">
            Insights are omitted from filtered reports because signals use archive-wide evidence.
          </p>
        ) : data.insights.length === 0 ? (
          <p className="empty">No open signals are available.</p>
        ) : (
          <ol className="insight-list">
            {data.insights.map((insight) => (
              <li className="insight" key={insight.key}>
                <div className="insight-head">
                  <h3>{insight.title}</h3>
                  {insight.impact_label == null ? null : (
                    <span className="impact">{insight.impact_label}</span>
                  )}
                </div>
                {insight.detail == null ? null : <p>{insight.detail}</p>}
                {insight.suggestion == null ? null : <p>{insight.suggestion}</p>}
              </li>
            ))}
          </ol>
        )}
      </section>

      <ReportFooter options={normalized} />
    </main>
  );
  return staticDocument("Agent activity report · Decant", body, normalized.fontCss, [
    sessionsSvg,
    costSvg,
  ]);
}

export function renderSessionReport(
  data: SessionReportData,
  options: ReportRenderOptions = {},
): string {
  const normalized = normalizeOptions(options);
  const summary = data.summary;
  const totalTokens = summary.total_input_tokens + summary.total_output_tokens;
  const timeline = data.contextWindow;
  const contextSvg = timeline == null ? null : renderContextWindowChart(timeline);
  const meta = [
    summary.project_path ?? "No project",
    [
      summary.model ? modelLabel(summary.model) : summary.tool,
      formatEffort(summary.reasoning_effort),
    ]
      .filter(Boolean)
      .join(" · "),
    formatSessionDates(summary.started_at, summary.ended_at),
  ];
  const body = (
    <main className="report">
      <ReportHeader
        eyebrow="Session analysis"
        lede="A focused record of this session’s shape, resource use, tools, and context-window pressure. Transcript content beyond the prompt preview is not included."
        meta={meta}
        subject={summary.title ?? "Untitled session"}
        title="Session report"
      />

      <section className="section">
        <h2>At a glance</h2>
        <div className="stat-grid">
          <Stat label="Turns" value={formatInteger(data.facets?.turn_count ?? 0)} />
          <Stat label="Replies" value={formatInteger(data.replyCount)} />
          <Stat label="Tool calls" value={formatInteger(data.toolCallCount)} />
          <Stat
            label="Tokens"
            value={summary.usage_available ? formatCompact(totalTokens) : "Unavailable"}
          />
          <Stat
            label="Estimated cost"
            value={
              summary.usage_available ? formatCurrency(summary.estimated_cost_usd) : "Unavailable"
            }
          />
          <Stat label="Duration" value={formatDuration(data.durationSeconds)} />
        </div>
      </section>

      {data.economics == null ? null : (
        <EconomicsSection costAvailable={summary.usage_available} economics={data.economics} />
      )}

      <section className="section">
        <h2>Context window</h2>
        {contextSvg == null || timeline == null || timeline.points.length === 0 ? (
          <p className="empty">No context-window telemetry is available for this session.</p>
        ) : (
          <>
            <ReportFigure caption="Context occupancy across calls" chart={0} />
            <dl className="activity-note">
              <div>
                <dt>Peak occupancy</dt>
                <dd>
                  {formatCompact(timeline.peak_tokens)}
                  {timeline.peak_pct == null ? "" : ` · ${formatPercent(timeline.peak_pct)}`}
                </dd>
              </div>
              <div>
                <dt>Compactions</dt>
                <dd>{formatInteger(timeline.compactions.length)}</dd>
              </div>
            </dl>
          </>
        )}
      </section>

      <section className="section">
        <h2>Tool usage</h2>
        <ToolTable rows={data.tools} />
      </section>

      <section className="section">
        <h2>Files touched</h2>
        {data.hotFiles.length === 0 ? (
          <p className="empty">No file activity was captured.</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Path</th>
                <th className="number">Reads</th>
                <th className="number">Edits</th>
                <th className="number">Writes</th>
              </tr>
            </thead>
            <tbody>
              {data.hotFiles.map((file) => (
                <tr key={`${file.project ?? ""}:${file.key}`}>
                  <td className="path">{file.key}</td>
                  <td className="number">{formatInteger(file.reads)}</td>
                  <td className="number">{formatInteger(file.edits)}</td>
                  <td className="number">{formatInteger(file.writes)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      <ReportFooter options={normalized} />
    </main>
  );
  return staticDocument(
    "Session report · Decant",
    body,
    normalized.fontCss,
    contextSvg == null ? [] : [contextSvg],
  );
}

function ReportHeader({
  eyebrow,
  lede,
  meta,
  subject,
  title,
}: {
  eyebrow: string;
  lede: string;
  meta: string[];
  subject?: string | null;
  title: string;
}) {
  return (
    <header className="report-header">
      <p className="eyebrow">{eyebrow}</p>
      <h1>{title}</h1>
      {subject == null ? null : (
        <p className="report-subject">
          <span>Session prompt</span>
          {subject}
        </p>
      )}
      <p className="lede">{lede}</p>
      <ul className="meta-list">
        {meta.map((item) => (
          <li key={item}>{item}</li>
        ))}
      </ul>
    </header>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="stat">
      <span className="stat-label">{label}</span>
      <span className="stat-value">{value}</span>
    </div>
  );
}

function ReportFigure({ caption, chart }: { caption: string; chart: number }) {
  return (
    <figure>
      <figcaption>{caption}</figcaption>
      <div className="chart" data-report-chart={chart} />
    </figure>
  );
}

const REPORT_CHART_SLOT = /<div class="chart" data-report-chart="(\d+)"><\/div>/g;
const ZRENDER_CLASS_ATTRIBUTE = / class="zr\d+-cls-\d+"/g;
const ZRENDER_ID_REFERENCE = /(id="|url\(#|href="#)zr\d+-/g;

// zrender numbers SVG ids and classes from process-wide counters.
function renumberChartIds(svg: string, chart: number): string {
  return svg
    .replace(ZRENDER_CLASS_ATTRIBUTE, "")
    .replace(ZRENDER_ID_REFERENCE, (_match, prefix: string) => `${prefix}zr${chart}-`);
}

function insertReportCharts(markup: string, charts: readonly string[]): string {
  return markup.replace(REPORT_CHART_SLOT, (_slot, index: string) => {
    const svg = charts[Number(index)];
    if (svg == null) {
      throw new Error(`report chart ${index} was not rendered`);
    }
    return `<div class="chart">${renumberChartIds(svg, Number(index))}</div>`;
  });
}

function DimensionTable({
  path = false,
  rows,
}: {
  path?: boolean;
  rows: AnalyticsReportData["byModel"];
}) {
  if (rows.length === 0) {
    return <p className="empty">No data for this range.</p>;
  }
  const missing = rows.reduce((sum, row) => sum + row.sessions - row.usage_sessions, 0);
  return (
    <>
      <table>
        <thead>
          <tr>
            <th>{path ? "Repository" : "Model"}</th>
            <th className="number">Sessions</th>
            <th className="number">Input</th>
            <th className="number">Output</th>
            <th className="number">Cost</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => {
            const unavailable = row.sessions > 0 && row.usage_sessions === 0;
            return (
              <tr key={row.key}>
                <td className={path ? "path" : undefined}>
                  {(path ? row.key : modelRowLabel(row)) || "(unknown)"}
                </td>
                <td className="number">{formatInteger(row.sessions)}</td>
                <td className="number">{unavailable ? "-" : formatCompact(row.input_tokens)}</td>
                <td className="number">{unavailable ? "-" : formatCompact(row.output_tokens)}</td>
                <td className="number" title={unavailable ? NO_USAGE_NOTE : undefined}>
                  {reportCost(row.estimated_cost_usd, row.sessions, row.usage_sessions, "-")}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <UsageGapNote missing={missing} />
    </>
  );
}

function EconomicsSection({
  costAvailable,
  economics,
}: {
  costAvailable: boolean;
  economics: TokenEconomics;
}) {
  return (
    <section className="section">
      <h2>Token economics</h2>
      <table className="compact">
        <thead>
          <tr>
            <th>Activity</th>
            <th className="number">Generation</th>
            <th className="number">Context</th>
            <th className="number">Tool calls</th>
            <th className="number">Active time</th>
            <th className="number">Cost</th>
          </tr>
        </thead>
        <tbody>
          {economics.buckets.map((bucket) => (
            <EconomicsRow bucket={bucket} costAvailable={costAvailable} key={bucket.bucket} />
          ))}
        </tbody>
      </table>
    </section>
  );
}

function EconomicsRow({
  bucket,
  costAvailable,
}: {
  bucket: TokenEconomicsBucket;
  costAvailable: boolean;
}) {
  return (
    <tr>
      <td>{formatBucket(bucket.bucket)}</td>
      <td className="number">{formatCompact(bucket.generation_tokens)}</td>
      <td className="number">{formatCompact(bucket.context_window_tokens)}</td>
      <td className="number">{formatInteger(bucket.tool_calls)}</td>
      <td className="number">{formatDuration(Math.round(bucket.active_ms / 1000))}</td>
      <td className="number">{costAvailable ? formatCurrency(bucket.estimated_cost_usd) : "-"}</td>
    </tr>
  );
}

function ToolTable({ rows }: { rows: SessionToolReportRow[] }) {
  const serverLabels = mcpServerLabels(rows.map((row) => row.mcpServer));
  if (rows.length === 0) {
    return <p className="empty">No tool calls were captured.</p>;
  }
  return (
    <table>
      <thead>
        <tr>
          <th>Tool</th>
          <th>Kind / server</th>
          <th className="number">Calls</th>
          <th className="number">Errors</th>
          <th className="number">Median elapsed</th>
          <th className="number">p95 elapsed</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => (
          <tr key={`${row.toolName}:${row.toolKind ?? ""}:${row.mcpServer ?? ""}`}>
            <td className="path">{row.toolName}</td>
            <td title={row.mcpServer ?? undefined}>
              {[row.toolKind, mcpServerLabel(serverLabels, row.mcpServer)]
                .filter(Boolean)
                .join(" · ") || "—"}
            </td>
            <td className="number">{formatInteger(row.calls)}</td>
            <td className="number">{formatInteger(row.errors)}</td>
            <td className="number">{formatMilliseconds(row.p50Ms)}</td>
            <td className="number">{formatMilliseconds(row.p95Ms)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function ReportFooter({ options }: { options: NormalizedRenderOptions }) {
  const generated = options.generatedAt.toISOString().slice(0, 10);
  return (
    <footer className="report-footer">
      <div className="footer-line">
        <span>
          Generated by Decant {options.version} · {generated}
        </span>
        <span aria-hidden="true">·</span>
        <DosuOptimizedMark />
      </div>
      <p className="report-cta">
        <a href={reportDosuLink("report_cta")} rel="noopener noreferrer" target="_blank">
          Dosu keeps agent context fresh automatically →
        </a>
      </p>
    </footer>
  );
}

function staticDocument(
  title: string,
  body: React.ReactNode,
  fontCss: string,
  charts: readonly string[],
): string {
  const markup = renderToStaticMarkup(
    <html lang="en">
      <head>
        <meta charSet="utf-8" />
        <meta content="width=device-width, initial-scale=1" name="viewport" />
        <meta content="light" name="color-scheme" />
        <title>{title}</title>
        <style>{`${fontCss}\n${REPORT_CSS}`}</style>
      </head>
      <body>{body}</body>
    </html>,
  );
  return `<!doctype html>${insertReportCharts(markup, charts)}`;
}

function normalizeOptions(options: ReportRenderOptions): NormalizedRenderOptions {
  return {
    generatedAt: options.generatedAt ?? new Date(),
    version: options.version ?? DECANT_VERSION,
    fontCss: options.fontCss ?? reportFontCss(),
  };
}

function formatRange(from: string | null | undefined, to: string | null | undefined): string {
  if (from == null && to == null) {
    return "All session logs";
  }
  if (from == null) {
    return `Through ${to}`;
  }
  if (to == null) {
    return `Since ${from}`;
  }
  return `${from} – ${to}`;
}

function formatSessionDates(started: string | null, ended: string | null): string {
  if (started == null && ended == null) {
    return "Date unavailable";
  }
  if (ended == null || started === ended) {
    return started ?? ended ?? "Date unavailable";
  }
  return `${started ?? "unknown"} – ${ended}`;
}

function formatEffort(effort: string | null): string | null {
  return effort == null || effort === "" ? null : `${effort} effort`;
}

function formatInteger(value: number): string {
  return new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 }).format(value);
}

function formatCompact(value: number): string {
  return new Intl.NumberFormat("en-US", {
    notation: Math.abs(value) >= 1_000 ? "compact" : "standard",
    maximumFractionDigits: 1,
  }).format(value);
}

const NO_USAGE_NOTE =
  "Cursor CLI records no token usage, so Decant cannot estimate cost for its sessions.";

function reportCost(
  cost: number,
  sessions: number,
  usageSessions: number,
  unavailable: string,
): string {
  if (sessions > 0 && usageSessions === 0) return unavailable;
  return `${formatCurrency(cost)}${usageSessions < sessions ? "*" : ""}`;
}

const OUTCOME_LABELS: Record<string, string> = {
  completed: "Completed",
  abandoned: "Abandoned",
  failed: "Failed",
  "(unclassified)": "Unclassified",
};

function OutcomeTable({ rows }: { rows: AnalyticsReportData["byOutcome"] }) {
  if (rows.length === 0) {
    return <p className="empty">No sessions in this range.</p>;
  }
  const order = Object.keys(OUTCOME_LABELS);
  const ordered = [...rows].sort(
    (left, right) =>
      (order.indexOf(left.key) + 1 || order.length + 1) -
      (order.indexOf(right.key) + 1 || order.length + 1),
  );
  const total = ordered.reduce((sum, row) => sum + row.sessions, 0);
  return (
    <>
      <table>
        <thead>
          <tr>
            <th>Outcome</th>
            <th className="number">Sessions</th>
            <th className="number">Share</th>
            <th className="number">Cost</th>
          </tr>
        </thead>
        <tbody>
          {ordered.map((row) => (
            <tr key={row.key}>
              <td>{OUTCOME_LABELS[row.key] ?? row.key}</td>
              <td className="number">{formatInteger(row.sessions)}</td>
              <td className="number">{sharePercentLabel(row.sessions, total)}</td>
              <td className="number">
                {reportCost(row.estimated_cost_usd, row.sessions, row.usage_sessions, "-")}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="empty">
        Outcome labels describe how each transcript ended, not whether the work shipped. Cost
        includes each session's subagents. Per completed session divides all estimated cost,
        abandoned and failed sessions included, by the completed sessions.
      </p>
    </>
  );
}

function UsageGapNote({ missing }: { missing: number }) {
  if (missing <= 0) return null;
  return (
    <p className="empty">
      * Costs leave out {formatInteger(missing)} {missing === 1 ? "session" : "sessions"} without
      usage data. {NO_USAGE_NOTE}
    </p>
  );
}

function formatCurrency(value: number): string {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: value < 1 ? 2 : 0,
    maximumFractionDigits: value < 1 ? 3 : 2,
  }).format(value);
}

function formatPercent(value: number): string {
  return new Intl.NumberFormat("en-US", {
    style: "percent",
    maximumFractionDigits: 0,
  }).format(value);
}

function formatDuration(seconds: number | null): string {
  if (seconds == null) {
    return "—";
  }
  if (seconds < 60) {
    return `${seconds}s`;
  }
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) {
    return `${minutes}m`;
  }
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${minutes % 60}m`;
}

function formatMilliseconds(value: number | null): string {
  if (value == null) {
    return "—";
  }
  return value < 1_000 ? `${Math.round(value)}ms` : `${(value / 1_000).toFixed(1)}s`;
}

function formatPeakHour(hour: number | null): string {
  if (hour == null) {
    return "No activity";
  }
  const normalized = ((hour % 24) + 24) % 24;
  const suffix = normalized >= 12 ? "PM" : "AM";
  const display = normalized % 12 || 12;
  return `${display}:00 ${suffix}`;
}

function formatWeekday(day: number | null): string {
  return day == null
    ? "No activity"
    : (["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"][day] ??
        "Unknown");
}

function formatBucket(bucket: string): string {
  return bucket.replaceAll("_", " ").replace(/\b\w/g, (character) => character.toUpperCase());
}
