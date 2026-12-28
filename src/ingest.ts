import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import type { BigIntStats, Stats } from "node:fs";
import {
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import {
  dirname,
  extname,
  isAbsolute,
  join,
  basename as pathBasename,
  resolve,
  sep,
} from "node:path";
import { StringDecoder } from "node:string_decoder";
import {
  reconcileBilledRequests,
  refreshForkReasoningEstimate,
  releaseBilledRequests,
  unsettledRequests,
} from "./billed-requests.ts";
import { countSearchCandidateToolCall, isSearchCandidateTool } from "./buckets.ts";
import { outcome, workType } from "./classify.ts";
import { materializeContextWindow, materializeMissingContextWindows } from "./context-window.ts";
import { defaultPricing } from "./cost.ts";
import { refreshPlannerStatistics, withImmediateTransaction } from "./db.ts";
import { countToolUseBlocks, facets, fileRefs, isRenderableReply } from "./enrich.ts";
import {
  buildAndPersistCheckpointAfterFullWrite,
  type FullParseWithCheckpointResult,
  type FullWriteArtifact,
  isIncrementalTool,
  parseFullForCheckpointFromFd,
  type SourceFileStats,
  sourceFileStats,
  tryIncrementalIngest,
} from "./incremental-ingest.ts";
import { FILE_LIMIT_MESSAGE, readSourceFile } from "./ingest-limits.ts";
import {
  asBoolean,
  asInteger,
  asString,
  assertJsonDepth,
  byteLength,
  canonicalJson,
  get,
  isObject,
} from "./json.ts";
import { getDecantLogger } from "./logging.ts";
import {
  backfillCopilotCompactionMetadata,
  decodeBlockToolResult,
  decodeStoredMessageRaw,
  encodeBlockToolResult,
  encodeMessageRaw,
  type FactorableBlock,
  factorableBlocksFromNormalized,
  factorableBlocksFromRows,
  isChunkedMessageRaw,
  isFactoredMessageRaw,
  MESSAGE_METADATA_SQL,
  type MessageRawChunkCache,
  parseChunkedMessageRawRef,
  rawMetadata,
  unpackMessageRawChunks,
} from "./message-storage.ts";
import {
  type IngestIssueCode,
  type Issue,
  type Json,
  type NormalizedBlock,
  type ParsedSession,
  reasoningEffortLevels,
  recordedReasoningEffort,
  summarizeReasoningEfforts,
  type Tool,
} from "./model.ts";
import {
  materializeMissingModelUsage,
  materializeModelUsage,
  sessionCostParts,
  totalCost,
} from "./model-usage.ts";
import { compareCodePoints } from "./order.ts";
import { regenerate as regenerateRecommendations } from "./recommendations.ts";
import { redactNullable, redactParsedSession, redactRawMeta, redactSecrets } from "./redact.ts";
import { resolveProjectRemotes } from "./repo-remote.ts";
import { purgeDeletedSearchText, requestSearchPurge } from "./search-purge.ts";
import {
  atifSubagentFiles,
  deletedSha256,
  extendTombstoneToPathIdentity,
  hashDeletedContent,
  hashDeletedFile,
  inheritDeletedSessionTombstone,
  isDeletedAtifFile,
  isEmbeddedAtifMeta,
  isRenamedDeletedSession,
  tombstoneAtifRun,
  tombstoneUnusedIdentity,
  withDeletedSha256,
} from "./session-user-state.ts";
import { parseAtifDocument } from "./sources/atif.ts";
import {
  claudeSidecarFromSession,
  claudeSidecarMatchesSession,
  parseClaudeSession,
} from "./sources/claude.ts";
import { forkHistoryStart, parseCodexSession } from "./sources/codex.ts";
import { parseCopilotSession } from "./sources/copilot.ts";
import {
  type CursorSource,
  CursorSourceError,
  parseCursorSession,
  readCursorSource,
} from "./sources/cursor.ts";
import { parseGeminiSession } from "./sources/gemini.ts";
import { parseHermesSession } from "./sources/hermes.ts";
import {
  type HermesLoadedSession,
  type HermesSessionRef,
  HermesStore,
  HermesStoreError,
} from "./sources/hermes-store.ts";
import { parseOpenCodeSession } from "./sources/opencode.ts";
import { parseOpenCodeLegacySession } from "./sources/opencode-legacy.ts";
import {
  type OpenCodeLegacyLoadedSession,
  type OpenCodeLoadedSession,
  OpenCodeMcpServerNames,
  type OpenCodeSessionRef,
  OpenCodeStore,
  readOpenCodeModelsCache,
} from "./sources/opencode-store.ts";
import { parsePiSession, piSessionIdFromStem } from "./sources/pi.ts";
import { isRecordLine } from "./sources/shared.ts";
import { holdsVscodeCopilotSession, parseVscodeCopilotSession } from "./sources/vscode-copilot.ts";
import { queryRow, queryRows, runStatement } from "./sqlite-statements.ts";
import {
  bumpEconomicsSeq,
  bumpSyncStateGeneration,
  markSyncStateCleared,
  readSyncStateGeneration,
  SYNC_STATE_DERIVED_CLEARED,
  SYNC_STATE_DERIVED_PENDING,
  SYNC_STATE_RECOMMENDATIONS_CLEARED,
  SYNC_STATE_RECOMMENDATIONS_PENDING,
} from "./sync-state.ts";
import {
  materializeMissingSessionEconomics,
  materializeSessionEconomics,
  refreshSessionCosts,
} from "./token-economics.ts";
import { classifyTool, previewHeadTail } from "./tools.ts";
import { basename, resolveWorktreeRoots } from "./worktree.ts";

const logger = getDecantLogger("ingest");

export type DiscoveryWarn = (message: string, properties: Record<string, unknown>) => void;

const logDiscoveryWarning: DiscoveryWarn = (message, properties) =>
  logger.warning(message, properties);

export interface IngestConfig {
  claudeDir: string;
  codexDir: string;
  geminiDir?: string;
  opencodeDir?: string;
  opencodeDb?: string;
  opencodeConfigDir?: string;
  opencodeConfigPath?: string;
  opencodeExtraConfigPath?: string;
  opencodeModelsPath?: string;
  cursorDir?: string;
  copilotDir?: string;
  vscodeCopilotDir?: string;
  vscodeCopilotInsidersDir?: string;
  atifDir?: string;
  hermesDir?: string;
  piDir?: string;
  sourcePaths?: string[];
}

export const INGEST_PIPELINE_REVISION = 36;
const FIRST_REDACTING_REVISION = 36;

export interface SyncReport {
  repriced?: number;
  scanned: number;
  ingested: number;
  skipped: number;
  issues: number;
  issuesByCode: Partial<Record<IngestIssueCode, number>>;
  failed: number;
  cancelled: boolean;
}

export interface SyncProgress {
  scanned: number;
  ingested: number;
  skipped: number;
  failed: number;
  total: number;
}

export type SyncProgressListener = (progress: SyncProgress) => void;

export interface SyncOptions {
  candidatePaths?: readonly string[];
  deferDerivedRefresh?: boolean;
  recommendationMinIntervalMs?: number;
  onSessionChanged?: (sessionId: number) => void;
  onTombstoned?: () => void;
  onEconomicsBulkChanged?: () => void;
  onRecommendationsRefreshed?: () => void;
}

export interface SourceFile {
  tool: Tool;
  path: string;
  archived: boolean;
  opencode?: OpenCodeSessionRef;
  hermes?: HermesSessionRef;
  hermesUnreadable?: ReadonlySet<string>;
  hermesPartialDiscovery?: { listed: ReadonlySet<string> };
}

interface Prepared {
  file: SourceFile;
  lineCount: number;
  mtime: number;
  size: number;
  hash?: string | null;
  readStartedAt?: number;
}

interface ToolUseBlock {
  messageId: number;
  messageSeq: number;
  callBlockId: number;
  order: number;
  timestamp: string | null;
  block: NormalizedBlock;
}

export function discover(
  config: IngestConfig,
  warn: DiscoveryWarn = logDiscoveryWarning,
): SourceFile[] {
  if (config.sourcePaths != null && config.sourcePaths.length > 0) {
    return discoverSourcePaths(
      config.sourcePaths,
      warn,
      config.copilotDir,
      [config.vscodeCopilotDir, config.vscodeCopilotInsidersDir],
      config.piDir,
    );
  }

  const out: SourceFile[] = [];
  collect(config.claudeDir, "claude_code", false, isSessionJsonl, out);
  collect(join(config.codexDir, "sessions"), "codex", false, isCodexRollout, out);
  collect(join(config.codexDir, "archived_sessions"), "codex", true, isCodexRollout, out);
  if (config.geminiDir != null) {
    collectGemini(config.geminiDir, out);
  }
  out.push(...discoverOpenCode(openCodeDatabasePaths(config), warn));
  const hermes = listHermesDatabases(config.hermesDir);
  out.push(...discoverHermes(hermes.paths, warn, hermes.unlistedProfiles));
  if (config.cursorDir != null) {
    collect(config.cursorDir, "cursor", false, (name) => name === CURSOR_STORE_NAME, out);
  }
  if (config.copilotDir != null) {
    collectCopilot(config.copilotDir, out);
  }
  collectVscodeCopilot([config.vscodeCopilotDir, config.vscodeCopilotInsidersDir], out);
  if (config.atifDir != null) {
    collect(config.atifDir, "atif", false, () => true, out);
  }
  if (config.piDir != null) {
    collect(config.piDir, "pi", false, isSessionJsonl, out);
  }
  return out.filter(
    (file) =>
      (file.tool !== "cursor" || isCursorConversationStore(file.path)) &&
      (file.tool !== "atif" || isAtifDocument(file.path)),
  );
}

function isRegularFileNoSymlinks(rootDir: string, candidatePath: string): boolean {
  const absRoot = resolve(rootDir);
  const absPath = resolve(candidatePath);
  if (!isInside(absRoot, absPath)) {
    return false;
  }
  const rel = absPath.slice(absRoot.endsWith(sep) ? absRoot.length : absRoot.length + 1);
  if (rel === "") {
    return false;
  }
  const parts = sep === "/" ? rel.split("/") : rel.split(/[\\/]+/);
  let current = absRoot;
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    if (part == null || part === "" || part === "." || part === "..") {
      return false;
    }
    current = join(current, part);
    let st: Stats;
    try {
      st = lstatSync(current);
    } catch {
      return false;
    }
    if (st.isSymbolicLink()) {
      return false;
    }
    if (i < parts.length - 1) {
      if (!st.isDirectory()) {
        return false;
      }
    } else if (!st.isFile()) {
      return false;
    }
  }
  return true;
}

function discoverConfiguredCandidatePaths(
  config: IngestConfig,
  candidatePaths: readonly string[],
): SourceFile[] {
  if (config.sourcePaths != null && config.sourcePaths.length > 0) {
    return discover(config);
  }
  const codexSessionsDir = join(config.codexDir, "sessions");
  const codexArchivedDir = join(config.codexDir, "archived_sessions");
  const out: SourceFile[] = [];
  for (const rawPath of candidatePaths) {
    const name = pathBasename(rawPath);
    const transcriptPath = claudeTranscriptPath(rawPath);
    if (
      isRegularFileNoSymlinks(config.claudeDir, transcriptPath) &&
      isSessionJsonl(pathBasename(transcriptPath))
    ) {
      out.push({ tool: "claude_code", path: transcriptPath, archived: false });
      if (transcriptPath === rawPath) {
        continue;
      }
    }
    if (isRegularFileNoSymlinks(codexSessionsDir, rawPath) && isCodexRollout(name)) {
      out.push({ tool: "codex", path: rawPath, archived: false });
      continue;
    }
    if (isRegularFileNoSymlinks(codexArchivedDir, rawPath) && isCodexRollout(name)) {
      out.push({ tool: "codex", path: rawPath, archived: true });
      continue;
    }
    if (
      config.geminiDir != null &&
      isRegularFileNoSymlinks(config.geminiDir, rawPath) &&
      geminiSessionLayout(rawPath) != null
    ) {
      out.push({ tool: "gemini", path: rawPath, archived: false });
      continue;
    }
    if (
      config.copilotDir != null &&
      name === COPILOT_EVENTS_NAME &&
      resolve(dirname(dirname(rawPath))) === resolve(config.copilotDir) &&
      isRegularFileNoSymlinks(config.copilotDir, rawPath)
    ) {
      out.push({ tool: "copilot", path: rawPath, archived: false });
      continue;
    }
    if (
      config.atifDir != null &&
      isRegularFileNoSymlinks(config.atifDir, rawPath) &&
      isAtifDocument(rawPath)
    ) {
      out.push({ tool: "atif", path: rawPath, archived: false });
      continue;
    }
    if (
      config.piDir != null &&
      isRegularFileNoSymlinks(config.piDir, rawPath) &&
      isSessionJsonl(name)
    ) {
      out.push({ tool: "pi", path: rawPath, archived: false });
    }
  }
  return dedupeSourceFiles(out);
}

export function discoverSourcePaths(
  paths: string[],
  warn: DiscoveryWarn = logDiscoveryWarning,
  copilotDir?: string,
  vscodeUserDirs: readonly (string | undefined)[] = [],
  piDir?: string,
): SourceFile[] {
  const out: SourceFile[] = [];
  const databases: string[] = [];
  const hermesDatabases: string[] = [];
  for (const path of paths) {
    collectSourcePath(path, out, databases, hermesDatabases, {
      copilotDir,
      vscodeUserDirs,
      piDir,
    });
  }
  return [
    ...preferVscodeLogs(dedupeSourceFiles(out)),
    ...discoverOpenCode(databases, warn),
    ...discoverHermes(hermesDatabases, warn),
  ];
}

/** Hermes keeps one `state.db` per profile: the default profile's in the home
 * directory and each named profile's under `profiles/<name>/`. A name starting
 * with `.` is Hermes's own bookkeeping (`profiles/.deleted`), not a profile. */
export function hermesDatabasePaths(hermesDir: string | undefined): string[] {
  return listHermesDatabases(hermesDir).paths;
}

interface HermesDatabases {
  paths: string[];
  unlistedProfiles: UnlistedDirectory | null;
}

interface UnlistedDirectory {
  path: string;
  errorCode: string;
}

function listHermesDatabases(hermesDir: string | undefined): HermesDatabases {
  if (hermesDir == null || hermesDir === "") {
    return { paths: [], unlistedProfiles: null };
  }
  const paths = [join(hermesDir, HERMES_DATABASE_NAME)];
  const profilesDir = join(hermesDir, "profiles");
  let profiles: string[];
  try {
    profiles = readdirSync(profilesDir);
  } catch (error) {
    const code = errorCode(error);
    return {
      paths,
      unlistedProfiles: code === "ENOENT" ? null : { path: profilesDir, errorCode: code },
    };
  }
  for (const name of profiles.sort(compareCodePoints)) {
    if (!name.startsWith(".")) {
      paths.push(join(profilesDir, name, HERMES_DATABASE_NAME));
    }
  }
  return { paths, unlistedProfiles: null };
}

export const HERMES_DATABASE_NAME = "state.db";

export function hermesSourcePath(ref: HermesSessionRef): string {
  return `${ref.dbPath}#${ref.sessionId}`;
}

function discoverHermes(
  dbPaths: string[],
  warn: DiscoveryWarn,
  unlistedProfiles: UnlistedDirectory | null = null,
): SourceFile[] {
  const best = new Map<string, HermesSessionRef>();
  const unreadable = new Set<string>();
  if (unlistedProfiles != null) {
    warn("Hermes profiles could not be listed.", {
      "event.name": "decant.ingest.hermes_profiles_unlisted",
      "file.path": unlistedProfiles.path,
      "error.code": unlistedProfiles.errorCode,
    });
  }
  const listed = new Set<string>();
  for (const dbPath of new Set(dbPaths.map(canonicalPath))) {
    let store: HermesStore;
    try {
      statSync(dbPath);
    } catch (error) {
      const code = errorCode(error);
      if (code === "ENOENT" || code === "ENOTDIR") {
        continue;
      }
      unreadable.add(dbPath);
      warn("Hermes database could not be opened.", {
        "event.name": "decant.ingest.hermes_open_failed",
        "file.path": dbPath,
        "error.message": `Hermes database could not be read (${code})`,
      });
      continue;
    }
    if (isEmptyDatabase(dbPath)) {
      unreadable.add(dbPath);
      continue;
    }
    try {
      store = HermesStore.open(dbPath);
    } catch (error) {
      unreadable.add(dbPath);
      warn("Hermes database could not be opened.", {
        "event.name": "decant.ingest.hermes_open_failed",
        "file.path": dbPath,
        "error.message": hermesErrorMessage(error),
      });
      continue;
    }
    try {
      const refs = store.listSessions();
      listed.add(dbPath);
      for (const ref of refs) {
        const prior = best.get(ref.sessionId);
        if (
          prior == null ||
          ref.activity > prior.activity ||
          (ref.activity === prior.activity && compareCodePoints(ref.dbPath, prior.dbPath) < 0)
        ) {
          best.set(ref.sessionId, ref);
        }
      }
    } catch (error) {
      unreadable.add(dbPath);
      warn("Hermes database could not be listed.", {
        "event.name": "decant.ingest.hermes_list_failed",
        "file.path": dbPath,
        "error.message": hermesErrorMessage(error),
      });
    } finally {
      store.close();
    }
  }
  return [...best.values()]
    .sort(
      (a, b) =>
        compareCodePoints(a.dbPath, b.dbPath) || compareCodePoints(a.sessionId, b.sessionId),
    )
    .map((ref) => ({
      tool: "hermes" as const,
      path: hermesSourcePath(ref),
      archived: false,
      hermes: ref,
      hermesUnreadable: unreadable,
      hermesPartialDiscovery: unlistedProfiles == null ? undefined : { listed },
    }));
}

function isEmptyDatabase(path: string): boolean {
  try {
    return (
      statSync(path).size === 0 &&
      (statSync(`${path}-wal`, { throwIfNoEntry: false })?.size ?? 0) === 0
    );
  } catch {
    return false;
  }
}

function hermesErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function openCodeDatabasePaths(config: IngestConfig): string[] {
  const paths: string[] = [];
  if (config.opencodeDir != null && existsSync(config.opencodeDir)) {
    let entries: string[];
    try {
      entries = readdirSync(config.opencodeDir);
    } catch {
      entries = [];
    }
    for (const name of entries.sort(compareCodePoints)) {
      if (isOpenCodeDatabaseName(name)) {
        paths.push(join(config.opencodeDir, name));
      }
    }
  }
  if (config.opencodeDb != null && config.opencodeDb !== "" && !paths.includes(config.opencodeDb)) {
    paths.push(config.opencodeDb);
  }
  return paths;
}

const OPENCODE_DATABASE_NAME = /^opencode(?:-[A-Za-z0-9._-]+)?\.db$/;

export function isOpenCodeDatabaseName(name: string): boolean {
  return OPENCODE_DATABASE_NAME.test(name);
}

export function openCodeSourcePath(ref: OpenCodeSessionRef): string {
  return `${ref.dbPath}#${ref.sessionId}`;
}

function discoverOpenCode(dbPaths: string[], warn: DiscoveryWarn): SourceFile[] {
  const best = new Map<string, OpenCodeSessionRef>();
  for (const dbPath of new Set(dbPaths.map(canonicalPath))) {
    if (!existsSync(dbPath)) {
      continue;
    }
    let store: OpenCodeStore;
    try {
      store = OpenCodeStore.open(dbPath);
    } catch (error) {
      warn("OpenCode database could not be opened.", {
        "event.name": "decant.ingest.opencode_open_failed",
        "file.path": dbPath,
        "error.message": error instanceof Error ? error.message : String(error),
      });
      continue;
    }
    try {
      if (store.isPreSplitDatabase()) {
        // Its `session` rows are 2.x-shaped, so the 1.x reader would misread
        // them; OpenCode converts the file the next time a 2.x release opens it.
        warn("OpenCode database uses a pre-release layout and was skipped.", {
          "event.name": "decant.ingest.opencode_unsupported_layout",
          "file.path": dbPath,
        });
        continue;
      }
      const keepNewest = (ref: OpenCodeSessionRef): void => {
        const prior = best.get(ref.sessionId);
        if (prior == null || isNewerOpenCodeCopy(ref, prior)) {
          best.set(ref.sessionId, ref);
        }
      };
      let legacy: OpenCodeSessionRef[] = [];
      let legacyError: unknown = null;
      try {
        legacy = store.listLegacySessions();
      } catch (error) {
        legacyError = error;
      }
      store.listSessions(legacy).forEach(keepNewest);
      legacy.forEach(keepNewest);
      if (legacyError != null) {
        throw legacyError;
      }
    } catch (error) {
      warn("OpenCode database could not be listed.", {
        "event.name": "decant.ingest.opencode_list_failed",
        "file.path": dbPath,
        "error.message": error instanceof Error ? error.message : String(error),
      });
    } finally {
      store.close();
    }
  }
  return [...best.values()]
    .sort(
      (a, b) =>
        compareCodePoints(a.dbPath, b.dbPath) || compareCodePoints(a.sessionId, b.sessionId),
    )
    .map((ref) => ({
      tool: "opencode" as const,
      path: openCodeSourcePath(ref),
      archived: false,
      opencode: ref,
    }));
}

/** Newest `time_updated` wins, across formats as well as databases: a 1.x
 * binary can keep writing a session after a 2.x build migrated it. A tie in
 * one database goes to the 2.x copy, because the migrator copies
 * `time_updated` verbatim, so a tie is the usual state of a migrated session.
 * A tie across databases goes to the code-point-smaller path. Either way the
 * winner never depends on discovery order. */
function isNewerOpenCodeCopy(ref: OpenCodeSessionRef, prior: OpenCodeSessionRef): boolean {
  if (ref.timeUpdated !== prior.timeUpdated) {
    return ref.timeUpdated > prior.timeUpdated;
  }
  if (ref.dbPath === prior.dbPath) {
    return ref.format === "v2" && prior.format === "v1";
  }
  return compareCodePoints(ref.dbPath, prior.dbPath) < 0;
}

function canonicalPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/**
 * Sessions written between mid-sync `PRAGMA optimize` calls. A new archive has
 * no sqlite_stat1 rows, and without them the planner reads per-message block
 * lookups through idx_block_type, which makes a cold sync quadratic in the
 * archive size. Calls that find nothing to analyze cost nothing measurable. What
 * costs time is the stretch before the first refresh: a cold sync of 500
 * synthetic sessions took about 5s with an interval of 10, 25, or 50, 6.7s at
 * 100, and 12s at 200.
 */
const PLANNER_STATISTICS_INTERVAL = 25;

