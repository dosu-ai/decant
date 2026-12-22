const CONTEXT_MARKER = /\[[^\]]*\]$/;
// OpenRouter's routing variants, and Ollama's tag for its hosted service. Any
// other `:tag` names a local Ollama or LM Studio build.
const HOSTED_ROUTE = /:(?:free|nitro|floor|online|extended|beta|thinking|exacto|cloud)$/;
const OLLAMA_CLOUD = /:cloud(?:\[[^\]]*\])?$/;
const LOCAL_RUNTIME =
  /^(?:ollama|ollama_chat|lmstudio|lm-studio|lm_studio|llamafile|vllm|hosted_vllm)\//;
const PROVIDER_SCHEME = /^(?:openai|anthropic|google(?:-[a-z]+)?|bedrock|openrouter):/;
const ROUTE_NAME_PREFIX = /^(?:antigravity-|databricks-|(?:[a-z-]+\.)?anthropic\.)/;

const ROUTE_SEGMENTS: ReadonlySet<string> = new Set([
  "amazon",
  "amazon-bedrock",
  "anthropic",
  "azure",
  "azure_ai",
  "bedrock",
  "cerebras",
  "cohere",
  "deepinfra",
  "fireworks_ai",
  "github-copilot",
  "github_copilot",
  "google",
  "google-vertex",
  "groq",
  "ifm",
  "inclusionai",
  "meta",
  "meta-llama",
  "microsoft",
  "mistral",
  "mistralai",
  "nvidia",
  "openai",
  "opencode",
  "opencode-go",
  "openrouter",
  "thinkingmachines",
  "together_ai",
  "vercel",
  "vertex_ai",
]);

/** The model a recorded ID names, without the route it was reached through.
 * An ID that names no model Decant can identify keeps its recorded form, so it
 * never merges with another model. */
export function canonicalModelId(recorded: string): string {
  const id = recorded.trim();
  const unrouted = id
    .replace(CONTEXT_MARKER, "")
    .replace(HOSTED_ROUTE, "")
    .replace(CONTEXT_MARKER, "");
  const lower = unrouted.toLowerCase();
  if (LOCAL_RUNTIME.test(lower) && !OLLAMA_CLOUD.test(id.toLowerCase())) {
    return id;
  }
  const name = lower
    .slice(lower.lastIndexOf("/") + 1)
    .replace(PROVIDER_SCHEME, "")
    .replace(ROUTE_NAME_PREFIX, "");
  const claude = claudeModelId(name);
  if (claude != null) {
    return claude;
  }
  if (name.includes(":")) {
    return id;
  }
  return openAiModelId(name) ?? geminiModelId(name) ?? labModelId(name) ?? withoutRoute(unrouted);
}

/** Claude Code writes "<synthetic>" on locally generated assistant records,
 * which no model served. */
export function isRecordedModel(model: string | null): model is string {
  return model != null && model !== "" && !/^<.*>$/.test(model);
}

const CLAUDE_TIER = "(opus|sonnet|haiku|fable|mythos)";
const CLAUDE_VERSION = "(\\d+)(?:[-.](\\d{1,2}))?";
const CLAUDE_RELEASE =
  "(?:[-@](?:\\d{8}|latest|default))?(?:-v\\d+(?::\\d+k?)*)?(?:-1m)?(?:-(?:low|medium|high|xhigh|max))?(?:-thinking)?";
const CLAUDE_TIER_FIRST = new RegExp(`^claude-${CLAUDE_TIER}-${CLAUDE_VERSION}${CLAUDE_RELEASE}$`);
const CLAUDE_VERSION_FIRST = new RegExp(
  `^claude-${CLAUDE_VERSION}-${CLAUDE_TIER}${CLAUDE_RELEASE}$`,
);
const CLAUDE_TIER_ALIAS = /^(?:claude-)?(opus|sonnet|haiku|fable)$/;

function claudeModelId(name: string): string | null {
  const alias = CLAUDE_TIER_ALIAS.exec(name);
  if (alias != null) {
    return `claude-${alias[1]}`;
  }
  const tierFirst = CLAUDE_TIER_FIRST.exec(name);
  if (tierFirst != null) {
    return claudeId(tierFirst[1], tierFirst[2], tierFirst[3]);
  }
  const versionFirst = CLAUDE_VERSION_FIRST.exec(name);
  return versionFirst == null ? null : claudeId(versionFirst[3], versionFirst[1], versionFirst[2]);
}

