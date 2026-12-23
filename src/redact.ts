import {
  emptyUsage,
  type Issue,
  type Json,
  type NormalizedInnerToolCall,
  type NormalizedMessage,
  type ParsedSession,
  type TokenUsage,
  type Tool,
} from "./model.ts";
import type { RouteUsage } from "./model-provider.ts";
import type { ClaudeStepperState } from "./sources/claude.ts";
import type { CodexStepperState } from "./sources/codex.ts";
import type { PiStepperState } from "./sources/pi.ts";
import { nullRecord } from "./sources/shared.ts";

const PEM_BEGIN_RE = /-----BEGIN (?:[A-Z]+ ){0,4}PRIVATE KEY-----/g;
const PEM_END_RE = /-----END (?:[A-Z]+ ){0,4}PRIVATE KEY-----/y;

function redactPemPrivateKeys(value: string): string {
  if (!value.includes("-----BEGIN ")) {
    return value;
  }
  let out = "";
  let copiedTo = 0;
  PEM_BEGIN_RE.lastIndex = 0;
  while (true) {
    const begin = PEM_BEGIN_RE.exec(value);
    if (begin == null) {
      break;
    }
    const start = begin.index;
    let i = start + begin[0].length;
    let matchedEnd = -1;
    while (i < value.length) {
      const ch = value[i];
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === '"') {
        i += 1;
        break;
      }
      if (ch === "-" && value.startsWith("-----", i)) {
        PEM_END_RE.lastIndex = i;
        const end = PEM_END_RE.exec(value);
        if (end != null) {
          matchedEnd = i + end[0].length;
        }
        break;
      }
      i += 1;
    }
    if (matchedEnd !== -1) {
      out += value.slice(copiedTo, start);
      out += "[REDACTED:private_key]";
      copiedTo = matchedEnd;
      PEM_BEGIN_RE.lastIndex = matchedEnd;
    } else {
      PEM_BEGIN_RE.lastIndex = i;
    }
  }
  return copiedTo === 0 ? value : out + value.slice(copiedTo);
}

const SECRET_PATTERNS: readonly (readonly [kind: string, pattern: RegExp])[] = [
  ["github_token", /gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{60,}/g],
  ["anthropic_key", /sk-ant-[A-Za-z0-9_-]{32,}/g],
  ["openai_key", /sk-(?:[a-z]{1,16}-)?[A-Za-z0-9_-]{16,256}T3BlbkFJ[A-Za-z0-9_-]{16,}/g],
  ["aws_access_key_id", /(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Za-z0-9])/g],
  ["slack_token", /xox[abeoprs]-[A-Za-z0-9-]{20,}/g],
  ["stripe_key", /[rs]k_live_[A-Za-z0-9]{20,}/g],
  ["npm_token", /npm_[A-Za-z0-9]{36}(?![A-Za-z0-9])/g],
  ["gitlab_token", /glpat-[A-Za-z0-9_-]{20,}/g],
];

export function redactSecrets(value: string): string {
  let out = redactPemPrivateKeys(value);
  for (const [kind, pattern] of SECRET_PATTERNS) {
    out = out.replace(pattern, `[REDACTED:${kind}]`);
  }
  return out;
}

export function redactNullable(value: string | null): string | null {
  return value == null ? null : redactSecrets(value);
}

function isPlainObject(value: unknown): value is Record<string, Json> {
  return value != null && typeof value === "object" && !Array.isArray(value);
}