const initializedSyncConnections = new WeakSet<Database>();
const lastRecommendationRefreshByDb = new WeakMap<Database, number>();
const lastRepriceByDb = new WeakMap<Database, number>();
const ingestsSinceOptimizeByDb = new WeakMap<Database, number>();
const MAX_FILE_CONFLICT_ATTEMPTS = 4;

type ExpectedIngestSourcePrior =
  | { exists: false }
  | {
      exists: true;
      size: number;
      mtime: number | null;
      ingestRevision: number;
      sessionId: number | null;
      hash: string | null;
    };

export function sync(
  db: Database,
  config: IngestConfig,
  cancel?: { aborted: boolean },
  onProgress?: SyncProgressListener,
  options?: SyncOptions,
): SyncReport {
  const alreadyInitialized = initializedSyncConnections.has(db);
  const sweepIntervalMs = options?.recommendationMinIntervalMs ?? 0;
  const backgroundRefresh =
    alreadyInitialized && (options?.deferDerivedRefresh === true || sweepIntervalMs > 0);
  const repriceStartedAt = Date.now();
  const sweepRepriceDue =
    backgroundRefresh &&
    options?.deferDerivedRefresh !== true &&
    (options?.candidatePaths?.length ?? 0) === 0 &&
    repriceStartedAt - (lastRepriceByDb.get(db) ?? 0) >= sweepIntervalMs;
  let repriced = 0;
  if (!backgroundRefresh || sweepRepriceDue) {
    lastRepriceByDb.set(db, repriceStartedAt);
    seedModelPricing(db);
    let reconciledBackfill = false;
    materializeMissingModelUsage(db, (id) => {
      reconciledBackfill = true;
      reconcileBilledRequests(db, id, {
        refreshReconciledSession: true,
        unsettled: unsettledRequests(db, id),
      });
      refreshForkReasoningEstimate(db, id);
    });
    if (reconciledBackfill) {
      bumpSyncStateGeneration(db, SYNC_STATE_RECOMMENDATIONS_PENDING);
      options?.onEconomicsBulkChanged?.();
    }
    repriced = refreshSessionCosts(db);
  }
  const candidatePaths = options?.candidatePaths;
  const targeted = candidatePaths != null && candidatePaths.length > 0;
  const files = targeted
    ? discoverConfiguredCandidatePaths(config, candidatePaths)
    : discover(config);
  const namedPaths = new Set(candidatePaths);
  const needsCodexTitles = files.some((file) => file.tool === "codex");
  const titles = needsCodexTitles ? codexTitles(config) : new Map<string, string>();
  const mcpServers = new OpenCodeMcpServerNames({
    globalDir: config.opencodeConfigDir,
    globalFile: config.opencodeConfigPath,
    extraFile: config.opencodeExtraConfigPath,
  });
  const opencode = new OpenCodeRun(db, config.opencodeModelsPath);
  const hermes = new HermesRun(db);
  const report: SyncReport = {
    ...(repriced > 0 ? { repriced } : {}),
    scanned: files.length,
    ingested: 0,
    skipped: 0,
    issues: 0,
    issuesByCode: {},
    failed: 0,
    cancelled: false,
  };
  const reportIssues = (issues: readonly Issue[]): void => {
    report.issues += issues.length;
    for (const issue of issues) {
      report.issuesByCode[issue.code] = (report.issuesByCode[issue.code] ?? 0) + 1;
    }
  };
  const reportKept = (kept: KeptOutcome): void => {
    report.skipped += 1;
    reportIssues(kept.issues);
    if (kept.changedSessionId != null) {
      options?.onSessionChanged?.(kept.changedSessionId);
    }
  };
  let inspected = 0;
  let lineageMayHaveChanged = false;
  let touchedCopilot = false;
  let touchedOpenCode = false;
  let touchedProject = false;
  let ingestedAtStatisticsRefresh = 0;
  let fullParseBytesSinceGc = 0;
  let totalFullParseBytes = 0;
  const emitProgress = (): void =>
    onProgress?.({
      scanned: inspected,
      ingested: report.ingested,
      skipped: report.skipped,
      failed: report.failed,
      total: files.length,
    });

  emitProgress();

  try {
    for (const file of files) {
      if (cancel?.aborted === true) {
        report.cancelled = true;
        break;
      }
      if (report.ingested - ingestedAtStatisticsRefresh >= PLANNER_STATISTICS_INTERVAL) {
        refreshPlannerStatistics(db);
        ingestedAtStatisticsRefresh = report.ingested;
        ingestsSinceOptimizeByDb.set(db, 0);
      }

      try {
        if (
          file.opencode != null ||
          file.hermes != null ||
          file.tool === "cursor" ||
          file.tool === "atif"
        ) {
          const outcome =
            file.opencode != null
              ? syncOpenCodeSession(db, file, file.opencode, opencode, mcpServers)
              : file.hermes != null
                ? syncHermesSession(db, file, file.hermes, hermes)
                : file.tool === "cursor"
                  ? syncCursorStore(db, file)
                  : syncAtifFile(db, file);
          if (outcome.kind === "ingested") {
            report.ingested += 1;
            reportIssues(outcome.issues);
            lineageMayHaveChanged = true;
            touchedProject = true;
            if (file.opencode != null) {
              touchedOpenCode = true;
            }
            for (const sid of outcome.sessionIds) {
              options?.onSessionChanged?.(sid);
            }
            const bytes = outcome.bytes ?? 1024 * 1024;
            fullParseBytesSinceGc += bytes;
            totalFullParseBytes += bytes;
            if (fullParseBytesSinceGc >= INGEST_GC_THRESHOLD_BYTES) {
              reclaimIngestMemory();
              fullParseBytesSinceGc = 0;
            }
          } else if (outcome.kind === "kept") {
            reportKept(outcome);
          } else if (outcome.kind === "failed") {
            report.failed += 1;
            if (outcome.sessionIds != null && outcome.sessionIds.length > 0) {
              for (const sid of outcome.sessionIds) {
                options?.onSessionChanged?.(sid);
              }
              options?.onEconomicsBulkChanged?.();
            }
          } else {
            report.skipped += 1;
            if (outcome.kind === "tombstoned") {
              lineageMayHaveChanged = true;
              if (file.opencode != null) {
                touchedOpenCode = true;
              }
              if (outcome.sessionIds != null) {
                for (const sid of outcome.sessionIds) {
                  options?.onSessionChanged?.(sid);
                }
              }
              options?.onTombstoned?.();
            }
          }
          continue;
        }
        let recheckPending = false;
        let changedSidecar: Json | null = null;
        const readStartedAt = Math.trunc(Date.now() / 1000);
        for (let fileAttempt = 0; fileAttempt < MAX_FILE_CONFLICT_ATTEMPTS; fileAttempt += 1) {
          let fd: number;
          try {
            fd = openSync(file.path, "r");
          } catch (error) {
            if ((error as { code?: string }).code !== "ENOENT") {
              report.failed += 1;
            }
            break;
          }
          let stats: SourceFileStats | null = null;
          let statsBig: BigIntStats | null = null;
          let priorSnapshot: ExpectedIngestSourcePrior = { exists: false };
          let content: string | null = null;
          let checkpointFull: FullParseWithCheckpointResult | undefined;
          let sidecarMeta: Json | null = null;
          let fileAction: "parse" | "done" | "retry" = "parse";
          try {
            statsBig = fstatSync(fd, { bigint: true });
            stats = sourceFileStats(statsBig);
            const prior = queryRow<{
              size: number;
              mtime: number | null;
              ingest_revision: number;
              session_id: number | null;
              hash: string | null;
              ingested_at: number | null;
            }>(
              db,
              `SELECT size, mtime, ingest_revision, session_id, hash,
                      unixepoch(last_ingested_at) AS ingested_at
               FROM ingest_source WHERE path = ?1`,
              [file.path],
            );
            priorSnapshot =
              prior == null
                ? { exists: false }
                : {
                    exists: true,
                    size: prior.size,
                    mtime: prior.mtime,
                    ingestRevision: prior.ingest_revision,
                    sessionId: prior.session_id,
                    hash: prior.hash,
                  };
            const transcriptUnchanged =
              !recheckPending &&
              prior != null &&
              prior.size === stats.size &&
              prior.mtime === mtimeSecs(stats) &&
              prior.ingest_revision === INGEST_PIPELINE_REVISION &&
              (!isNoRecordsHash(prior.hash) || matchesNoRecordsHash(prior.hash, statsBig));
            if (
              transcriptUnchanged &&
              file.tool === "claude_code" &&
              !isNoRecordsHash(prior.hash)
            ) {
              changedSidecar = changedClaudeSidecar(db, file.path, prior, namedPaths);
            }
            if (transcriptUnchanged && changedSidecar == null) {
              report.skipped += 1;
              fileAction = "done";
            } else if (isIncrementalTool(file.tool)) {
              if (file.tool === "claude_code") {
                sidecarMeta = transcriptUnchanged
                  ? changedSidecar
                  : (readClaudeSidecarMeta(file.path) ??
                    changedSidecar ??
                    archivedMetaOfUnreadableSidecar(db, file.path, prior?.session_id ?? null));
              }
              if (
                prior != null &&
                prior.session_id != null &&
                prior.ingest_revision === INGEST_PIPELINE_REVISION
              ) {
                const inc = tryIncrementalIngest({
                  db,
                  fd,
                  stats,
                  mtimeNs: statsBig.mtimeNs,
                  ctimeNs: statsBig.ctimeNs,
                  sourcePath: file.path,
                  tool: file.tool,
                  archived: file.archived,
                  priorSize: prior.size,
                  priorMtime: prior.mtime,
                  priorSessionId: prior.session_id,
                  ingestRevision: prior.ingest_revision,
                  expectedRevision: INGEST_PIPELINE_REVISION,
                  sidecarMeta,
                  codexTitles: titles,
                  readStartedAt,
                });
                if (inc.kind === "conflict") {
                  recheckPending ||= inc.liveChanged === true;
                  fileAction = "retry";
                } else if (inc.kind === "oversized") {
                  report.failed += 1;
                  logger.warning("Source file could not be read.", {
                    "event.name": "decant.ingest.source_read_failed",
                    "file.path": file.path,
                    "error.message": FILE_LIMIT_MESSAGE,
                  });
                  fileAction = "done";
                } else if (inc.kind === "skipped") {
                  report.skipped += 1;
                  fileAction = "done";
                } else if (inc.kind === "ingested") {
                  recheckPending = false;
                  report.ingested += 1;
                  reportIssues(inc.issues);
                  lineageMayHaveChanged ||= inc.lineageDirty;
                  touchedProject ||= inc.projectCreated;
                  options?.onSessionChanged?.(inc.sessionId);
                  for (const peerId of inc.affectedSessionIds) {
                    options?.onSessionChanged?.(peerId);
                  }
                  fileAction = "done";
                }
              }
              if (fileAction === "parse") {
                const fullRes = parseFullForCheckpointFromFd({
                  tool: file.tool,
                  fd,
                  size: stats.size,
                  sourcePath: file.path,
                  stem: fallbackSessionId(file),
                  archived: file.archived,
                  sidecarMeta,
                  codexTitles: titles,
                });
                if (fullRes.kind === "oversized") {
                  report.failed += 1;
                  logger.warning("Source file could not be read.", {
                    "event.name": "decant.ingest.source_read_failed",
                    "file.path": file.path,
                    "error.message": FILE_LIMIT_MESSAGE,
                  });
                  fileAction = "done";
                } else if (fullRes.kind === "short_read") {
                  recheckPending = true;
                  fileAction = "retry";
                } else {
                  checkpointFull = fullRes.result;
                }
              }
            } else {
              const limited = readSourceFile(fd);
              if (limited === null) {
                report.failed += 1;
                logger.warning("Source file could not be read.", {
                  "event.name": "decant.ingest.source_read_failed",
                  "file.path": file.path,
                  "error.message": FILE_LIMIT_MESSAGE,
                });
                fileAction = "done";
              } else {
                content = limited;
              }
            }
          } catch (error) {
            report.failed += 1;
            logger.warning("Source file could not be read.", {
              "event.name": "decant.ingest.source_read_failed",
              "file.path": file.path,
              "error.type": (error as { code?: string }).code ?? "unknown",
              "error.message": error instanceof Error ? error.message : String(error),
            });
            fileAction = "done";
          } finally {
            try {
              closeSync(fd);
            } catch {
              // A close failure (EIO on network/FUSE mounts) cannot invalidate a
              // read that already succeeded, and a throw here would mask the real
              // error on the failure path.
            }
          }
          if (fileAction === "done" || stats == null || statsBig == null) {
            break;
          }
          if (fileAction === "retry") {
            if (fileAttempt + 1 >= MAX_FILE_CONFLICT_ATTEMPTS) {
              report.skipped += 1;
              break;
            }
            continue;
          }

          let pathStillMatches = true;
          try {
            const live = statSync(file.path, { bigint: true });
            if (
              live.dev !== statsBig.dev ||
              live.ino !== statsBig.ino ||
              live.size < statsBig.size ||
              (live.size === statsBig.size &&
                (live.mtimeNs !== statsBig.mtimeNs || live.ctimeNs !== statsBig.ctimeNs))
            ) {
              pathStillMatches = false;
            } else if (
              fileAttempt + 1 < MAX_FILE_CONFLICT_ATTEMPTS &&
              (live.size !== statsBig.size || live.mtimeNs !== statsBig.mtimeNs)
            ) {
              pathStillMatches = false;
            }
          } catch (error) {
            if ((error as { code?: string }).code === "ENOENT") {
              recheckPending = true;
              break;
            }
          }
          if (!pathStillMatches) {
            recheckPending = true;
            if (fileAttempt + 1 >= MAX_FILE_CONFLICT_ATTEMPTS) {
              report.skipped += 1;
              break;
            }
            continue;
          }

          const fallbackId = fallbackSessionId(file);
          let parsed: ParsedSession;
          let totalLineCount: number;
          let holdsRecords: boolean;
          if (checkpointFull != null) {
            parsed = checkpointFull.parsed;
            totalLineCount = checkpointFull.scanned.totalLines;
            holdsRecords = checkpointFull.holdsRecords;
          } else {
            const textContent = content ?? "";
            content = null;
            if (file.tool === "claude_code") {
              parsed = parseClaudeSession(fallbackId, textContent, {
                sourcePath: file.path,
                sidecarMeta: readClaudeSidecarMeta(file.path),
              });
            } else if (file.tool === "copilot") {
              parsed = parseCopilotSession(fallbackId, textContent);
            } else if (file.tool === "vscode_copilot") {
              parsed = parseVscodeCopilotSession(fallbackId, textContent, {
                workspace: readVscodeWorkspace(file.path),
              });
            } else if (file.tool === "pi") {
              parsed = parsePiSession(fallbackId, textContent);
            } else if (file.tool === "gemini") {
              const layout = geminiSessionLayout(file.path);
              parsed = parseGeminiSession(fallbackId, textContent, geminiProjectPath(layout), {
                parentSessionId: layout?.parentSessionId ?? null,
              });
            } else {
              parsed = parseCodexSession(fallbackId, textContent, titles);
            }
            parsed.session.isArchived = file.archived;
            totalLineCount = lineCount(textContent);
            holdsRecords =
              parsed.session.messages.length > 0 ||
              (file.tool === "vscode_copilot"
                ? holdsVscodeCopilotSession(textContent)
                : textContent.split(/\n/).some(isRecordLine));
          }

          const prepared: Prepared = {
            file,
            lineCount: totalLineCount,
            mtime: mtimeSecs(stats),
            size: stats.size,
            readStartedAt,
          };

          const outcome = writeIngestedFileIfPriorMatches(
            db,
            prepared,
            parsed,
            priorSnapshot,
            statsBig,
            holdsRecords,
            checkpointFull,
          );
          const ingestedBytes = stats.size;
          checkpointFull = undefined;
          if (outcome.kind === "conflict") {
            recheckPending ||= outcome.liveChanged === true;
            if (fileAttempt + 1 >= MAX_FILE_CONFLICT_ATTEMPTS) {
              report.skipped += 1;
              break;
            }
            continue;
          }
          recheckPending = false;
          if (outcome.kind === "kept") {
            reportKept(outcome);
          } else if (outcome.kind === "tombstoned") {
            report.skipped += 1;
            lineageMayHaveChanged = true;
            options?.onTombstoned?.();
          } else {
            report.ingested += 1;
            reportIssues(parsed.issues);
            lineageMayHaveChanged = true;
            touchedProject = true;
            if (file.tool === "copilot") {
              touchedCopilot = true;
            }
            options?.onSessionChanged?.(outcome.sessionId);
            for (const peerId of outcome.affectedSessionIds) {
              options?.onSessionChanged?.(peerId);
            }
          }
          fullParseBytesSinceGc += ingestedBytes;
          totalFullParseBytes += ingestedBytes;
          break;
        }
        if (recheckPending) {
          recheckSourceOnNextSync(db, file.path);
        }
        if (fullParseBytesSinceGc >= INGEST_GC_THRESHOLD_BYTES) {
          reclaimIngestMemory();
          fullParseBytesSinceGc = 0;
        }
      } finally {
        inspected += 1;
        emitProgress();
      }
    }
  } finally {
    opencode.close();
    hermes.close();
  }

  if (!report.cancelled && cancel?.aborted === true) {
    report.cancelled = true;
  }

  if (!report.cancelled) {
    if (totalFullParseBytes >= INGEST_GC_THRESHOLD_BYTES) {
      reclaimIngestMemory();
    }
    refreshDerivedState(db, report, repriced, {
      lineageMayHaveChanged,
      touchedCopilot,
      touchedOpenCode,
      touchedProject,
      alreadyInitialized,
      deferDerivedRefresh: options?.deferDerivedRefresh === true,
      recommendationMinIntervalMs: options?.recommendationMinIntervalMs ?? 0,
      onEconomicsBulkChanged: options?.onEconomicsBulkChanged,
      onRecommendationsRefreshed: options?.onRecommendationsRefreshed,
    });
    if (!targeted && options?.deferDerivedRefresh !== true) {
      initializedSyncConnections.add(db);
    }
    finishSearchPurge(db, cancel);
  }

  return report;
}

function finishSearchPurge(db: Database, cancel: { aborted: boolean } | undefined): void {
  try {
    purgeDeletedSearchText(db, cancel);
  } catch (error) {
    logger.warning("Deleted text is still in the search index. The next sync tries again.", {
      "event.name": "decant.ingest.search_purge_failed",
      "error.message": error instanceof Error ? error.message : String(error),
    });
  }
}

interface DerivedRefreshFlags {
  lineageMayHaveChanged: boolean;
  touchedCopilot: boolean;
  touchedOpenCode: boolean;
  touchedProject: boolean;
  alreadyInitialized: boolean;
  deferDerivedRefresh: boolean;
  recommendationMinIntervalMs: number;
  onEconomicsBulkChanged?: () => void;
  onRecommendationsRefreshed?: () => void;
}

function refreshDerivedState(
  db: Database,
  report: SyncReport,
  _repriced: number,
  flags: DerivedRefreshFlags,
): void {
  const derivedGenBefore = readSyncStateGeneration(db, SYNC_STATE_DERIVED_PENDING);
  const derivedCleared = readSyncStateGeneration(db, SYNC_STATE_DERIVED_CLEARED);
  const derivedPending = derivedGenBefore > derivedCleared;
  const background =
    flags.alreadyInitialized &&
    (flags.deferDerivedRefresh || flags.recommendationMinIntervalMs > 0);
  const fullPass = !background || (!flags.deferDerivedRefresh && derivedPending);
  if (
    flags.touchedOpenCode ||
    (!flags.deferDerivedRefresh && derivedPending) ||
    (fullPass && (report.ingested > 0 || flags.lineageMayHaveChanged))
  ) {
    resolveOpenCodeSpawnLinks(db);
  }
  if (
    flags.lineageMayHaveChanged ||
    (!flags.deferDerivedRefresh && derivedPending) ||
    (fullPass && report.ingested > 0)
  ) {
    if (resolveSubagentParents(db)) {
      flags.onEconomicsBulkChanged?.();
    }
  }
  const materializedEconomics = fullPass ? materializeMissingSessionEconomics(db) : 0;
  if (materializedEconomics > 0) {
    flags.onEconomicsBulkChanged?.();
  }
  if (
    flags.touchedCopilot ||
    !flags.alreadyInitialized ||
    (!flags.deferDerivedRefresh && derivedPending)
  ) {
    const backfill = backfillCopilotCompactionMetadata(db);
    if (backfill.unreadableMessageIds.length > 0) {
      logger.warning("Stored Copilot compaction records could not be decoded.", {
        "event.name": "decant.ingest.copilot_compaction_unreadable",
        "message.unreadable.count": backfill.unreadableMessageIds.length,
        "message.unreadable.ids": backfill.unreadableMessageIds.slice(0, 20),
      });
    }
  }
  const materializedWindows =
    fullPass || flags.touchedCopilot ? materializeMissingContextWindows(db) : 0;
  const materializedEfforts = fullPass ? materializeMissingReasoningEfforts(db) : 0;
  if (
    (report.ingested > 0 && flags.touchedProject) ||
    (!flags.deferDerivedRefresh && derivedPending) ||
    (fullPass && report.ingested > 0)
  ) {
    resolveWorktreeRoots(db);
    resolveProjectRemotes(db);
  }
  if (!flags.deferDerivedRefresh && derivedPending) {
    markSyncStateCleared(db, SYNC_STATE_DERIVED_CLEARED, derivedGenBefore);
  }
  if (!flags.deferDerivedRefresh) {
    const now = Date.now();
    const lastRefresh = lastRecommendationRefreshByDb.get(db) ?? 0;
    const dueForSweepRefresh =
      flags.recommendationMinIntervalMs <= 0 ||
      lastRefresh === 0 ||
      now - lastRefresh >= flags.recommendationMinIntervalMs;
    const recGenBefore = readSyncStateGeneration(db, SYNC_STATE_RECOMMENDATIONS_PENDING);
    const recCleared = readSyncStateGeneration(db, SYNC_STATE_RECOMMENDATIONS_CLEARED);
    const dirty = recGenBefore > recCleared;
    const uncheckedRecommendationImpactLabels =
      !background &&
      db
        .query(
          `SELECT 1
             FROM recommendation
            WHERE kind = 'signal' AND impact_label_checked = 0
            LIMIT 1`,
        )
        .get() != null;
    if ((dirty && dueForSweepRefresh) || uncheckedRecommendationImpactLabels) {
      if (regenerateRecommendations(db)) {
        lastRecommendationRefreshByDb.set(db, now);
        flags.onRecommendationsRefreshed?.();
      }
    } else if (!background && lastRefresh === 0) {
      lastRecommendationRefreshByDb.set(db, now);
    }
  }
  const pendingIngests = (ingestsSinceOptimizeByDb.get(db) ?? 0) + report.ingested;
  const shouldOptimize =
    materializedEconomics > 0 ||
    materializedWindows > 0 ||
    materializedEfforts > 0 ||
    (!flags.deferDerivedRefresh && derivedPending) ||
    (!flags.alreadyInitialized && report.ingested > 0) ||
    pendingIngests >= PLANNER_STATISTICS_INTERVAL;
  if (shouldOptimize) {
    refreshPlannerStatistics(db);
    ingestsSinceOptimizeByDb.set(db, 0);
  } else if (report.ingested > 0) {
    ingestsSinceOptimizeByDb.set(db, pendingIngests);
  }
}

