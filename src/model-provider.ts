import { isLongPrompt, isPriceTier, type PriceTier, priceTier, requestPriceTier } from "./cost.ts";
import { asString, isObject, type JsonObject } from "./json.ts";
import { MESSAGE_METADATA_SQL } from "./message-storage.ts";
import { emptyUsage, type Json, type TokenUsage } from "./model.ts";
import { canonicalModelId, isRecordedModel } from "./model-identity.ts";

/** Usage billed to one model through one provider, both as recorded. */
export interface RouteUsage {
  model: string;
  provider: string | null;
  /** Says only how long the prompt was when `model` is empty. The session's
   * model then decides the tier. */
  tier: PriceTier;
  usage: TokenUsage;
  reportedCostUsd: number;
}

export interface ModelRoute {
  model: string;
  provider: string | null;
}

export interface ProviderSession {
  tool: string;
  model: string | null;
  providers_json: string | null;
}

const ROUTE_META_KEY = "model_routes";
const ROUTE_TOOLS: ReadonlySet<string> = new Set(["hermes", "opencode", "pi", "vscode_copilot"]);
const SESSION_PROVIDER_TOOLS: ReadonlySet<string> = new Set(["codex", "opencode"]);
const MESSAGE_PROVIDER_TOOLS: ReadonlySet<string> = new Set(["pi", "vscode_copilot"]);
const USAGE_KEYS = Object.keys(emptyUsage()) as (keyof TokenUsage)[];

export function noteRouteUsage(
  routes: RouteUsage[],
  served: {
    model: string | null;
    provider: string | null;
    usage: TokenUsage | null;
    /** True when the request returned content, even with no usage recorded. */
    answered?: boolean;
    reportedCostUsd?: Json;
    tier?: PriceTier;
  },
): void {
  const model = served.model ?? "";
  const provider = served.provider?.trim() ? served.provider : null;
  const usage = served.usage ?? emptyUsage();
  const reportedCostUsd = positive(served.reportedCostUsd);
  if (served.answered !== true && tokens({ usage }) === 0 && reportedCostUsd === 0) {
    return;
  }
  const promptTier = isLongPrompt(usage) ? "long_prompt" : "standard";
  const tier = served.tier ?? (model === "" ? promptTier : requestPriceTier(model, usage, null));
  let route = routes.find(
    (known) => known.model === model && known.provider === provider && known.tier === tier,
  );
  if (route == null) {
    route = { model, provider, tier, usage: emptyUsage(), reportedCostUsd: 0 };
    routes.push(route);
  }
  for (const key of USAGE_KEYS) {
    route.usage[key] += usage[key];
  }
  route.reportedCostUsd += reportedCostUsd;
}

/** The `raw_meta` entry a parser adds when its routes say more than its usage
 * rows: a provider, or an ID that answered without recording usage. */
export function modelRoutesMeta(
  routes: readonly RouteUsage[],
  sessionModel: string | null,
): JsonObject {
  const known = new Set(["", sessionModel]);
  return routes.some(
    (route) => route.provider != null || (tokens(route) === 0 && !known.has(route.model)),
  )
    ? { [ROUTE_META_KEY]: routes.map((route) => ({ ...route, usage: { ...route.usage } })) }
    : {};
}

export function sessionProvidersSql(alias: string): string {
  return `CASE WHEN json_valid(${alias}.raw_meta)
               THEN json_extract(${alias}.raw_meta, '$.model_provider', '$.${ROUTE_META_KEY}') END`;
}

/** The one provider a source named for the whole session. */
export function sessionProvider(session: ProviderSession): string | null {
  return recordedRoutes(session).provider;
}

export interface SessionRoutes {
  /** Every ID the routes name. */
  models: string[];
  /** Where the requests to a model ran, busiest provider first. */
  routesOf: (model: string) => RouteUsage[];
}

export function sessionRoutes(session: ProviderSession): SessionRoutes {
  const { provider, routes } = recordedRoutes(session);
  const routesOf = (model: string): RouteUsage[] => {
    const own = routes.filter((route) => route.model === model);
    if (own.length === 0) {
      return [unusedRoute(model, coversModel(session, model) ? provider : null)];
    }
    const served = new Map<string | null, number>();
    for (const route of own) {
      served.set(route.provider, (served.get(route.provider) ?? 0) + tokens(route));
    }
    const total = ({ provider: name }: RouteUsage) => served.get(name) ?? 0;
    return own.sort((left, right) => total(right) - total(left));
  };
  return { models: [...new Set(routes.map((route) => route.model))], routesOf };
}

/** Every recorded ID and provider behind a session's model, busiest first.
 * `usedModels` are the IDs its usage rows name. */
