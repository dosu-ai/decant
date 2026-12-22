import type { Json } from "./model.ts";

/** A model ID and the provider a source says served it, both as recorded. */
export type ModelProvider = [model: string, provider: string];

export function noteModelProvider(
  seen: ModelProvider[],
  model: string | null,
  provider: string | null,
): void {
  if (!model || !provider?.trim()) {
    return;
  }
  if (!seen.some(([m, p]) => m === model && p === provider)) {
    seen.push([model, provider]);
  }
}

/** The `raw_meta` entries a parser adds when its source names providers. */
export function modelProviderMeta(seen: readonly ModelProvider[]): { model_providers?: Json } {
  return seen.length === 0 ? {} : { model_providers: seen.map((pair) => [...pair]) };
}

export function sessionProvidersSql(alias: string): string {
  return `json_extract(${alias}.raw_meta, '$.model_provider', '$.model_providers')`;
}

/** Looks up the providers recorded for a model ID in one session. */
export function sessionModelProviders(session: {
  tool: string;
  model: string | null;
  providers_json: string | null;
}): (model: string) => string[] {
  const [sessionProvider, pairs] = JSON.parse(session.providers_json ?? "[]") as [
    string | null | undefined,
    ModelProvider[] | null | undefined,
  ];
  return (model) => {
    const recorded = (pairs ?? []).filter(([seen]) => seen === model).map(([, name]) => name);
    if (recorded.length > 0) {
      return recorded.sort();
    }
    // Codex sets one provider for a whole session.
    const covered = session.tool === "codex" || model === session.model;
    return covered && sessionProvider ? [sessionProvider] : [];
  };
}