export function upsertSession(
  db: Database,
  parsed: ParsedSession,
  sourcePath: string,
  mtime: number,
  size: number,
  hash: string | null = null,
): number {
  redactParsedSession(parsed);
  return (
    withImmediateTransaction(db, () => writeSession(db, parsed, sourcePath, mtime, size, hash)) ?? 0
  );
}

type SessionSyncOutcome =
  | { kind: "skipped" }
  | KeptOutcome
  | { kind: "tombstoned" | "failed"; sessionIds?: number[] }
  | { kind: "ingested"; issues: Issue[]; sessionIds: number[]; bytes?: number };

const WITHOUT_CATALOG = "|no-catalog";

const WITHOUT_PROJECT_CONFIG = "|no-project-config";

export function openCodeChangeKey(fingerprint: string, mcpServers: readonly string[]): string {
  if (mcpServers.length === 0) {
    return fingerprint;
  }
  const digest = createHash("sha256").update(JSON.stringify(mcpServers)).digest("hex");
  return `${fingerprint}|mcp:${digest.slice(0, 12)}`;
}

interface OpenCodeCatalog {
  windows: ReadonlyMap<string, number>;
  available: boolean;
}

class OpenCodeRun {
  readonly #db: Database;
  readonly #modelsPath: string | null;
  readonly #stores = new Map<string, OpenCodeStore>();
  readonly #catalogs = new Map<string, OpenCodeCatalog>();
  #modelsCache: OpenCodeCatalog | null = null;
  #sourceDatabases: Set<string> | null = null;

  constructor(db: Database, modelsPath: string | undefined) {
    this.#db = db;
    this.#modelsPath = modelsPath == null || modelsPath === "" ? null : modelsPath;
  }

  store(dbPath: string): OpenCodeStore | null {
    let store = this.#stores.get(dbPath);
    if (store == null) {
      try {
        store = OpenCodeStore.open(dbPath);
      } catch (error) {
        logger.warning("OpenCode database could not be opened.", {
          "event.name": "decant.ingest.opencode_open_failed",
          "file.path": dbPath,
          "error.message": error instanceof Error ? error.message : String(error),
        });
        return null;
      }
      this.#stores.set(dbPath, store);
    }
    return store;
  }

  catalog(store: OpenCodeStore): OpenCodeCatalog {
    let catalog = this.#catalogs.get(store.path);
    if (catalog == null) {
      try {
        catalog = { windows: store.contextWindows(), available: true };
        if (catalog.windows.size === 0 && this.#modelsPath != null) {
          // OpenCode 1.x keeps the catalog in a cache file, not the database.
          catalog = this.#readModelsCache(this.#modelsPath);
        }
      } catch (error) {
        logger.warning("OpenCode model catalog could not be read.", {
          "event.name": "decant.ingest.opencode_catalog_failed",
          "file.path": store.path,
          "error.message": error instanceof Error ? error.message : String(error),
        });
        catalog = { windows: new Map(), available: false };
      }
      this.#catalogs.set(store.path, catalog);
    }
    return catalog;
  }

  #readModelsCache(path: string): OpenCodeCatalog {
    if (this.#modelsCache == null) {
      const cache = readOpenCodeModelsCache(path);
      if (cache.status === "ok") {
        this.#modelsCache = { windows: cache.windows, available: true };
      } else {
        if (cache.status === "missing") {
          logger.info("OpenCode model cache was not found; context windows stay unknown.", {
            "event.name": "decant.ingest.opencode_models_cache_missing",
            "file.path": path,
          });
        } else {
          logger.warning("OpenCode model cache could not be read.", {
            "event.name": "decant.ingest.opencode_models_cache_failed",
            "file.path": path,
            "error.message": cache.error,
          });
        }
        this.#modelsCache = { windows: new Map(), available: false };
      }
    }
    return this.#modelsCache;
  }

  sourceDatabases(): Set<string> {
    this.#sourceDatabases ??= knownSourceDatabases(this.#db, "opencode");
    return this.#sourceDatabases;
  }

  close(): void {
    for (const store of this.#stores.values()) {
      store.close();
    }
    this.#stores.clear();
  }
}

function throughLastHashSql(column: string): string {
  return `rtrim(${column}, replace(${column}, '#', ''))`;
}

function syncOpenCodeSession(
  db: Database,
  file: SourceFile,
  ref: OpenCodeSessionRef,
  opencode: OpenCodeRun,
  mcpServers: OpenCodeMcpServerNames,
): SessionSyncOutcome {
  const prior = queryRow<{ hash: string | null; ingest_revision: number }>(
    db,
    "SELECT hash, ingest_revision FROM ingest_source WHERE path = ?1",
    [file.path],
  );
  const current = prior != null && prior.ingest_revision === INGEST_PIPELINE_REVISION;
  const lookup = mcpServers.lookup(ref.directory);
  const mcpServerNames = lookup.names;
  const changeKey = `${openCodeChangeKey(ref.fingerprint, mcpServerNames)}${
    lookup.unreachable ? WITHOUT_PROJECT_CONFIG : ""
  }`;
  if (current && prior.hash === changeKey) {
    return { kind: "skipped" };
  }
  const store = opencode.store(ref.dbPath);
  if (store == null) {
    return { kind: "failed" };
  }
  if (
    current &&
    prior.hash === `${changeKey}${WITHOUT_CATALOG}` &&
    !opencode.catalog(store).available
  ) {
    return { kind: "skipped" };
  }
  const loaded = readOpenCodeSession(store, ref, file.path);
  if (loaded === "failed") {
    return { kind: "failed" };
  }
  if (loaded == null) {
    return { kind: "skipped" };
  }
  const catalog = opencode.catalog(store);
  const context = { mcpServers: mcpServerNames, contextWindows: catalog.windows };
  const parsed =
    loaded.format === "v1"
      ? parseOpenCodeLegacySession(loaded.session, loaded.messages, loaded.parts, context)
      : parseOpenCodeSession(loaded.session, loaded.messages, context, loaded.legacy);
  if (lookup.unreachable) {
    parsed.issues.push({
      code: "unreachable_project_directory",
      lineNo: null,
      error:
        "The project directory did not answer in time, so its OpenCode config files were not read. MCP servers configured only there are not recognized.",
      rawLine: null,
    });
  }
  const prepared: Prepared = {
    file,
    lineCount: loaded.messages.length,
    mtime: Math.trunc(loaded.session.time_updated / 1000),
    size: 0,
    hash: catalog.available ? changeKey : `${changeKey}${WITHOUT_CATALOG}`,
  };
  const outcome = writeIngestedFile(db, prepared, parsed, opencode);
  return outcome.kind === "tombstoned"
    ? { kind: "tombstoned" }
    : {
        kind: "ingested",
        issues: parsed.issues,
        sessionIds: [outcome.sessionId, ...outcome.affectedSessionIds],
      };
}

function knownSourceDatabases(db: Database, tool: "opencode" | "hermes"): Set<string> {
  return new Set(
    queryRows<{ through_last_hash: string }>(
      db,
      `SELECT DISTINCT ${throughLastHashSql("path")} AS through_last_hash
         FROM ingest_source
        WHERE tool = ?1 AND instr(path, '#') > 0`,
      [tool],
    ).map((row) => row.through_last_hash.slice(0, -1)),
  );
}

interface SourceDatabaseRun {
  sourceDatabases(): Set<string>;
}

class HermesRun {
  readonly #db: Database;
  readonly #stores = new Map<string, HermesStore | null>();
  #sourceDatabases: Set<string> | null = null;

  constructor(db: Database) {
    this.#db = db;
  }

  store(dbPath: string): HermesStore | null {
    if (!this.#stores.has(dbPath)) {
      let store: HermesStore | null = null;
      try {
        store = HermesStore.open(dbPath);
      } catch (error) {
        logger.warning("Hermes database could not be opened.", {
          "event.name": "decant.ingest.hermes_open_failed",
          "file.path": dbPath,
          "error.message": hermesErrorMessage(error),
        });
      }
      this.#stores.set(dbPath, store);
    }
    return this.#stores.get(dbPath) ?? null;
  }

  sourceDatabases(): Set<string> {
    this.#sourceDatabases ??= knownSourceDatabases(this.#db, "hermes");
    return this.#sourceDatabases;
  }

  close(): void {
    for (const store of this.#stores.values()) {
      store?.close();
    }
    this.#stores.clear();
  }
}

function syncHermesSession(
  db: Database,
  file: SourceFile,
  ref: HermesSessionRef,
  hermes: HermesRun,
): SessionSyncOutcome {
  const prior = queryRow<{ hash: string | null; ingest_revision: number }>(
    db,
    "SELECT hash, ingest_revision FROM ingest_source WHERE path = ?1",
    [file.path],
  );
  if (
    prior != null &&
    prior.ingest_revision === INGEST_PIPELINE_REVISION &&
    prior.hash === ref.fingerprint
  ) {
    return { kind: "skipped" };
  }
  const holder = unreadableArchivedCopy(db, file, ref, hermes);
  if (holder != null) {
    if (isEmptyDatabase(holder.database)) {
      return { kind: "skipped" };
    }
    logger.warning("Hermes session kept from a profile database that could not be read.", {
      "event.name": "decant.ingest.hermes_copy_unreadable",
      "file.path": file.path,
      "source.path": holder.path,
    });
    return { kind: "failed" };
  }
  const store = hermes.store(ref.dbPath);
  if (store == null) {
    return { kind: "failed" };
  }
  let loaded: HermesLoadedSession | null;
  try {
    loaded = store.loadSession(ref.sessionId);
  } catch (error) {
    logger.warning("Source file could not be read.", {
      "event.name": "decant.ingest.source_read_failed",
      "file.path": file.path,
      "error.type": "hermes_read",
      "error.message":
        error instanceof HermesStoreError
          ? error.message
          : `Hermes session could not be read (${errorCode(error)})`,
    });
    return { kind: "failed" };
  }
  if (loaded == null) {
    return { kind: "skipped" };
  }
  const parsed = parseHermesSession(loaded.session, loaded.messages, loaded.modelUsage);
  const prepared: Prepared = {
    file,
    lineCount: loaded.messages.length,
    mtime: Math.trunc(ref.activity),
    size: 0,
    hash: ref.fingerprint,
  };
  const outcome = writeIngestedFile(db, prepared, parsed, hermes);
  return outcome.kind === "tombstoned"
    ? { kind: "tombstoned" }
    : {
        kind: "ingested",
        issues: parsed.issues,
        sessionIds: [outcome.sessionId, ...outcome.affectedSessionIds],
      };
}

function unreadableArchivedCopy(
  db: Database,
  file: SourceFile,
  ref: HermesSessionRef,
  hermes: HermesRun,
): { database: string; path: string } | null {
  const partial = file.hermesPartialDiscovery;
  const unreadable = [
    ...(file.hermesUnreadable ?? []),
    ...(partial == null
      ? []
      : [...hermes.sourceDatabases()].filter((database) => !partial.listed.has(database))),
  ];
  for (const database of unreadable) {
    const candidate = `${database}#${ref.sessionId}`;
    if (
      candidate !== file.path &&
      queryRow(db, "SELECT 1 FROM ingest_source WHERE path = ?1 AND tool = 'hermes'", [
        candidate,
      ]) != null
    ) {
      return { database, path: candidate };
    }
  }
  return null;
}

/** A Cursor CLI chat is a SQLite store, with `meta.json` beside it for a chat
 * the user opened. Its change key covers `meta.json` and the `-wal` too,
 * because a running chat appends to the WAL without touching `store.db`. A
 * store that cannot be read fails alone and is retried on the next sync. */
function syncCursorStore(db: Database, file: SourceFile): SessionSyncOutcome {
  let signature: CursorStoreSignature;
  try {
    signature = cursorStoreSignature(file.path);
  } catch (error) {
    return (error as { code?: string }).code === "ENOENT"
      ? { kind: "skipped" }
      : { kind: "failed" };
  }
  const prior = queryRow<{ hash: string | null; ingest_revision: number }>(
    db,
    "SELECT hash, ingest_revision FROM ingest_source WHERE path = ?1",
    [file.path],
  );
  if (
    prior != null &&
    prior.hash?.startsWith(`${signature.key}#`) === true &&
    prior.ingest_revision === INGEST_PIPELINE_REVISION
  ) {
    return { kind: "skipped" };
  }
  if (isEmptyDatabase(file.path)) {
    return { kind: "skipped" };
  }
  let source: CursorSource;
  try {
    source = readCursorSource(file.path);
  } catch (error) {
    logger.warning("Source file could not be read.", {
      "event.name": "decant.ingest.source_read_failed",
      "file.path": file.path,
      "error.type": "cursor_read",
      "error.message":
        error instanceof CursorSourceError
          ? error.message
          : `Cursor store could not be read (${errorCode(error)})`,
    });
    return { kind: "failed" };
  }
  if (source.fileMeta == null && get(source.storeMeta, "subagentInfo") == null) {
    return { kind: "skipped" };
  }
  const parsed = parseCursorSession(fallbackSessionId(file), source);
  parsed.session.isArchived = file.archived;
  const prepared: Prepared = {
    file,
    lineCount: parsed.session.messages.length,
    mtime: signature.mtime,
    size: signature.size,
    hash: `${signature.key}#${parsed.session.sourceSessionId}`,
  };
  const outcome = writeIngestedFile(db, prepared, parsed);
  return outcome.kind === "tombstoned"
    ? { kind: "tombstoned" }
    : {
        kind: "ingested",
        issues: parsed.issues,
        sessionIds: [outcome.sessionId, ...outcome.affectedSessionIds],
        bytes: signature.size,
      };
}

function syncAtifFile(db: Database, file: SourceFile): SessionSyncOutcome {
  let fd: number;
  try {
    fd = openSync(file.path, "r");
  } catch (error) {
    return (error as { code?: string }).code === "ENOENT"
      ? { kind: "skipped" }
      : { kind: "failed" };
  }
  let stats: Stats;
  let content: string;
  let changeKey: string;
  try {
    stats = fstatSync(fd);
    changeKey = `mtime-ms:${stats.mtimeMs}`;
    const prior = queryRow<{
      size: number;
      mtime: number;
      ingest_revision: number;
      hash: string | null;
    }>(db, "SELECT size, mtime, ingest_revision, hash FROM ingest_source WHERE path = ?1", [
      file.path,
    ]);
    if (
      prior != null &&
      prior.size === stats.size &&
      prior.mtime === mtimeSecs(stats) &&
      (prior.hash === changeKey || prior.hash?.startsWith(`${changeKey}|`) === true) &&
      prior.ingest_revision === INGEST_PIPELINE_REVISION
    ) {
      return { kind: "skipped" };
    }
    const limited = readSourceFile(fd);
    if (limited === null) {
      logger.warning("Source file could not be read.", {
        "event.name": "decant.ingest.source_read_failed",
        "file.path": file.path,
        "error.message": FILE_LIMIT_MESSAGE,
      });
      return { kind: "failed" };
    }
    content = limited;
  } catch (error) {
    logger.warning("Source file could not be read.", {
      "event.name": "decant.ingest.source_read_failed",
      "file.path": file.path,
      "error.type": (error as { code?: string }).code ?? "unknown",
      "error.message": error instanceof Error ? error.message : String(error),
    });
    return { kind: "failed" };
  } finally {
    try {
      closeSync(fd);
    } catch {}
  }

  const document = parseAtifDocument(fallbackSessionId(file), content, {
    sourcePath: file.path,
    projectPath: harborJobDir(file.path),
  });
  const mtime = mtimeSecs(stats);
  const unreadable = document.unreadable ? document.sessions[0]?.parsed : undefined;
  if (unreadable != null) {
    const kept = withImmediateTransaction(db, () =>
      keepArchivedSessionInTx(
        db,
        { file, lineCount: lineCount(content), mtime, size: stats.size, hash: changeKey },
        unreadable,
      ),
    );
    if (kept != null) {
      return kept;
    }
  }
  const issues: Issue[] = [];
  const subSessionIds: number[] = [];
  const subagentPaths = new Set<string>();
  let root: ParsedSession | null = null;
  const rootId = document.sessions.find((session) => session.key == null)?.parsed.session
    .sourceSessionId;
  const rootHash = withDeletedSha256(changeKey, hashDeletedContent(content));
  const preparedRoot: Prepared = {
    file,
    lineCount: lineCount(content),
    mtime,
    size: stats.size,
    hash: rootHash,
  };
  const rootSession = document.sessions.find((session) => session.key == null)?.parsed.session;
  if (rootSession != null && !tombstoneDeletedAtifId(db, preparedRoot, rootSession)) {
    writeIngestSource(db, preparedRoot, null, "skipped_deleted");
    return { kind: "tombstoned" };
  }
  const superseded =
    rootId == null
      ? null
      : queryRow<{ source_path: string | null }>(
          db,
          "SELECT source_path FROM session WHERE tool = 'atif' AND source_session_id = ?1",
          [rootId],
        )?.source_path;
  if (superseded != null && superseded !== file.path) {
    releaseRemovedAtifSubagents(db, superseded, new Set(), subSessionIds);
  }
  for (const { key, parsed } of document.sessions) {
    if (key == null) {
      root = parsed;
      continue;
    }
    const path = `${file.path}#${key}`;
    subagentPaths.add(path);
    const prepared: Prepared = {
      file: { tool: "atif", path, archived: false },
      lineCount: parsed.session.messages.length,
      mtime,
      size: stats.size,
      hash: changeKey,
    };
    const subOutcome = writeIngestedFile(db, prepared, parsed);
    if (subOutcome.kind === "ingested") {
      issues.push(...parsed.issues);
      subSessionIds.push(subOutcome.sessionId, ...subOutcome.affectedSessionIds);
    }
  }
  releaseRemovedAtifSubagents(db, file.path, subagentPaths, subSessionIds);
  if (root == null) {
    return subSessionIds.length > 0
      ? { kind: "failed", sessionIds: subSessionIds }
      : { kind: "failed" };
  }
  const rootOutcome = writeIngestedFile(db, preparedRoot, root);
  if (rootOutcome.kind === "tombstoned") {
    tombstoneAtifRun(db, file.path, root.session.rawMeta);
    return subSessionIds.length > 0
      ? { kind: "tombstoned", sessionIds: subSessionIds }
      : { kind: "tombstoned" };
  }
  return {
    kind: "ingested",
    issues: [...root.issues, ...issues],
    sessionIds: [rootOutcome.sessionId, ...rootOutcome.affectedSessionIds, ...subSessionIds],
    bytes: stats.size,
  };
}

/**
 * Marks the ID that a deleted trajectory's file now gives as deleted too.
 * Returns false when a session in the archive has that ID, which the file must
 * then not replace.
 */
function tombstoneDeletedAtifId(
  db: Database,
  { file, size, hash }: Prepared,
  { sourceSessionId, rawMeta }: ParsedSession["session"],
): boolean {
  return withImmediateTransaction(
    db,
    () =>
      !isDeletedAtifFile(db, {
        path: file.path,
        size,
        hash: hash ?? "",
        hasOwnId: sourceSessionId !== fallbackSessionId(file),
        rawMeta,
      }) || tombstoneUnusedIdentity(db, { tool: "atif", source_session_id: sourceSessionId }),
  );
}

function atifEmbeddedOwnerPath(
  db: Database,
  row: { path: string; session_id: number | null; raw_meta: string | null },
  docPath: string,
): string | null {
  const parentSessionIdOf = (rawMeta: string | null): string | null => {
    const parsed = parseObject(rawMeta);
    if (!isObject(parsed)) {
      return null;
    }
    return typeof parsed.parentSessionId === "string" && parsed.parentSessionId !== ""
      ? parsed.parentSessionId
      : null;
  };
  if (row.session_id != null) {
    let parentSid = parentSessionIdOf(row.raw_meta);
    if (parentSid == null) {
      return null;
    }
    const seen = new Set<string>();
    while (parentSid != null && !seen.has(parentSid)) {
      seen.add(parentSid);
      const parent = queryRow<{ source_path: string | null; raw_meta: string | null }>(
        db,
        "SELECT source_path, raw_meta FROM session WHERE tool = 'atif' AND source_session_id = ?1",
        [parentSid],
      );
      if (parent == null) {
        break;
      }
      const nextParentSid = parentSessionIdOf(parent.raw_meta);
      if (nextParentSid == null) {
        return parent.source_path;
      }
      parentSid = nextParentSid;
    }
  }
  for (
    let idx = row.path.indexOf("#", docPath.length + 1);
    idx >= 0;
    idx = row.path.indexOf("#", idx + 1)
  ) {
    const candidate = row.path.slice(0, idx);
    if (existsSync(candidate)) {
      return candidate;
    }
    const existing = queryRow<{
      session_id: number | null;
      status: string | null;
      hash: string | null;
      raw_meta: string | null;
    }>(
      db,
      `SELECT i.session_id, i.status, i.hash, s.raw_meta
         FROM ingest_source i
         LEFT JOIN session s ON s.id = i.session_id
        WHERE i.tool = 'atif' AND i.path = ?1`,
      [candidate],
    );
    if (
      existing != null &&
      (existing.session_id != null
        ? !isEmbeddedAtifMeta(parseObject(existing.raw_meta))
        : existing.status === "skipped_deleted" || deletedSha256(existing.hash) != null)
    ) {
      return candidate;
    }
  }
  return docPath;
}

