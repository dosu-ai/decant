import { compareCodePoints } from "./order.ts";

// Claude Code's `[1m]`, and Cursor's `[thinking=true,context=200k,fast=false]`.
const SETTINGS = /\[(?:\d+[km]|[^\]=]+=[^\]]*)?\]$/i;
const FAST_SETTING = /\[(?:[^\]]*,)?fast=true[,\]]/i;
// Routing variants that OpenRouter, Requesty, and Infer publish, NanoGPT's
// thinking levels, and Ollama's tag for its hosted service. Any other `:tag`
// names a local Ollama or LM Studio build.
const HOSTED_ROUTE =
  /:(?:batch|flex|priority|free|nitro|floor|online|extended|beta|tee|exacto|cloud|low-cost|official|thinking(?::(?:low|medium|high|max))?)$/i;
const OLLAMA_CLOUD = /:cloud(?:\[\d+[km]\])?$/;
// Ollama pulls local builds from Hugging Face under `hf.co/`.
const LOCAL_RUNTIME =
  /(?:^|[/:])(?:ollama|ollama_chat|lmstudio|lm-studio|lm_studio|llamafile|llama\.cpp|llama-cpp|llamacpp|localai|mlx|sglang|vllm|hosted_vllm|hf\.co|huggingface\.co)\//;
// OpenRouter's `~author/family-latest` serves a different model over time.
const MOVING_ALIAS = /(?:^|\/)~/;
// Requesty's region suffix, such as `claude-haiku-5-5@eu` or `gpt-5.6-sol@eastus2`.
// LM Studio writes a local build's quantization in the same place.
const REGION =
  /@(?:eu|us|global|apac|[a-z]+(?:-[a-z]+)+-?\d+|[a-z]*(?:east|west|north|south|central)[a-z]*\d?)$/;
const NAME_SPACE = /\s+/g;
const PARENTHESES = /[()]/g;
// Vercel AI Gateway publishes Batch and fast-mode requests under these suffixes.
const BATCH = /-batch$/;
const FAST = /-fast$/;
// Pydantic AI and LangChain write `provider:model`.
const PROVIDER_SCHEME =
  /^(?:openai|azure(?:_openai|_ai)?|anthropic|google(?:[-_](?:genai|gla|vertex|vertexai|anthropic_vertex))?|bedrock(?:_converse)?|openrouter):/;
// Bedrock and Oracle Cloud write `vendor.model`.
const ROUTE_NAME_PREFIX =
  /^(?:antigravity-|databricks-|duo-chat-|fw-|system\.ai\.|(?:[a-z-]+\.)?(?:anthropic|openai)\.|(?:[a-z-]+\.){1,3}(?=(?:claude|gpt|gemini|glm|grok|kimi|minimax|deepseek|mimo|qwen)[-\d])|(?:anthropic|openai|zai-org|z-?ai)--?)+/;
// Databricks and others write GPT-5.6 as `gpt-5-6`.
const DASHED_VERSION =
  /^((?:gpt-|gemini-|glm-|grok-|step-|kimi-k|minimax-m|mimo-v|deepseek-v)\d)-(\d)(?=-|$)/;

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
  "google-genai",
  "google-gla",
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

/** Whether a model ID's leading segments change what it names — a local
 * runtime or a moving OpenRouter alias — so a parser must not strip them down
 * to the last path segment. */
export function keepsModelRoutePrefix(recorded: string): boolean {
  const lower = withoutSettings(recorded.trim()).toLowerCase();
  return LOCAL_RUNTIME.test(lower) || MOVING_ALIAS.test(lower);
}

/** The terminal `openrouter/<router>` segment when an identifier names an
 * OpenRouter router (such as `openrouter/auto` or `openrouter/free`), even
 * behind a VS Code `<vendor>/<group>/` prefix. */
export function openRouterRouterId(recorded: string): string | null {
  return NESTED_OPENROUTER_ROUTER.exec(recorded.trim())?.[1] ?? null;
}

