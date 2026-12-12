import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { contextStripKeyIndex } from "../src/ui/context-window-strip.tsx";
import { ALL_DATE_RANGE } from "../src/ui/date-range.ts";
import { DateRangeControl, focusLeftMenu } from "../src/ui/date-range-control.tsx";
import { readUiFile, readUiSource, sourceBetween, sourceFrom } from "./ui-source.ts";

const main = readUiSource();
const styles = readFileSync(join(import.meta.dir, "..", "src", "ui", "styles.css"), "utf8");

describe("UI interaction contracts", () => {
  test("aborts and ignores stale load-more search responses", () => {
    const search = sourceBetween(main, "function SearchView(", "function groupSearchHits(");

    expect(search).toContain("loadMoreControllerRef.current?.abort()");
    expect(search).toContain("signal: controller.signal");
    expect(search).toContain("searchEpochRef.current !== epoch");
    expect(search).toContain("loadMoreControllerRef.current === controller");
  });

  test("does not activate stale search results and exposes arrow selection to assistive tech", () => {
    const search = sourceBetween(main, "function SearchView(", "function groupSearchHits(");

    expect(search).toContain("resultsQueryRef.current = null");
    expect(search).toContain("setHits([])");
    expect(search).toContain("resultsQueryRef.current === query.trim()");
    expect(search).toContain('role="combobox"');
    expect(search).toContain('role="listbox"');
    expect(search).toContain('role="option"');
    expect(search).toContain("aria-activedescendant={activeHitId}");
    expect(search).toContain("aria-selected={index === activeIndex}");
  });

  test("keeps fast transcript search scoped and settles totals without replacing results", () => {
    const search = sourceBetween(main, "function SearchView(", "function groupSearchHits(");
    const fastRequest = search.slice(
      search.indexOf("include_total: false"),
      search.indexOf("include_total: true"),
    );

    expect(search).toContain("searchRequestScope(path, { from: rangeFrom, to: rangeTo })");
    expect(search).toContain("include_total: false");
    expect(search).toContain("include_total: true");
    expect(search).toContain("setTotal(response.total)");
    expect(fastRequest).not.toContain("setTotal(response.total)");
    expect(fastRequest).not.toContain("setTotalIsCapped(response.total_is_capped)");
    const totalRequest = search.slice(
      search.indexOf("include_total: true"),
      search.indexOf("}, 500);"),
    );
    expect(totalRequest).toContain(".catch(() => {})");
    expect(totalRequest).not.toContain("setError");
    expect(search).toContain("searchPageMayHaveMore");
    expect(search).toContain("total: totalRef.current");
    expect(search).toContain("exactSearchRemaining(total, hits.length, totalIsCapped)");
    expect(search).not.toContain("total == null || hits.length >= total");
  });

  test("opens one focus-managed palette from desktop, mobile, and global shortcuts", () => {
    const app = sourceBetween(main, "function App()", "function renderView(");
    const palette = sourceBetween(
      main,
      "function CommandPalette(",
      "function commandPaletteTextMatches(",
    );
    const paletteGroups = palette.slice(
      palette.indexOf("{groups.map("),
      palette.indexOf('<footer className="command-palette-footer">'),
    );

    expect(app).toContain("shouldOpenCommandPalette({");
    expect(app).toContain("setCommandPaletteOpen(true)");
    expect(app).not.toContain("getClientRects().length === 0");
    expect(app).toContain('className="topbar-search"');
    expect(app).toContain('className="icon-button topbar-search-mobile"');
    expect(palette).toContain("createPortal(");
    expect(palette).toContain("useDialogFocusTrap(true, dialogRef, requestClose)");
    expect(palette).toContain("return open ? (\n    <CommandPaletteDialog");
    expect(palette).toContain('aria-modal="true"');
    expect(palette).toContain('role="dialog"');
    expect(palette).toContain('role="combobox"');
    expect(palette).toContain('role="listbox"');
    expect(palette).toContain('role="option"');
    expect(paletteGroups).toContain('role="group"');
    expect(paletteGroups).toContain("aria-labelledby={labelId}");
    expect(paletteGroups).toContain('"command-palette-group-label"');
    expect(paletteGroups).not.toContain("<fieldset");
    expect(paletteGroups).not.toContain("<legend");
    expect(palette).toContain('group.label ?? "Transcript search"');
    expect(palette).toContain("aria-activedescendant={activeDescendant}");
    expect(palette).toContain("flattenCommandPaletteItems(groups)");
    expect(palette).toContain("searchRouteHref(recent, locationPath())");
    expect(palette).toContain("searchRouteHref(normalizedQuery, locationPath())");
    expect(palette).toContain("dialogRef.current");
    expect(palette).not.toContain("document\n      .querySelector<HTMLElement>");
    expect(paletteGroups).not.toContain("onPointerEnter");
    expect(paletteGroups).toContain("onPointerMove");
    expect(paletteGroups).toContain("pointerMovementChangesSelection(event)");
    expect(paletteGroups).not.toContain("onKeyDown");
    expect(palette).toContain("selectPaletteIndex(index)");
    expect(palette).toContain("reconcileCommandPaletteActiveIndex");
    expect(palette).toContain("useLayoutEffect(() =>");
    expect(palette).toContain("item.highlights?.started_at");
    expect(palette).not.toContain("dangerouslySetInnerHTML");
    expect(styles).toContain(".command-palette-group-label {");
    expect(styles).not.toContain(".command-palette-group legend {");
    expect(app).toContain('aria-haspopup="dialog"');
    expect(app).toContain("aria-expanded={commandPaletteOpen}");
  });

  test("exposes tool-call details as a focus-managed modal with a keyboard entry point", () => {
    const detail = sourceBetween(main, "function ToolCallDetail(", "function ToolsView(");
    const tools = sourceFrom(readUiFile("views/tools.tsx"), "function ToolsView(");

    expect(detail).toContain("useDialogFocusTrap(true, dialogRef, onClose)");
    expect(detail).toContain('aria-modal="true"');
    expect(detail).toContain('role="dialog"');
    expect(detail).toContain("aria-labelledby={titleId}");
    expect(tools).toContain('className="tool-call-detail-button"');
    expect(tools).toContain("Inspect ${call.tool_name");
  });

  test("closes report and share reviews only from direct backdrop presses", () => {
    const reportReview = sourceBetween(
      main,
      "function ExportReviewSheet(",
      "function ReportExportButton(",
    );
    const shareReview = sourceBetween(
      main,
      "function ShareChartButton(",
      "async function renderShareCardPng(",
    );

    const backdropDismiss = sourceBetween(
      main,
      "function useBackdropDismiss(",
      "function useDisabledFocusRescue(",
    );

    expect(backdropDismiss).toContain("event.target === backdropRef.current");
    expect(reportReview).toContain('<div className="report-review-backdrop" ref={backdropRef}>');
    expect(reportReview).toContain("useBackdropDismiss(open, backdropRef, onClose)");
    expect(shareReview).toContain('<div className="share-review-backdrop" ref={backdropRef}>');
    expect(shareReview).toContain("useBackdropDismiss(open, backdropRef, closeShareReview)");
    expect(main).toContain("useBackdropDismiss(true, backdropRef, requestClose)");
  });

  test("keeps compaction anchors exposed in the accessibility tree", () => {
    const chart = sourceBetween(
      main,
      "function ContextWindowStrip(",
      "function compactionTokenRange(",
    );

    expect(chart).not.toContain('role="img"');
    expect(chart).toContain("Compactions ");
    expect(chart).toContain(" through ");
    expect(chart).toContain("href={`#message-");
  });

  test("gives keyboard users the context strip's click-to-jump", () => {
    const chart = sourceBetween(
      main,
      "function ContextWindowStrip(",
      "function compactionTokenRange(",
    );

    expect(chart).toContain('className="ctx-strip-scrub"');
    expect(chart).toContain("void onJump(scrubPoint.seq)");
    expect(chart).toContain("onKeyDown={handleKeyDown}");
    expect(contextStripKeyIndex("ArrowRight", null, 4)).toBe(0);
    expect(contextStripKeyIndex("ArrowRight", 2, 4)).toBe(3);
    expect(contextStripKeyIndex("ArrowRight", 3, 4)).toBe(3);
    expect(contextStripKeyIndex("ArrowLeft", null, 4)).toBe(3);
    expect(contextStripKeyIndex("ArrowLeft", 0, 4)).toBe(0);
    expect(contextStripKeyIndex("Home", 2, 4)).toBe(0);
    expect(contextStripKeyIndex("End", 0, 4)).toBe(3);
    expect(contextStripKeyIndex("Enter", 1, 4)).toBeNull();
    expect(contextStripKeyIndex("ArrowRight", null, 0)).toBeNull();
  });

  test("keeps archive visibility in session pagination and navigation state", () => {
    const app = sourceBetween(main, "function App()", "function renderView(");
    const render = sourceBetween(main, "function renderView(", "function NotFoundView(");
    const sessions = sourceBetween(
      main,
      "function SessionsView(",
      "function SessionTableSkeletonRows(",
    );
    const row = sourceBetween(main, "function SessionTableRow(", "function DosuProvenanceBadge(");

    expect(app).toContain("useSessionPage({");
    expect(app).toContain("includeArchivedSessions");
    expect(app).toContain("reloadKey");
    expect(app).toContain("reloadKey,");
    expect(render).toContain("reloadKey={actions.reloadKey}");
    expect(main).toContain('"&include_archived=true"');
    expect(app).toContain("sessionPageState,");
    expect(main).toContain("sessionPageExhausted({");
    expect(sessions).toContain("scopedSessionSummaryKey(scopedSummaryRequest, reloadKey)");
    expect(sessions).toContain("<span>Show archived</span>");
    expect(sessions).toContain("sessionsArchivedHref(path, event.target.checked)");
    expect(row).toContain('session.is_user_archived ? <Badge tone="neutral">Archived</Badge>');
  });

  test("keeps the shell summary archive-wide while scoped session cards reload independently", () => {
    const loaders = sourceBetween(main, "const SLICE_LOADERS:", "const SHELL_SLICES:");
    const summaryStart = loaders.indexOf("  summary: {");
    const summaryEnd = loaders.indexOf("  byModel: {", summaryStart);
    expect(summaryStart).toBeGreaterThanOrEqual(0);
    expect(summaryEnd).toBeGreaterThan(summaryStart);
    const summaryLoader = loaders.slice(summaryStart, summaryEnd);

    expect(summaryLoader).toContain('withDateQuery("/api/stats/summary", q)');
    expect(summaryLoader).not.toContain("project");
    expect(summaryLoader).not.toContain("include_archived");
    expect(summaryLoader).not.toContain("sessionSummaryPath");
  });

  test("uses one compact date-range control across every date-scoped view", () => {
    const app = sourceBetween(main, "function App()", "function renderView(");
    const sessions = sourceFrom(readUiFile("views/sessions.tsx"), "function SessionsView(");
    const analytics = sourceFrom(readUiFile("views/analytics.tsx"), "function AnalyticsView(");
    const tools = sourceFrom(readUiFile("views/tools.tsx"), "function ToolsView(");
    const files = sourceFrom(readUiFile("views/files.tsx"), "function FilesView(");
    const control = sourceFrom(readUiFile("date-range-control.tsx"), "function DateRangeControl(");

    expect(app).toContain("SLICE_LOADERS[slice].load(dashboardQuery)");
    for (const view of [sessions, analytics, tools, files]) {
      expect(view).toContain("<DateRangeControl");
    }
    expect(analytics).toContain("sourceScopeQuery(dateRangeQuery(dateRange), source)");
    expect(control).toContain('<Icon name="clock" />');
    expect(control).toContain('<Icon name="chevronDown" />');
    expect(control.match(/<span>Custom range<\/span>/g)).toHaveLength(1);
    expect(control).not.toContain('choosePreset("custom")');
    expect(control).not.toContain('name="chevronLeft"');
    expect(control).not.toContain('name="chevronRight"');
  });

  test("keeps the date-range menu open while Safari presses a preset", () => {
    const control = sourceFrom(readUiFile("date-range-control.tsx"), "function DateRangeControl(");
    const onBlur = control.slice(control.indexOf("onBlur="), control.indexOf("onKeyDown="));
    expect(onBlur).toContain("focusLeftMenu(event.currentTarget, event.relatedTarget)");
    expect(control).toContain('document.addEventListener("pointerdown", closeOnOutsidePress)');
    expect(control).toContain('document.removeEventListener("pointerdown", closeOnOutsidePress)');
  });

  test("aligns the date-range popover before it first paints", () => {
    const control = sourceFrom(readUiFile("date-range-control.tsx"), "function DateRangeControl(");
    const onToggle = control.slice(control.indexOf("onToggle="), control.indexOf("<summary"));
    expect(onToggle).not.toContain("datePopoverAlign");
    const summary = control.slice(control.indexOf("<summary"), control.indexOf("</summary>"));
    const open = summary.indexOf("menu.open = true;");
    expect(summary).toContain("event.preventDefault();");
    expect(open).toBeGreaterThan(-1);
    expect(summary.indexOf("setAlign(menuAlignment(menu))", open)).toBeGreaterThan(open);
    expect(control).toContain('menu.closest(".page-heading")?.getBoundingClientRect().left');
    expect(control).toContain("observer.observe(heading)");
    expect(control).toContain("observer.disconnect()");
  });

  test("exposes either custom bound in the disclosure and in the open menu", () => {
    for (const [from, to, prefix] of [
      ["2026-12-01", null, "From"],
      [null, "2026-12-11", "Through"],
    ] as const) {
      const markup = renderToStaticMarkup(
        createElement(DateRangeControl, {
          bounds: null,
          onChange: () => {},
          range: { preset: "custom", from, to },
        }),
      );
      expect(markup).toContain(`aria-label="Time range: Custom range, ${prefix} `);
      expect(markup).toContain(`<small>${prefix} `);
    }
  });

  test("clicking the From or To label focuses its date input inside the open menu", () => {
    const markup = renderToStaticMarkup(
      createElement(DateRangeControl, {
        bounds: null,
        onChange: () => {},
        range: { preset: "custom", from: "2026-10-01", to: "2026-10-23" },
      }),
    );
    const popover = markup.slice(markup.indexOf('class="date-range-popover"'));
    for (const [label, input] of [
      ["From", "From date"],
      ["To", "To date"],
    ]) {
      expect(popover).toMatch(
        new RegExp(`<label><span>${label}</span><input [^>]*aria-label="${input}"[^>]*/></label>`),
      );
    }
    expect(focusLeftMenu({ contains: () => false }, null)).toBe(false);
  });

  test("announces a reversed custom range without applying it", () => {
    const control = sourceFrom(readUiFile("date-range-control.tsx"), "function DateRangeControl(");
    const markup = renderToStaticMarkup(
      createElement(DateRangeControl, { bounds: null, onChange: () => {}, range: ALL_DATE_RANGE }),
    );
    expect(markup).toContain('<div aria-live="polite" class="custom-date-range-status"></div>');
    expect(control).toContain('if (result.status === "valid")');
    expect(control).toContain("onChange(result.range)");
    expect(control).not.toContain("onChange({ ...range");
    expect(control).toContain("{REVERSED_RANGE_MESSAGE}");
    expect(control.match(/aria-invalid=\{\s*reversed \|\|/g)).toHaveLength(2);
  });

  test("keeps a Today selection on the current UTC date while the app stays open", () => {
    const app = sourceBetween(main, "function App()", "function renderView(");
    expect(app).toContain(
      'useTodayRollover(dateRangeSelection.preset === "today", setDateRangeSelection)',
    );
    const hook = sourceFrom(readUiFile("date-range-control.tsx"), "function useTodayRollover(");
    expect(hook).toContain("scheduleUtcDayRollover(refresh)");
    expect(hook).toContain('document.addEventListener("visibilitychange", refreshWhenVisible)');
    expect(hook).toContain('document.removeEventListener("visibilitychange", refreshWhenVisible)');
    expect(hook).toContain("stop();");
  });

  test("applies one Analytics source scope to every rendered aggregate and report", () => {
    const app = sourceBetween(readUiFile("main.tsx"), "function App()", "function renderView(");
    const analytics = sourceBetween(
      readUiFile("views/analytics.tsx"),
      "function AnalyticsView(",
      "function ActivityPanel(",
    );
    const slices = readUiFile("data-slices.ts");
    const routes = sourceBetween(slices, "const ROUTE_SLICES:", "function slicesForView(");
    const shell = sourceBetween(slices, "const SHELL_SLICES:", "const ROUTE_SLICES:");

    expect(app).toContain(
      'activeView === "analytics" ? sourceScopeQuery(dateQuery, sourceSelection) : dateQuery',
    );
    expect(app).toContain("SLICE_LOADERS[slice].load(dashboardQuery)");
    expect(shell).toContain('"summary"');
    for (const slice of [
      "sessionSources",
      "byDay",
      "byModel",
      "byRepo",
      "byOutcome",
      "previousSummary",
      "activity",
      "modelSparklines",
      "tokenEconomics",
    ]) {
      expect(routes).toContain(`"${slice}"`);
    }
    expect(analytics).toContain("sourceScopeQuery(dateRangeQuery(dateRange), source)");
    expect(analytics).toContain('withDateQuery("/api/reports/analytics.html", analyticsQuery)');
    expect(analytics).toContain('withDateQuery("/reports/analytics", analyticsQuery)');
  });

  test("exposes session state actions through the shared accessible overflow menu", () => {
    const overflow = sourceFrom(readUiFile("common.tsx"), "function OverflowMenu(");
    const session = sourceBetween(
      main,
      "function SessionDetailView(",
      "function SessionDetailSkeleton(",
    );

    expect(overflow).toContain("event.currentTarget.open = false");
    expect(overflow).toContain('event.key !== "Escape"');
    expect(overflow).toContain("aria-label={label}");
    expect(overflow).toContain('querySelector("summary")?.focus()');
    expect(session).toContain("archiveActionFor(detail.summary)");
    expect(session).toContain("Archive session");
    expect(session).toContain("Unarchive session");
    expect(session).toContain("Delete session");
    expect(session).not.toContain("Delete session…");
    expect(session).toContain("sessionStateRequest(id, state)");
    expect(session).toContain("sessionStateMutationGenerationRef.current !== mutationGeneration");
  });

  test("requires a focus-managed explicit confirmation before archive deletion", () => {
    const dialog = sourceBetween(
      main,
      "function DeleteSessionDialog(",
      "function SessionDetailView(",
    );

    expect(dialog).toContain("useDialogFocusTrap(open, dialogRef, requestClose)");
    expect(dialog).toContain('aria-modal="true"');
    expect(dialog).toContain('role="alertdialog"');
    expect(dialog).toContain("aria-labelledby={titleId}");
    expect(dialog).toContain("aria-describedby={descriptionId}");
    expect(dialog).toContain("useBackdropDismiss(open && !pending, backdropRef, requestClose)");
    expect(dialog).toContain("DELETE_SESSION_EXPLANATION");
    expect(dialog).toContain("DELETE_SESSION_EYEBROW");
    expect(dialog).toContain("Delete from Decant");
    expect(main).toContain("dialog.focus()");
  });
});