function defineOwn<T>(out: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(out, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function uniqueKey(
  out: Record<string, unknown>,
  key: string,
  nextSuffix: Map<string, number>,
): string {
  if (!Object.hasOwn(out, key)) {
    return key;
  }
  let n = nextSuffix.get(key) ?? 2;
  while (Object.hasOwn(out, `${key}#${n}`)) {
    n += 1;
  }
  nextSuffix.set(key, n + 1);
  return `${key}#${n}`;
}

function mapObjectEntries(
  obj: Record<string, Json>,
  transformValue: (key: string, item: Json) => { handled: boolean; value: Json },
): Record<string, Json> {
  const out: Record<string, Json> = {};
  const renamed: [string, Json][] = [];
  for (const [key, item] of Object.entries(obj)) {
    const special = transformValue(key, item);
    if (special.handled) {
      defineOwn(out, key, special.value);
      continue;
    }
    const safeKey = redactSecrets(key);
    if (safeKey === key) {
      defineOwn(out, key, redactJson(item));
    } else {
      renamed.push([safeKey, redactJson(item)]);
    }
  }
  if (renamed.length > 0) {
    const nextSuffix = new Map<string, number>();
    for (const [key, item] of renamed) {
      defineOwn(out, uniqueKey(out, key, nextSuffix), item);
    }
  }
  return out;
}

export function redactJson<T extends Json | undefined>(value: T): T {
  if (typeof value === "string") {
    return redactSecrets(value) as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactJson(item)) as T;
  }
  if (isPlainObject(value)) {
    return mapObjectEntries(value, () => ({ handled: false, value: null })) as T;
  }
  return value;
}

const CLAUDE_RAW_META_STRING_KEYS: ReadonlySet<string> = new Set([
  "sessionId",
  "spawnToolUseId",
  "toolUseId",
  "agentId",
]);

const CODEX_RAW_META_STRING_KEYS: ReadonlySet<string> = new Set([
  "id",
  "parent_thread_id",
  "parentThreadId",
  "parentSessionId",
  "agent_nickname",
  "agentId",
]);

const PARENT_SESSION_ID_KEYS: ReadonlySet<string> = new Set(["parentSessionId"]);

const CODEX_THREAD_SPAWN_STRING_KEYS: ReadonlySet<string> = new Set([
  "parent_thread_id",
  "agent_nickname",
]);

const CURSOR_SUBAGENT_STRING_KEYS: ReadonlySet<string> = new Set([
  "rootParentAgentId",
  "parentAgentId",
  "toolCallId",
]);

const ATIF_RAW_META_STRING_KEYS: ReadonlySet<string> = new Set([
  "parentSessionId",
  "trajectory_id",
  "session_id",
]);

const ATIF_FILE_REF_STRING_KEYS: ReadonlySet<string> = new Set([
  "path",
  "spawnToolUseId",
  "trajectoryId",
  "sessionId",
]);

function preserveStringKeys(
  obj: Record<string, Json>,
  keys: ReadonlySet<string>,
): Record<string, Json> {
  return mapObjectEntries(obj, (key, item) =>
    keys.has(key) && typeof item === "string"
      ? { handled: true, value: item }
      : { handled: false, value: null },
  );
}

function redactAtifSubagentFileRefs(value: Json): Json {
  if (!Array.isArray(value)) {
    return redactJson(value);
  }
  return value.map((entry) => {
    if (!isPlainObject(entry)) {
      return redactJson(entry);
    }
    return mapObjectEntries(entry, (key, item) => {
      if (ATIF_FILE_REF_STRING_KEYS.has(key) && typeof item === "string") {
        return { handled: true, value: item };
      }
      if (key === "ids" && Array.isArray(item)) {
        return {
          handled: true,
          value: item.map((id) => (typeof id === "string" ? id : redactJson(id))),
        };
      }
      return { handled: false, value: null };
    });
  });
}

function redactCodexSource(value: Json): Json {
  if (!isPlainObject(value)) {
    return redactJson(value);
  }
  return mapObjectEntries(value, (key, item) => {
    if (key === "subagent" && isPlainObject(item)) {
      return {
        handled: true,
        value: mapObjectEntries(item, (subKey, subItem) =>
          subKey === "thread_spawn" && isPlainObject(subItem)
            ? { handled: true, value: preserveStringKeys(subItem, CODEX_THREAD_SPAWN_STRING_KEYS) }
            : { handled: false, value: null },
        ),
      };
    }
    return { handled: false, value: null };
  });
}

function redactCursorStore(value: Json): Json {
  if (!isPlainObject(value)) {
    return redactJson(value);
  }
  return mapObjectEntries(value, (key, item) => {
    if (key === "agentId" && typeof item === "string") {
      return { handled: true, value: item };
    }
    if (key === "subagentInfo" && isPlainObject(item)) {
      return { handled: true, value: preserveStringKeys(item, CURSOR_SUBAGENT_STRING_KEYS) };
    }
    return { handled: false, value: null };
  });
}

export function redactRawMeta<T extends Json | undefined>(value: T, tool: Tool): T {
  if (!isPlainObject(value)) {
    return redactJson(value);
  }
  if (tool === "claude_code") {
    return preserveStringKeys(value, CLAUDE_RAW_META_STRING_KEYS) as T;
  }
  if (tool === "codex") {
    return mapObjectEntries(value, (key, item) => {
      if (CODEX_RAW_META_STRING_KEYS.has(key) && typeof item === "string") {
        return { handled: true, value: item };
      }
      if (key === "source" && isPlainObject(item)) {
        return { handled: true, value: redactCodexSource(item) };
      }
      return { handled: false, value: null };
    }) as T;
  }
  if (tool === "cursor") {
    return mapObjectEntries(value, (key, item) =>
      key === "store" && isPlainObject(item)
        ? { handled: true, value: redactCursorStore(item) }
        : { handled: false, value: null },
    ) as T;
  }
  if (tool === "atif") {
    return mapObjectEntries(value, (key, item) => {
      if (ATIF_RAW_META_STRING_KEYS.has(key) && typeof item === "string") {
        return { handled: true, value: item };
      }
      if (key === "subagentFileRefs") {
        return { handled: true, value: redactAtifSubagentFileRefs(item) };
      }
      return { handled: false, value: null };
    }) as T;
  }
  if (tool === "gemini" || tool === "opencode" || tool === "hermes") {
    return preserveStringKeys(value, PARENT_SESSION_ID_KEYS) as T;
  }
  return redactJson(value);
}

const CLAUDE_MESSAGE_RAW_STRING_KEYS: ReadonlySet<string> = new Set([
  "requestId",
  "request_id",
  "sessionId",
  "agentId",
  "uuid",
  "parentUuid",
]);

const OPENCODE_MESSAGE_RAW_STRING_KEYS: ReadonlySet<string> = new Set(["callID", "id"]);

function redactOpenCodeMessageRaw(value: Record<string, Json>): Record<string, Json> {
  const isSubagentCall = value.name === "subagent";
  const isTaskCall = value.tool === "task" || value.name === "task";
  const metadataIdKey = isSubagentCall ? "sessionID" : isTaskCall ? "sessionId" : null;
  return mapObjectEntries(value, (key, item) => {
    if (OPENCODE_MESSAGE_RAW_STRING_KEYS.has(key) && typeof item === "string") {
      return { handled: true, value: item };
    }
    if (key === "state" && metadataIdKey != null && isPlainObject(item)) {
      return {
        handled: true,
        value: mapObjectEntries(item, (stateKey, stateItem) => {
          if (stateKey === "metadata" && isPlainObject(stateItem)) {
            return {
              handled: true,
              value: mapObjectEntries(stateItem, (metaKey, metaItem) =>
                metaKey === metadataIdKey && typeof metaItem === "string"
                  ? { handled: true, value: metaItem }
                  : { handled: false, value: null },
              ),
            };
          }
          return { handled: false, value: null };
        }),
      };
    }
    return { handled: false, value: null };
  });
}

export function redactMessageRaw<T extends Json | undefined>(value: T, tool: Tool): T {
  if (!isPlainObject(value)) {
    return redactJson(value);
  }
  if (tool === "opencode") {
    return redactOpenCodeMessageRaw(value) as T;
  }
  if (tool !== "claude_code") {
    return redactJson(value);
  }
  return mapObjectEntries(value, (key, item) => {
    if (CLAUDE_MESSAGE_RAW_STRING_KEYS.has(key) && typeof item === "string") {
      return { handled: true, value: item };
    }
    if (key === "message" && isPlainObject(item)) {
      return {
        handled: true,
        value: mapObjectEntries(item, (msgKey, msgItem) =>
          msgKey === "id" && typeof msgItem === "string"
            ? { handled: true, value: msgItem }
            : { handled: false, value: null },
        ),
      };
    }
    return { handled: false, value: null };
  }) as T;
}

const CODEX_SPAWN_RESULT_ID_KEYS: ReadonlySet<string> = new Set([
  "agent_id",
  "thread_id",
  "session_id",
]);

function redactCodexSpawnResult(value: string): string {
  try {
    const parsed = JSON.parse(value) as unknown;
    if (isPlainObject(parsed)) {
      return JSON.stringify(preserveStringKeys(parsed, CODEX_SPAWN_RESULT_ID_KEYS));
    }
  } catch {}
  return redactSecrets(value);
}

const IDENTITY_KEYS: ReadonlySet<string> = new Set([
  "tool",
  "sourceSessionId",
  "rootSourceSessionId",
  "spawnToolUseId",
  "agentId",
  "sourceUuid",
  "parentSourceUuid",
  "toolUseId",
  "blockType",
  "role",
  "code",
]);

function redactFields(value: unknown, tool: Tool, codexSpawnIds?: ReadonlySet<string>): unknown {
  if (typeof value === "string") {
    return redactSecrets(value);
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      value[i] = redactFields(value[i], tool, codexSpawnIds);
    }
    return value;
  }
  if (value != null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const isCodexSpawnResult =
      tool === "codex" &&
      codexSpawnIds != null &&
      record.blockType === "tool_result" &&
      typeof record.toolUseId === "string" &&
      codexSpawnIds.has(record.toolUseId);
    for (const key of Object.keys(record)) {
      if (IDENTITY_KEYS.has(key)) {
        continue;
      }
      const item = record[key];
      if (key === "rawMeta") {
        record[key] = redactRawMeta(item as Json | undefined, tool);
      } else if (key === "raw") {
        record[key] = redactMessageRaw(item as Json | undefined, tool);
      } else if (key === "toolInput") {
        record[key] = redactJson(item as Json | undefined);
      } else if (key === "toolResult" && isCodexSpawnResult && typeof item === "string") {
        record[key] = redactCodexSpawnResult(item);
      } else {
        record[key] = redactFields(item, tool, codexSpawnIds);
      }
    }
  }
  return value;
}