/** The model a recorded ID names, without the route it was reached through.
 * An ID that names no model Decant can identify keeps its recorded form, so it
 * never merges with another model. */
export function canonicalModelId(recorded: string): string {
  const id = recorded.trim();
  const unrouted = withoutSettings(id);
  const lower = unrouted.toLowerCase();
  if (LOCAL_RUNTIME.test(lower) && !OLLAMA_CLOUD.test(id.toLowerCase())) {
    return id;
  }
  if (MOVING_ALIAS.test(lower)) {
    return withoutRoute(unrouted);
  }
  const name = unroutedName(lower);
  if (namesImpossibleDate(name)) {
    return id;
  }
  const claude = claudeModelId(name);
  if (claude != null) {
    return claude;
  }
  if (name.includes(":") && !BEDROCK_VERSION.test(name)) {
    return id;
  }
  return openAiModelId(name) ?? geminiModelId(name) ?? labModelId(name) ?? withoutRoute(unrouted);
}

function withoutSettings(id: string): string {
  return id.replace(SETTINGS, "").replace(HOSTED_ROUTE, "").replace(SETTINGS, "");
}

function unroutedName(lower: string): string {
  return lower
    .slice(lower.lastIndexOf("/") + 1)
    .replace(REGION, "")
    .replace(PROVIDER_SCHEME, "")
    .trim()
    .replace(NAME_SPACE, "-")
    .replace(PARENTHESES, "")
    .replace(ROUTE_NAME_PREFIX, "")
    .replace(DASHED_VERSION, "$1.$2")
    .replace(BATCH, "");
}

const SNAPSHOT_DATE = /[-@](?:(\d{4})-(\d{2})-(\d{2})|(\d{4}|\d{2})(\d{2})(\d{2}))(?=$|[-@])/;
const YEAR_MONTH = /[-@]20[2-9]\d(?:0[1-9]|1[0-2])(?=$|[-@])/;
const GEMINI_MONTH_DAY = /^gemini-.*-(\d{2})-(\d{2})(?=$|-)/;
const LEAP_YEAR = 2024;

function namesImpossibleDate(name: string): boolean {
  if (YEAR_MONTH.test(name)) {
    return false;
  }
  const date = SNAPSHOT_DATE.exec(name);
  if (date != null) {
    const [year, month, day] = date.slice(1).filter((part) => part != null);
    return !isCalendarDate(Number(year?.padStart(4, "20")), Number(month), Number(day));
  }
  const monthDay = GEMINI_MONTH_DAY.exec(name);
  return monthDay != null && !isCalendarDate(LEAP_YEAR, Number(monthDay[1]), Number(monthDay[2]));
}