// Anthropic aliases Opus 4 and Sonnet 4 as `claude-opus-4-0` and `claude-sonnet-4-0`.
function claudeId(
  tier: string | undefined,
  major: string | undefined,
  minor: string | undefined,
): string {
  return `claude-${tier}-${major}${minor == null || minor === "0" ? "" : `-${minor}`}`;
}

const OPENAI_FAMILY = /^(?:gpt-|o\d(?:$|-)|codex-)/;
const OPENAI_REASONING_LEVEL = /^((?:gpt-[5-9]|o\d).*)-(?:minimal|low|medium|high|xhigh)$/;
// OpenAI publishes no dated GPT-6 snapshots.
const OPENAI_SNAPSHOT = /^((?:gpt-[345]|o\d).*)-\d{4}-\d{2}-\d{2}$/;
const OPENAI_SHORT_SNAPSHOT = /^(gpt-4-32k|gpt-3\.5-turbo-instruct)-\d{4}$/;
// OpenAI bills these snapshots at their own rates.
const OPENAI_SEPARATE_SNAPSHOTS: ReadonlySet<string> = new Set([
  "gpt-4o-2024-05-13",
  "gpt-4-turbo-2024-04-09",
]);

function openAiModelId(name: string): string | null {
  if (!OPENAI_FAMILY.test(name)) {
    return null;
  }
  const model = name.replace(OPENAI_REASONING_LEVEL, "$1");
  if (OPENAI_SEPARATE_SNAPSHOTS.has(model)) {
    return model;
  }
  const undated = model.replace(OPENAI_SNAPSHOT, "$1").replace(OPENAI_SHORT_SNAPSHOT, "$1");
  return undated === "gpt-5.6" ? "gpt-5.6-sol" : undated;
}

const GEMINI_FAMILY = /^gemini-(?:\d|helium)/;
const GEMINI_RELEASE =
  /-(?:latest|minimal|low|medium|high|xhigh|preview|exp|preview-customtools|(?:(?:preview|exp)-)?(?:\d{3}|\d{8}|\d{2}-\d{2}(?:\d{2})?|\d{4}-\d{2}-\d{2}))$/;

function geminiModelId(name: string): string | null {
  if (!GEMINI_FAMILY.test(name)) {
    return null;
  }
  const model = name.replace(GEMINI_RELEASE, "");
  // Google now serves gemini-2.5-pro with another model. Its preview IDs shut
  // down before that.
  return model === "gemini-2.5-pro" && /-(?:preview|exp)/.test(name)
    ? "gemini-2.5-pro-preview"
    : model;
}

const LAB_FAMILY = /^(?:glm-|muse-|deepseek-|kimi-|minimax-|mimo-|qwen\d|step-\d|hy\d|beam-|grok-)/;
// OpenRouter names DeepSeek models by the version DeepSeek serves behind its
// API IDs, StepFun's 2603 build by its date, and Muse Wonder without a version
// (its recorded costs matched Muse Wonder 1.0's rates on 2026-10-12).
const LAB_ALIASES: ReadonlyMap<string, string> = new Map([
  ["muse-wonder", "muse-wonder-1.0"],
  ["deepseek-v4.1-flash", "deepseek-flash"],
  ["deepseek-v4.1-flash-1017", "deepseek-flash"],
  ["deepseek-v4.1-flash-1214", "deepseek-flash"],
  ["deepseek-v4-pro-0813", "deepseek-v4-pro"],
  ["step-3.5-flash-2603", "step-3.5-flash"],
]);

function labModelId(name: string): string | null {
  if (!LAB_FAMILY.test(name)) {
    return null;
  }
  const model = name.replace(/-free$/, "").replace(/-\d{6,8}$/, "");
  return LAB_ALIASES.get(model) ?? model;
}

// `openrouter/auto` and similar two-part IDs name OpenRouter's own routers.
const OPENROUTER_ROUTER = /^openrouter\/[^/]+$/i;

function withoutRoute(id: string): string {
  let rest = id;
  while (!OPENROUTER_ROUTER.test(rest)) {
    const slash = rest.indexOf("/");
    if (slash < 0 || !ROUTE_SEGMENTS.has(rest.slice(0, slash).toLowerCase())) {
      return rest;
    }
    rest = rest.slice(slash + 1);
  }
  return rest;
}