export function redactIssue(issue: Issue): Issue {
  issue.error = redactSecrets(issue.error);
  issue.rawLine = redactNullable(issue.rawLine);
  return issue;
}

export function redactInnerToolCall(inner: NormalizedInnerToolCall, tool: Tool): void {
  redactFields(inner, tool);
}

export function redactNormalizedMessage(
  message: NormalizedMessage,
  tool: Tool,
  codexSpawnIds?: ReadonlySet<string>,
): void {
  redactFields(message, tool, codexSpawnIds);
}

function collectCodexSpawnIds(messages: readonly NormalizedMessage[]): Set<string> | undefined {
  let ids: Set<string> | undefined;
  for (const msg of messages) {
    for (const blk of msg.blocks) {
      if (blk.blockType === "tool_use" && blk.toolName === "spawn_agent" && blk.toolUseId != null) {
        ids ??= new Set();
        ids.add(blk.toolUseId);
      }
    }
  }
  return ids;
}

export function redactParsedSession(parsed: ParsedSession): void {
  const codexSpawnIds =
    parsed.session.tool === "codex" ? collectCodexSpawnIds(parsed.session.messages) : undefined;
  redactFields(parsed.session, parsed.session.tool, codexSpawnIds);
  for (const issue of parsed.issues) {
    redactIssue(issue);
  }
}