function releaseRemovedAtifSubagents(
  db: Database,
  path: string,
  current: Set<string>,
  affectedOut?: number[],
): void {
  const prefix = `${path}#`;
  const escaped = prefix.replace(/[\\%_]/g, (char) => `\\${char}`);
  // LIKE ignores ASCII case, so the prefix is checked again exactly.
  const stale = queryRows<{
    path: string;
    session_id: number | null;
    status: string | null;
    hash: string | null;
    raw_meta: string | null;
  }>(
    db,
    `SELECT i.path, i.session_id, i.status, i.hash, s.raw_meta
       FROM ingest_source i
       LEFT JOIN session s ON s.id = i.session_id
      WHERE i.tool = 'atif' AND i.path LIKE ?1 ESCAPE '\\'`,
    [`${escaped}%`],
  ).filter((row) => {
    if (!row.path.startsWith(prefix) || current.has(row.path)) {
      return false;
    }
    if (row.session_id == null) {
      if (
        row.status === "skipped_deleted" ||
        deletedSha256(row.hash) != null ||
        existsSync(row.path)
      ) {
        return false;
      }
    } else if (!isEmbeddedAtifMeta(parseObject(row.raw_meta))) {
      return false;
    }
    return atifEmbeddedOwnerPath(db, row, path) === path;
  });
  if (stale.length === 0) {
    return;
  }
  withImmediateTransaction(db, () => {
    for (const row of stale) {
      if (row.session_id != null) {
        deleteSessionRow(db, row.session_id, affectedOut);
      }
      runStatement(db, "DELETE FROM ingest_issue WHERE source_path = ?1", [row.path]);
      runStatement(db, "DELETE FROM ingest_source WHERE path = ?1", [row.path]);
    }
    bumpSyncStateGeneration(db, SYNC_STATE_DERIVED_PENDING);
    bumpSyncStateGeneration(db, SYNC_STATE_RECOMMENDATIONS_PENDING);
  });
}

/** ATIF files carry no fixed name, so a `.json` file counts when its head
 * declares an ATIF schema version. Harbor's own names are accepted without
 * that check, in case a producer writes a large `agent` object first. */
const ATIF_SNIFF_BYTES = 64 * 1024;
const ATIF_SCHEMA_PATTERN = /"schema_version"\s*:\s*"ATIF-v/;
const HARBOR_TRAJECTORY_NAME = /^trajectory(?:\.cont-\d+|\.summarization-[^/\\]+)?\.json$/;

export function isAtifDocument(path: string): boolean {
  const name = pathBasename(path);
  if (!name.endsWith(".json")) {
    return false;
  }
  if (HARBOR_TRAJECTORY_NAME.test(name) || name.endsWith(".atif.json")) {
    return true;
  }
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch {
    return false;
  }
  try {
    const buffer = Buffer.allocUnsafe(ATIF_SNIFF_BYTES);
    const bytesRead = readSync(fd, buffer, 0, buffer.length, 0);
    return ATIF_SCHEMA_PATTERN.test(buffer.subarray(0, bytesRead).toString("utf8"));
  } catch {
    return false;
  } finally {
    try {
      closeSync(fd);
    } catch {}
  }
}

/** Harbor writes a trial's trajectory to `<jobs>/<job>/<trial>/agent/`. The
 * job directory groups a run's trials the way a project groups sessions; a
 * container working directory recorded in the trajectory names nothing on
 * this machine. */
export function harborJobDir(path: string): string | null {
  const agentDir = dirname(path);
  if (pathBasename(agentDir) !== "agent") {
    return null;
  }
  const trialDir = dirname(agentDir);
  const jobDir = dirname(trialDir);
  return jobDir === trialDir ? null : jobDir;
}

/** Identity for a document that names neither a `trajectory_id` nor a
 * `session_id`. Harbor names every trial's file `trajectory.json`, so the
 * file name alone would collide; a digest of the path keeps it stable. */
function atifFallbackId(path: string): string {
  const digest = createHash("sha256").update(path).digest("hex").slice(0, 12);
  return `${fileStem(path)}-${digest}`;
}

function errorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^[A-Z0-9_]{1,40}$/.test(code) ? code : "unknown error";
}

const CURSOR_STORE_NAME = "store.db";

interface CursorStoreSignature {
  /** Per-file existence, size, and nanosecond mtime, stored in
   * `ingest_source.hash` followed by `#` and the agent ID read with it, so an
   * identity change can still name the old one after its session row is
   * gone. A checkpoint can move bytes from the WAL into
   * `store.db` and a new commit can follow within the same second, so a
   * combined size or whole-second mtime can repeat across different
   * content. */
  key: string;
  size: number;
  mtime: number;
}

function cursorStoreSignature(path: string): CursorStoreSignature {
  const parts: string[] = [];
  let size = 0;
  let mtime = 0;
  for (const [name, file] of [
    ["store", path],
    ["wal", `${path}-wal`],
    ["meta", cursorMetaPath(path)],
  ] as const) {
    let stats: BigIntStats;
    try {
      stats = statSync(file, { bigint: true });
    } catch (error) {
      if (name === "store") throw error;
      parts.push(`${name}=-`);
      continue;
    }
    parts.push(`${name}=${stats.size}@${stats.mtimeNs}`);
    size += Number(stats.size);
    mtime = Math.max(mtime, Number(stats.mtimeNs / 1_000_000_000n));
  }
  return { key: `cursor:v1;${parts.join(";")}`, size, mtime };
}

function cursorMetaPath(path: string): string {
  return join(dirname(path), "meta.json");
}

/** Cursor creates a store for every chat it opens; only those whose
 * `meta.json` says a conversation happened hold a transcript. A subagent's
 * store has no `meta.json`, so a store without one stays a candidate and
 * `syncCursorStore` keeps it only when it names a parent agent. */
function isCursorConversationStore(path: string): boolean {
  let text: string;
  try {
    text = readFileSync(cursorMetaPath(path), "utf8");
  } catch (error) {
    return (error as { code?: string }).code === "ENOENT";
  }
  try {
    return get(JSON.parse(text) as Json, "hasConversation") === true;
  } catch {
    return false;
  }
}

type OpenCodeLoaded =
  ({ format: "v2" } & OpenCodeLoadedSession) | ({ format: "v1" } & OpenCodeLegacyLoadedSession);

function readOpenCodeSession(
  store: OpenCodeStore,
  ref: OpenCodeSessionRef,
  sourcePath: string,
): OpenCodeLoaded | null | "failed" {
  try {
    if (ref.format === "v1") {
      const loaded = store.loadLegacySession(ref.sessionId);
      return loaded == null ? null : { format: "v1", ...loaded };
    }
    const loaded = store.loadSession(ref.sessionId);
    return loaded == null ? null : { format: "v2", ...loaded };
  } catch (error) {
    logger.warning("Source file could not be read.", {
      "event.name": "decant.ingest.source_read_failed",
      "file.path": sourcePath,
      "error.type": "opencode_read",
      "error.message": error instanceof Error ? error.message : String(error),
    });
    return "failed";
  }
}

/** OpenCode names a child session only inside the parent's spawn tool
 * result, so the child's spawn link is resolved once both sides are stored,
 * before lineage resolution reads it. 2.x writes `subagent` with
 * `state.metadata.sessionID`; 1.x, and 2.x rows the migrator copied from 1.x
 * (it never renames them in data), write `task` with `state.metadata.sessionId`.
 * A 1.x result's `raw` is the tool part, whose `id` is the part id and whose
 * `callID` is the call; a 2.x result's `id` is the call. */
function resolveOpenCodeSpawnLinks(db: Database): void {
  runStatement(
    db,
    `UPDATE session
        SET spawn_tool_use_id = (
          SELECT COALESCE(json_extract(${MESSAGE_METADATA_SQL}, '$.callID'), json_extract(${MESSAGE_METADATA_SQL}, '$.id'))
            FROM message m
            JOIN session parent ON parent.id = m.session_id
           WHERE parent.tool = 'opencode'
             AND parent.source_session_id = json_extract(session.raw_meta, '$.parentSessionId')
             AND m.role = 'tool'
             AND json_valid(${MESSAGE_METADATA_SQL})
             AND ((json_extract(${MESSAGE_METADATA_SQL}, '$.name') = 'subagent'
                   AND json_extract(${MESSAGE_METADATA_SQL}, '$.state.metadata.sessionID') = session.source_session_id)
               OR (COALESCE(json_extract(${MESSAGE_METADATA_SQL}, '$.tool'), json_extract(${MESSAGE_METADATA_SQL}, '$.name')) = 'task'
                   AND json_extract(${MESSAGE_METADATA_SQL}, '$.state.metadata.sessionId') = session.source_session_id))
           ORDER BY m.id
           LIMIT 1)
      WHERE tool = 'opencode'
        AND is_subagent = 1
        AND spawn_tool_use_id IS NULL
        AND raw_meta IS NOT NULL
        AND json_valid(raw_meta)`,
  );
}

export function seedModelPricing(db: Database): void {
  const stored = new Map(
    queryRows<{
      model: string;
      input_per_mtok: number | null;
      output_per_mtok: number | null;
      cache_read_per_mtok: number | null;
      cache_write_per_mtok: number | null;
      cache_write_1h_per_mtok: number | null;
      source: string | null;
    }>(
      db,
      `SELECT model, input_per_mtok, output_per_mtok, cache_read_per_mtok,
              cache_write_per_mtok, cache_write_1h_per_mtok, source
         FROM model_pricing`,
    ).map((row) => [row.model, row]),
  );
  const pending = [...defaultPricing()].filter(([model, price]) => {
    const row = stored.get(model);
    return (
      row == null ||
      (row.source === "seed" &&
        (row.input_per_mtok !== price.inputPerMtok ||
          row.output_per_mtok !== price.outputPerMtok ||
          row.cache_read_per_mtok !== price.cacheReadPerMtok ||
          row.cache_write_per_mtok !== price.cacheWritePerMtok ||
          row.cache_write_1h_per_mtok !== price.cacheWrite1hPerMtok))
    );
  });
  if (pending.length === 0) {
    return;
  }
  const insert = db.prepare(
    `INSERT INTO model_pricing(
       model, input_per_mtok, output_per_mtok, cache_read_per_mtok,
       cache_write_per_mtok, cache_write_1h_per_mtok, source, updated_at
     )
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'seed', datetime('now'))
     ON CONFLICT(model) DO UPDATE SET
       input_per_mtok = excluded.input_per_mtok,
       output_per_mtok = excluded.output_per_mtok,
       cache_read_per_mtok = excluded.cache_read_per_mtok,
       cache_write_per_mtok = excluded.cache_write_per_mtok,
       cache_write_1h_per_mtok = excluded.cache_write_1h_per_mtok,
       updated_at = excluded.updated_at
     WHERE model_pricing.source = 'seed'
       AND (model_pricing.input_per_mtok IS NOT excluded.input_per_mtok
         OR model_pricing.output_per_mtok IS NOT excluded.output_per_mtok
         OR model_pricing.cache_read_per_mtok IS NOT excluded.cache_read_per_mtok
         OR model_pricing.cache_write_per_mtok IS NOT excluded.cache_write_per_mtok
         OR model_pricing.cache_write_1h_per_mtok IS NOT excluded.cache_write_1h_per_mtok)`,
  );
  try {
    withImmediateTransaction(db, () => {
      for (const [model, price] of pending) {
        insert.run(
          model,
          price.inputPerMtok,
          price.outputPerMtok,
          price.cacheReadPerMtok,
          price.cacheWritePerMtok,
          price.cacheWrite1hPerMtok,
        );
      }
    });
  } finally {
    insert.finalize();
  }
}

export function resolveSubagentParents(db: Database): boolean {
  const rows = queryRows<{
    id: number;
    tool: Tool;
    source_session_id: string;
    raw_meta: string | null;
    source_path: string | null;
    spawn_tool_use_id: string | null;
    agent_id: string | null;
    agent_type: string | null;
    spawn_depth: number | null;
    is_subagent: number;
    parent_session_id: number | null;
    first_fields: string | null;
  }>(
    db,
    `SELECT s.id, s.source_session_id, s.raw_meta, s.source_path, s.spawn_tool_use_id,
              s.agent_id, s.agent_type, s.spawn_depth, s.is_subagent, s.parent_session_id,
              s.tool,
              (SELECT CASE WHEN json_valid(${MESSAGE_METADATA_SQL})
                           THEN json_extract(${MESSAGE_METADATA_SQL}, '$.isSidechain', '$.sessionId', '$.agentId')
                      END
               FROM message m
               WHERE m.session_id = s.id
               ORDER BY m.seq
               LIMIT 1) AS first_fields
       FROM session s
       WHERE s.tool IN ('claude_code', 'codex', 'gemini', 'opencode', 'cursor', 'atif', 'hermes')`,
  );

  const sessionBySource = new Map<string, number>();
  const rootByClaudeSession = new Map<string, number>();
  const rootByChild = new Map<number, number>();
  const inferred = new Map<number, InferredSubagent>();
  const atifFileRefs = atifFileRefParents(rows);
  for (const row of rows) {
    const info = row.tool === "atif" ? inferAtifSubagent(row, atifFileRefs) : inferSubagent(row);
    inferred.set(row.id, info);
    sessionBySource.set(sourceKey(row.tool, row.source_session_id), row.id);
    if (!info.isSubagent) {
      if (info.rootKey != null) {
        rootByClaudeSession.set(info.rootKey, row.id);
      }
    }
  }

  for (const row of rows) {
    const info = inferred.get(row.id);
    if (info == null || !info.isSubagent) {
      continue;
    }
    const rootKey = info.rootKey;
    const rootId =
      (rootKey == null || row.tool === "atif" ? null : rootByClaudeSession.get(rootKey)) ??
      (rootKey == null ? null : sessionBySource.get(sourceKey(row.tool, rootKey))) ??
      null;
    if (rootId != null) {
      rootByChild.set(row.id, rootId);
    }
  }

  const findSpawner = db.prepare(
    `SELECT b.session_id AS session_id
     FROM block b
     JOIN session s ON s.id = b.session_id
     WHERE b.type = 'tool_use' AND b.tool_use_id = ?1
     ORDER BY s.is_subagent DESC, b.id DESC
     LIMIT 1`,
  );
  const findCodexSpawners = db.prepare(
    `SELECT call.tool_use_id AS tool_use_id,
            result.tool_result AS tool_result,
            result.tool_result_bytes AS tool_result_bytes
     FROM block call INDEXED BY idx_block_tool
     JOIN message call_message ON call_message.id = call.message_id
     JOIN block result
       ON result.session_id = call.session_id
      AND result.tool_use_id = call.tool_use_id
      AND result.type = 'tool_result'
     WHERE call.session_id = ?1
       AND call.type = 'tool_use'
       AND call.tool_name = 'spawn_agent'
       AND result.tool_result IS NOT NULL
     ORDER BY call_message.seq DESC, call.ordinal DESC, call.id DESC`,
  );
  interface CodexSpawnerCandidate {
    toolUseId: string;
    rawResult: string | Uint8Array | null;
    rawBytes: number | null;
    lowerResult?: string | null;
  }
  const codexSpawnersByRoot = new Map<number, CodexSpawnerCandidate[]>();
  const clearAtif = db.prepare(
    `UPDATE session
     SET is_subagent = 0, parent_session_id = NULL, spawn_tool_use_id = NULL,
         agent_id = NULL, agent_type = NULL, spawn_depth = NULL
     WHERE id = ?1`,
  );
  const update = db.prepare(
    `UPDATE session
     SET is_subagent = ?1,
         parent_session_id = ?2,
         spawn_tool_use_id = COALESCE(spawn_tool_use_id, ?3),
         agent_id = COALESCE(agent_id, ?4),
         agent_type = COALESCE(agent_type, ?5),
         spawn_depth = COALESCE(spawn_depth, ?6)
     WHERE id = ?7`,
  );
  let parentChanged = false;
  try {
    withImmediateTransaction(db, () => {
      for (const row of rows) {
        const info = inferred.get(row.id);
        if (info == null || !info.isSubagent) {
          if (row.tool === "atif" && row.is_subagent !== 0) {
            clearAtif.run(row.id);
            parentChanged = true;
          }
          continue;
        }
        const rootId = rootByChild.get(row.id) ?? null;
        let parentId: number | null = null;
        let spawnToolUseId = info.spawnToolUseId;
        if (spawnToolUseId == null && row.tool === "codex" && rootId != null) {
          let candidates = codexSpawnersByRoot.get(rootId);
          if (candidates == null) {
            candidates = (
              findCodexSpawners.all(rootId) as {
                tool_use_id: string;
                tool_result: string | Uint8Array | null;
                tool_result_bytes: number | null;
              }[]
            ).map((candidate) => ({
              toolUseId: candidate.tool_use_id,
              rawResult: candidate.tool_result,
              rawBytes: candidate.tool_result_bytes,
            }));
            codexSpawnersByRoot.set(rootId, candidates);
          }
          const needle = row.source_session_id.toLowerCase();
          for (const candidate of candidates) {
            if (candidate.lowerResult === undefined) {
              try {
                const decoded = decodeBlockToolResult(candidate.rawResult, candidate.rawBytes);
                candidate.lowerResult = decoded == null ? null : decoded.toLowerCase();
              } catch {
                candidate.lowerResult = null;
              }
            }
            if (candidate.lowerResult?.includes(needle)) {
              spawnToolUseId = candidate.toolUseId;
              break;
            }
          }
        }
        // ATIF call IDs are only unique within a document, so an archive-wide
        // lookup could name another trial's session. The parser already
        // named the parent, which is the session that made the call.
        if (spawnToolUseId != null && row.tool !== "atif") {
          const spawner = findSpawner.get(spawnToolUseId) as { session_id: number } | null;
          if (spawner != null && spawner.session_id !== row.id) {
            parentId = spawner.session_id;
          }
        }
        parentId ??= rootId;
        const nextParent = parentId === row.id ? null : parentId;
        // Rewriting identical values still dirties the session pages, so a
        // resolved archive would log a WAL write per subagent on every pass.
        if (
          row.is_subagent === 1 &&
          row.parent_session_id === nextParent &&
          row.spawn_tool_use_id === (row.spawn_tool_use_id ?? spawnToolUseId) &&
          row.agent_id === (row.agent_id ?? info.agentId) &&
          row.agent_type === (row.agent_type ?? info.agentType) &&
          row.spawn_depth === (row.spawn_depth ?? info.spawnDepth)
        ) {
          continue;
        }
        if (row.parent_session_id !== nextParent) {
          parentChanged = true;
        }
        update.run(
          1,
          nextParent,
          spawnToolUseId,
          info.agentId,
          info.agentType,
          info.spawnDepth,
          row.id,
        );
      }
      if (parentChanged) {
        bumpEconomicsSeq(db);
      }
    });
  } finally {
    clearAtif.finalize();
    update.finalize();
    findCodexSpawners.finalize();
    findSpawner.finalize();
  }
  return parentChanged;
}

export function materializeMissingReasoningEfforts(db: Database): number {
  const pendingStatement = db.prepare(
    `SELECT id, tool, source_session_id, source_path
       FROM session
       WHERE reasoning_effort_checked = 0`,
  );
  let rows: {
    id: number;
    tool: Tool;
    source_session_id: string;
    source_path: string | null;
  }[];
  try {
    rows = pendingStatement.all() as typeof rows;
  } finally {
    pendingStatement.finalize();
  }
  if (rows.length === 0) {
    return 0;
  }

  const efforts: ({ id: number } & ReasoningEffortSummary)[] = [];
  for (const row of rows) {
    if (row.source_path == null) {
      efforts.push({ id: row.id, summary: null, levels: [] });
      continue;
    }
    try {
      efforts.push({ id: row.id, ...reasoningEffortFromSource(row.tool, row.source_path) });
    } catch (error) {
      if ((error as { code?: string }).code === "ENOENT") {
        efforts.push({ id: row.id, summary: null, levels: [] });
      }
    }
  }
  if (efforts.length === 0) {
    return 0;
  }

  const update = db.prepare(
    `UPDATE session
     SET reasoning_effort = ?2, reasoning_effort_levels = ?3, reasoning_effort_checked = 1
     WHERE id = ?1`,
  );
  try {
    withImmediateTransaction(db, () => {
      for (const row of efforts) {
        update.run(row.id, row.summary, canonicalJson(row.levels));
      }
    });
  } finally {
    update.finalize();
  }
  return efforts.length;
}

interface ReasoningEffortSummary {
  summary: string | null;
  levels: string[];
}

function reasoningEffortFromSource(tool: Tool, path: string): ReasoningEffortSummary {
  if (tool === "cursor" || tool === "atif") {
    return { summary: null, levels: [] };
  }
  const efforts = new Set<string>();
  const scan: EffortScan = { tool, efforts, sawMeta: false, historyStart: null };
  const buffer = Buffer.allocUnsafe(64 * 1024);
  const decoder = new StringDecoder("utf8");
  let pending = "";
  const fd = openSync(path, "r");
  try {
    while (true) {
      const bytesRead = readSync(fd, buffer, 0, buffer.length, null);
      if (bytesRead === 0) {
        break;
      }
      pending += decoder.write(buffer.subarray(0, bytesRead));
      let newline = pending.indexOf("\n");
      while (newline >= 0) {
        collectReasoningEffort(scan, pending.slice(0, newline));
        pending = pending.slice(newline + 1);
        newline = pending.indexOf("\n");
      }
    }
    collectReasoningEffort(scan, pending + decoder.end());
  } finally {
    try {
      closeSync(fd);
    } catch {}
  }
  const levels = reasoningEffortLevels(efforts);
  return { summary: summarizeReasoningEfforts(levels), levels };
}

interface EffortScan {
  tool: Tool;
  efforts: Set<string>;
  sawMeta: boolean;
  historyStart: number | null;
}

function collectReasoningEffort(scan: EffortScan, line: string): void {
  if (line.trim() === "") {
    return;
  }
  try {
    const value = JSON.parse(line) as Json;
    const typ = asString(get(value, "type"));
    if (scan.tool === "codex" && typ === "session_meta" && !scan.sawMeta) {
      scan.sawMeta = true;
      scan.historyStart = forkHistoryStart(get(value, "payload"));
    }
    const ordinal = asInteger(get(value, "ordinal"));
    if (scan.historyStart != null && ordinal != null && ordinal < scan.historyStart) {
      return;
    }
    const effort =
      scan.tool === "claude_code"
        ? recordedReasoningEffort(get(value, "effort"))
        : recordedReasoningEffort(get(get(value, "payload"), "effort"));
    if (effort != null && (scan.tool === "claude_code" || typ === "turn_context")) {
      scan.efforts.add(effort);
    }
  } catch {}
}

function sourceKey(tool: Tool, sourceSessionId: string): string {
  return `${tool}\0${sourceSessionId}`;
}

interface InferredSubagent {
  isSubagent: boolean;
  rootKey: string | null;
  spawnToolUseId: string | null;
  agentId: string | null;
  agentType: string | null;
  spawnDepth: number | null;
}