function isCalendarDate(year: number, month: number, day: number): boolean {
  const date = new Date(Date.UTC(year, month - 1, day));
  return year >= 2020 && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

/** Whether the ID itself asks for fast mode, as `claude-opus-5.5-fast` does. */
export function isFastModeId(recorded: string): boolean {
  return (
    FAST_SETTING.test(recorded) ||
    FAST.test(unroutedName(withoutSettings(recorded.trim()).toLowerCase()))
  );
}

/** The recorded ID of the model on the most records. Spellings of one model
 * count together, and its most used spelling stands for it. */
export function mostUsedModel(recordsById: Iterable<readonly [string, number]>): string | null {
  const models = new Map<string, { records: number; spelling: string; spellingRecords: number }>();
  for (const [recorded, records] of recordsById) {
    const id = canonicalModelId(recorded);
    const model = models.get(id) ?? { records: 0, spelling: recorded, spellingRecords: 0 };
    model.records += records;
    if (
      records > model.spellingRecords ||
      (records === model.spellingRecords && compareCodePoints(recorded, model.spelling) < 0)
    ) {
      model.spelling = recorded;
      model.spellingRecords = records;
    }
    models.set(id, model);
  }
  const [best] = [...models.values()].sort(
    (left, right) =>
      Number(isRecordedModel(right.spelling)) - Number(isRecordedModel(left.spelling)) ||
      right.records - left.records ||
      compareCodePoints(left.spelling, right.spelling),
  );
  return best?.spelling ?? null;
}

/** The recorded ID of the model with the most output, then the most messages.
 * Spellings of one model count together, and a tie goes to the first seen. */
export function heaviestModel(
  weights: Iterable<readonly [model: string, weight: { output: number; messages?: number }]>,
): string | null {
  type Weight = { spelling: string; output: number; messages: number };
  const heavier = (left: Weight | undefined, right: Weight): boolean =>
    left == null ||
    right.output > left.output ||
    (right.output === left.output && right.messages > left.messages);
  const models = new Map<string, { total: Weight; top: Weight }>();
  for (const [spelling, { output, messages = 0 }] of weights) {
    const id = canonicalModelId(spelling);
    const own = { spelling, output, messages };
    const model = models.get(id);
    if (model == null) {
      models.set(id, { total: { ...own }, top: own });
      continue;
    }
    model.total.output += output;
    model.total.messages += messages;
    if (heavier(model.top, own)) {
      model.top = own;
    }
  }
  let best: { total: Weight; top: Weight } | undefined;
  for (const model of models.values()) {
    if (heavier(best?.total, model.total)) {
      best = model;
    }
  }
  return best?.top.spelling ?? null;
}

/** Claude Code writes "<synthetic>" on locally generated assistant records,
 * which no model served. */
export function isRecordedModel(model: string | null): model is string {
  return model != null && model !== "" && !/^<.*>$/.test(model);
}

const CLAUDE_TIER = "(opus|sonnet|haiku|fable|mythos)";
const CLAUDE_VERSION = "(\\d+)(?:[-.](\\d{1,2}))?";
const CLAUDE_RELEASE =
  "(?:[-@](?:\\d{8}|latest|default))?(?:-v\\d+(?::\\d+k?)*)?(?:-1m)?(?:-(?:low|medium|high|xhigh|max|thinking|think)){0,2}(?:-fast)?";
const CLAUDE_TIER_FIRST = new RegExp(`^claude-${CLAUDE_TIER}-?${CLAUDE_VERSION}${CLAUDE_RELEASE}$`);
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

const OPENAI_FAMILY = /^(?:gpt-|o\d(?:$|-)|codex-|(?:davinci|babbage)-002$)/;
const OPENAI_REASONING_LEVEL = /^((?:gpt-[5-9]|o\d).*)-(?:minimal|low|medium|high|xhigh|thinking)$/;
// OpenAI publishes no dated GPT-6 snapshots.
const OPENAI_SNAPSHOT = /^((?:gpt-[345]|o\d).*)-20\d{2}-\d{2}-\d{2}$/;
const OPENAI_SHORT_SNAPSHOT = /^(?:(gpt-4-32k)-(?:0314|0613)|(gpt-3\.5-turbo-instruct)-0914)$/;
// OpenAI bills these snapshots at their own rates.
const OPENAI_SEPARATE_SNAPSHOTS: ReadonlySet<string> = new Set([
  "gpt-4o-2024-05-13",
  "gpt-4-turbo-2024-04-09",
]);

// OpenRouter's name for a GPT-5.6 model with `reasoning.mode` set to `pro`.
// Earlier `-pro` IDs are models of their own.
const OPENAI_PRO_MODE = /^(gpt-5\.6-(?:sol|terra|luna))-pro$/;
const OPENAI_ALIASES: ReadonlyMap<string, string> = new Map([
  ["gpt-5.6", "gpt-5.6-sol"],
  ["gpt-5.3-chat", "gpt-5.3-chat-latest"],
  ["gpt-5.2-chat", "gpt-5.2-chat-latest"],
  ["gpt-5.1-chat", "gpt-5.1-chat-latest"],
  ["gpt-5-chat", "gpt-5-chat-latest"],
  ["gpt-5.3-instant", "gpt-5.3-chat-latest"],
  ["gpt-5.2-instant", "gpt-5.2-chat-latest"],
  ["gpt-5.1-instant", "gpt-5.1-chat-latest"],
]);

function openAiModelId(name: string): string | null {
  if (!OPENAI_FAMILY.test(name)) {
    return null;
  }
  const model = name
    .replace(FAST, "")
    .replace(OPENAI_REASONING_LEVEL, "$1")
    .replace(OPENAI_PRO_MODE, "$1");
  if (OPENAI_SEPARATE_SNAPSHOTS.has(model)) {
    return model;
  }
  const undated = model.replace(OPENAI_SNAPSHOT, "$1").replace(OPENAI_SHORT_SNAPSHOT, "$1$2");
  return OPENAI_ALIASES.get(undated) ?? undated;
}

const GEMINI_FAMILY = /^gemini-(?:\d|helium)/;
// `gemini-2.0-flash-thinking-exp` was a model of its own.
const GEMINI_THINKING = /^(gemini-(?:2\.5|[3-9]).*)(?<!-extended)-(?:thinking|nothink)$/;
const GEMINI_RELEASE =
  /-(?:latest|minimal|low|medium|high|xhigh|preview|exp|preview-customtools|(?:(?:preview|exp)-)?(?:\d{3}|\d{8}|\d{2}-\d{2}|(?:0[1-9]|1[0-2])-20\d{2}|\d{4}-\d{2}-\d{2}))$/;

function geminiModelId(name: string): string | null {
  if (!GEMINI_FAMILY.test(name)) {
    return null;
  }
  let model = name.replace(GEMINI_THINKING, "$1");
  while (GEMINI_RELEASE.test(model)) {
    model = model.replace(GEMINI_RELEASE, "");
  }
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
  const model = name.replace(/-free$/, "").replace(/-(?:\d{6}|\d{8})$/, "");
  return LAB_ALIASES.get(model) ?? model;
}

// `openrouter/auto` and similar two-part IDs name OpenRouter's own routers.
const OPENROUTER_ROUTER = /^openrouter\/[^/]+$/i;
const NESTED_OPENROUTER_ROUTER = /(?:^|\/)(openrouter\/[^/]+)$/i;

// Bedrock's cross-region inference profiles, such as `us.amazon.nova-pro-v1:0`.
const BEDROCK_PROFILE = /^(?:us|us-gov|eu|apac|ap|global|au|ca|in|jp|sa|me)\.(?=[a-z0-9]+\.)/i;
const BEDROCK_VERSION = /-v?\d+:\d+$/;

function withoutRoute(id: string): string {
  const scheme = PROVIDER_SCHEME.exec(id.toLowerCase())?.[0] ?? "";
  let rest = scheme === "openrouter:" ? id.replace(":", "/") : id.slice(scheme.length);
  while (!OPENROUTER_ROUTER.test(rest)) {
    const slash = rest.indexOf("/");
    if (slash < 0 || !ROUTE_SEGMENTS.has(rest.slice(0, slash).toLowerCase())) {
      return rest.replace(BEDROCK_PROFILE, "");
    }
    rest = rest.slice(slash + 1);
  }
  return rest.replace(BEDROCK_PROFILE, "");
}

/** The model's name as people write it, such as "GPT-5.6 Sol". An ID with a
 * part Decant has no spelling for is shown as recorded, without its route.
 * `canonicalModelId` reads every label back as the same model. */
export function modelLabel(recorded: string): string {
  const id = canonicalModelId(recorded);
  const label = claudeLabel(id) ?? gptLabel(id) ?? familyLabel(id);
  return label != null && canonicalModelId(label) === id ? label : asRecorded(recorded, id);
}

/** The name of a breakdown row's model. */
export function modelRowLabel(row: {
  key: string;
  recorded_models?: readonly { model: string }[];
}): string {
  return modelLabel(row.recorded_models?.[0]?.model ?? row.key);
}

function asRecorded(recorded: string, id: string): string {
  const unrouted = withoutSettings(recorded.trim());
  const name = unrouted.slice(unrouted.lastIndexOf("/") + 1);
  return name.toLowerCase() === id ? name : id;
}

const NAME_WORDS: ReadonlyMap<string, string> = new Map(
  (
    "Air AirX Argon Astra Build Carbon Code Codex Contributor Cyber Ember Flash FlashX Full " +
    "Glimmer Helium HighSpeed Hydrogen Image Instruct Legal Lite Luna Max Neon Preview Pro " +
    "Search Sol Spark Terra Turbo UltraSpeed Voice Wonder X"
  )
    .split(" ")
    .map((word) => [word.toLowerCase(), word]),
);
const NAME_NUMBER = /^(?:[akmv]?\d{1,3}(?:\.\d{1,2})?[bkt]?)$/;

function nameWord(part: string): string | null {
  return NAME_WORDS.get(part) ?? (NAME_NUMBER.test(part) ? part.toUpperCase() : null);
}

function nameWords(parts: readonly string[], word: typeof nameWord): string[] | null {
  const words = parts.map(word);
  return words.includes(null) ? null : (words as string[]);
}

const CLAUDE_ID = new RegExp(`^claude-${CLAUDE_TIER}(?:-(\\d+)(?:-(\\d{1,2}))?)?$`);

function claudeLabel(id: string): string | null {
  const [, tier, major, minor] = CLAUDE_ID.exec(id) ?? [];
  if (tier == null) {
    return null;
  }
  const version = [major, minor].filter((part) => part != null).join(".");
  return `Claude ${tier.charAt(0).toUpperCase()}${tier.slice(1)}${version && ` ${version}`}`;
}

const GPT_ID = /^gpt-(\d+(?:\.\d+)?o?)((?:-[a-z]+)*?)(-chat-latest)?$/;

function gptLabel(id: string): string | null {
  const [, version, variant = "", chat] = GPT_ID.exec(id) ?? [];
  if (version == null) {
    return null;
  }
  const words = nameWords(variant.split("-").slice(1), (part) =>
    part === "mini" || part === "nano" ? part : nameWord(part),
  );
  if (words == null) {
    return null;
  }
  const separator = words.includes("Codex") ? "-" : " ";
  return [`GPT-${version}`, ...words, ...(chat == null ? [] : ["Chat"])].join(separator);
}

const FAMILY_NAMES: readonly { id: RegExp; name: string; separator: string }[] = [
  { id: /^gemini-/, name: "Gemini ", separator: " " },
  { id: /^glm-/, name: "GLM-", separator: "-" },
  { id: /^muse-/, name: "Muse ", separator: " " },
  { id: /^deepseek-/, name: "DeepSeek ", separator: " " },
  { id: /^kimi-/, name: "Kimi ", separator: " " },
  { id: /^minimax-/, name: "MiniMax-", separator: "-" },
  { id: /^mimo-/, name: "MiMo-", separator: "-" },
  { id: /^qwen(?=\d)/, name: "Qwen", separator: " " },
  { id: /^step-/, name: "Step ", separator: " " },
  { id: /^hy(?=\d)/, name: "Hy", separator: " " },
  { id: /^beam-/, name: "Beam ", separator: " " },
  { id: /^grok-/, name: "Grok ", separator: " " },
];

function familyLabel(id: string): string | null {
  const family = FAMILY_NAMES.find((candidate) => candidate.id.test(id));
  if (family == null) {
    return null;
  }
  const words = nameWords(id.replace(family.id, "").split("-"), nameWord);
  return words == null
    ? null
    : `${family.name}${words.join(family.separator)}`.replace("Flash Lite", "Flash-Lite");
}