export function sessionModelRoutes(
  session: ProviderSession,
  usedModels: readonly string[],
): ModelRoute[] {
  if (!session.model) {
    return [];
  }
  const { models, routesOf } = sessionRoutes(session);
  const recorded = new Set([
    session.model,
    ...models,
    ...usedModels.filter((model) => model !== ""),
  ]);
  const id = recorded.size > 1 ? canonicalModelId(session.model) : null;
  const found = new Map<string, ModelRoute & { tokens: number }>();
  for (const model of recorded) {
    if (model !== session.model && canonicalModelId(model) !== id) {
      continue;
    }
    for (const route of routesOf(model)) {
      const key = JSON.stringify([model, route.provider]);
      const entry = found.get(key) ?? { model, provider: route.provider, tokens: 0 };
      entry.tokens += tokens(route);
      found.set(key, entry);
    }
  }
  return [...found.values()]
    .sort((left, right) => right.tokens - left.tokens)
    .map(({ model, provider }) => ({ model, provider }));
}

/** Resolves a message's provider from its own record, or from the session when
 * every request to the model names the same one. */
export function messageProviders(
  session: ProviderSession,
): (model: string | null, recordedJson: string | null) => string | null {
  const { provider, routes } = recordedRoutes(session);
  return (model, recordedJson) => {
    if (model == null) {
      return null;
    }
    const own = messageProvider(session.tool, recordedJson);
    if (own?.trim() || MESSAGE_PROVIDER_TOOLS.has(session.tool)) {
      return own?.trim() ? own : null;
    }
    const known = new Set(
      routes.filter((route) => route.model === model).map((route) => route.provider),
    );
    if (known.size === 0) {
      return coversModel(session, model) ? provider : null;
    }
    return known.size === 1 ? ([...known][0] ?? null) : null;
  };
}

/** What a message's source record says about its provider, for `messageProviders`. */
export const MESSAGE_PROVIDERS_SQL = `CASE WHEN json_valid(${MESSAGE_METADATA_SQL}) THEN
  json_extract(${MESSAGE_METADATA_SQL}, '$.model.providerID', '$.providerID',
    '$.message.provider', '$.provider', '$.modelId') END`;

function messageProvider(tool: string, recordedJson: string | null): string | null {
  const [model, message, piMessage, piUsage, vscodeModel] = (
    JSON.parse(recordedJson ?? "[]") as Json[]
  ).map(asString);
  switch (tool) {
    case "opencode":
      return model ?? message ?? null;
    case "pi":
      return piMessage ?? piUsage ?? null;
    case "vscode_copilot":
      return vscodeModelVendor(vscodeModel ?? null);
    default:
      return null;
  }
}

/** VS Code writes a model as `vendor/id`. */
export function vscodeModelVendor(identifier: string | null): string | null {
  const trimmed = identifier?.trim();
  if (trimmed == null || !trimmed.includes("/")) {
    return null;
  }
  const vendor = trimmed.slice(0, trimmed.indexOf("/"));
  return vendor === "" ? null : vendor;
}

export function tokens({ usage }: { usage: TokenUsage }): number {
  return usage.input + usage.output + usage.cacheRead + usage.cacheCreation;
}

function recordedRoutes(session: ProviderSession): {
  provider: string | null;
  routes: RouteUsage[];
} {
  const [provider, recorded] = JSON.parse(session.providers_json ?? "[]") as Json[];
  const own = SESSION_PROVIDER_TOOLS.has(session.tool) ? asString(provider) : null;
  const named = own?.trim() ? own : null;
  const routes =
    ROUTE_TOOLS.has(session.tool) && Array.isArray(recorded)
      ? recorded.flatMap((route) => readRoute(route, session.model ?? ""))
      : [];
  const requestsNameNone = routes.every((route) => route.provider == null);
  return {
    provider: named,
    routes: requestsNameNone
      ? routes.map((route) =>
          coversModel(session, route.model) ? { ...route, provider: named } : route,
        )
      : routes,
  };
}

function readRoute(value: Json, sessionModel: string): RouteUsage[] {
  if (!isObject(value) || !isObject(value.usage)) {
    return [];
  }
  const model = asString(value.model);
  const recordedTier = asString(value.tier);
  const tier = recordedTier != null && isPriceTier(recordedTier) ? recordedTier : "standard";
  const recorded = isRecordedModel(model);
  const usage = emptyUsage();
  for (const key of USAGE_KEYS) {
    usage[key] = positive(value.usage[key]);
  }
  return [
    {
      model: recorded ? model : sessionModel,
      provider: asString(value.provider),
      tier: recorded ? tier : priceTier(sessionModel, tier === "long_prompt", null),
      usage,
      reportedCostUsd: positive(value.reportedCostUsd),
    },
  ];
}

/** Codex sets one provider for a whole session. */
function coversModel(session: ProviderSession, model: string): boolean {
  return session.tool === "codex" || model === (session.model ?? "");
}

function unusedRoute(model: string, provider: string | null): RouteUsage {
  return { model, provider, tier: "standard", usage: emptyUsage(), reportedCostUsd: 0 };
}

function positive(value: Json | undefined): number {
  return typeof value === "number" && value > 0 ? value : 0;
}