function inferSubagent(row: {
  tool: Tool;
  source_session_id: string;
  raw_meta: string | null;
  source_path: string | null;
  spawn_tool_use_id: string | null;
  agent_id: string | null;
  agent_type: string | null;
  spawn_depth: number | null;
  is_subagent: number;
  first_fields: string | null;
}): InferredSubagent {
  const meta = parseObject(row.raw_meta);
  const first = firstMessageFields(row.first_fields);
  const source = get(meta, "source");
  const cursorStore = get(meta, "store");
  const cursorSubagent = get(cursorStore, "subagentInfo");
  const subagentSource = get(source, "subagent");
  const threadSpawn = get(subagentSource, "thread_spawn");
  const parentThreadId =
    asString(get(meta, "parent_thread_id")) ??
    asString(get(threadSpawn, "parent_thread_id")) ??
    asString(get(meta, "parentSessionId"));
  const fromPath =
    row.tool !== "hermes" &&
    row.source_path != null &&
    /(?:^|[/\\])subagents(?:[/\\])/.test(row.source_path);
  const isSubagent =
    row.is_subagent !== 0 ||
    fromPath ||
    asBoolean(get(meta, "isSubagent")) === true ||
    asBoolean(get(first, "isSidechain")) === true ||
    subagentSource !== undefined ||
    parentThreadId != null;
  return {
    isSubagent,
    rootKey:
      parentThreadId ??
      asString(get(cursorSubagent, "rootParentAgentId")) ??
      asString(get(cursorSubagent, "parentAgentId")) ??
      asString(get(meta, "sessionId")) ??
      asString(get(first, "sessionId")),
    spawnToolUseId:
      row.spawn_tool_use_id ??
      asString(get(meta, "spawnToolUseId")) ??
      asString(get(meta, "toolUseId")) ??
      asString(get(cursorSubagent, "toolCallId")),
    agentId:
      row.agent_id ??
      asString(get(meta, "agent_nickname")) ??
      asString(get(threadSpawn, "agent_nickname")) ??
      asString(get(meta, "agentId")) ??
      asString(get(cursorStore, "agentId")) ??
      asString(get(first, "agentId")) ??
      (isSubagent && row.tool === "codex" ? row.source_session_id : null),
    agentType:
      row.agent_type ??
      asString(get(meta, "agent_role")) ??
      asString(get(threadSpawn, "agent_role")) ??
      asString(subagentSource) ??
      asString(get(meta, "agentType")) ??
      asString(get(meta, "subagentType")) ??
      asString(get(meta, "subagent_type")) ??
      asString(get(cursorSubagent, "typeName")),
    spawnDepth:
      row.spawn_depth ?? asInteger(get(threadSpawn, "depth")) ?? asInteger(get(meta, "spawnDepth")),
  };
}

type SubagentRow = Parameters<typeof inferSubagent>[0];

interface AtifFileRefParent {
  parent: string;
  spawnToolUseId: string | null;
  trajectoryId: string | null;
  sessionId: string | null;
  legacyIds: readonly string[];
}

/** A subagent stored in its own file (Harbor's Terminus 2 writes each
 * summarization subagent beside the main trajectory) is named only by its
 * parent's `trajectory_path` ref. The parser resolves those refs to paths, so
 * the child is found by the path its own session was read from. */
function atifFileRefParents(rows: readonly SubagentRow[]): Map<string, AtifFileRefParent[]> {
  const parents = new Map<string, AtifFileRefParent[]>();
  for (const row of rows) {
    if (row.tool !== "atif") {
      continue;
    }
    const refs = get(parseObject(row.raw_meta), "subagentFileRefs");
    if (!Array.isArray(refs)) {
      continue;
    }
    for (const ref of refs) {
      const path = asString(get(ref, "path"));
      if (path == null) {
        continue;
      }
      const trajectoryId = asString(get(ref, "trajectoryId"));
      const sessionId = asString(get(ref, "sessionId"));
      const rawLegacy = get(ref, "ids");
      const legacyIds =
        trajectoryId == null && sessionId == null && Array.isArray(rawLegacy)
          ? rawLegacy
              .map((value) => asString(value))
              .filter((value): value is string => value != null)
          : [];
      const entry: AtifFileRefParent = {
        parent: row.source_session_id,
        spawnToolUseId: asString(get(ref, "spawnToolUseId")),
        trajectoryId,
        sessionId,
        legacyIds,
      };
      const list = parents.get(path);
      if (list == null) {
        parents.set(path, [entry]);
      } else {
        list.push(entry);
      }
    }
  }
  return parents;
}

function inferAtifSubagent(
  row: SubagentRow,
  fileRefs: ReadonlyMap<string, readonly AtifFileRefParent[]>,
): InferredSubagent {
  const meta = parseObject(row.raw_meta);
  const parent = asString(get(meta, "parentSessionId"));
  const candidates = row.source_path == null ? undefined : fileRefs.get(row.source_path);
  const childTrajectoryId = asString(get(meta, "trajectory_id"));
  const childSessionId = asString(get(meta, "session_id"));
  const fileRef =
    candidates?.find((ref) => {
      if (ref.trajectoryId != null || ref.sessionId != null) {
        return ref.trajectoryId != null && childTrajectoryId != null
          ? ref.trajectoryId === childTrajectoryId
          : ref.sessionId != null && ref.sessionId === childSessionId;
      }
      return ref.legacyIds.some((id) => id === childTrajectoryId || id === childSessionId);
    }) ??
    candidates?.find(
      (ref) => ref.trajectoryId == null && ref.sessionId == null && ref.legacyIds.length === 0,
    );
  if (parent == null && fileRef == null) {
    return {
      isSubagent: false,
      rootKey: null,
      spawnToolUseId: row.spawn_tool_use_id,
      agentId: row.agent_id,
      agentType: row.agent_type,
      spawnDepth: row.spawn_depth,
    };
  }
  return {
    isSubagent: true,
    rootKey: parent ?? fileRef?.parent ?? null,
    spawnToolUseId: row.spawn_tool_use_id ?? fileRef?.spawnToolUseId ?? null,
    agentId: row.agent_id ?? asString(get(meta, "session_id")) ?? row.source_session_id,
    agentType: row.agent_type ?? asString(get(get(meta, "agent"), "name")),
    spawnDepth: row.spawn_depth,
  };
}

function ingestSourceMatchesPrior(
  db: Database,
  path: string,
  expected: ExpectedIngestSourcePrior,
): boolean {
  const current = queryRow<{
    size: number;
    mtime: number | null;
    ingest_revision: number;
    session_id: number | null;
    hash: string | null;
  }>(
    db,
    "SELECT size, mtime, ingest_revision, session_id, hash FROM ingest_source WHERE path = ?1",
    [path],
  );
  if (!expected.exists) {
    return current == null;
  }
  return (
    current != null &&
    current.size === expected.size &&
    current.mtime === expected.mtime &&
    current.ingest_revision === expected.ingestRevision &&
    current.session_id === expected.sessionId &&
    current.hash === expected.hash
  );
}

function writeIngestedFileIfPriorMatches(
  db: Database,
  prepared: Prepared,
  parsed: ParsedSession,
  expectedPrior: ExpectedIngestSourcePrior,
  sourceStats: BigIntStats,
  holdsRecords: boolean,
  checkpointFull?: FullParseWithCheckpointResult,
):
  | { kind: "ingested"; sessionId: number; affectedSessionIds: number[] }
  | KeptOutcome
  | { kind: "tombstoned" }
  | { kind: "conflict"; liveChanged?: boolean } {
  return withImmediateTransaction(db, () => {
    try {
      const live = statSync(prepared.file.path, { bigint: true });
      if (
        live.dev !== sourceStats.dev ||
        live.ino !== sourceStats.ino ||
        live.size < sourceStats.size ||
        (live.size === sourceStats.size &&
          (live.mtimeNs !== sourceStats.mtimeNs || live.ctimeNs !== sourceStats.ctimeNs))
      ) {
        return { kind: "conflict", liveChanged: true };
      }
    } catch {
      return { kind: "conflict", liveChanged: true };
    }
    if (!ingestSourceMatchesPrior(db, prepared.file.path, expectedPrior)) {
      return { kind: "conflict" };
    }
    if (holdsRecords) {
      return writeIngestedFileInTx(db, prepared, parsed, undefined, checkpointFull);
    }
    const marked = { ...prepared, hash: noRecordsHash(sourceStats) };
    return keepArchivedSessionInTx(db, marked, parsed) ?? writeIngestedFileInTx(db, marked, parsed);
  });
}

const NO_RECORDS_PREFIX = "no-records:";

function noRecordsHash(stats: BigIntStats): string {
  return `${NO_RECORDS_PREFIX}${stats.mtimeNs}`;
}

function isNoRecordsHash(hash: string | null): boolean {
  return hash?.startsWith(NO_RECORDS_PREFIX) === true;
}

function matchesNoRecordsHash(hash: string | null, stats: BigIntStats): boolean {
  const expected = noRecordsHash(stats);
  return (
    hash === expected ||
    hash?.startsWith(`${expected}${MOVED_FROM}`) === true ||
    hash?.startsWith(`${expected}|`) === true
  );
}

const MOVED_FROM = ":moved-from:";
const UNREDACTED_SESSION_TAG = "unredacted-session";

function hasUnredactedTag(hash: string | null | undefined): boolean {
  return hash?.split("|").includes(UNREDACTED_SESSION_TAG) === true;
}

function withUnredactedTag(hash: string | null | undefined): string {
  if (hash == null || hash === "") {
    return UNREDACTED_SESSION_TAG;
  }
  return hasUnredactedTag(hash) ? hash : `${hash}|${UNREDACTED_SESSION_TAG}`;
}

function sourcePredatesRedaction(row: {
  ingest_revision: number | null;
  hash: string | null;
}): boolean {
  return (row.ingest_revision ?? 0) < FIRST_REDACTING_REVISION || hasUnredactedTag(row.hash);
}

function originBeforeMove(hash: string | null): string | null {
  if (hash == null || !isNoRecordsHash(hash)) {
    return null;
  }
  const at = hash.indexOf(MOVED_FROM);
  if (at < 0) {
    return null;
  }
  const tail = hash.slice(at + MOVED_FROM.length);
  const bar = tail.indexOf("|");
  return bar < 0 ? tail : tail.slice(0, bar);
}

interface KeptOutcome {
  kind: "kept";
  changedSessionId: number | null;
  issues: Issue[];
}

function keepArchivedSessionInTx(
  db: Database,
  prepared: Prepared,
  parsed: ParsedSession,
): KeptOutcome | null {
  const { path, tool } = prepared.file;
  const movedFrom = followCodexMove(db, prepared.file) ?? followDeletedNoRecordsMove(db, prepared);
  const source = queryRow<{
    session_id: number | null;
    status: IngestStatus | null;
    hash: string | null;
    ingest_revision: number | null;
    unparsed: number;
  }>(
    db,
    `SELECT session_id, status, hash, ingest_revision,
            EXISTS (SELECT 1 FROM ingest_issue
                     WHERE source_path = ?1 AND code = 'unparsed_line') AS unparsed
       FROM ingest_source WHERE path = ?1`,
    [path],
  );
  const alreadyArchived =
    source != null ||
    queryRow(db, "SELECT 1 FROM session WHERE tool = ?1 AND source_session_id = ?2", [
      tool,
      parsed.session.sourceSessionId,
    ]) != null;
  if (!alreadyArchived) {
    return null;
  }
  const sessionId = source?.session_id ?? null;
  const issues =
    sessionId == null ? [] : parsed.issues.filter((issue) => issue.code === "unparsed_line");
  runStatement(db, "DELETE FROM ingest_issue WHERE source_path = ?1 AND code = 'unparsed_line'", [
    path,
  ]);
  insertIngestIssues(db, path, issues);
  runStatement(db, "DELETE FROM ingest_checkpoint WHERE path = ?1", [path]);
  const hasIssues =
    queryRow<{ n: number }>(db, "SELECT 1 AS n FROM ingest_issue WHERE source_path = ?1 LIMIT 1", [
      path,
    ]) != null;
  const origin = originBeforeMove(source?.hash ?? null) ?? movedFrom;
  const baseHash =
    origin == null || origin === path ? prepared.hash : `${prepared.hash}${MOVED_FROM}${origin}`;
  const isDeleted = source?.status === "skipped_deleted";
  const deletedHash = isDeleted
    ? withDeletedSha256(baseHash, prepared.size > 0 ? hashDeletedFile(path) : null)
    : baseHash;
  const keepsUnredacted =
    sessionId != null &&
    ((source != null && sourcePredatesRedaction(source)) ||
      queryRows<{ ingest_revision: number | null; hash: string | null }>(
        db,
        "SELECT ingest_revision, hash FROM ingest_source WHERE session_id = ?1",
        [sessionId],
      ).some(sourcePredatesRedaction));
  const finalHash = keepsUnredacted ? withUnredactedTag(deletedHash) : deletedHash;
  writeIngestSource(
    db,
    { ...prepared, hash: finalHash },
    sessionId,
    isDeleted ? "skipped_deleted" : hasIssues ? "ok_with_issues" : "ok",
  );
  const changed = movedFrom != null || issues.length > 0 || source?.unparsed === 1;
  return { kind: "kept", changedSessionId: changed ? sessionId : null, issues };
}

function followCodexMove(db: Database, file: SourceFile): string | null {
  if (file.tool !== "codex") {
    return null;
  }
  const target = queryRow<{ session_id: number | null; status: IngestStatus | null }>(
    db,
    "SELECT session_id, status FROM ingest_source WHERE path = ?1",
    [file.path],
  );
  if (target != null && (target.session_id != null || target.status === "skipped_deleted")) {
    return null;
  }
  const origins = queryRows<{ path: string; session_id: number | null }>(
    db,
    `SELECT path, session_id FROM ingest_source
      WHERE tool = 'codex' AND (session_id IS NOT NULL OR status = 'skipped_deleted')`,
  ).filter((row) => isMovedCodexFile(row.path, file));
  const origin = origins[0];
  if (origin == null || origins.length > 1) {
    return null;
  }
  deleteSourceRecords(db, file.path);
  runStatement(db, "DELETE FROM ingest_checkpoint WHERE path = ?1", [origin.path]);
  runStatement(db, "UPDATE ingest_source SET path = ?2 WHERE path = ?1", [origin.path, file.path]);
  runStatement(db, "UPDATE ingest_issue SET source_path = ?2 WHERE source_path = ?1", [
    origin.path,
    file.path,
  ]);
  runStatement(db, "UPDATE session SET source_path = ?2, is_archived = ?3 WHERE id = ?1", [
    origin.session_id,
    file.path,
    file.archived ? 1 : 0,
  ]);
  return origin.path;
}

function followDeletedNoRecordsMove(db: Database, prepared: Prepared): string | null {
  const { path, tool } = prepared.file;
  const expectedHash = prepared.hash;
  if (expectedHash == null || !isNoRecordsHash(expectedHash)) {
    return null;
  }
  const target = queryRow<{ session_id: number | null; status: IngestStatus | null }>(
    db,
    "SELECT session_id, status FROM ingest_source WHERE path = ?1",
    [path],
  );
  if (target != null && (target.session_id != null || target.status === "skipped_deleted")) {
    return null;
  }
  const candidates = queryRows<{ path: string; hash: string | null }>(
    db,
    `SELECT path, hash FROM ingest_source
      WHERE tool = ?1 AND session_id IS NULL AND status = 'skipped_deleted'
        AND size = ?2 AND path != ?3 AND hash IS NOT NULL`,
    [tool, prepared.size, path],
  ).filter((row) => !existsSync(row.path));
  if (candidates.length === 0) {
    return null;
  }
  const digest = prepared.size > 0 ? hashDeletedFile(path) : null;
  const origins = candidates.filter((row) => {
    const oldDigest = deletedSha256(row.hash);
    if (prepared.size > 0 && oldDigest != null) {
      return digest != null && oldDigest === digest;
    }
    return (
      row.hash === expectedHash ||
      row.hash?.startsWith(`${expectedHash}${MOVED_FROM}`) === true ||
      row.hash?.startsWith(`${expectedHash}|`) === true
    );
  });
  const origin = origins[0];
  if (origin == null || (prepared.size === 0 && origins.length > 1)) {
    return null;
  }
  deleteSourceRecords(db, path);
  runStatement(db, "DELETE FROM ingest_checkpoint WHERE path = ?1", [origin.path]);
  runStatement(db, "UPDATE ingest_source SET path = ?2 WHERE path = ?1", [origin.path, path]);
  runStatement(db, "UPDATE ingest_issue SET source_path = ?2 WHERE source_path = ?1", [
    origin.path,
    path,
  ]);
  return origin.path;
}

function returnSessionToOrigin(
  db: Database,
  file: SourceFile,
  parsed: ParsedSession,
  affectedOut: number[],
): void {
  if (file.tool !== "codex") {
    return;
  }
  const source = queryRow<{ hash: string | null; id: number }>(
    db,
    `SELECT i.hash, s.id
       FROM ingest_source i JOIN session s ON s.id = i.session_id
      WHERE i.path = ?1 AND s.source_path = ?1 AND s.source_session_id != ?2`,
    [file.path, parsed.session.sourceSessionId],
  );
  const origin = originBeforeMove(source?.hash ?? null);
  if (source == null || origin == null) {
    return;
  }
  runStatement(db, "UPDATE session SET source_path = ?2, is_archived = ?3 WHERE id = ?1", [
    source.id,
    origin,
    codexFolder(origin)?.name === "archived_sessions" ? 1 : 0,
  ]);
  runStatement(
    db,
    `INSERT OR IGNORE INTO ingest_source(
       path, tool, size, ingest_revision, session_id, line_count, status, hash, last_ingested_at
     )
     SELECT ?2, tool, size, ingest_revision, session_id, line_count, 'ok', ?3, last_ingested_at
       FROM ingest_source WHERE path = ?1`,
    [file.path, origin, hasUnredactedTag(source.hash) ? UNREDACTED_SESSION_TAG : null],
  );
  affectedOut.push(source.id);
}

function deleteSourceRecords(db: Database, path: string): void {
  runStatement(db, "DELETE FROM ingest_issue WHERE source_path = ?1", [path]);
  runStatement(db, "DELETE FROM ingest_checkpoint WHERE path = ?1", [path]);
  runStatement(db, "DELETE FROM ingest_source WHERE path = ?1", [path]);
}

function insertIngestIssues(db: Database, path: string, issues: readonly Issue[]): void {
  const insertIssue = db.prepare(
    `INSERT INTO ingest_issue(source_path, line_no, error, raw_line, code, created_at)
     VALUES (?1, ?2, ?3, ?4, ?5, datetime('now'))`,
  );
  try {
    for (const issue of issues) {
      insertIssue.run(
        path,
        issue.lineNo,
        redactSecrets(issue.error),
        redactNullable(issue.rawLine),
        issue.code,
      );
    }
  } finally {
    insertIssue.finalize();
  }
}

function writeIngestedFile(
  db: Database,
  prepared: Prepared,
  parsed: ParsedSession,
  sources?: SourceDatabaseRun,
  checkpointFull?: FullParseWithCheckpointResult,
): { kind: "ingested"; sessionId: number; affectedSessionIds: number[] } | { kind: "tombstoned" } {
  return withImmediateTransaction(db, () =>
    writeIngestedFileInTx(db, prepared, parsed, sources, checkpointFull),
  );
}

function writeIngestedFileInTx(
  db: Database,
  prepared: Prepared,
  parsed: ParsedSession,
  sources?: SourceDatabaseRun,
  checkpointFull?: FullParseWithCheckpointResult,
): { kind: "ingested"; sessionId: number; affectedSessionIds: number[] } | { kind: "tombstoned" } {
  redactParsedSession(parsed);
  purgeUnredactedSearchText(
    db,
    prepared.file.path,
    parsed.session.tool,
    parsed.session.sourceSessionId,
  );
  const affectedSessionIds: number[] = [];
  releasePlaceholderSession(db, prepared.file, parsed, affectedSessionIds);
  returnSessionToOrigin(db, prepared.file, parsed, affectedSessionIds);
  releaseMisfiledFork(db, prepared.file.path, parsed, affectedSessionIds);
  releaseReplacedCursorIdentity(db, prepared.file.path, parsed, affectedSessionIds);
  const ref = prepared.file.opencode ?? prepared.file.hermes;
  if (ref != null && sources != null) {
    const databases = sources.sourceDatabases();
    releaseSupersededSources(db, prepared.file.tool, prepared.file.path, ref.sessionId, databases);
    databases.add(ref.dbPath);
  }
  const { tool, sourceSessionId } = parsed.session;
  if (sourceSessionId === fallbackSessionId(prepared.file)) {
    extendTombstoneToPathIdentity(
      db,
      { path: prepared.file.path, size: prepared.size, mtime: prepared.mtime },
      { tool, source_session_id: sourceSessionId },
    );
  }
  const isDeleted = isRenamedDeletedSession(
    db,
    { path: prepared.file.path, stem: fileStem(prepared.file.path) },
    { tool, source_session_id: sourceSessionId },
  );
  runStatement(db, "UPDATE ingest_source SET session_id = NULL WHERE path = ?1", [
    prepared.file.path,
  ]);
  const artifactOut: { value?: FullWriteArtifact } | undefined =
    checkpointFull != null ? {} : undefined;
  const sessionId = isDeleted
    ? null
    : writeSession(
        db,
        parsed,
        prepared.file.path,
        prepared.mtime,
        prepared.size,
        prepared.hash ?? null,
        artifactOut,
        true,
        affectedSessionIds,
      );
  const regularFile =
    prepared.file.opencode == null &&
    prepared.file.hermes == null &&
    prepared.file.tool !== "cursor" &&
    !(prepared.file.tool === "atif" && isEmbeddedAtifMeta(parsed.session.rawMeta));
  if (sessionId == null) {
    runStatement(db, "DELETE FROM ingest_issue WHERE source_path = ?1", [prepared.file.path]);
    runStatement(db, "DELETE FROM ingest_checkpoint WHERE path = ?1", [prepared.file.path]);
    const digest = prepared.size > 0 && regularFile ? hashDeletedFile(prepared.file.path) : null;
    writeIngestSource(
      db,
      { ...prepared, hash: withDeletedSha256(prepared.hash, digest) },
      null,
      "skipped_deleted",
    );
    bumpSyncStateGeneration(db, SYNC_STATE_DERIVED_PENDING);
    return { kind: "tombstoned" };
  }
  runStatement(db, "DELETE FROM ingest_issue WHERE source_path = ?1", [prepared.file.path]);
  insertIngestIssues(db, prepared.file.path, parsed.issues);
  const status = parsed.issues.length === 0 ? "ok" : "ok_with_issues";
  const livePrepared =
    regularFile &&
    prepared.size > 0 &&
    tool !== "claude_code" &&
    tool !== "atif" &&
    sourceSessionId === fallbackSessionId(prepared.file)
      ? {
          ...prepared,
          hash: withDeletedSha256(prepared.hash, hashDeletedFile(prepared.file.path)),
        }
      : prepared;
  writeIngestSource(db, livePrepared, sessionId, status);
  if (checkpointFull != null && artifactOut?.value != null) {
    buildAndPersistCheckpointAfterFullWrite(
      db,
      prepared.file.path,
      checkpointFull,
      artifactOut.value,
    );
  } else {
    runStatement(db, "DELETE FROM ingest_checkpoint WHERE path = ?1", [prepared.file.path]);
  }
  bumpSyncStateGeneration(db, SYNC_STATE_DERIVED_PENDING);
  bumpSyncStateGeneration(db, SYNC_STATE_RECOMMENDATIONS_PENDING);
  return { kind: "ingested", sessionId, affectedSessionIds };
}

