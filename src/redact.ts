import type { Json, ParsedSession } from "./model.ts";

const SECRET_PATTERNS: readonly (readonly [kind: string, pattern: RegExp])[] = [
  [
    "private_key",
    /-----BEGIN (?:[A-Z]+ ){0,4}PRIVATE KEY-----(?:[^"\\-]|\\[\s\S]|-(?!----)){0,16384}-----END (?:[A-Z]+ ){0,4}PRIVATE KEY-----/g,
  ],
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
  let out = value;
  for (const [kind, pattern] of SECRET_PATTERNS) {
    out = out.replace(pattern, `[REDACTED:${kind}]`);
  }
  return out;
}

export function redactNullable(value: string | null): string | null {
  return value == null ? null : redactSecrets(value);
}

function uniqueKey(out: Record<string, unknown>, key: string): string {
  if (!Object.hasOwn(out, key)) {
    return key;
  }
  let n = 2;
  while (Object.hasOwn(out, `${key}#${n}`)) {
    n += 1;
  }
  return `${key}#${n}`;
}

export function redactJson<T extends Json | undefined>(value: T): T {
  if (typeof value === "string") {
    return redactSecrets(value) as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactJson(item)) as T;
  }
  if (value != null && typeof value === "object") {
    const out: Record<string, Json> = {};
    const renamed: [string, Json][] = [];
    for (const [key, item] of Object.entries(value)) {
      const safeKey = redactSecrets(key);
      if (safeKey === key) {
        out[key] = redactJson(item);
      } else {
        renamed.push([safeKey, redactJson(item)]);
      }
    }
    for (const [key, item] of renamed) {
      out[uniqueKey(out, key)] = item;
    }
    return out as T;
  }
  return value;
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

function redactFields(value: unknown): unknown {
  if (typeof value === "string") {
    return redactSecrets(value);
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      value[i] = redactFields(value[i]);
    }
    return value;
  }
  if (value != null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      if (IDENTITY_KEYS.has(key)) {
        continue;
      }
      const item = record[key];
      record[key] =
        key === "raw" || key === "rawMeta" || key === "toolInput"
          ? redactJson(item as Json | undefined)
          : redactFields(item);
    }
  }
  return value;
}

export function redactParsedSession(parsed: ParsedSession): void {
  redactFields(parsed.session);
  redactFields(parsed.issues);
}