function redactUnknownTypesRecord(
  unknownTypes: Record<string, { count: number; firstLine: number }>,
): Record<string, { count: number; firstLine: number }> {
  const out = nullRecord<{ count: number; firstLine: number }>();
  for (const [label, seen] of Object.entries(unknownTypes)) {
    const safeLabel = redactSecrets(label);
    const existing = out[safeLabel];
    if (existing == null) {
      out[safeLabel] = { count: seen.count, firstLine: seen.firstLine };
    } else {
      existing.count += seen.count;
      existing.firstLine = Math.min(existing.firstLine, seen.firstLine);
    }
  }
  return out;
}

function redactModelCounts(counts: Record<string, number>): Record<string, number> {
  const out = nullRecord<number>();
  for (const [model, count] of Object.entries(counts)) {
    const safeModel = redactSecrets(model);
    out[safeModel] = (out[safeModel] ?? 0) + count;
  }
  return out;
}

function redactStringArray(values: string[]): string[] {
  return values.map((value) => redactSecrets(value));
}

const USAGE_KEYS = Object.keys(emptyUsage()) as (keyof TokenUsage)[];

function mergeRedactedOutputByModel(
  entries: [model: string, output: number][],
): [model: string, output: number][] {
  const merged: [model: string, output: number][] = [];
  const indexByModel = new Map<string, number>();
  for (const [model, output] of entries) {
    const safeModel = redactSecrets(model);
    const existing = indexByModel.get(safeModel);
    if (existing == null) {
      indexByModel.set(safeModel, merged.length);
      merged.push([safeModel, output]);
    } else {
      const target = merged[existing];
      if (target != null) {
        target[1] += output;
      }
    }
  }
  return merged;
}