function releasePlaceholderSession(
  db: Database,
  file: SourceFile,
  parsed: ParsedSession,
  affectedOut: number[],
): void {
  const placeholderId = fallbackSessionId(file);
  if (parsed.session.sourceSessionId === placeholderId) {
    return;
  }
  const placeholder = queryRow<Record<string, string | number | null>>(
    db,
    `SELECT * FROM session
      WHERE tool = ?1 AND source_session_id = ?2
        AND NOT EXISTS (SELECT 1 FROM message WHERE message.session_id = session.id)`,
    [file.tool, placeholderId],
  );
  const path = placeholder?.source_path;
  if (
    placeholder == null ||
    typeof path !== "string" ||
    (path !== file.path && !isMovedCodexFile(path, file)) ||
    !recordedNothing(file.tool, placeholder)
  ) {
    return;
  }
  const ownsPath =
    queryRow(db, "SELECT 1 FROM ingest_source WHERE path = ?1 AND session_id = ?2", [
      path,
      Number(placeholder.id),
    ]) != null;
  deleteSessionRow(db, Number(placeholder.id), affectedOut);
  if (path !== file.path && ownsPath) {
    deleteSourceRecords(db, path);
  }
}

// Codex moves a rollout between sessions/ and archived_sessions/ under one name.
function isMovedCodexFile(from: string, file: SourceFile): boolean {
  if (
    file.tool !== "codex" ||
    !isAbsolute(from) ||
    !isAbsolute(file.path) ||
    pathBasename(from) !== pathBasename(file.path)
  ) {
    return false;
  }
  const origin = codexFolder(from);
  const target = codexFolder(file.path);
  return (
    origin != null &&
    target != null &&
    origin.home === target.home &&
    origin.name !== target.name &&
    !existsSync(from)
  );
}

function codexFolder(path: string): { home: string; name: string } | null {
  const match = /^(.*)[\\/](sessions|archived_sessions)[\\/]/.exec(path);
  return match?.[1] == null || match[2] == null ? null : { home: match[1], name: match[2] };
}

const COLUMNS_SET_WITHOUT_RECORDS: ReadonlySet<string> = new Set([
  "id",
  "tool",
  "source_session_id",
  "project_id",
  "parent_session_id",
  "source_path",
  "source_mtime",
  "source_size",
  "source_hash",
  "ingested_at",
  "is_archived",
  "is_subagent",
  "agent_id",
  "reasoning_effort_checked",
]);

const DEFAULTS_WITHOUT_RECORDS: Readonly<Record<string, string>> = {
  reasoning_effort_levels: "[]",
  reasoning_source: "none",
};

const LOCATION_FACTS: Partial<Record<Tool, { columns: string[]; meta: string[] }>> = {
  gemini: { columns: ["cwd"], meta: ["parentSessionId"] },
  vscode_copilot: { columns: ["cwd"], meta: ["storage", "workspace"] },
};

function recordedNothing(tool: Tool, session: Record<string, string | number | null>): boolean {
  const location = LOCATION_FACTS[tool] ?? { columns: [], meta: [] };
  return Object.entries(session).every(([column, value]) => {
    if (column === "raw_meta") {
      const meta = parseObject(typeof value === "string" ? value : null);
      return Object.keys(meta ?? {}).every((key) => location.meta.includes(key));
    }
    return (
      value === null ||
      value === 0 ||
      value === DEFAULTS_WITHOUT_RECORDS[column] ||
      COLUMNS_SET_WITHOUT_RECORDS.has(column) ||
      location.columns.includes(column)
    );
  });
}

function fallbackSessionId(file: SourceFile): string {
  const stem = fileStem(file.path);
  switch (file.tool) {
    case "atif":
      return atifFallbackId(file.path);
    case "copilot":
    case "cursor":
      // Every Copilot log is named events.jsonl; its directory names the session.
      return pathBasename(dirname(file.path));
    case "pi":
      return piSessionIdFromStem(stem);
    default:
      return stem;
  }
}

function releaseMisfiledFork(
  db: Database,
  path: string,
  parsed: ParsedSession,
  affectedOut?: number[],
): void {
  const parent = parsed.session.rootSourceSessionId;
  if (parsed.session.tool !== "codex" || parent == null) {
    return;
  }
  const misfiled = queryRow<{ id: number }>(
    db,
    "SELECT id FROM session WHERE tool = 'codex' AND source_session_id = ?1 AND source_path = ?2",
    [parent, path],
  );
  if (misfiled != null) {
    deleteSessionRow(db, misfiled.id, affectedOut);
  }
}

function releaseReplacedCursorIdentity(
  db: Database,
  path: string,
  parsed: ParsedSession,
  affectedOut?: number[],
): void {
  if (parsed.session.tool !== "cursor") {
    return;
  }
  const next = parsed.session.sourceSessionId;
  const prior = queryRow<{ hash: string | null; source_session_id: string | null }>(
    db,
    `SELECT i.hash, s.source_session_id
       FROM ingest_source i LEFT JOIN session s ON s.id = i.session_id
      WHERE i.path = ?1`,
    [path],
  );
  const separator = prior?.hash?.indexOf("#") ?? -1;
  const previous =
    separator < 0
      ? (prior?.source_session_id ?? null)
      : (prior?.hash?.slice(separator + 1) ?? null);
  if (previous == null || previous === next) {
    return;
  }
  runStatement(
    db,
    `INSERT INTO session_user_state(tool, source_session_id, state, updated_at)
     SELECT tool, ?2, state, updated_at FROM session_user_state
      WHERE tool = 'cursor' AND source_session_id = ?1
     ON CONFLICT(tool, source_session_id) DO NOTHING`,
    [previous, next],
  );
  const stale = queryRow<{ id: number }>(
    db,
    "SELECT id FROM session WHERE tool = 'cursor' AND source_session_id = ?1",
    [previous],
  );
  if (stale != null) {
    deleteSessionRow(db, stale.id, affectedOut);
  }
  runStatement(
    db,
    `UPDATE ingest_source SET hash = NULL
      WHERE tool = 'cursor' AND path != ?1
        AND substr(hash, instr(hash, '#') + 1) = ?2`,
    [path, previous],
  );
}

function releaseSupersededSources(
  db: Database,
  tool: Tool,
  path: string,
  sessionId: string,
  databases: ReadonlySet<string>,
): void {
  if (sessionId.includes("#")) {
    return;
  }
  for (const database of databases) {
    const candidate = `${database}#${sessionId}`;
    if (
      candidate === path ||
      queryRow(db, "SELECT 1 FROM ingest_source WHERE path = ?1 AND tool = ?2", [
        candidate,
        tool,
      ]) == null
    ) {
      continue;
    }
    runStatement(db, "DELETE FROM ingest_issue WHERE source_path = ?1", [candidate]);
    runStatement(db, "DELETE FROM ingest_source WHERE path = ?1", [candidate]);
  }
}

function deleteSessionRow(db: Database, id: number, affectedOut?: number[]): void {
  const peers = releaseBilledRequests(db, [id]);
  if (affectedOut != null) {
    affectedOut.push(id, ...peers);
  }
  deleteSessionRowKeepingBilledClaims(db, id, affectedOut);
}

function deleteSessionRowKeepingBilledClaims(
  db: Database,
  id: number,
  affectedOut?: number[],
): void {
  if (affectedOut != null) {
    const descendants = queryRows<{ id: number }>(
      db,
      `WITH RECURSIVE descendants(id) AS (
         SELECT id FROM session WHERE parent_session_id = ?1
         UNION
         SELECT child.id FROM session child JOIN descendants ON child.parent_session_id = descendants.id
       )
       SELECT id FROM descendants`,
      [id],
    );
    for (const descendant of descendants) {
      affectedOut.push(descendant.id);
    }
  }
  runStatement(db, "UPDATE session SET parent_session_id = NULL WHERE parent_session_id = ?1", [
    id,
  ]);
  runStatement(db, "DELETE FROM session WHERE id = ?1", [id]);
  bumpEconomicsSeq(db);
}

type IngestStatus = "ok" | "ok_with_issues" | "skipped_deleted";

function writeIngestSource(
  db: Database,
  prepared: Prepared,
  sessionId: number | null,
  status: IngestStatus,
): void {
  runStatement(
    db,
    `INSERT INTO ingest_source(
       path, tool, size, mtime, ingest_revision, session_id, line_count, status,
       last_ingested_at, hash
     )
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8,
             COALESCE(datetime(?10, 'unixepoch'), datetime('now')), ?9)
     ON CONFLICT(path) DO UPDATE SET
       tool = ?2, size = ?3, mtime = ?4, hash = ?9, ingest_revision = ?5,
       session_id = ?6, line_count = ?7, status = ?8, error = NULL,
       last_ingested_at = excluded.last_ingested_at`,
    [
      prepared.file.path,
      prepared.file.tool,
      prepared.size,
      prepared.mtime,
      INGEST_PIPELINE_REVISION,
      sessionId,
      prepared.lineCount,
      status,
      prepared.hash ?? null,
      prepared.readStartedAt ?? null,
    ],
  );
}

function purgeUnredactedSearchText(
  db: Database,
  path: string,
  tool: Tool,
  sourceSessionId: string,
): void {
  const prior = queryRow<{ ingest_revision: number | null; hash: string | null }>(
    db,
    "SELECT ingest_revision, hash FROM ingest_source WHERE path = ?1 AND session_id IS NOT NULL",
    [path],
  );
  if (prior != null && sourcePredatesRedaction(prior)) {
    requestSearchPurge(db);
    return;
  }
  const existing = queryRow<{ id: number }>(
    db,
    "SELECT id FROM session WHERE tool = ?1 AND source_session_id = ?2",
    [tool, sourceSessionId],
  );
  if (existing == null) {
    return;
  }
  const sources = queryRows<{ ingest_revision: number | null; hash: string | null }>(
    db,
    "SELECT ingest_revision, hash FROM ingest_source WHERE session_id = ?1",
    [existing.id],
  );
  if (sources.length === 0 || sources.some(sourcePredatesRedaction)) {
    requestSearchPurge(db);
  }
}

function recheckSourceOnNextSync(db: Database, path: string): void {
  runStatement(db, "UPDATE ingest_source SET mtime = NULL WHERE path = ?1", [path]);
}

function rawBytesEqual(a: string | Uint8Array | null, b: string | Uint8Array | null): boolean {
  if (a == null || b == null) {
    return a === b;
  }
  if (typeof a === "string" && typeof b === "string") {
    return a === b;
  }
  if (typeof a !== "string" && typeof b !== "string") {
    return a.byteLength === b.byteLength && Buffer.compare(a, b) === 0;
  }
  return false;
}

function matchesStoredMessageRaw(
  db: Database,
  messageId: number,
  stored: string | Uint8Array,
  storedBytes: number | null,
  expected: string,
  oldBlocks?: () => readonly FactorableBlock[],
  chunkCache?: MessageRawChunkCache,
): boolean {
  if (typeof stored === "string") {
    return stored === expected;
  }
  if (storedBytes !== byteLength(expected)) {
    return false;
  }
  try {
    return decodeStoredMessageRaw(db, messageId, stored, oldBlocks, chunkCache) === expected;
  } catch {
    return false;
  }
}

function matchesStoredBlockToolResult(
  stored: string | Uint8Array | null,
  storedBytes: number | null,
  expected: string | null,
): boolean {
  if (stored == null || expected == null) {
    return stored == null && expected == null && storedBytes == null;
  }
  if (typeof stored === "string") {
    return storedBytes == null && stored === expected;
  }
  if (storedBytes !== byteLength(expected)) {
    return false;
  }
  try {
    return decodeBlockToolResult(stored, storedBytes) === expected;
  } catch {
    return false;
  }
}

