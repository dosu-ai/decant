import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ModelRoutes, modelRouteLines } from "../src/ui/model-routes.tsx";

const figures = (tokens: number, cost: number) => ({
  sessions: 1,
  input_tokens: tokens,
  output_tokens: 0,
  estimated_cost_usd: cost,
});

const text = (html: string) => html.replace(/<[^>]*>/g, "|").replace(/\|+/g, "|");

describe("model routes", () => {
  test("one line per route, largest first, with every ID under its route", () => {
    const lines = modelRouteLines([
      { model: "gpt-5.6-sol", providers: [], ...figures(100, 1) },
      { model: "gpt-5.6-sol", providers: ["openai"], ...figures(500, 5) },
      { model: "openai/gpt-5.6-sol", providers: ["openrouter"], ...figures(200, 2) },
      { model: "openrouter/openai/gpt-5.6-sol:nitro", providers: [], ...figures(200, 2) },
    ]);
    expect(lines).toEqual([
      { name: "OpenAI", ids: ["gpt-5.6-sol"], tokens: 500, cost: 5 },
      {
        name: "OpenRouter",
        ids: ["openai/gpt-5.6-sol", "openrouter/openai/gpt-5.6-sol:nitro"],
        tokens: 400,
        cost: 4,
      },
      { name: "Not recorded", ids: ["gpt-5.6-sol"], tokens: 100, cost: 1 },
    ]);
    expect(text(renderToStaticMarkup(<ModelRoutes lines={lines} />))).toBe(
      "|Route|Tokens|Cost|OpenAI|gpt-5.6-sol|50%|$5.00|" +
        "OpenRouter|openai/gpt-5.6-sol|openrouter/openai/gpt-5.6-sol:nitro|40%|$4.00|" +
        "Not recorded|gpt-5.6-sol|10%|$1.00|",
    );
  });

  test("a single route is one line with no figures", () => {
    const html = (model: string, providers: string[]) =>
      renderToStaticMarkup(
        <ModelRoutes lines={modelRouteLines([{ model, providers, ...figures(100, 1) }])} />,
      );
    expect(text(html("gpt-5.6-sol", ["openai"]))).toBe("|OpenAI|gpt-5.6-sol|");
    expect(text(html("gpt-5.6-sol", []))).toBe("|Route not recorded|gpt-5.6-sol|");
    expect(html("gpt-5.6-sol", [])).toContain('aria-label="Copy gpt-5.6-sol"');
    expect(html("gpt-5.6-sol", [])).not.toContain("<table");
  });

  test("shows no share or cost for a route with no usage", () => {
    const lines = modelRouteLines([
      { model: "a", providers: ["openai"], ...figures(10, 1) },
      { model: "a", providers: [], ...figures(0, 0) },
    ]);
    expect(text(renderToStaticMarkup(<ModelRoutes lines={lines} />))).toEndWith(
      "|Not recorded|a|-|-|",
    );
  });
});