function mergeRedactedRoutes(routes: RouteUsage[]): RouteUsage[] {
  const merged: RouteUsage[] = [];
  for (const route of routes) {
    const model = redactSecrets(route.model);
    const provider = redactNullable(route.provider);
    const existing = merged.find(
      (known) => known.model === model && known.provider === provider && known.tier === route.tier,
    );
    if (existing == null) {
      merged.push({
        ...route,
        model,
        provider,
        usage: { ...route.usage },
      });
    } else {
      for (const key of USAGE_KEYS) {
        existing.usage[key] += route.usage[key];
      }
      existing.reportedCostUsd += route.reportedCostUsd;
    }
  }
  return merged;
}

export function redactStepperState(
  tool: "claude_code" | "codex" | "pi",
  parser: ClaudeStepperState | CodexStepperState | PiStepperState,
): void {
  parser.unknownTypes = redactUnknownTypesRecord(parser.unknownTypes);
  if (tool === "claude_code") {
    const st = parser as ClaudeStepperState;
    st.cwd = redactNullable(st.cwd);
    st.gitBranch = redactNullable(st.gitBranch);
    st.cliVersion = redactNullable(st.cliVersion);
    st.sessionModel = redactNullable(st.sessionModel);
    st.reasoningEfforts = redactStringArray(st.reasoningEfforts);
    st.startedAt = redactNullable(st.startedAt);
    st.endedAt = redactNullable(st.endedAt);
    st.promptTitle = redactNullable(st.promptTitle);
    st.metadataTitle = redactNullable(st.metadataTitle);
    st.customTitle = redactNullable(st.customTitle);
    st.modelCounts = redactModelCounts(st.modelCounts);
    st.sidecarMeta = st.sidecarMeta == null ? null : redactRawMeta(st.sidecarMeta, "claude_code");
    return;
  }
  if (tool === "codex") {
    const st = parser as CodexStepperState;
    st.cwd = redactNullable(st.cwd);
    st.cliVersion = redactNullable(st.cliVersion);
    st.gitBranch = redactNullable(st.gitBranch);
    st.model = redactNullable(st.model);
    st.reasoningEfforts = redactStringArray(st.reasoningEfforts);
    st.startedAt = redactNullable(st.startedAt);
    st.endedAt = redactNullable(st.endedAt);
    st.title = redactNullable(st.title);
    st.agentType = redactNullable(st.agentType);
    st.rawMeta = redactRawMeta(st.rawMeta, "codex");
    return;
  }
  const st = parser as PiStepperState;
  st.headerRecord = st.headerRecord == null ? null : redactRawMeta(st.headerRecord, "pi");
  st.cwd = redactNullable(st.cwd);
  st.name = redactNullable(st.name);
  st.firstUserText = redactNullable(st.firstUserText);
  st.currentModel = redactNullable(st.currentModel);
  st.currentProvider = redactNullable(st.currentProvider);
  st.startedAt = redactNullable(st.startedAt);
  st.endedAt = redactNullable(st.endedAt);
  st.efforts = redactStringArray(st.efforts);
  st.outputByModel = mergeRedactedOutputByModel(st.outputByModel);
  st.routes = mergeRedactedRoutes(st.routes);
}