function writeSession(
  db: Database,
  parsed: ParsedSession,
  sourcePath: string,
  mtime: number,
  size: number,
  hash: string | null = null,
  artifactOut?: { value?: FullWriteArtifact },
  diffExisting = false,
  affectedOut?: number[],
): number | null {
  const s = parsed.session;
  if (
    inheritDeletedSessionTombstone(
      db,
      s.tool,
      s.sourceSessionId,
      s.isSubagent ? s.rootSourceSessionId : null,
      {
        rootSourceSessionId: s.rootSourceSessionId,
        spawnToolUseId: s.spawnToolUseId,
        ownedSpawnToolUseIds: claudeSpawnToolUseIds(parsed),
        atifSubagentFiles: s.tool === "atif" ? atifSubagentFiles(s.rawMeta, sourcePath) : [],
      },
    )
  ) {
    return null;
  }
  let projectId: number | null = null;
  if (s.projectPath != null) {
    runStatement(
      db,
      `INSERT INTO project(path, name, first_seen_at, last_seen_at)
       VALUES (?1, ?2, datetime('now'), datetime('now'))
       ON CONFLICT(path) DO UPDATE SET last_seen_at = datetime('now')`,
      [s.projectPath, basename(s.projectPath)],
    );
    projectId =
      queryRow<{ id: number }>(db, "SELECT id FROM project WHERE path = ?1", [s.projectPath])?.id ??
      null;
  }

  const existing = queryRow<{ id: number; project_id: number | null }>(
    db,
    "SELECT id, project_id FROM session WHERE tool = ?1 AND source_session_id = ?2",
    [s.tool, s.sourceSessionId],
  );
  const useDiff = existing != null && diffExisting;
  let unsettled: string[] = [];
  if (existing != null) {
    unsettled = unsettledRequests(db, existing.id);
    if (useDiff) {
      for (const [table, column] of [
        ["ingest_checkpoint", "path"],
        ["ingest_issue", "source_path"],
      ]) {
        runStatement(
          db,
          `DELETE FROM ${table}
            WHERE ${column} IN (SELECT path FROM ingest_source WHERE session_id = ?1 AND path != ?2)`,
          [existing.id, sourcePath],
        );
      }
      runStatement(
        db,
        "UPDATE ingest_source SET session_id = NULL, status = 'ok' WHERE session_id = ?1 AND path != ?2",
        [existing.id, sourcePath],
      );
      runStatement(db, "DELETE FROM billed_request WHERE session_id = ?1", [existing.id]);
      runStatement(db, "DELETE FROM unbilled_request WHERE session_id = ?1", [existing.id]);
    } else {
      if (affectedOut != null) {
        affectedOut.push(existing.id);
      }
      deleteSessionRowKeepingBilledClaims(db, existing.id, affectedOut);
    }
  }

  const refs = fileRefs(s);
  const gotFacets = facets(s);
  const gotOutcome = outcome(s);
  const gotWorkType = workType(s, refs);
  let replyCount = 0;
  let toolCallCount = 0;
  let searchCount = 0;
  for (const msg of s.messages) {
    if (isRenderableReply(msg)) replyCount += 1;
    toolCallCount += countToolUseBlocks(msg);
    for (const blk of msg.blocks) {
      if (blk.blockType === "tool_use") {
        const name = blk.toolName ?? "";
        if (isSearchCandidateTool(name)) {
          const inputStr = blk.toolInput === undefined ? null : canonicalJson(blk.toolInput);
          searchCount += countSearchCandidateToolCall(name, inputStr);
        }
        for (const inner of blk.innerToolCalls ?? []) {
          if (isSearchCandidateTool(inner.toolName)) {
            const innerInput =
              inner.toolInput === undefined ? null : canonicalJson(inner.toolInput);
            searchCount += countSearchCandidateToolCall(inner.toolName, innerInput);
          }
        }
      }
    }
  }

  let sessionId: number;
  if (useDiff && existing != null) {
    sessionId = existing.id;
    runStatement(
      db,
      `UPDATE session
          SET project_id = ?2,
              title = ?3,
              cwd = ?4,
              git_branch = ?5,
              model = ?6,
              cli_version = ?7,
              started_at = ?8,
              ended_at = ?9,
              message_count = ?10,
              total_input_tokens = ?11,
              total_output_tokens = ?12,
              total_cache_read_tokens = ?13,
              total_cache_creation_tokens = ?14,
              total_reasoning_tokens = ?15,
              estimated_cost_usd = 0,
              is_archived = ?16,
              is_subagent = ?17,
              parent_session_id = NULL,
              spawn_tool_use_id = ?18,
              agent_id = ?19,
              agent_type = ?20,
              spawn_depth = ?21,
              source_path = ?22,
              raw_meta = ?23,
              ingested_at = datetime('now'),
              source_mtime = ?24,
              source_size = ?25,
              source_hash = ?26,
              turn_count = ?27,
              error_count = ?28,
              interruption_count = ?29,
              compaction_count = ?30,
              sidechain_message_count = ?31,
              agent_spawn_count = ?32,
              skill_count = ?33,
              command_count = ?34,
              thinking_block_count = ?35,
              thinking_chars = ?36,
              active_seconds = ?37,
              outcome = ?38,
              work_type = ?39,
              est_reasoning_tokens = ?40,
              reasoning_source = ?41,
              total_cache_creation_1h_tokens = ?42,
              reasoning_effort = ?43,
              reasoning_effort_levels = ?44,
              reasoning_effort_checked = 1,
              context_window_tokens = NULL,
              peak_context_tokens = NULL,
              reply_count = ?45,
              tool_call_count = ?46,
              search_count = ?47
        WHERE id = ?1`,
      [
        sessionId,
        projectId,
        s.title,
        s.cwd,
        s.gitBranch,
        s.model,
        s.cliVersion,
        s.startedAt,
        s.endedAt,
        s.messages.length,
        s.totals.input,
        s.totals.output,
        s.totals.cacheRead,
        s.totals.cacheCreation,
        s.totals.reasoning,
        Number(s.isArchived),
        Number(s.isSubagent),
        s.spawnToolUseId,
        s.agentId,
        s.agentType,
        s.spawnDepth,
        sourcePath,
        canonicalJson(s.rawMeta),
        mtime,
        size,
        hash,
        gotFacets.turnCount,
        gotFacets.errorCount,
        gotFacets.interruptionCount,
        gotFacets.compactionCount,
        gotFacets.sidechainMessageCount,
        gotFacets.agentSpawnCount,
        gotFacets.skillCount,
        gotFacets.commandCount,
        gotFacets.thinkingBlockCount,
        gotFacets.thinkingChars,
        gotFacets.activeSeconds,
        gotOutcome,
        gotWorkType,
        s.estReasoningTokens,
        s.reasoningSource,
        s.totals.cacheCreation1h,
        s.reasoningEffort,
        canonicalJson(s.reasoningEffortLevels),
        replyCount,
        toolCallCount,
        searchCount,
      ],
    );
  } else {
    sessionId = runStatement(
      db,
      `INSERT INTO session(
         tool, source_session_id, project_id, title, cwd, git_branch, model, cli_version,
         started_at, ended_at, message_count,
         total_input_tokens, total_output_tokens, total_cache_read_tokens, total_cache_creation_tokens,
         total_reasoning_tokens,
         estimated_cost_usd, is_archived,
         is_subagent, parent_session_id, spawn_tool_use_id, agent_id, agent_type, spawn_depth,
         source_path, raw_meta,
         ingested_at, source_mtime, source_size, source_hash,
         turn_count, error_count, interruption_count, compaction_count, sidechain_message_count,
         agent_spawn_count, skill_count, command_count, thinking_block_count, thinking_chars,
         active_seconds, outcome, work_type,
         est_reasoning_tokens, reasoning_source,
         id,
         total_cache_creation_1h_tokens,
         reasoning_effort, reasoning_effort_levels, reasoning_effort_checked,
         reply_count, tool_call_count, search_count
       )
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18,
               ?19, ?20, ?21, ?22, ?23, ?24, ?25, ?26, datetime('now'), ?27, ?28, ?29, ?30, ?31,
               ?32, ?33, ?34, ?35, ?36, ?37, ?38, ?39, ?40, ?41, ?42, ?43, ?44, ?45, ?46, ?47, ?48, 1,
               ?49, ?50, ?51)`,
      [
        s.tool,
        s.sourceSessionId,
        projectId,
        s.title,
        s.cwd,
        s.gitBranch,
        s.model,
        s.cliVersion,
        s.startedAt,
        s.endedAt,
        s.messages.length,
        s.totals.input,
        s.totals.output,
        s.totals.cacheRead,
        s.totals.cacheCreation,
        s.totals.reasoning,
        0,
        Number(s.isArchived),
        Number(s.isSubagent),
        null,
        s.spawnToolUseId,
        s.agentId,
        s.agentType,
        s.spawnDepth,
        sourcePath,
        canonicalJson(s.rawMeta),
        mtime,
        size,
        hash,
        gotFacets.turnCount,
        gotFacets.errorCount,
        gotFacets.interruptionCount,
        gotFacets.compactionCount,
        gotFacets.sidechainMessageCount,
        gotFacets.agentSpawnCount,
        gotFacets.skillCount,
        gotFacets.commandCount,
        gotFacets.thinkingBlockCount,
        gotFacets.thinkingChars,
        gotFacets.activeSeconds,
        gotOutcome,
        gotWorkType,
        s.estReasoningTokens,
        s.reasoningSource,
        existing?.id ?? null,
        s.totals.cacheCreation1h,
        s.reasoningEffort,
        canonicalJson(s.reasoningEffortLevels),
        replyCount,
        toolCallCount,
        searchCount,
      ],
    );
  }

  if (existing?.project_id != null && existing.project_id !== projectId) {
    const prune = db.query(
      `DELETE FROM project
       WHERE NOT EXISTS (SELECT 1 FROM session WHERE session.project_id = project.id)
         AND NOT EXISTS (
           SELECT 1 FROM project worktree
           WHERE worktree.root_path = project.path AND worktree.id != project.id
         )`,
    );
    while (prune.run().changes > 0) {}
  }

  const results = new Map<
    string,
    {
      blockId: number;
      order: number;
      isError: boolean | null;
      outputPreview: string;
      outputBytes: number;
      timestamp: string | null;
    }[]
  >();
  const toolUseBlocks: ToolUseBlock[] = [];
  const messageIds: number[] = [];
  const blockIdsByMsgAndOrd = artifactOut != null ? new Map<string, number>() : null;
  const insertedCalls: FullWriteArtifact["insertedCalls"] | null = artifactOut != null ? [] : null;
  const resultBlockCallInfo =
    artifactOut != null ? new Map<number, { toolName: string; input: string | null }>() : null;

  interface ExistingMsgRow {
    id: number;
    seq: number;
    source_uuid: string | null;
    parent_source_uuid: string | null;
    role: string | null;
    model: string | null;
    stop_reason: string | null;
    timestamp: string | null;
    input_tokens: number | null;
    output_tokens: number | null;
    cache_read_tokens: number | null;
    cache_creation_tokens: number | null;
    raw: string | Uint8Array;
    raw_meta: string | null;
    raw_bytes: number | null;
  }
  interface ExistingBlockRow {
    id: number;
    message_id: number;
    ordinal: number;
    type: string | null;
    text: string | null;
    tool_name: string | null;
    tool_use_id: string | null;
    tool_input: string | null;
    tool_result: string | Uint8Array | null;
    tool_result_bytes: number | null;
  }
  interface ExistingToolCallRow {
    id: number;
    message_id: number | null;
    call_block_id: number | null;
    result_block_id: number | null;
    tool_kind: string | null;
    tool_name: string | null;
    mcp_server: string | null;
    tool_base_name: string | null;
    tool_use_id: string | null;
    input: string | null;
    input_bytes: number | null;
    is_error: number | null;
    has_result: number | null;
    output_preview: string | null;
    output_bytes: number | null;
    duration_ms: number | null;
    ordinal: number | null;
    timestamp: string | null;
  }
  interface ExistingFileRefRow {
    id: number;
    message_id: number | null;
    path: string;
    rel_path: string | null;
    ext: string | null;
    operation: string;
    timestamp: string | null;
  }

  let existingMsgIdBySeq: Map<number, number> | null = null;
  let remainingToolCallIds: Set<number> | null = null;
  let existingRefsByMsg: Map<number | null, ExistingFileRefRow[]> | null = null;
  const blocksToDelete: number[] = [];
  const messagesToDelete: number[] = [];
  const dirtyChunkIds = new Set<number>();
  const chunkCache: MessageRawChunkCache = new Map();

  if (useDiff) {
    existingMsgIdBySeq = new Map();
    for (const row of queryRows<{ id: number; seq: number }>(
      db,
      "SELECT id, seq FROM message WHERE session_id = ?1 ORDER BY seq",
      [sessionId],
    )) {
      existingMsgIdBySeq.set(row.seq, row.id);
    }
    remainingToolCallIds = new Set();
    for (const row of queryRows<{ id: number }>(
      db,
      "SELECT id FROM tool_call WHERE session_id = ?1",
      [sessionId],
    )) {
      remainingToolCallIds.add(row.id);
    }
    existingRefsByMsg = new Map();
    for (const row of queryRows<ExistingFileRefRow>(
      db,
      `SELECT id, message_id, path, rel_path, ext, operation, timestamp
         FROM file_ref WHERE session_id = ?1 ORDER BY id`,
      [sessionId],
    )) {
      let list = existingRefsByMsg.get(row.message_id);
      if (list == null) {
        list = [];
        existingRefsByMsg.set(row.message_id, list);
      }
      list.push(row);
    }
  }

  const selectExistingMsg = useDiff
    ? db.prepare<ExistingMsgRow, [number]>(
        `SELECT id, seq, source_uuid, parent_source_uuid, role, model, stop_reason, timestamp,
                input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens,
                raw, raw_meta, raw_bytes
           FROM message WHERE id = ?1`,
      )
    : null;
  const selectExistingBlocks = useDiff
    ? db.prepare<ExistingBlockRow, [number]>(
        `SELECT id, message_id, ordinal, type, text, tool_name, tool_use_id, tool_input, tool_result, tool_result_bytes
           FROM block WHERE message_id = ?1 ORDER BY ordinal`,
      )
    : null;
  const insertMessage = db.prepare(
    `INSERT INTO message(
       session_id, seq, source_uuid, parent_source_uuid, role, model, stop_reason,
       timestamp, input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, raw, raw_meta, raw_bytes
     )
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)`,
  );
  const updateMessage = useDiff
    ? db.prepare(
        `UPDATE message
            SET source_uuid = ?2, parent_source_uuid = ?3, role = ?4, model = ?5,
                stop_reason = ?6, timestamp = ?7, input_tokens = ?8, output_tokens = ?9,
                cache_read_tokens = ?10, cache_creation_tokens = ?11,
                raw = ?12, raw_meta = ?13, raw_bytes = ?14
          WHERE id = ?1`,
      )
    : null;
  const insertBlock = db.prepare(
    `INSERT INTO block(
       message_id, session_id, ordinal, type, text, tool_name, tool_use_id, tool_input, tool_result, tool_result_bytes
     )
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)`,
  );
  const updateBlock = useDiff
    ? db.prepare(
        `UPDATE block
            SET type = ?2, text = ?3, tool_name = ?4, tool_use_id = ?5,
                tool_input = ?6, tool_result = ?7, tool_result_bytes = ?8
          WHERE id = ?1`,
      )
    : null;

  let blockOrder = 0;
  let writeBytesSinceGc = 0;
  try {
    for (const message of s.messages) {
      const rawJson = canonicalJson(message.raw);
      writeBytesSinceGc += rawJson.length;
      const inTok = message.usage?.input ?? null;
      const outTok = message.usage?.output ?? null;
      const cacheReadTok = message.usage?.cacheRead ?? null;
      const cacheCreateTok = message.usage?.cacheCreation ?? null;
      const existingMsgId = existingMsgIdBySeq?.get(message.seq);
      const oldMsg =
        existingMsgId != null && selectExistingMsg != null
          ? (selectExistingMsg.get(existingMsgId) ?? undefined)
          : undefined;
      let messageId: number;
      let oldBlocksForMsg: Map<number, ExistingBlockRow> | undefined;
      let oldBlockRows: ExistingBlockRow[] | undefined;
      let pendingMessageUpdate: {
        oldMsg: ExistingMsgRow;
        rawUnchanged: boolean;
        metaChanged: boolean;
        rawMeta: string | null;
      } | null = null;
      if (oldMsg != null && existingMsgIdBySeq != null) {
        existingMsgIdBySeq.delete(message.seq);
        messageId = oldMsg.id;
        if (selectExistingBlocks != null) {
          oldBlockRows = selectExistingBlocks.all(messageId);
          if (oldBlockRows.length > 0) {
            oldBlocksForMsg = new Map();
            for (const row of oldBlockRows) {
              oldBlocksForMsg.set(row.ordinal, row);
            }
          }
        }
        const rawUnchanged = matchesStoredMessageRaw(
          db,
          messageId,
          oldMsg.raw,
          oldMsg.raw_bytes,
          rawJson,
          () => factorableBlocksFromRows(oldBlockRows ?? []),
          chunkCache,
        );
        const metaChanged =
          oldMsg.source_uuid !== message.sourceUuid ||
          oldMsg.parent_source_uuid !== message.parentSourceUuid ||
          oldMsg.role !== message.role ||
          oldMsg.model !== message.model ||
          oldMsg.stop_reason !== message.stopReason ||
          oldMsg.timestamp !== message.timestamp ||
          oldMsg.input_tokens !== inTok ||
          oldMsg.output_tokens !== outTok ||
          oldMsg.cache_read_tokens !== cacheReadTok ||
          oldMsg.cache_creation_tokens !== cacheCreateTok;
        const rawMeta =
          rawUnchanged && oldMsg.raw_meta != null ? rawMetadata(message.raw) : oldMsg.raw_meta;
        pendingMessageUpdate = { oldMsg, rawUnchanged, metaChanged, rawMeta };
      } else {
        const storedRaw = encodeMessageRaw(
          rawJson,
          message.raw,
          factorableBlocksFromNormalized(message.blocks),
        );
        messageId = Number(
          insertMessage.run(
            sessionId,
            message.seq,
            message.sourceUuid,
            message.parentSourceUuid,
            message.role,
            message.model,
            message.stopReason,
            message.timestamp,
            inTok,
            outTok,
            cacheReadTok,
            cacheCreateTok,
            storedRaw.raw,
            storedRaw.rawMeta,
            storedRaw.rawBytes,
          ).lastInsertRowid,
        );
      }
      messageIds.push(messageId);

      let anyBlockChanged = false;
      for (const block of message.blocks) {
        const order = blockOrder++;
        const toolInputStr = block.toolInput === undefined ? null : canonicalJson(block.toolInput);
        if (block.toolResult != null) {
          writeBytesSinceGc += block.toolResult.length;
        }
        const oldBlk = oldBlocksForMsg?.get(block.ordinal);
        let blockId: number;
        if (oldBlk != null && oldBlocksForMsg != null) {
          oldBlocksForMsg.delete(block.ordinal);
          blockId = oldBlk.id;
          const blockMetaChanged =
            oldBlk.type !== block.blockType ||
            oldBlk.text !== block.text ||
            oldBlk.tool_name !== block.toolName ||
            oldBlk.tool_use_id !== block.toolUseId ||
            oldBlk.tool_input !== toolInputStr;
          const toolResultUnchanged = matchesStoredBlockToolResult(
            oldBlk.tool_result,
            oldBlk.tool_result_bytes,
            block.toolResult,
          );
          if (blockMetaChanged || !toolResultUnchanged) {
            const storedToolResult = toolResultUnchanged
              ? { toolResult: oldBlk.tool_result, toolResultBytes: oldBlk.tool_result_bytes }
              : encodeBlockToolResult(block.toolResult);
            const changed =
              blockMetaChanged ||
              oldBlk.tool_result_bytes !== storedToolResult.toolResultBytes ||
              !rawBytesEqual(oldBlk.tool_result, storedToolResult.toolResult);
            if (changed && updateBlock != null) {
              anyBlockChanged = true;
              updateBlock.run(
                blockId,
                block.blockType,
                block.text,
                block.toolName,
                block.toolUseId,
                toolInputStr,
                storedToolResult.toolResult,
                storedToolResult.toolResultBytes,
              );
            }
          }
        } else {
          anyBlockChanged = true;
          const storedToolResult = encodeBlockToolResult(block.toolResult);
          blockId = Number(
            insertBlock.run(
              messageId,
              sessionId,
              block.ordinal,
              block.blockType,
              block.text,
              block.toolName,
              block.toolUseId,
              toolInputStr,
              storedToolResult.toolResult,
              storedToolResult.toolResultBytes,
            ).lastInsertRowid,
          );
        }
        if (blockIdsByMsgAndOrd != null) {
          blockIdsByMsgAndOrd.set(`${messageId}:${block.ordinal}`, blockId);
        }
        if (block.blockType === "tool_use") {
          toolUseBlocks.push({
            messageId,
            messageSeq: message.seq,
            callBlockId: blockId,
            order,
            timestamp: block.calledAt ?? message.timestamp,
            block,
          });
        } else if (block.blockType === "tool_result" && block.toolUseId != null) {
          const resultText = block.toolResult ?? "";
          const queue = results.get(block.toolUseId) ?? [];
          queue.push({
            blockId,
            order,
            isError: block.isError,
            outputPreview: previewHeadTail(resultText, 500),
            outputBytes: byteLength(resultText),
            timestamp: message.timestamp,
          });
          results.set(block.toolUseId, queue);
        }
      }

      if (oldBlocksForMsg != null) {
        for (const leftover of oldBlocksForMsg.values()) {
          anyBlockChanged = true;
          blocksToDelete.push(leftover.id);
        }
      }
      if (pendingMessageUpdate != null) {
        const { oldMsg: prevMsg, rawUnchanged, metaChanged, rawMeta } = pendingMessageUpdate;
        const wasChunked = isChunkedMessageRaw(prevMsg.raw);
        const mustReencodeRaw =
          !rawUnchanged || (anyBlockChanged && (isFactoredMessageRaw(prevMsg.raw) || wasChunked));
        if (metaChanged || mustReencodeRaw || rawMeta !== prevMsg.raw_meta) {
          const storedRaw = mustReencodeRaw
            ? encodeMessageRaw(rawJson, message.raw, factorableBlocksFromNormalized(message.blocks))
            : { raw: prevMsg.raw, rawMeta, rawBytes: prevMsg.raw_bytes };
          const changed =
            metaChanged ||
            prevMsg.raw_meta !== storedRaw.rawMeta ||
            prevMsg.raw_bytes !== storedRaw.rawBytes ||
            !rawBytesEqual(prevMsg.raw, storedRaw.raw);
          if (changed && updateMessage != null) {
            updateMessage.run(
              messageId,
              message.sourceUuid,
              message.parentSourceUuid,
              message.role,
              message.model,
              message.stopReason,
              message.timestamp,
              inTok,
              outTok,
              cacheReadTok,
              cacheCreateTok,
              storedRaw.raw,
              storedRaw.rawMeta,
              storedRaw.rawBytes,
            );
            if (wasChunked && !isChunkedMessageRaw(storedRaw.raw)) {
              dirtyChunkIds.add(parseChunkedMessageRawRef(prevMsg.raw as Uint8Array).chunkId);
            }
          }
        }
      }
      if (writeBytesSinceGc >= WRITE_DIFF_GC_THRESHOLD_BYTES) {
        reclaimIngestMemory();
        writeBytesSinceGc = 0;
      }
    }
    if (existingMsgIdBySeq != null) {
      for (const leftoverId of existingMsgIdBySeq.values()) {
        messagesToDelete.push(leftoverId);
      }
    }
  } finally {
    selectExistingBlocks?.finalize();
    selectExistingMsg?.finalize();
    updateBlock?.finalize();
    insertBlock.finalize();
    updateMessage?.finalize();
    insertMessage.finalize();
  }

  const selectExistingCalls = useDiff
    ? db.prepare<ExistingToolCallRow, [number]>(
        `SELECT id, message_id, call_block_id, result_block_id, tool_kind, tool_name,
                mcp_server, tool_base_name, tool_use_id, input, input_bytes, is_error,
                has_result, output_preview, output_bytes, duration_ms, ordinal, timestamp
           FROM tool_call WHERE call_block_id = ?1 ORDER BY id`,
      )
    : null;
  const insertToolCall = db.prepare(
    `INSERT INTO tool_call(
       session_id, message_id, call_block_id, result_block_id, tool_kind, tool_name,
       mcp_server, tool_base_name, tool_use_id, input, input_bytes, is_error, has_result,
       output_preview, output_bytes, duration_ms, ordinal, timestamp
     )
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18)`,
  );
  const updateToolCall = useDiff
    ? db.prepare(
        `UPDATE tool_call
            SET message_id = ?2, call_block_id = ?3, result_block_id = ?4, tool_kind = ?5,
                tool_name = ?6, mcp_server = ?7, tool_base_name = ?8, tool_use_id = ?9,
                input = ?10, input_bytes = ?11, is_error = ?12, has_result = ?13,
                output_preview = ?14, output_bytes = ?15, duration_ms = ?16, ordinal = ?17,
                timestamp = ?18
          WHERE id = ?1`,
      )
    : null;
  const deleteToolCall = useDiff ? db.prepare("DELETE FROM tool_call WHERE id = ?1") : null;
  const resultTaken = new Map<string, number>();
  try {
    for (const call of toolUseBlocks) {
      const name = call.block.toolName ?? "";
      const classified = classifyTool(name);
      const id = call.block.toolUseId;
      let taken = id == null ? 0 : (resultTaken.get(id) ?? 0);
      const queue = id == null ? undefined : results.get(id);
      while (queue?.[taken] != null && (queue[taken]?.order ?? 0) < call.order) {
        taken += 1;
      }
      const result = queue?.[taken];
      if (id != null) resultTaken.set(id, taken + 1);
      const resultBlockId = result?.blockId ?? null;
      const isError = result?.isError ?? null;
      const input = call.block.toolInput === undefined ? null : canonicalJson(call.block.toolInput);
      const inputBytes = input == null ? null : byteLength(input);
      const isErrorNum = isError == null ? null : Number(isError);
      const hasResult = Number(resultBlockId != null);
      const outputPreview = result?.outputPreview ?? null;
      const outputBytes = result?.outputBytes ?? null;
      const resultTimestamp = result?.timestamp ?? null;
      const durationMs = durationBetween(call.timestamp, resultTimestamp);

      const oldCalls =
        selectExistingCalls != null && remainingToolCallIds != null && remainingToolCallIds.size > 0
          ? selectExistingCalls.all(call.callBlockId)
          : undefined;

      let oldIdx = 0;
      const syncCallRow = (
        msgId: number,
        callBlockId: number,
        resBlockId: number | null,
        toolKind: string,
        toolName: string,
        mcpServer: string | null,
        toolBaseName: string,
        toolUseId: string | null,
        inStr: string | null,
        inBytes: number | null,
        errNum: number | null,
        hasRes: number,
        outPrev: string | null,
        outBytes: number | null,
        durMs: number | null,
        ord: number,
        ts: string | null,
      ): number => {
        const oldRow = oldCalls?.[oldIdx++];
        if (oldRow != null) {
          remainingToolCallIds?.delete(oldRow.id);
          const same =
            oldRow.message_id === msgId &&
            oldRow.call_block_id === callBlockId &&
            oldRow.result_block_id === resBlockId &&
            oldRow.tool_kind === toolKind &&
            oldRow.tool_name === toolName &&
            oldRow.mcp_server === mcpServer &&
            oldRow.tool_base_name === toolBaseName &&
            oldRow.tool_use_id === toolUseId &&
            oldRow.input === inStr &&
            oldRow.input_bytes === inBytes &&
            oldRow.is_error === errNum &&
            oldRow.has_result === hasRes &&
            oldRow.output_preview === outPrev &&
            oldRow.output_bytes === outBytes &&
            oldRow.duration_ms === durMs &&
            oldRow.ordinal === ord &&
            oldRow.timestamp === ts;
          if (!same && updateToolCall != null) {
            updateToolCall.run(
              oldRow.id,
              msgId,
              callBlockId,
              resBlockId,
              toolKind,
              toolName,
              mcpServer,
              toolBaseName,
              toolUseId,
              inStr,
              inBytes,
              errNum,
              hasRes,
              outPrev,
              outBytes,
              durMs,
              ord,
              ts,
            );
          }
          return oldRow.id;
        }
        return Number(
          insertToolCall.run(
            sessionId,
            msgId,
            callBlockId,
            resBlockId,
            toolKind,
            toolName,
            mcpServer,
            toolBaseName,
            toolUseId,
            inStr,
            inBytes,
            errNum,
            hasRes,
            outPrev,
            outBytes,
            durMs,
            ord,
            ts,
          ).lastInsertRowid,
        );
      };

      const toolCallId = syncCallRow(
        call.messageId,
        call.callBlockId,
        resultBlockId,
        classified.kind,
        name,
        classified.mcpServer,
        classified.baseName,
        call.block.toolUseId,
        input,
        inputBytes,
        isErrorNum,
        hasResult,
        outputPreview,
        outputBytes,
        durationMs,
        call.block.ordinal,
        call.timestamp,
      );
      if (resultBlockId != null && resultBlockCallInfo != null) {
        resultBlockCallInfo.set(resultBlockId, { toolName: name, input });
      }
      if (insertedCalls != null) {
        insertedCalls.push({
          toolCallId,
          messageId: call.messageId,
          callBlockId: call.callBlockId,
          callSeq: call.messageSeq,
          ordinal: call.block.ordinal,
          toolName: name,
          toolUseId: call.block.toolUseId,
          input,
          timestamp: call.timestamp,
          matched: resultBlockId != null,
          outputBytes: outputBytes ?? 0,
          hasInner: (call.block.innerToolCalls?.length ?? 0) > 0,
          isInner: false,
        });
      }
      for (const inner of call.block.innerToolCalls ?? []) {
        const innerClassified = classifyTool(inner.toolName);
        const innerInput = inner.toolInput === undefined ? null : canonicalJson(inner.toolInput);
        const innerInputBytes = innerInput == null ? null : byteLength(innerInput);
        const innerErrNum = inner.isError == null ? null : Number(inner.isError);
        const innerCallId = syncCallRow(
          call.messageId,
          call.callBlockId,
          null,
          innerClassified.kind,
          inner.toolName,
          innerClassified.mcpServer,
          innerClassified.baseName,
          inner.toolUseId,
          innerInput,
          innerInputBytes,
          innerErrNum,
          0,
          null,
          null,
          null,
          call.block.ordinal,
          call.timestamp,
        );
        if (insertedCalls != null) {
          insertedCalls.push({
            toolCallId: innerCallId,
            messageId: call.messageId,
            callBlockId: call.callBlockId,
            callSeq: call.messageSeq,
            ordinal: call.block.ordinal,
            toolName: inner.toolName,
            toolUseId: inner.toolUseId,
            input: innerInput,
            timestamp: call.timestamp,
            matched: false,
            outputBytes: 0,
            hasInner: false,
            isInner: true,
          });
        }
      }
      if (oldCalls != null && deleteToolCall != null) {
        for (let i = oldIdx; i < oldCalls.length; i += 1) {
          const oldCall = oldCalls[i];
          if (oldCall != null) {
            remainingToolCallIds?.delete(oldCall.id);
            deleteToolCall.run(oldCall.id);
          }
        }
      }
    }
    if (remainingToolCallIds != null && deleteToolCall != null) {
      for (const leftoverId of remainingToolCallIds) {
        deleteToolCall.run(leftoverId);
      }
    }
  } finally {
    selectExistingCalls?.finalize();
    deleteToolCall?.finalize();
    updateToolCall?.finalize();
    insertToolCall.finalize();
  }

  const insertFileRef = db.prepare(
    `INSERT INTO file_ref(session_id, message_id, path, rel_path, ext, operation, timestamp)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`,
  );
  const updateFileRef = useDiff
    ? db.prepare(
        `UPDATE file_ref
            SET path = ?2, rel_path = ?3, ext = ?4, operation = ?5, timestamp = ?6
          WHERE id = ?1`,
      )
    : null;
  const deleteFileRef = useDiff ? db.prepare("DELETE FROM file_ref WHERE id = ?1") : null;
  try {
    if (useDiff && existingRefsByMsg != null) {
      const refsByMsg = new Map<number | null, typeof refs>();
      for (const ref of refs) {
        const msgId = messageIds[ref.messageIdx] ?? null;
        let list = refsByMsg.get(msgId);
        if (list == null) {
          list = [];
          refsByMsg.set(msgId, list);
        }
        list.push(ref);
      }
      for (const [msgId, desiredList] of refsByMsg) {
        const oldList = existingRefsByMsg.get(msgId) ?? [];
        existingRefsByMsg.delete(msgId);
        const minLen = Math.min(desiredList.length, oldList.length);
        for (let i = 0; i < minLen; i += 1) {
          const d = desiredList[i];
          const o = oldList[i];
          if (d == null || o == null) continue;
          if (
            o.path !== d.path ||
            o.rel_path !== d.relPath ||
            o.ext !== d.ext ||
            o.operation !== d.operation ||
            o.timestamp !== d.timestamp
          ) {
            updateFileRef?.run(o.id, d.path, d.relPath, d.ext, d.operation, d.timestamp);
          }
        }
        for (let i = minLen; i < desiredList.length; i += 1) {
          const d = desiredList[i];
          if (d == null) continue;
          insertFileRef.run(sessionId, msgId, d.path, d.relPath, d.ext, d.operation, d.timestamp);
        }
        for (let i = minLen; i < oldList.length; i += 1) {
          const o = oldList[i];
          if (o != null) deleteFileRef?.run(o.id);
        }
      }
      for (const leftoverList of existingRefsByMsg.values()) {
        for (const leftover of leftoverList) {
          deleteFileRef?.run(leftover.id);
        }
      }
    } else {
      for (const ref of refs) {
        insertFileRef.run(
          sessionId,
          messageIds[ref.messageIdx] ?? null,
          ref.path,
          ref.relPath,
          ref.ext,
          ref.operation,
          ref.timestamp,
        );
      }
    }
  } finally {
    deleteFileRef?.finalize();
    updateFileRef?.finalize();
    insertFileRef.finalize();
  }

  if (blocksToDelete.length > 0) {
    const deleteBlock = db.prepare("DELETE FROM block WHERE id = ?1");
    try {
      for (const id of blocksToDelete) {
        deleteBlock.run(id);
      }
    } finally {
      deleteBlock.finalize();
    }
  }
  if (messagesToDelete.length > 0) {
    const readDeletedRaw = db.prepare("SELECT raw FROM message WHERE id = ?1");
    const deleteMessage = db.prepare("DELETE FROM message WHERE id = ?1");
    try {
      for (const id of messagesToDelete) {
        const row = readDeletedRaw.get(id) as { raw: string | Uint8Array } | null;
        if (row != null && isChunkedMessageRaw(row.raw)) {
          dirtyChunkIds.add(parseChunkedMessageRawRef(row.raw as Uint8Array).chunkId);
        }
        deleteMessage.run(id);
      }
    } finally {
      readDeletedRaw.finalize();
      deleteMessage.finalize();
    }
  }
  if (dirtyChunkIds.size > 0) {
    unpackMessageRawChunks(db, sessionId, dirtyChunkIds);
  }

  const affectedPeers = reconcileBilledRequests(db, sessionId, {
    refreshReconciledSession: false,
    unsettled,
  });
  if (affectedOut != null && affectedPeers.length > 0) {
    affectedOut.push(...affectedPeers);
  }
  const usage = materializeModelUsage(db, sessionId);
  runStatement(db, "UPDATE session SET estimated_cost_usd = ?1 WHERE id = ?2", [
    totalCost(sessionCostParts(usage, { model: s.model, usage: s.totals })),
    sessionId,
  ]);
  materializeSessionEconomics(db, sessionId);
  materializeContextWindow(db, sessionId);

  if (
    artifactOut != null &&
    insertedCalls != null &&
    blockIdsByMsgAndOrd != null &&
    resultBlockCallInfo != null
  ) {
    artifactOut.value = {
      sessionId,
      messageIds,
      insertedCalls,
      blockIdsByMsgAndOrd,
      resultBlockCallInfo,
    };
  }

  return sessionId;
}

function claudeSpawnToolUseIds(parsed: ParsedSession): string[] {
  if (parsed.session.tool !== "claude_code") {
    return [];
  }
  const spawnToolUseIds = new Set<string>();
  for (const message of parsed.session.messages) {
    for (const block of message.blocks) {
      if (
        block.blockType === "tool_use" &&
        (block.toolName === "Task" || block.toolName === "Agent") &&
        block.toolUseId != null
      ) {
        spawnToolUseIds.add(block.toolUseId);
      }
    }
  }
  return [...spawnToolUseIds];
}

function collect(
  root: string,
  tool: Tool,
  archived: boolean,
  want: (name: string) => boolean,
  out: SourceFile[],
): void {
  if (!existsSync(root)) {
    return;
  }
  for (const path of walk(root)) {
    const name = pathBasename(path);
    if (want(name)) {
      out.push({ tool, path, archived });
    }
  }
}

function collectSourcePath(
  path: string,
  out: SourceFile[],
  databases: string[],
  hermesDatabases: string[],
  roots: SourceRoots,
): void {
  const { vscodeUserDirs = [] } = roots;
  let stats: Stats;
  try {
    stats = statSync(path);
  } catch {
    return;
  }

  if (stats.isFile()) {
    if (isInVscodeStorage(path, vscodeUserDirs) && !isVscodeChatSessionFile(path)) return;
    if (pathBasename(path) === CURSOR_STORE_NAME) {
      if (isCursorConversationStore(path)) {
        out.push({ tool: "cursor", path, archived: false });
      }
      return;
    }
    if (pathBasename(path) === HERMES_DATABASE_NAME) {
      hermesDatabases.push(path);
      return;
    }
    if (path.endsWith(".db")) {
      databases.push(path);
      return;
    }
    const source = sourceFileForPath(path, roots);
    if (source != null) {
      out.push(source);
    }
    return;
  }

  if (!stats.isDirectory()) {
    return;
  }

  for (const child of walk(path)) {
    if (isInVscodeStorage(child, vscodeUserDirs) && !isVscodeChatSessionFile(child)) continue;
    if (isOpenCodeDatabaseName(pathBasename(child))) {
      databases.push(child);
      continue;
    }
    if (pathBasename(child) === HERMES_DATABASE_NAME) {
      hermesDatabases.push(child);
      continue;
    }
    const source = sourceFileForPath(child, roots);
    if (source != null) {
      out.push(source);
    }
  }
}

interface SourceRoots {
  copilotDir?: string | undefined;
  vscodeUserDirs?: readonly (string | undefined)[];
  piDir?: string | undefined;
}

function sourceFileForPath(path: string, roots: SourceRoots): SourceFile | null {
  const { copilotDir, vscodeUserDirs = [], piDir } = roots;
  const name = pathBasename(path);
  if (name === CURSOR_STORE_NAME) {
    return isCursorConversationStore(path) ? { tool: "cursor", path, archived: false } : null;
  }
  if (isVscodeChatSessionFile(path)) {
    return { tool: "vscode_copilot", path, archived: false };
  }
  if (isInVscodeStorage(path, vscodeUserDirs)) return null;
  if (name.endsWith(".json")) {
    return isAtifDocument(path) ? { tool: "atif", path, archived: false } : null;
  }
  if (!isSessionJsonl(name) || name === "session_index.jsonl") {
    return null;
  }
  if (isCopilotSessionLog(path, copilotDir)) {
    return { tool: "copilot", path, archived: false };
  }
  if (isPiSessionLog(path, piDir)) {
    return { tool: "pi", path, archived: false };
  }
  if (isInCopilotSessionState(path, copilotDir)) {
    // Rotated `events.N.jsonl` archives and files a session wrote into its
    // own directory are not transcripts of any source.
    return null;
  }
  if (isCodexRollout(name)) {
    return { tool: "codex", path, archived: hasPathSegment(path, "archived_sessions") };
  }
  if (geminiSessionLayout(path) != null) {
    return { tool: "gemini", path, archived: false };
  }
  return { tool: "claude_code", path, archived: false };
}

function dedupeSourceFiles(files: SourceFile[]): SourceFile[] {
  const seen = new Set<string>();
  const unique: SourceFile[] = [];
  for (const file of files) {
    if (seen.has(file.path)) {
      continue;
    }
    seen.add(file.path);
    unique.push(file);
  }
  return unique;
}

/** Claude Code also writes non-session JSONL into the projects tree; the only
 * one today is the dynamic-workflow orchestration journal
 * (subagents/workflows/<runId>/journal.jsonl). Session transcripts are
 * <uuid>.jsonl mains and agent-*.jsonl subagents, which must keep flowing. */
function isSessionJsonl(name: string): boolean {
  return name.endsWith(".jsonl") && name !== "journal.jsonl";
}

/** Copilot CLI keeps one directory per session under `session-state`, with
 * the live journal at `<session id>/events.jsonl`. */
const COPILOT_EVENTS_NAME = "events.jsonl";

function collectCopilot(copilotDir: string, out: SourceFile[]): void {
  let entries: string[];
  try {
    entries = readdirSync(copilotDir);
  } catch {
    return;
  }
  for (const entry of entries.sort()) {
    const path = join(copilotDir, entry, COPILOT_EVENTS_NAME);
    if (existsSync(path)) {
      out.push({ tool: "copilot", path, archived: false });
    }
  }
}

/** Pi writes `<sessions>/--<cwd>--/<timestamp>_<session id>.jsonl`, with the
 * working directory's separators replaced by `-`. */
function isPiSessionLog(path: string, piDir?: string): boolean {
  const projectDir = dirname(path);
  const sessionsDir = dirname(projectDir);
  if (piDir != null && isInside(resolve(piDir), resolve(path))) {
    return true;
  }
  const project = pathBasename(projectDir);
  return (
    pathBasename(sessionsDir) === "sessions" &&
    pathBasename(dirname(sessionsDir)) === "agent" &&
    project.length > 4 &&
    project.startsWith("--") &&
    project.endsWith("--")
  );
}

function isInside(root: string, path: string): boolean {
  return path.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);
}

function isCopilotSessionLog(path: string, copilotDir?: string): boolean {
  return (
    pathBasename(path) === COPILOT_EVENTS_NAME &&
    (pathBasename(dirname(dirname(path))) === "session-state" ||
      (copilotDir != null && resolve(dirname(dirname(path))) === resolve(copilotDir)))
  );
}

function isInCopilotSessionState(path: string, copilotDir?: string): boolean {
  let dir = dirname(path);
  while (dirname(dir) !== dir) {
    if (
      pathBasename(dirname(dir)) === "session-state" ||
      (copilotDir != null && resolve(dirname(dir)) === resolve(copilotDir))
    ) {
      return true;
    }
    dir = dirname(dir);
  }
  return false;
}

/** VS Code keeps a workspace window's chat sessions in
 * `workspaceStorage/<workspace id>/chatSessions/` and an empty window's in
 * `globalStorage/emptyWindowChatSessions/`. Each session is `<id>.jsonl` (a
 * mutation log, VS Code 1.109 and later) or `<id>.json` (a whole snapshot,
 * earlier builds). `transferredChatSessions` holds short-lived copies that
 * VS Code deletes once another window opens them, so it is not read. */
const VSCODE_WORKSPACE_CHAT_DIR = "chatSessions";
const VSCODE_EMPTY_WINDOW_CHAT_DIR = "emptyWindowChatSessions";

interface VscodeChatCandidate {
  file: SourceFile;
  id: string;
  log: boolean;
  mtime: number;
}

function collectVscodeCopilot(userDirs: (string | undefined)[], out: SourceFile[]): void {
  const candidates: VscodeChatCandidate[] = [];
  for (const userDir of new Set(userDirs)) {
    if (userDir == null) {
      continue;
    }
    const workspaceStorage = join(userDir, "workspaceStorage");
    for (const workspace of listDir(workspaceStorage)) {
      collectVscodeChatDir(
        join(workspaceStorage, workspace, VSCODE_WORKSPACE_CHAT_DIR),
        candidates,
      );
    }
    collectVscodeChatDir(join(userDir, "globalStorage", VSCODE_EMPTY_WINDOW_CHAT_DIR), candidates);
  }
  out.push(...newestVscodeCopies(candidates));
}

function collectVscodeChatDir(dir: string, candidates: VscodeChatCandidate[]): void {
  for (const name of listDir(dir)) {
    const log = name.endsWith(".jsonl");
    if (!log && !name.endsWith(".json")) {
      continue;
    }
    const path = join(dir, name);
    let mtime: number;
    try {
      const stats = statSync(path);
      if (!stats.isFile()) {
        continue;
      }
      mtime = stats.mtimeMs;
    } catch {
      continue;
    }
    candidates.push({
      file: { tool: "vscode_copilot", path, archived: false },
      id: fileStem(name),
      log,
      mtime,
    });
  }
}

/**
 * One file per chat session. VS Code reads `<id>.jsonl` before `<id>.json`,
 * and leaves the older `.json` behind after it switches a session to the log,
 * so the log wins. Opening an empty window's chat in a folder copies its file
 * into that workspace's storage and keeps the original, so of two copies of
 * one session the more recently written one wins.
 */
function newestVscodeCopies(candidates: VscodeChatCandidate[]): SourceFile[] {
  const best = new Map<string, VscodeChatCandidate>();
  for (const candidate of candidates) {
    const current = best.get(candidate.id);
    if (
      current == null ||
      (candidate.log && !current.log) ||
      (candidate.log === current.log && candidate.mtime > current.mtime)
    ) {
      best.set(candidate.id, candidate);
    }
  }
  return [...best.values()]
    .map((candidate) => candidate.file)
    .sort((a, b) => compareCodePoints(a.path, b.path));
}

function preferVscodeLogs(files: SourceFile[]): SourceFile[] {
  const logs = new Set(
    files
      .filter((file) => file.tool === "vscode_copilot" && file.path.endsWith(".jsonl"))
      .map((file) => file.path.slice(0, -".jsonl".length)),
  );
  return files.filter(
    (file) =>
      file.tool !== "vscode_copilot" ||
      !file.path.endsWith(".json") ||
      !logs.has(file.path.slice(0, -".json".length)),
  );
}

function isInVscodeStorage(path: string, userDirs: readonly (string | undefined)[]): boolean {
  const segments = path.split(/[\\/]+/);
  if (
    segments.some(
      (segment, i) =>
        segment === "User" &&
        (segments[i + 1] === "workspaceStorage" || segments[i + 1] === "globalStorage"),
    )
  )
    return true;
  const absolute = resolve(path);
  return userDirs.some(
    (userDir) =>
      userDir != null &&
      ["workspaceStorage", "globalStorage"].some((storage) =>
        absolute.startsWith(`${resolve(join(userDir, storage))}${sep}`),
      ),
  );
}

function isVscodeChatSessionFile(path: string): boolean {
  if (!path.endsWith(".json") && !path.endsWith(".jsonl")) {
    return false;
  }
  const dir = dirname(path);
  const dirName = pathBasename(dir);
  if (dirName === VSCODE_WORKSPACE_CHAT_DIR) {
    return pathBasename(dirname(dirname(dir))) === "workspaceStorage";
  }
  return dirName === VSCODE_EMPTY_WINDOW_CHAT_DIR && pathBasename(dirname(dir)) === "globalStorage";
}

/** `workspace.json` beside a workspace's `chatSessions` directory names the
 * folder or `.code-workspace` file the window had open. */
function readVscodeWorkspace(path: string): Json | null {
  const dir = dirname(path);
  if (pathBasename(dir) !== VSCODE_WORKSPACE_CHAT_DIR) {
    return null;
  }
  try {
    const parsed = JSON.parse(readFileSync(join(dirname(dir), "workspace.json"), "utf8")) as Json;
    return parsed != null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function listDir(dir: string): string[] {
  try {
    return readdirSync(dir).sort(compareCodePoints);
  } catch {
    return [];
  }
}

interface GeminiSessionLayout {
  chatsDir: string;
  parentSessionId: string | null;
}

function collectGemini(geminiDir: string, out: SourceFile[]): void {
  if (!existsSync(geminiDir)) {
    return;
  }
  for (const path of walk(geminiDir)) {
    if (geminiSessionLayout(path) != null) {
      out.push({ tool: "gemini", path, archived: false });
    }
  }
}

/** Gemini CLI writes chats to `<project>/chats/session-<ts>-<hash>.jsonl` and
 * subagent chats to `<project>/chats/<parent-session-id>/<session-id>.jsonl`.
 * Requiring the `chats` segment keeps `--path` and directory discovery from
 * claiming a Claude Code file that merely starts with `session-`. */
function geminiSessionLayout(path: string): GeminiSessionLayout | null {
  const name = pathBasename(path);
  if (!name.endsWith(".jsonl")) {
    return null;
  }
  const parent = dirname(path);
  if (pathBasename(parent) === "chats") {
    return name.startsWith("session-") ? { chatsDir: parent, parentSessionId: null } : null;
  }
  const grandparent = dirname(parent);
  if (pathBasename(grandparent) === "chats") {
    return { chatsDir: grandparent, parentSessionId: pathBasename(parent) };
  }
  return null;
}

function geminiProjectPath(layout: GeminiSessionLayout | null): string | null {
  if (layout == null) {
    return null;
  }
  const rootFile = join(dirname(layout.chatsDir), ".project_root");
  try {
    const root = readFileSync(rootFile, "utf8").trim();
    if (root !== "") {
      return root;
    }
  } catch {}
  return null;
}

function isCodexRollout(name: string): boolean {
  return name.startsWith("rollout-") && name.endsWith(".jsonl");
}

function hasPathSegment(path: string, segment: string): boolean {
  return path.split(/[\\/]+/).includes(segment);
}

const CLAUDE_SIDECAR_SUFFIX = ".meta.json";

function claudeSidecarPath(transcriptPath: string): string {
  return `${transcriptPath.slice(0, -".jsonl".length)}${CLAUDE_SIDECAR_SUFFIX}`;
}

function claudeTranscriptPath(path: string): string {
  return path.endsWith(CLAUDE_SIDECAR_SUFFIX)
    ? `${path.slice(0, -CLAUDE_SIDECAR_SUFFIX.length)}.jsonl`
    : path;
}

/** Linux stamps files from a coarse clock that runs behind `Date.now()`, and
 * exFAT rounds to two seconds. */
const FILE_CLOCK_LAG_SECS = 2;

function changedClaudeSidecar(
  db: Database,
  path: string,
  prior: { session_id: number | null; ingested_at: number | null },
  namedPaths: ReadonlySet<string>,
): Json | null {
  if (prior.session_id == null) {
    return null;
  }
  const sidecarPath = claudeSidecarPath(path);
  let stats: Stats | undefined;
  try {
    stats = lstatSync(sidecarPath, { throwIfNoEntry: false });
  } catch {
    return null;
  }
  if (
    stats?.isFile() !== true ||
    (!namedPaths.has(sidecarPath) &&
      mtimeSecs(stats) < (prior.ingested_at ?? 0) - FILE_CLOCK_LAG_SECS)
  ) {
    return null;
  }
  const meta = readClaudeSidecarMeta(path);
  if (!isObject(meta)) {
    return null;
  }
  const session = queryRow<{ raw_meta: string | null }>(
    db,
    "SELECT raw_meta FROM session WHERE id = ?1 AND source_path = ?2",
    [prior.session_id, path],
  );
  return session == null || claudeSidecarMatchesSession(meta, parseObject(session.raw_meta) ?? null)
    ? null
    : meta;
}

function archivedMetaOfUnreadableSidecar(
  db: Database,
  path: string,
  sessionId: number | null,
): Json | null {
  if (sessionId == null || !existsSync(claudeSidecarPath(path))) {
    return null;
  }
  const session = queryRow<{ raw_meta: string | null }>(
    db,
    "SELECT raw_meta FROM session WHERE id = ?1 AND source_path = ?2",
    [sessionId, path],
  );
  return redactRawMeta(
    claudeSidecarFromSession(parseObject(session?.raw_meta ?? null) ?? null),
    "claude_code",
  );
}

function readClaudeSidecarMeta(path: string): Json | null {
  if (!path.endsWith(".jsonl")) {
    return null;
  }
  const metaPath = claudeSidecarPath(path);
  let content: string;
  try {
    content = readFileSync(metaPath, "utf8");
  } catch {
    return null;
  }
  try {
    const meta = JSON.parse(content) as Json;
    assertJsonDepth(meta);
    return redactRawMeta(meta, "claude_code");
  } catch {
    return null;
  }
}

function walk(root: string): string[] {
  const entries = readdirSync(root, { withFileTypes: true }).sort((left, right) =>
    compareCodePoints(left.name, right.name),
  );
  const out: string[] = [];
  for (const entry of entries) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) {
      out.push(...walk(path));
    } else if (entry.isFile()) {
      out.push(path);
    }
  }
  return out;
}

function codexTitles(config: IngestConfig): Map<string, string> {
  const titles = new Map<string, string>();
  const path = join(config.codexDir, "session_index.jsonl");
  let content: string;
  try {
    content = readFileSync(path, "utf8");
  } catch {
    return titles;
  }
  for (const line of content.split(/\n/)) {
    if (line.trim() === "") {
      continue;
    }
    try {
      const value = JSON.parse(line) as Json;
      const id = asString(get(value, "id"));
      const threadName = asString(get(value, "thread_name"));
      if (id != null && threadName != null) {
        titles.set(id, redactSecrets(threadName));
      }
    } catch {}
  }
  return titles;
}

const INGEST_GC_THRESHOLD_BYTES = 16 * 1024 * 1024;
const WRITE_DIFF_GC_THRESHOLD_BYTES = 16 * 1024 * 1024;

function reclaimIngestMemory(): void {
  if (typeof Bun !== "undefined" && typeof Bun.gc === "function") {
    Bun.gc(true);
  }
}

function fileStem(path: string): string {
  const base = pathBasename(path);
  const ext = extname(base);
  return ext === "" ? base : base.slice(0, -ext.length);
}

export function lineCount(content: string): number {
  if (content === "") {
    return 0;
  }
  let newlines = 0;
  for (let at = content.indexOf("\n"); at !== -1; at = content.indexOf("\n", at + 1)) {
    newlines += 1;
  }
  return content.endsWith("\n") ? newlines : newlines + 1;
}

function mtimeSecs(stats: Pick<Stats, "mtimeMs">): number {
  return Math.trunc(stats.mtimeMs / 1000);
}

function durationBetween(start: string | null, end: string | null): number | null {
  if (start == null || end == null) {
    return null;
  }
  const startMs = Date.parse(start);
  const endMs = Date.parse(end);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) {
    return null;
  }
  return endMs - startMs;
}

/** Multi-path json_extract keeps JSON types, so `true` stays distinct from `1`. */
function firstMessageFields(value: string | null): Json | undefined {
  const fields = parseObject(value);
  if (!Array.isArray(fields)) {
    return undefined;
  }
  return {
    isSidechain: fields[0] ?? null,
    sessionId: fields[1] ?? null,
    agentId: fields[2] ?? null,
  };
}

function parseObject(value: string | null): Json | undefined {
  if (value == null) {
    return undefined;
  }
  try {
    return JSON.parse(value) as Json;
  } catch {
    return undefined;
  }
}
