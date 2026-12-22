import { describe, expect, test } from "bun:test";
import {
  defaultPricing,
  estimateCost,
  estimateCostParts,
  isPriceable,
  type Price,
  requestPriceTier,
} from "../src/cost.ts";
import { emptyUsage, type TokenUsage } from "../src/model.ts";

function usage1m(): TokenUsage {
  return {
    input: 1_000_000,
    output: 1_000_000,
    cacheRead: 0,
    cacheCreation: 0,
    cacheCreation1h: 0,
    reasoning: 0,
  };
}

describe("defaultPricing", () => {
  test("shares one table across callers", () => {
    expect(defaultPricing()).toBe(defaultPricing());
  });
});

describe("estimateCost", () => {
  test("opus input+output costs add up", () => {
    const cost = estimateCost("claude-opus-4-7", usage1m(), defaultPricing());
    expect(cost).toBeCloseTo(30.0, 6);
  });

  test("cache writes bill 1.25x input at 5m TTL and 2x at 1h TTL", () => {
    const pricing = defaultPricing();
    const base = { input: 0, output: 0, cacheRead: 0, reasoning: 0 };
    expect(
      estimateCost(
        "claude-opus-5",
        { ...base, cacheCreation: 1_000_000, cacheCreation1h: 0 },
        pricing,
      ),
    ).toBeCloseTo(6.25, 6);
    expect(
      estimateCost(
        "claude-opus-5",
        { ...base, cacheCreation: 1_000_000, cacheCreation1h: 1_000_000 },
        pricing,
      ),
    ).toBeCloseTo(10.0, 6);
  });

  test("invalid one-hour cache splits are clamped to the reported total", () => {
    const base = { input: 0, output: 0, cacheRead: 0, reasoning: 0 };
    expect(
      estimateCost(
        "claude-opus-5",
        { ...base, cacheCreation: 1_000_000, cacheCreation1h: 2_000_000 },
        defaultPricing(),
      ),
    ).toBeCloseTo(10.0, 6);
    expect(
      estimateCost(
        "claude-opus-5",
        { ...base, cacheCreation: 1_000_000, cacheCreation1h: -1 },
        defaultPricing(),
      ),
    ).toBeCloseTo(6.25, 6);
  });

  test("reasoning tokens do not change cost", () => {
    const pricing = defaultPricing();
    const without = usage1m();
    const withReasoning = { ...usage1m(), reasoning: 750_000 };
    expect(estimateCost("claude-opus-4-8", withReasoning, pricing)).toBe(
      estimateCost("claude-opus-4-8", without, pricing),
    );
  });

  test("cache tokens are priced", () => {
    const usage: TokenUsage = { ...emptyUsage(), cacheRead: 1_000_000, cacheCreation: 1_000_000 };
    expect(estimateCost("claude-opus-4-8", usage, defaultPricing())).toBeCloseTo(6.75, 6);
  });

  test("claude variants normalize to their tier", () => {
    const pricing = defaultPricing();
    const u = usage1m();
    const opus = estimateCost("claude-opus-4-8", u, pricing);
    expect(opus).toBeCloseTo(30.0, 6);
    for (const m of [
      "claude-opus-4-6",
      "claude-opus-4-8[1m]",
      "opus",
      "us.anthropic.claude-opus-4-6-v1",
    ]) {
      expect(estimateCost(m, u, pricing)).toBeCloseTo(opus, 6);
    }
    const haiku = estimateCost("claude-haiku-4-5", u, pricing);
    expect(estimateCost("us.anthropic.claude-haiku-4-5-20251001-v1:0", u, pricing)).toBeCloseTo(
      haiku,
      6,
    );
    const sonnet = estimateCost("claude-sonnet-4-6", u, pricing);
    expect(estimateCost("us.anthropic.claude-sonnet-4-5-20250929-v1:0", u, pricing)).toBeCloseTo(
      sonnet,
      6,
    );
  });

  test("current claude version-specific prices are represented", () => {
    const pricing = defaultPricing();
    const u = usage1m();
    expect(estimateCost("claude-opus-5-6", u, pricing)).toBeCloseTo(24.0, 6);
    expect(estimateCost("claude-opus-5-5", u, pricing)).toBeCloseTo(24.0, 6);
    expect(estimateCost("claude-opus-5", u, pricing)).toBeCloseTo(30.0, 6);
    expect(estimateCost("claude-opus-4-1", u, pricing)).toBeCloseTo(90.0, 6);
    expect(estimateCost("claude-opus-4", u, pricing)).toBeCloseTo(90.0, 6);
    expect(estimateCost("claude-sonnet-5", u, pricing)).toBeCloseTo(12.0, 6);
    expect(estimateCost("claude-sonnet-4-6", u, pricing)).toBeCloseTo(18.0, 6);
    expect(estimateCost("claude-haiku-3-5", u, pricing)).toBeCloseTo(4.8, 6);
    expect(estimateCost("claude-haiku-4-5", u, pricing)).toBeCloseTo(6.0, 6);
  });

  test("gpt family is priced", () => {
    const pricing = defaultPricing();
    const u = usage1m();
    expect(estimateCost("gpt-5.6-sol", u, pricing)).toBeCloseTo(35.0, 6);
    expect(estimateCost("gpt-5.6", u, pricing)).toBeCloseTo(35.0, 6);
    expect(estimateCost("openai/gpt-5.6", u, pricing)).toBeCloseTo(35.0, 6);
    expect(estimateCost("gpt-daybreak-blue-latest", u, pricing)).toBeCloseTo(35.0, 6);
    expect(estimateCost("gpt-5.6-terra", u, pricing)).toBeCloseTo(14.0, 6);
    expect(estimateCost("gpt-5.6-luna", u, pricing)).toBeCloseTo(1.4, 6);
    expect(estimateCost("gpt-5.6-cyber", u, pricing)).toBeCloseTo(87.5, 6);
    expect(estimateCost("gpt-daybreak-red-latest", u, pricing)).toBeCloseTo(87.5, 6);
    expect(estimateCost("gpt-5", u, pricing)).toBeCloseTo(11.25, 6);
    expect(estimateCost("gpt-5.1", u, pricing)).toBeCloseTo(11.25, 6);
    expect(estimateCost("gpt-5-mini", u, pricing)).toBeCloseTo(2.25, 6);
    expect(estimateCost("gpt-5-nano", u, pricing)).toBeCloseTo(0.45, 6);
    expect(estimateCost("gpt-5-pro", u, pricing)).toBeCloseTo(135.0, 6);
    expect(estimateCost("gpt-5.4", u, pricing)).toBeCloseTo(17.5, 6);
    expect(estimateCost("gpt-5.4-mini", u, pricing)).toBeCloseTo(5.25, 6);
    expect(estimateCost("gpt-5.4-nano", u, pricing)).toBeCloseTo(1.45, 6);
    expect(estimateCost("gpt-5.4-pro", u, pricing)).toBeCloseTo(210.0, 6);
    expect(estimateCost("gpt-5.5", u, pricing)).toBeCloseTo(35.0, 6);
    expect(estimateCost("gpt-5.5-pro", u, pricing)).toBeCloseTo(210.0, 6);
  });

  test("Cyber trusted-access models use their own rates, not the base model's", () => {
    const pricing = defaultPricing();
    const usage = { ...usage1m(), cacheRead: 1_000_000, cacheCreation: 1_000_000 };
    expect(estimateCostParts("gpt-6.2-cyber", usage, pricing)).toEqual({
      input: 40,
      output: 200,
      cacheRead: 2,
      cacheCreation: 50,
    });
    expect(isPriceable("gpt-6.2-cyber-preview")).toBe(false);
    expect(estimateCostParts("gpt-6-cyber", usage, pricing)).toEqual({
      input: 20,
      output: 100,
      cacheRead: 2,
      cacheCreation: 25,
    });
    expect(estimateCostParts("gpt-5.5-cyber-preview", usage, pricing)).toEqual({
      input: 12.5,
      output: 75,
      cacheRead: 1.25,
      cacheCreation: 12.5,
    });
    expect(estimateCost("openai/gpt-6-cyber", usage1m(), pricing)).toBeCloseTo(120, 6);
  });

  test("Astra prices input, output, cache reads, and cache writes separately", () => {
    const pricing = defaultPricing();
    const usage = {
      ...usage1m(),
      cacheRead: 2_000_000,
      cacheCreation: 3_000_000,
      cacheCreation1h: 1_000_000,
    };
    for (const model of ["gpt-6-astra", "openai/gpt-6-astra", "OpenAI:GPT-6-ASTRA"]) {
      expect(isPriceable(model)).toBe(true);
      expect(estimateCostParts(model, usage, pricing)).toEqual({
        input: 10,
        output: 50,
        cacheRead: 2,
        cacheCreation: 37.5,
      });
      expect(estimateCost(model, usage, pricing)).toBeCloseTo(99.5, 6);
    }
    expect(isPriceable("gpt-6")).toBe(false);
    expect(isPriceable("gpt-6-unpublished")).toBe(false);
    for (const model of ["gpt-6-astra-pro", "gpt-6-astral", "openai/gpt-6-astra-preview"]) {
      expect(isPriceable(model)).toBe(false);
      expect(estimateCost(model, usage, pricing)).toBe(0);
    }
  });

  test("GPT-6.3 Astra, GPT-6.2 Astra and Sol use their published rates and exact model IDs", () => {
    const pricing = defaultPricing();
    const usage = {
      ...usage1m(),
      cacheRead: 2_000_000,
      cacheCreation: 3_000_000,
      cacheCreation1h: 1_000_000,
    };
    for (const [model, expected] of [
      ["gpt-6.3-astra", { input: 8, output: 40, cacheRead: 0.8, cacheCreation: 30 }],
      ["gpt-6.2-astra", { input: 8, output: 40, cacheRead: 0.8, cacheCreation: 30 }],
      ["gpt-6.2-sol", { input: 2, output: 10, cacheRead: 0.2, cacheCreation: 7.5 }],
    ] as const) {
      for (const alias of [model, `openai/${model}`, `OpenAI:${model.toUpperCase()}`]) {
        expect(isPriceable(alias)).toBe(true);
        expect(estimateCostParts(alias, usage, pricing)).toEqual(expected);
        expect(estimateCost(alias, usage, pricing)).toBeCloseTo(
          expected.input + expected.output + expected.cacheRead + expected.cacheCreation,
          6,
        );
      }
      for (const suffix of ["-2026-11-17", "-20261117", "-preview", "-pro", "-ultrafast", "ar"]) {
        expect(isPriceable(`${model}${suffix}`)).toBe(false);
        expect(estimateCost(`openai/${model}${suffix}`, usage, pricing)).toBe(0);
      }
    }
    for (const model of ["gpt-6.3", "gpt-6.3-sol", "gpt-6.2", "gpt-6.2-terra", "gpt-6.2-luna"]) {
      expect(isPriceable(model)).toBe(false);
      expect(estimateCost(model, usage, pricing)).toBe(0);
    }
  });

  test("Opus 5.6 and 5.5 use their reduced cache-read rate and both cache-write TTLs", () => {
    const pricing = defaultPricing();
    const usage = {
      ...usage1m(),
      cacheRead: 2_000_000,
      cacheCreation: 3_000_000,
      cacheCreation1h: 1_000_000,
    };
    for (const model of [
      "claude-opus-5-6",
      "claude-opus-5.6",
      "claude-opus-5-6[1m]",
      "claude-opus-5-6@20261221",
      "claude-opus-5-6-20261221",
      "global.anthropic.claude-opus-5-6",
      "claude-opus-5-5",
      "claude-opus-5.5",
      "claude-opus-5-5[1m]",
      "claude-opus-5-5@20260922",
      "anthropic.claude-opus-5-5-v1:0",
    ]) {
      expect(isPriceable(model)).toBe(true);
      expect(estimateCostParts(model, usage, pricing)).toEqual({
        input: 4,
        output: 20,
        cacheRead: 0.4,
        cacheCreation: 18,
      });
      expect(estimateCost(model, usage, pricing)).toBeCloseTo(42.4, 6);
    }
    expect(estimateCost("claude-opus-5", usage, pricing)).toBeCloseTo(53.5, 6);
  });

  test("Sonnet 5.6 and 5.5 use their published input, reduced cache-read, and output rates", () => {
    const pricing = defaultPricing();
    const usage = {
      ...usage1m(),
      cacheRead: 2_000_000,
      cacheCreation: 3_000_000,
      cacheCreation1h: 1_000_000,
    };
    expect(pricing.get("claude-sonnet-5-5")).toEqual({
      inputPerMtok: 2,
      outputPerMtok: 10,
      cacheReadPerMtok: 0.1,
      cacheWritePerMtok: 2.5,
      cacheWrite1hPerMtok: 4,
    });
    for (const model of [
      "claude-sonnet-5-6",
      "claude-sonnet-5.6",
      "claude-sonnet-5-6[1m]",
      "claude-sonnet-5-6@20261221",
      "claude-sonnet-5-6-20261221",
      "global.anthropic.claude-sonnet-5-6",
      "claude-sonnet-5-5",
      "claude-sonnet-5.5",
      "claude-sonnet-5-5[1m]",
      "claude-sonnet-5-5@20260928",
      "anthropic.claude-sonnet-5-5-v1:0",
    ]) {
      expect(isPriceable(model)).toBe(true);
      expect(estimateCostParts(model, usage, pricing)).toEqual({
        input: 2,
        output: 10,
        cacheRead: 0.2,
        cacheCreation: 9,
      });
    }
    expect(estimateCostParts("claude-sonnet-5", usage, pricing).cacheRead).toBeCloseTo(0.4, 9);
  });

  test("Haiku 5.5 uses its published short-prompt rates", () => {
    const pricing = defaultPricing();
    const usage = {
      ...usage1m(),
      cacheRead: 2_000_000,
      cacheCreation: 3_000_000,
      cacheCreation1h: 1_000_000,
    };
    const price = pricing.get("claude-haiku-5-5");
    expect(price?.inputPerMtok).toBeCloseTo(0.1, 9);
    expect(price?.outputPerMtok).toBeCloseTo(0.5, 9);
    expect(price?.cacheReadPerMtok).toBeCloseTo(0.01, 9);
    expect(price?.cacheWritePerMtok).toBeCloseTo(0.125, 9);
    expect(price?.cacheWrite1hPerMtok).toBeCloseTo(0.2, 9);
    for (const model of [
      "claude-haiku-5-5",
      "claude-haiku-5.5",
      "claude-haiku-5-5[1m]",
      "claude-haiku-5-5@20261007",
      "claude-haiku-5-5-20261007",
      "anthropic.claude-haiku-5-5-v1:0",
      "us.anthropic.claude-haiku-5-5-v1:0",
    ]) {
      expect(isPriceable(model)).toBe(true);
      const parts = estimateCostParts(model, usage, pricing);
      expect(parts.input).toBeCloseTo(0.1, 9);
      expect(parts.output).toBeCloseTo(0.5, 9);
      expect(parts.cacheRead).toBeCloseTo(0.02, 9);
      expect(parts.cacheCreation).toBeCloseTo(0.45, 9);
    }
    expect(estimateCost("claude-haiku-4-5", usage1m(), pricing)).toBeCloseTo(6.0, 6);
    expect(isPriceable("claude-haiku-5-50")).toBe(false);
  });

  test("tiers multiply every token category", () => {
    const pricing = defaultPricing();
    const usage = {
      ...usage1m(),
      cacheRead: 2_000_000,
      cacheCreation: 3_000_000,
      cacheCreation1h: 1_000_000,
    };
    expect(estimateCostParts("claude-opus-5-5", usage, pricing, "fast")).toEqual({
      input: 8,
      output: 40,
      cacheRead: 0.8,
      cacheCreation: 36,
    });
    expect(estimateCost("claude-opus-5", usage1m(), pricing, "fast")).toBeCloseTo(60, 6);
    expect(estimateCostParts("claude-fable-5-2", usage, pricing, "fast")).toEqual({
      input: 16,
      output: 80,
      cacheRead: 0.8,
      cacheCreation: 72,
    });
    const long = estimateCostParts("claude-haiku-5-5", usage, pricing, "long_prompt");
    expect(long.input).toBeCloseTo(0.5, 9);
    expect(long.output).toBeCloseTo(2.5, 9);
    expect(long.cacheRead).toBeCloseTo(0.1, 9);
    expect(long.cacheCreation).toBeCloseTo(2.25, 9);
    expect(estimateCost(null, usage, pricing, "fast")).toBe(0);
  });

  test("requestPriceTier recognizes fast mode and Haiku 5.5 long prompts", () => {
    const small = { ...usage1m(), input: 40_000, cacheRead: 40_000, cacheCreation: 20_000 };
    const large = { ...small, cacheCreation: 20_001 };
    for (const model of [
      "claude-opus-5-6",
      "claude-opus-5.6",
      "claude-opus-5-6[1m]",
      "claude-opus-5-5",
      "claude-opus-5-5[1m]",
      "claude-opus-5",
      "claude-opus-5-20260601",
      "claude-opus-4-8",
      "claude-opus-4.8",
      "claude-fable-5-2",
      "claude-fable-5.2[1m]",
      "claude-mythos-5-2",
    ]) {
      expect(requestPriceTier(model, small, "fast")).toBe("fast");
      expect(requestPriceTier(model, small, "standard")).toBe("standard");
      expect(requestPriceTier(model, small, null)).toBe("standard");
    }
    // Opus 4.6 accepts the flag at standard rates; 4.7 and other tiers have no fast mode.
    for (const model of [
      "claude-opus-4-6",
      "claude-opus-4-7",
      "claude-fable-5-1",
      "claude-fable-5-20",
      "claude-sonnet-5-5",
      "claude-sonnet-5-6",
      "gpt-6-sol",
    ]) {
      expect(requestPriceTier(model, small, "fast")).toBe("standard");
    }
    // The threshold counts uncached input plus cache reads and writes.
    for (const model of ["anthropic/claude-opus-5.5-fast", "azure/claude-opus-5-5-fast"]) {
      expect(requestPriceTier(model, small, null)).toBe("fast");
    }
    expect(requestPriceTier("claude-opus-4-6-fast", small, null)).toBe("standard");
    expect(requestPriceTier("system.ai.claude-opus-5-6", small, "fast")).toBe("fast");
    expect(requestPriceTier("claude-haiku-5-5@eu", large, null)).toBe("long_prompt");
    expect(requestPriceTier("claude-haiku-5-5", small, null)).toBe("standard");
    expect(requestPriceTier("claude-haiku-5-5", large, null)).toBe("long_prompt");
    expect(requestPriceTier("claude-haiku-5-5-20261007", large, "standard")).toBe("long_prompt");
    expect(requestPriceTier("claude-haiku-4-5", large, null)).toBe("standard");
    expect(requestPriceTier("claude-sonnet-5-5", large, null)).toBe("standard");
    expect(requestPriceTier(null, large, "fast")).toBe("standard");
  });

  test("Claude 3 IDs price Haiku 3.5 and leave retired models unpriced", () => {
    const pricing = defaultPricing();
    const u = usage1m();
    for (const model of ["claude-3-5-haiku-20241022", "anthropic.claude-3-5-haiku-20241022-v1:0"]) {
      expect(estimateCost(model, u, pricing)).toBeCloseTo(4.8, 6);
    }
    for (const model of [
      "claude-3-opus-20240229",
      "claude-3-haiku-20240307",
      "anthropic.claude-3-haiku-20240307-v1:0",
      "claude-3-sonnet-20240229",
      "claude-3-5-sonnet-20241022",
      "claude-3-7-sonnet-20250219",
      "claude-3.7-sonnet",
      "us.anthropic.claude-3-7-sonnet-20250219-v1:0",
    ]) {
      expect(isPriceable(model)).toBe(false);
      expect(estimateCost(model, u, pricing)).toBe(0);
    }
  });

  test("GPT-6 Sol, GPT-6.1 Sol and Terra, and Luna use their published input, cache, and output rates", () => {
    const pricing = defaultPricing();
    const usage = {
      ...usage1m(),
      cacheRead: 2_000_000,
      cacheCreation: 3_000_000,
      cacheCreation1h: 1_000_000,
    };
    for (const [model, expected] of [
      ["gpt-6-sol", { input: 2, output: 10, cacheRead: 0.4, cacheCreation: 7.5 }],
      ["gpt-6.1-sol", { input: 2, output: 10, cacheRead: 0.2, cacheCreation: 7.5 }],
      ["gpt-6.1-terra", { input: 1, output: 5, cacheRead: 0.1, cacheCreation: 3.75 }],
      ["gpt-6-luna", { input: 0.1, output: 0.5, cacheRead: 0.02, cacheCreation: 0.375 }],
    ] as const) {
      for (const alias of [model, `openai/${model}`, `OpenAI:${model.toUpperCase()}`]) {
        expect(isPriceable(alias)).toBe(true);
        expect(estimateCostParts(alias, usage, pricing)).toEqual(expected);
      }
    }
    for (const model of [
      "gpt-6",
      "gpt-6.1",
      "gpt-6-sol-preview",
      "gpt-6.1-sol-ultrafast",
      "gpt-6-solar",
      "gpt-6-luna-pro",
      "gpt-6.1-terra-pro",
      "gpt-6-terra",
    ]) {
      expect(isPriceable(model)).toBe(false);
      expect(estimateCost(model, usage, pricing)).toBe(0);
    }
  });

  test("gpt-5.6 uses the published input, cache, and output rates", () => {
    const pricing = defaultPricing();
    expect(pricing.get("gpt-5.6-sol")).toEqual({
      inputPerMtok: 5,
      outputPerMtok: 30,
      cacheReadPerMtok: 0.5,
      cacheWritePerMtok: 6.25,
      cacheWrite1hPerMtok: 6.25,
    });
    expect(pricing.get("gpt-5.6-terra")).toEqual({
      inputPerMtok: 2,
      outputPerMtok: 12,
      cacheReadPerMtok: 0.2,
      cacheWritePerMtok: 2.5,
      cacheWrite1hPerMtok: 2.5,
    });
    expect(pricing.get("gpt-5.6-luna")).toEqual({
      inputPerMtok: 0.2,
      outputPerMtok: 1.2,
      cacheReadPerMtok: 0.02,
      cacheWritePerMtok: 0.25,
      cacheWrite1hPerMtok: 0.25,
    });
    expect(pricing.get("gpt-5.6-cyber")).toEqual({
      inputPerMtok: 12.5,
      outputPerMtok: 75,
      cacheReadPerMtok: 1.25,
      cacheWritePerMtok: 15.625,
      cacheWrite1hPerMtok: 15.625,
    });
  });

  test("published openai legacy and reasoning models are priced", () => {
    const pricing = defaultPricing();
    const u = usage1m();
    expect(estimateCost("gpt-4.1", u, pricing)).toBeCloseTo(10.0, 6);
    expect(estimateCost("gpt-4.1-mini", u, pricing)).toBeCloseTo(2.0, 6);
    expect(estimateCost("gpt-4.1-nano", u, pricing)).toBeCloseTo(0.5, 6);
    expect(estimateCost("gpt-4o", u, pricing)).toBeCloseTo(12.5, 6);
    expect(estimateCost("gpt-4o-2024-05-13", u, pricing)).toBeCloseTo(20.0, 6);
    expect(estimateCost("gpt-4o-mini", u, pricing)).toBeCloseTo(0.75, 6);
    expect(estimateCost("o1", u, pricing)).toBeCloseTo(75.0, 6);
    expect(estimateCost("o1-pro", u, pricing)).toBeCloseTo(750.0, 6);
    expect(estimateCost("o3", u, pricing)).toBeCloseTo(10.0, 6);
    expect(estimateCost("o3-pro", u, pricing)).toBeCloseTo(100.0, 6);
    expect(estimateCost("o4-mini", u, pricing)).toBeCloseTo(5.5, 6);
    expect(estimateCost("o3-mini", u, pricing)).toBeCloseTo(5.5, 6);
    expect(estimateCost("o1-mini", u, pricing)).toBeCloseTo(5.5, 6);
    expect(estimateCost("gpt-4-turbo-2024-04-09", u, pricing)).toBeCloseTo(40.0, 6);
    expect(estimateCost("gpt-4-0125-preview", u, pricing)).toBeCloseTo(40.0, 6);
    expect(estimateCost("gpt-4-1106-preview", u, pricing)).toBeCloseTo(40.0, 6);
    expect(estimateCost("gpt-4-0613", u, pricing)).toBeCloseTo(90.0, 6);
    expect(estimateCost("gpt-4-32k", u, pricing)).toBeCloseTo(180.0, 6);
    expect(estimateCost("gpt-3.5-turbo", u, pricing)).toBeCloseTo(2.0, 6);
    expect(estimateCost("gpt-3.5-turbo-1106", u, pricing)).toBeCloseTo(3.0, 6);
    expect(estimateCost("gpt-3.5-turbo-16k-0613", u, pricing)).toBeCloseTo(7.0, 6);
    expect(estimateCost("gpt-3.5-turbo-0301", u, pricing)).toBeCloseTo(3.5, 6);
    expect(estimateCost("davinci-002", u, pricing)).toBeCloseTo(4.0, 6);
    expect(estimateCost("babbage-002", u, pricing)).toBeCloseTo(0.8, 6);
  });

  test("codex models are priced", () => {
    const pricing = defaultPricing();
    const u = usage1m();
    const cached = { ...emptyUsage(), cacheRead: 1_000_000 };
    expect(estimateCost("gpt-5.3-codex", u, pricing)).toBeCloseTo(15.75, 6);
    expect(estimateCost("gpt-5.3-codex", cached, pricing)).toBeCloseTo(0.175, 6);
    expect(estimateCost("gpt-5.2-codex", u, pricing)).toBeCloseTo(15.75, 6);
    expect(estimateCost("gpt-5.2", u, pricing)).toBeCloseTo(15.75, 6);
    expect(estimateCost("gpt-5.1-codex", u, pricing)).toBeCloseTo(11.25, 6);
    expect(estimateCost("gpt-5.1-codex-max", u, pricing)).toBeCloseTo(11.25, 6);
    expect(estimateCost("gpt-5.1-codex-mini", u, pricing)).toBeCloseTo(2.25, 6);
    expect(estimateCost("gpt-5.1-codex-mini", cached, pricing)).toBeCloseTo(0.025, 6);
    expect(estimateCost("gpt-5-codex", u, pricing)).toBeCloseTo(11.25, 6);
    expect(estimateCost("codex-mini-latest", u, pricing)).toBeCloseTo(7.5, 6);
    expect(estimateCost("codex-mini-latest", cached, pricing)).toBeCloseTo(0.375, 6);
  });

  test("unpublished Codex aliases are not assigned guessed API prices", () => {
    const pricing = defaultPricing();
    const u = usage1m();
    for (const model of [
      "codex-auto-review",
      "gpt-5.3-codex-spark",
      "gpt-5-codex-mini",
      "gpt-5.4-cyber",
    ]) {
      expect(estimateCost(model, u, pricing)).toBe(0);
      expect(isPriceable(model)).toBe(false);
    }
  });

  test("openai models without a cached-input discount do not make cache reads free", () => {
    const usage: TokenUsage = { ...emptyUsage(), cacheRead: 1_000_000, cacheCreation: 1_000_000 };
    expect(estimateCost("gpt-5-pro", usage, defaultPricing())).toBeCloseTo(30.0, 6);
  });

  test("fable canonical model forms", () => {
    const pricing = defaultPricing();
    const u = usage1m();
    const fable = estimateCost("claude-fable-5", u, pricing);
    for (const m of ["claude-fable-5[1m]", "fable"]) {
      expect(estimateCost(m, u, pricing)).toBeCloseTo(fable, 6);
    }
    expect(estimateCost("claude-mythos-5", u, pricing)).toBeCloseTo(fable, 6);
  });

  test("fable 5.1 and mythos 5.1 use their reduced cache-read rate", () => {
    const pricing = defaultPricing();
    expect(pricing.get("claude-fable-5-1")).toEqual({
      inputPerMtok: 10,
      outputPerMtok: 50,
      cacheReadPerMtok: 0.25,
      cacheWritePerMtok: 12.5,
      cacheWrite1hPerMtok: 20,
    });
    const cacheRead = { ...emptyUsage(), cacheRead: 1_000_000 };
    for (const model of [
      "claude-fable-5-1",
      "claude-fable-5.1",
      "anthropic.claude-fable-5-1-v1:0",
      "claude-mythos-5-1",
      "claude-mythos-5.1",
    ]) {
      expect(estimateCost(model, cacheRead, pricing)).toBeCloseTo(0.25, 6);
    }
    expect(estimateCost("claude-fable-5", cacheRead, pricing)).toBeCloseTo(1.0, 6);
    expect(estimateCost("claude-mythos-5", cacheRead, pricing)).toBeCloseTo(1.0, 6);
    expect(isPriceable("claude-fable-5-10")).toBe(false);
  });

  test("fable 5.2 and mythos 5.2 use their published rates", () => {
    const pricing = defaultPricing();
    expect(pricing.get("claude-fable-5-2")).toEqual({
      inputPerMtok: 8,
      outputPerMtok: 40,
      cacheReadPerMtok: 0.2,
      cacheWritePerMtok: 10,
      cacheWrite1hPerMtok: 16,
    });
    for (const model of [
      "claude-fable-5-2",
      "claude-fable-5.2",
      "claude-fable-5-2[1m]",
      "anthropic.claude-fable-5-2-v1:0",
      "claude-mythos-5-2",
      "claude-mythos-5.2",
    ]) {
      expect(estimateCost(model, usage1m(), pricing)).toBeCloseTo(48.0, 6);
    }
    expect(isPriceable("claude-fable-5-20")).toBe(false);
  });

  test("fable input+output costs add up", () => {
    expect(estimateCost("claude-fable-5", usage1m(), defaultPricing())).toBeCloseTo(60.0, 6);
  });

  test("unknown models are zero", () => {
    const pricing = defaultPricing();
    const usage: TokenUsage = { ...emptyUsage(), input: 5_000, output: 5_000 };
    expect(estimateCost("<synthetic>", usage, pricing)).toBe(0.0);
    expect(estimateCost("exa-research-pro", usage, pricing)).toBe(0.0);
    expect(estimateCost("some-future-llm", usage, pricing)).toBe(0.0);
    expect(estimateCost(null, usage, pricing)).toBe(0.0);
  });

  test("unrecognized claude tier is unpriceable", () => {
    expect(estimateCost("claude-quill-9", usage1m(), defaultPricing())).toBe(0.0);
    expect(isPriceable("claude-quill-9")).toBe(false);
  });

  test("known canonical key missing from pricing table is zero", () => {
    const pricing = new Map<string, Price>([
      [
        "claude-opus",
        {
          inputPerMtok: 5.0,
          outputPerMtok: 25.0,
          cacheReadPerMtok: 0.5,
          cacheWritePerMtok: 6.25,
          cacheWrite1hPerMtok: 10.0,
        },
      ],
    ]);
    expect(estimateCost("claude-haiku-4-5", usage1m(), pricing)).toBe(0.0);
  });
});

describe("isPriceable", () => {
  test("distinguishes known from unknown", () => {
    expect(isPriceable("claude-haiku-4-5")).toBe(true);
    expect(isPriceable("gpt-5.4-mini")).toBe(true);
    expect(isPriceable("gpt-4o-mini")).toBe(true);
    expect(isPriceable("o3-pro")).toBe(true);
    expect(isPriceable("opus")).toBe(true);
    expect(isPriceable("<synthetic>")).toBe(false);
    expect(isPriceable("exa-research-pro")).toBe(false);
  });

  test("prices Gemini flash-lite variants at their own published rates", () => {
    const pricing = defaultPricing();
    const u = { ...emptyUsage(), input: 1_000_000, output: 1_000_000 };
    expect(estimateCost("gemini-3.5-flash-lite", u, pricing)).toBeCloseTo(2.8, 6);
    expect(estimateCost("gemini-3.1-flash-lite", u, pricing)).toBeCloseTo(1.75, 6);
    expect(estimateCost("gemini-2.5-flash-lite", u, pricing)).toBeCloseTo(0.5, 6);
    expect(estimateCost("gemini-3.1-flash-lite-preview", u, pricing)).toBeCloseTo(1.75, 6);
  });

  test("leaves Gemini versions without a published rate unpriced", () => {
    const pricing = defaultPricing();
    const u = { ...emptyUsage(), input: 1_000_000, output: 1_000_000 };
    for (const model of [
      "gemini-2.0-flash",
      "gemini-2.0-flash-lite",
      "gemini-3.2-flash",
      "gemini-flash-latest",
      "gemini-4-pro",
      "gemini-3-pro-preview",
    ]) {
      expect(estimateCost(model, u, pricing)).toBe(0);
      expect(isPriceable(model)).toBe(false);
    }
  });

  test("keeps the published Gemini flash and pro rates reachable", () => {
    const pricing = defaultPricing();
    const u = { ...emptyUsage(), input: 1_000_000, output: 1_000_000 };
    expect(estimateCost("gemini-3.5-flash", u, pricing)).toBeCloseTo(10.5, 6);
    for (const model of ["gemini-3.8-flash", "gemini-3.7-flash", "gemini-3.6-flash"]) {
      expect(estimateCost(model, u, pricing)).toBeCloseTo(4.5, 6);
    }
    expect(estimateCost("gemini-2.5-flash", u, pricing)).toBeCloseTo(2.8, 6);
    // Google serves gemini-2.5-pro with Gemini 3.8 Flash at its rates.
    expect(estimateCost("gemini-2.5-pro", u, pricing)).toBeCloseTo(4.5, 6);
    expect(estimateCost("google/gemini-2.5-pro", u, pricing)).toBeCloseTo(4.5, 6);
    expect(estimateCost("gemini-2.5-pro-preview-06-05", u, pricing)).toBeCloseTo(11.25, 6);
    expect(estimateCost("gemini-3.1-pro-preview", u, pricing)).toBeCloseTo(14.0, 6);
  });

  test("prices Gemini 4 Argon at its standard rate under every ID form", () => {
    const pricing = defaultPricing();
    const usage = { ...emptyUsage(), input: 1_000_000, output: 1_000_000, cacheRead: 1_000_000 };
    for (const model of [
      "gemini-4-argon",
      "models/gemini-4-argon",
      "gemini-4-argon-latest",
      "gemini-4-argon-preview-11-2026",
      "gemini-4-argon-001",
      "google/gemini-4-argon:floor",
      "gemini-4-argon[1m]",
    ]) {
      expect(isPriceable(model)).toBe(true);
      expect(estimateCostParts(model, usage, pricing)).toEqual({
        input: 4,
        output: 20,
        cacheRead: 0.2,
        cacheCreation: 0,
      });
    }
    for (const model of [
      "gemini-4-argon-flash",
      "gemini-4-argon-lite",
      "gemini-4-carbon-lite",
      "gemini-4-hydrogen-lite",
      "gemini-4-carbon-preview-lite",
      "gemini-helium-preview-lite",
      "gemini-helium-20261218-lite",
      "gemini-helium-2026--",
      "gemini-helium-2026",
      "gemini-4-helium",
      "gemini-4.3-flash",
    ]) {
      expect(isPriceable(model)).toBe(false);
    }
    expect(isPriceable("models/gemini-3-flash-preview")).toBe(true);
  });

  test("prices Gemini 4 Carbon and Hydrogen at their published rates", () => {
    const pricing = defaultPricing();
    const usage = {
      ...emptyUsage(),
      input: 1_000_000,
      output: 1_000_000,
      cacheRead: 1_000_000,
      cacheCreation: 1_000_000,
    };
    const cases: Array<[string, number, number, number]> = [
      ["gemini-4-carbon", 4, 20, 0.2],
      ["gemini-4-carbon-001", 4, 20, 0.2],
      ["models/gemini-4-carbon", 4, 20, 0.2],
      ["google/gemini-4-carbon:floor", 4, 20, 0.2],
      ["gemini-4-hydrogen", 1.5, 7.5, 0.075],
      ["gemini-4-hydrogen-latest", 1.5, 7.5, 0.075],
      ["gemini-4-hydrogen-preview-11-2026", 1.5, 7.5, 0.075],
      ["gemini-4-hydrogen-20261112", 1.5, 7.5, 0.075],
      ["gemini-4-hydrogen[1m]", 1.5, 7.5, 0.075],
      ["gemini-4-argon-high", 4, 20, 0.2],
      ["gemini-4-carbon-low", 4, 20, 0.2],
      ["gemini-4-carbon-high", 4, 20, 0.2],
      ["gemini-4-hydrogen-medium", 1.5, 7.5, 0.075],
      ["gemini-4-hydrogen-xhigh", 1.5, 7.5, 0.075],
    ];
    for (const [model, input, output, cacheRead] of cases) {
      expect(isPriceable(model)).toBe(true);
      expect(estimateCostParts(model, usage, pricing)).toEqual({
        input,
        output,
        cacheRead,
        cacheCreation: input,
      });
    }
  });

  test("prices Gemini 4 Neon and its reasoning-level IDs at the standard API rate", () => {
    const pricing = defaultPricing();
    const usage = {
      ...emptyUsage(),
      input: 1_000_000,
      output: 1_000_000,
      cacheRead: 1_000_000,
      cacheCreation: 1_000_000,
    };
    for (const model of [
      "gemini-4-neon",
      "models/gemini-4-neon",
      "gemini-4-neon-20261118",
      "gemini-4-neon-low",
      "gemini-4-neon-medium",
      "gemini-4-neon-high",
      "gemini-4-neon-xhigh",
      "google/gemini-4-neon:floor",
    ]) {
      expect(isPriceable(model)).toBe(true);
      expect(estimateCostParts(model, usage, pricing)).toEqual({
        input: 3,
        output: 15,
        cacheRead: 0.15,
        cacheCreation: 3,
      });
    }
    for (const model of ["gemini-4-neon-lite", "gemini-4-neon-max", "gemini-4-neon-image"]) {
      expect(isPriceable(model)).toBe(false);
    }
  });

  test("prices Gemini Helium and its reasoning-level IDs at the standard API rate", () => {
    const pricing = defaultPricing();
    const usage = {
      ...emptyUsage(),
      input: 1_000_000,
      output: 1_000_000,
      cacheRead: 1_000_000,
      cacheCreation: 1_000_000,
    };
    for (const model of [
      "gemini-helium",
      "models/gemini-helium",
      "gemini-helium-latest",
      "gemini-helium-20261218",
      "gemini-helium-low",
      "gemini-helium-medium",
      "gemini-helium-high",
      "gemini-helium-xhigh",
      "google/gemini-helium:floor",
      "gemini-helium[1m]",
    ]) {
      expect(isPriceable(model)).toBe(true);
      expect(estimateCostParts(model, usage, pricing)).toEqual({
        input: 1.5,
        output: 7.5,
        cacheRead: 0.075,
        cacheCreation: 1.5,
      });
    }
    for (const model of ["gemini-helium-lite", "gemini-helium-live", "gemini-helium-image"]) {
      expect(isPriceable(model)).toBe(false);
    }
  });
});

describe("Kimi K3 pricing", () => {
  test("prices input, output, cache reads, and both cache-write TTLs separately", () => {
    const usage = {
      ...usage1m(),
      cacheRead: 1_000_000,
      cacheCreation: 2_000_000,
      cacheCreation1h: 1_000_000,
    };
    const pricing = defaultPricing();
    expect(estimateCostParts("kimi-k3.1-pro", usage, pricing)).toEqual({
      input: 2,
      output: 10,
      cacheRead: 0.2,
      cacheCreation: 6,
    });
    expect(estimateCost("kimi-k3.1-pro", usage, pricing)).toBeCloseTo(18.2, 6);
    expect(estimateCostParts("kimi-k3", usage, pricing)).toEqual({
      input: 3,
      output: 15,
      cacheRead: 0.3,
      cacheCreation: 9,
    });
    expect(estimateCostParts("moonshotai/kimi-k3.1-pro-highspeed", usage, pricing)).toEqual({
      input: 4,
      output: 20,
      cacheRead: 0.2,
      cacheCreation: 12,
    });
    const flash = estimateCostParts("kimi-k3.2-flash", usage, pricing);
    expect(flash.input).toBeCloseTo(0.3, 9);
    expect(flash.output).toBeCloseTo(1.2, 9);
    expect(flash.cacheRead).toBeCloseTo(0.006, 9);
    expect(flash.cacheCreation).toBeCloseTo(0.9, 9);
  });

  test("recognizes provider prefixes and hosted routing variants", () => {
    for (const model of [
      "kimi-k3.1-pro",
      "KIMI-K3.1-PRO",
      "moonshot/kimi-k3.1-pro",
      "moonshotai/kimi-k3.1-pro",
      "openrouter/moonshotai/kimi-k3.1-pro",
      "kimi-k3.1-pro[1m]",
      "moonshotai/kimi-k3.1-pro:nitro",
      "moonshotai/kimi-k3.1-pro:free",
      "opencode/kimi-k3.1-pro-free",
    ]) {
      expect(isPriceable(model)).toBe(true);
      expect(estimateCost(model, usage1m(), defaultPricing())).toBeCloseTo(12, 6);
    }
  });

  test("leaves other Kimi models and local builds unpriced", () => {
    for (const model of [
      "kimi-k3.1",
      "kimi-k3.2",
      "kimi-k3-highspeed",
      "kimi-k3.1-pro-preview",
      "kimi-k3.10-pro",
      "kimi-k3.1-pro:q4_K_M",
      "ollama/kimi-k3.1-pro:latest",
    ]) {
      expect(isPriceable(model)).toBe(false);
      expect(estimateCost(model, usage1m(), defaultPricing())).toBe(0);
    }
  });
});

describe("Z.ai GLM and Meta Muse pricing", () => {
  const u = { ...emptyUsage(), input: 1_000_000, output: 1_000_000 };

  test("prices every published model at its first-party rate", () => {
    const pricing = defaultPricing();
    const cases: Array<[string, number]> = [
      ["glm-5.4", 5.8],
      ["glm-5.3", 5.8],
      ["glm-5.2", 5.8],
      ["glm-5.1", 5.8],
      ["glm-5.3-flashx", 1.62],
      ["glm-5.3-flashx-legal", 1.62],
      ["glm-5.3-flash", 0.65],
      ["glm-5", 4.2],
      ["glm-4.7", 2.8],
      ["glm-4.6", 2.8],
      ["glm-4.5", 2.8],
      ["glm-4.5-x", 11.1],
      ["glm-4.5-airx", 5.6],
      ["glm-4.5-air", 1.3],
      ["glm-4.7-flashx", 0.47],
      ["glm-4-32b-0414-128k", 0.2],
      ["muse-wonder-1.0", 24.0],
      ["muse-spark-1.3", 5.5],
      ["muse-spark-1.2", 5.5],
      ["muse-spark-1.1", 5.5],
      ["muse-spark-1.3-contributor", 0.3],
      ["muse-spark-1.2-contributor", 0.3],
      ["muse-ember-1.0", 0.6],
      ["muse-ember-1.1", 0.42],
    ];
    for (const [model, expected] of cases) {
      expect(isPriceable(model)).toBe(true);
      expect(estimateCost(model, u, pricing)).toBeCloseTo(expected, 6);
    }
  });

  test("prices published-free models at zero while keeping them priceable", () => {
    for (const model of ["glm-4.7-flash", "glm-4.5-flash"]) {
      expect(isPriceable(model)).toBe(true);
      expect(estimateCost(model, u, defaultPricing())).toBe(0);
    }
  });

  test("reaches list rates through router prefixes, suffixes, and promotional copies", () => {
    const pricing = defaultPricing();
    const cases: Array<[string, number]> = [
      ["zai/glm-5.3", 5.8],
      ["z-ai/glm-5.3", 5.8],
      ["zhipuai/glm-5.3", 5.8],
      ["GLM-5.3", 5.8],
      ["glm-5.3[1m]", 5.8],
      ["glm-5.3-flash-250826", 0.65],
      ["z-ai/glm-5.3-flash:free", 0.65],
      ["opencode/glm-5-free", 4.2],
      ["meta/muse-wonder", 24.0],
      ["openrouter/meta/muse-wonder", 24.0],
      ["muse-spark-1.3-contributor-free", 0.3],
      ["opencode-go/muse-spark-1.3-contributor", 0.3],
    ];
    for (const [model, expected] of cases) {
      expect(estimateCost(model, u, pricing)).toBeCloseTo(expected, 6);
    }
  });

  test("prices hosted routing variants but not local runtime tags", () => {
    const pricing = defaultPricing();
    expect(estimateCost("z-ai/glm-5.3:nitro", u, pricing)).toBeCloseTo(5.8, 6);
    expect(estimateCost("z-ai/glm-5.3:floor", u, pricing)).toBeCloseTo(5.8, 6);
    // Ollama's `:cloud` tag runs the model on Ollama's hosted service, a paid
    // route like any other, so it bills at the publisher's list rate.
    expect(estimateCost("glm-4.6:cloud", u, pricing)).toBeCloseTo(2.8, 6);
    // Other Ollama and LM Studio tags name a local build or quantization, which
    // costs the user no API spend, so those IDs stay unpriced.
    for (const model of ["ollama/glm-4.5-air:q4_K_M", "glm-4.5-air:latest", "glm-5.3:30b"]) {
      expect(isPriceable(model)).toBe(false);
      expect(estimateCost(model, u, pricing)).toBe(0);
    }
  });

  test("does not let near-miss IDs inherit a neighboring rate", () => {
    for (const model of [
      "glm-5.3-highspeed",
      "glm-5.2-highspeed",
      "glm-5-turbo",
      "glm-5v-turbo",
      "glm-5.3-air",
      "glm-6",
      "muse-wonder-full",
      "muse-spark",
      "muse-spark-1.1-contributor",
      "muse-image-1.0",
      "muse-voice-transcribe-1.0",
      "muse-glimmer-30b",
      "openrouter/meta/muse-glimmer-30b",
    ]) {
      expect(isPriceable(model)).toBe(false);
      expect(estimateCost(model, u, defaultPricing())).toBe(0);
    }
  });

  test("bills cache reads at the cached rate and cache writes at the input rate", () => {
    const pricing = defaultPricing();
    const read = { ...emptyUsage(), cacheRead: 1_000_000 };
    const write5m = { ...emptyUsage(), cacheCreation: 1_000_000 };
    const write1h = { ...emptyUsage(), cacheCreation: 1_000_000, cacheCreation1h: 1_000_000 };
    expect(estimateCost("glm-5.3", read, pricing)).toBeCloseTo(0.26, 6);
    expect(estimateCost("glm-5.3", write5m, pricing)).toBeCloseTo(1.4, 6);
    expect(estimateCost("glm-5.3", write1h, pricing)).toBeCloseTo(1.4, 6);
    expect(estimateCost("muse-spark-1.3-contributor", read, pricing)).toBeCloseTo(0.002, 6);
    expect(estimateCost("muse-wonder-1.0", write5m, pricing)).toBeCloseTo(4.0, 6);
    // No published cached-input discount: cache reads bill at the input rate.
    expect(estimateCost("glm-4-32b-0414-128k", read, pricing)).toBeCloseTo(0.1, 6);
  });

  test("reproduces the cost OpenCode recorded for real requests", () => {
    const pricing = defaultPricing();
    const glm = {
      ...emptyUsage(),
      input: 1_133_028,
      output: 16_485 + 61_930,
      reasoning: 61_930,
      cacheRead: 4_527_680,
    };
    const muse = {
      ...emptyUsage(),
      input: 75_993,
      output: 1_273 + 151,
      reasoning: 151,
      cacheRead: 122_576,
    };
    expect(estimateCost("opencode-go/glm-5.3-flash", glm, pricing)).toBeCloseTo(0.3449921, 7);
    expect(estimateCost("meta/muse-wonder", muse, pricing)).toBeCloseTo(0.3569672, 7);
  });
});

describe("open-weight lab pricing", () => {
  const u = { ...emptyUsage(), input: 1_000_000, output: 1_000_000 };

  test("prices every published model at its first-party rate", () => {
    const pricing = defaultPricing();
    const read = { ...emptyUsage(), cacheRead: 1_000_000 };
    const write = { ...emptyUsage(), cacheCreation: 1_000_000 };
    const cases: Array<[string, number, number, number]> = [
      ["deepseek-flash", 1.5, 0.006, 0.3],
      ["deepseek-v4-flash", 1.5, 0.006, 0.3],
      ["deepseek-v4-flash-vision-exp", 1.5, 0.006, 0.3],
      ["deepseek-v4-pro", 5.28, 0.044, 1.32],
      ["kimi-k2.7-code", 4.95, 0.19, 0.95],
      ["kimi-k2.7-code-highspeed", 9.9, 0.38, 1.9],
      ["kimi-k2.6", 4.95, 0.16, 0.95],
      ["minimax-m4", 3.9, 0.05, 0.8],
      ["minimax-m4-highspeed", 7.8, 0.1, 1.6],
      ["minimax-m3", 1.5, 0.06, 0.3],
      // Xiaomi lists MiMo cache writes as free for a limited time.
      ["mimo-v2.6-pro", 1.305, 0.0036, 0],
      ["mimo-v2.6-flash", 0.42, 0.0028, 0],
      ["mimo-v2.6-pro-ultraspeed", 13.05, 0.036, 0],
      // Explicit Model Studio cache creation bills at 125% of input.
      ["qwen3.8-2.4t-a95b", 8.0, 0.25, 2.5],
      ["qwen3.8-27b", 3.5, 0.1, 0.625],
      // Qwen3.5 and Qwen3.6 have no cache, so reported reads bill as input.
      ["qwen3.5-397b-a17b", 4.2, 0.6, 0.6],
      ["qwen3.5-122b-a10b", 3.6, 0.4, 0.4],
      ["qwen3.6-35b-a3b", 2.625, 0.375, 0.375],
      ["step-5", 3.7, 0.1, 1.0],
      ["step-5-preview", 3.7, 0.1, 1.0],
      ["hy3", 0.66, 0.033, 0.132],
      ["minimax-m3.1-flash", 0.75, 0.015, 0.15],
      ["qwen3.5-35b-a3b", 2.25, 0.25, 0.25],
      ["qwen3.5-27b", 2.7, 0.3, 0.3],
      ["qwen3.6-27b", 4.2, 0.6, 0.6],
      ["step-3.7-flash", 1.35, 0.04, 0.2],
      ["step-3.5-flash", 0.4, 0.02, 0.1],
      ["hy4", 3.335, 0.042, 0.834],
      ["hy4-preview", 3.335, 0.042, 0.834],
      ["hy4-flash", 0.351, 0.003, 0.07],
      ["grok-4.7", 8.0, 0.5, 2.0],
      ["grok-4.6", 8.0, 0.5, 2.0],
      ["grok-4.5", 8.0, 0.3, 2.0],
      ["grok-4.3", 3.75, 0.2, 1.25],
      ["grok-4.20-0309-reasoning", 3.75, 0.2, 1.25],
      ["grok-4.20-0309-non-reasoning", 3.75, 0.2, 1.25],
      ["grok-4.20-multi-agent-0309", 3.75, 0.2, 1.25],
      ["grok-build-0.1", 3.0, 0.2, 1.0],
    ];
    for (const [model, inputOutput, cacheRead, cacheWrite] of cases) {
      expect(isPriceable(model)).toBe(true);
      expect(estimateCost(model, u, pricing)).toBeCloseTo(inputOutput, 6);
      expect(estimateCost(model, read, pricing)).toBeCloseTo(cacheRead, 6);
      expect(estimateCost(model, write, pricing)).toBeCloseTo(cacheWrite, 6);
    }
  });

  test("prices Qwen4 cache reads and both explicit cache-write TTLs", () => {
    const usage = {
      ...usage1m(),
      cacheRead: 1_000_000,
      cacheCreation: 2_000_000,
      cacheCreation1h: 1_000_000,
    };
    expect(estimateCostParts("qwen4-max", usage, defaultPricing())).toEqual({
      input: 1.5,
      output: 4.5,
      cacheRead: 0.075,
      cacheCreation: 4.875,
    });
    const open = estimateCostParts("qwen/qwen4-35b-a3b", usage, defaultPricing());
    expect(open.input).toBeCloseTo(0.06, 9);
    expect(open.output).toBeCloseTo(0.36, 9);
    expect(open.cacheRead).toBeCloseTo(0.003, 9);
    expect(open.cacheCreation).toBeCloseTo(0.195, 9);
  });

  test("prices Reflection's free beta at zero while keeping it priceable", () => {
    expect(isPriceable("beam-1.0-501b-a23b")).toBe(true);
    expect(estimateCost("Beam-1.0-501B-A23B", u, defaultPricing())).toBe(0);
  });

  test("reaches list rates through router prefixes, casing, and hosted routes", () => {
    const pricing = defaultPricing();
    const cases: Array<[string, number]> = [
      ["deepseek/deepseek-v4-pro", 5.28],
      // OpenRouter names DeepSeek models by the version behind the API ID.
      ["deepseek/deepseek-v4-pro-0813", 5.28],
      ["deepseek/deepseek-v4.1-flash-1017", 1.5],
      ["deepseek/deepseek-v4.1-flash-1214", 1.5],
      ["deepseek/deepseek-v4.1-flash", 1.5],
      ["deepseek-v4-pro[1m]", 5.28],
      ["deepseek-v4-pro:cloud", 5.28],
      ["moonshotai/kimi-k2.6", 4.95],
      ["openrouter/moonshotai/kimi-k2.7-code:nitro", 4.95],
      ["MiniMax-M3", 1.5],
      ["minimax/minimax-m3", 1.5],
      ["xiaomi/mimo-v2.6-pro", 1.305],
      ["qwen/qwen3.8-27b", 3.5],
      ["stepfun/step-5-preview", 3.7],
      ["tencent/hy3", 0.66],
      ["deepseek-v4-pro-20260813", 5.28],
      ["tencent/hy3-20261001", 0.66],
      ["tencent/hy4", 3.335],
      ["Qwen4-Max", 6.0],
      ["qwen/qwen4-max:nitro", 6.0],
      ["qwen4-max-preview", 6.0],
      ["minimax/minimax-m3.1-flash", 0.75],
      ["stepfun/step-3.5-flash-2603", 0.4],
      ["x-ai/grok-4.7", 8.0],
      ["x-ai/grok-build-0.1:cloud", 3.0],
    ];
    for (const [model, expected] of cases) {
      expect(estimateCost(model, u, pricing)).toBeCloseTo(expected, 6);
    }
  });

  test("leaves local builds, retired IDs, and models without a first-party rate unpriced", () => {
    for (const model of [
      "qwen3.8:27b",
      "qwen3.6:35b-a3b",
      "ollama/deepseek-v4-flash:q4_K_M",
      "deepseek-chat",
      "deepseek-reasoner",
      "deepseek-v4-flash-0731",
      "kimi-k2.7",
      "kimi-k2.5",
      "minimax-m2.7",
      "minimax-m2.7-highspeed",
      "mimo-v2.5-pro",
      "hy3-preview",
      "hunyuan-hy3",
      "step-5-flash",
      "minimax-m4-flash",
      "qwen4:35b-a3b",
      "beam-501b-a23b",
      "grok-code-fast-1",
      "x-ai/grok-code-fast-1-0825",
      "grok-4.7-fast",
      "muse-ember",
      "kimi-k3.1",
      "qwen3.8-flash",
      "qwen3.8-flash-next",
      "qwen3-coder-flash",
      "ling-3.1-flash",
      "muse-spark-open",
      "nvidia/nemotron-3.5-super-vl-120b-a12b",
      "thinkingmachines/inkling",
      "ifm/k2-horizon-375b-a23b",
    ]) {
      expect(isPriceable(model)).toBe(false);
      expect(estimateCost(model, u, defaultPricing())).toBe(0);
    }
  });
});

describe("exact-ID family matching", () => {
  test("reads the family from the last path segment so proxy prefixes keep Claude rates", () => {
    const pricing = defaultPricing();
    const u = { ...emptyUsage(), input: 1_000_000, output: 1_000_000 };
    const claude = estimateCost("claude-opus-5-5", u, pricing);
    expect(claude).toBeGreaterThan(0);
    for (const model of [
      "kimi-proxy/claude-opus-5-5",
      "qwen3/claude-opus-5-5",
      "glm-gateway/claude-opus-5-5",
    ]) {
      expect(isPriceable(model)).toBe(true);
      expect(estimateCost(model, u, pricing)).toBeCloseTo(claude, 6);
    }
  });
});

describe("December 2026 rates", () => {
  // Swapped or misplaced rates can leave a combined total unchanged, so each
  // component is pinned on its own: input, output, cache read, 5m and 1h write.
  const RATES: Array<[string, number, number, number, number, number]> = [
    ["claude-opus-5-6", 4, 20, 0.2, 5, 8],
    ["claude-sonnet-5-6", 2, 10, 0.1, 2.5, 4],
    ["gpt-6.2-cyber", 40, 200, 2, 50, 50],
    ["gpt-5.6-sol", 5, 30, 0.5, 6.25, 6.25],
    ["gemini-helium", 1.5, 7.5, 0.075, 1.5, 1.5],
    ["glm-5.4", 1.4, 4.4, 0.26, 1.4, 1.4],
    ["muse-ember-1.1", 0.07, 0.35, 0.002, 0.07, 0.07],
    ["kimi-k3", 3, 15, 0.3, 3, 6],
    ["kimi-k3.1-pro-highspeed", 4, 20, 0.2, 4, 8],
    ["kimi-k3.2-flash", 0.3, 1.2, 0.006, 0.3, 0.6],
    ["minimax-m4", 0.8, 3.1, 0.05, 0.8, 0.8],
    ["minimax-m4-highspeed", 1.6, 6.2, 0.1, 1.6, 1.6],
    ["qwen4-35b-a3b", 0.06, 0.36, 0.003, 0.075, 0.12],
    ["step-5", 1, 2.7, 0.1, 1, 1],
  ];

  test("pins every component of each rate", () => {
    const pricing = defaultPricing();
    for (const [key, input, output, cacheRead, write5m, write1h] of RATES) {
      const price = pricing.get(key);
      expect(price?.inputPerMtok, key).toBeCloseTo(input, 9);
      expect(price?.outputPerMtok, key).toBeCloseTo(output, 9);
      expect(price?.cacheReadPerMtok, key).toBeCloseTo(cacheRead, 9);
      expect(price?.cacheWritePerMtok, key).toBeCloseTo(write5m, 9);
      expect(price?.cacheWrite1hPerMtok, key).toBeCloseTo(write1h, 9);
    }
  });

  test("resolves every ID form to its own model, not one that shares its price", () => {
    // A distinct price per key shows which entry an ID reached.
    const keys = [...defaultPricing().keys()];
    const distinct = new Map(
      keys.map((key, index) => [
        key,
        {
          inputPerMtok: index + 1,
          outputPerMtok: 0,
          cacheReadPerMtok: 0,
          cacheWritePerMtok: 0,
          cacheWrite1hPerMtok: 0,
        },
      ]),
    );
    const input = { ...emptyUsage(), input: 1_000_000 };
    const resolved = (model: string) => keys[estimateCost(model, input, distinct) - 1];
    const cases: Array<[string, string]> = [
      ["claude-opus-5-6", "claude-opus-5-6"],
      ["claude-opus-5-6-20261221", "claude-opus-5-6"],
      ["anthropic/claude-opus-5.6", "claude-opus-5-6"],
      ["anthropic/claude-opus-5.6:nitro", "claude-opus-5-6"],
      ["anthropic/claude-opus-5.6:floor", "claude-opus-5-6"],
      ["anthropic/claude-opus-5.6:nitro[1m]", "claude-opus-5-6"],
      ["anthropic/claude-opus-5.6[1m]:nitro", "claude-opus-5-6"],
      ["anthropic/claude-opus-5.5:nitro", "claude-opus-5-5"],
      ["claude-opus-5", "claude-opus"],
      ["claude-sonnet-5-6", "claude-sonnet-5-6"],
      ["claude-sonnet-5-6-20261221", "claude-sonnet-5-6"],
      ["anthropic/claude-sonnet-5.6:nitro", "claude-sonnet-5-6"],
      ["anthropic/claude-sonnet-5.5:nitro", "claude-sonnet-5-5"],
      ["anthropic/claude-haiku-5.5:nitro", "claude-haiku-5-5"],
      ["anthropic/claude-fable-5.2:nitro", "claude-fable-5-2"],
      ["gpt-6.2-cyber", "gpt-6.2-cyber"],
      ["gemini-helium-high", "gemini-helium"],
      ["gemini-helium-20261218", "gemini-helium"],
      ["gemini-helium-001", "gemini-helium"],
      ["gemini-helium-preview-12-18", "gemini-helium"],
      ["gemini-helium-preview-12-2026", "gemini-helium"],
      ["google/gemini-helium:nitro[1m]", "gemini-helium"],
      ["gemini-4-hydrogen-high", "gemini-4-hydrogen"],
      ["qwen4-max-preview", "qwen4-max"],
      ["deepseek-v4.1-flash-1214", "deepseek-flash"],
    ];
    for (const key of [
      "glm-5.4",
      "muse-ember-1.1",
      "kimi-k3",
      "kimi-k3.1-pro-highspeed",
      "kimi-k3.2-flash",
      "minimax-m4",
      "minimax-m4-highspeed",
      "qwen4-35b-a3b",
      "step-5",
    ]) {
      cases.push([key, key], [`${key}-20261215`, key], [`router/${key}:nitro`, key]);
      cases.push([`router/${key}:nitro[1m]`, key]);
    }
    for (const [model, key] of cases) {
      expect(resolved(model), model).toBe(key);
    }
  });

  test("bills routed Opus 5.6 fast requests at the fast tier", () => {
    for (const model of [
      "claude-opus-5-6",
      "claude-opus-5.6",
      "anthropic/claude-opus-5.6:nitro",
      "anthropic/claude-opus-5.6:nitro[1m]",
      "anthropic/claude-opus-5.5:floor",
    ]) {
      expect(requestPriceTier(model, emptyUsage(), "fast"), model).toBe("fast");
      expect(requestPriceTier(model, emptyUsage(), "standard"), model).toBe("standard");
    }
    expect(requestPriceTier("anthropic/claude-opus-4.6:nitro", emptyUsage(), "fast")).toBe(
      "standard",
    );
  });
});

describe("one rate per model, whatever the route", () => {
  const pricing = defaultPricing();

  test("prices every spelling of a model at the model's rate", () => {
    const cases: Array<[number, string[]]> = [
      [
        35,
        [
          "gpt-5.6-sol",
          "openai/gpt-5.6-sol",
          "openrouter/openai/gpt-5.6-sol",
          "openrouter/openai/gpt-5.6-sol:nitro",
          "azure/gpt-5.6-sol",
          "gpt-5.6-sol:nitro",
          "gpt-5.6-sol[1m]",
          "gpt-5.6-sol-high",
        ],
      ],
      [24, ["claude-opus-5-6[1m]", "openrouter/anthropic/claude-opus-5.6:nitro"]],
      [5.8, ["glm-5.4", "openrouter/z-ai/glm-5.4"]],
      [17.5, ["gpt-5.4-2026-03-05", "openrouter/openai/gpt-5.4-2026-03-05"]],
    ];
    for (const [expected, models] of cases) {
      for (const model of models) {
        expect(estimateCost(model, usage1m(), pricing), model).toBeCloseTo(expected, 6);
      }
    }
  });

  test("leaves an ID no provider documents unpriced instead of using a neighbor's rate", () => {
    for (const model of [
      "gpt-5.6-latest",
      "openrouter/openai/gpt-5.6-latest",
      "gpt-5.3",
      "gpt-5.7",
      "gpt-3.5-turbo-16k",
      "gpt-4o-transcribe",
      "gpt-4o-mini-tts",
      "claude-opus-6",
      "claude-opus-5-7",
      "claude-sonnet-6",
      "claude-opus-3",
      "claude-mythos-preview",
      "gemini-3.8-ultra",
      "gemini-3.8-flash-cyber",
    ]) {
      expect(isPriceable(model), model).toBe(false);
      expect(estimateCost(model, usage1m(), pricing), model).toBe(0);
    }
  });

  test("leaves local builds of any family unpriced", () => {
    for (const model of [
      "gpt-5.4-mini:q4_K_M",
      "claude-sonnet-4-5:q4_K_M",
      "gemini-3.5-flash:q8_0",
      "ollama/glm-5.4",
      "hosted_vllm/qwen3.8-27b",
    ]) {
      expect(isPriceable(model), model).toBe(false);
    }
    expect(isPriceable("ollama/glm-5.4:cloud")).toBe(true);
    expect(isPriceable("ollama/glm-5.4:cloud[1m]")).toBe(true);
  });

  test("prices OpenAI's chat, search, and deep-research models at their own published rates", () => {
    const usage = { ...usage1m(), cacheRead: 1_000_000 };
    const cases: Array<[string, number, number, number]> = [
      ["gpt-5.3-chat-latest", 1.75, 14, 0.175],
      ["gpt-5.2-chat-latest", 1.75, 14, 0.175],
      ["gpt-5.1-chat-latest", 1.25, 10, 0.125],
      ["gpt-5-chat-latest", 1.25, 10, 0.125],
      ["gpt-5-search-api", 1.25, 10, 0.125],
      ["gpt-4o-search-preview", 2.5, 10, 2.5],
      ["gpt-4o-mini-search-preview", 0.15, 0.6, 0.15],
      ["o1-preview", 15, 60, 7.5],
      ["o3-deep-research", 10, 40, 2.5],
      ["o4-mini-deep-research", 2, 8, 0.5],
    ];
    for (const [model, input, output, cacheRead] of cases) {
      const parts = estimateCostParts(model, usage, pricing);
      expect(parts.input, model).toBeCloseTo(input, 9);
      expect(parts.output, model).toBeCloseTo(output, 9);
      expect(parts.cacheRead, model).toBeCloseTo(cacheRead, 9);
    }
  });

  test("reaches every rate in the table from some model ID", () => {
    const viaAnotherId = new Map([
      ["claude-fable", "claude-fable-5"],
      ["claude-opus-4.1", "claude-opus-4-1"],
      ["claude-haiku-3.5", "claude-haiku-3-5"],
      ["gemini-2.5-pro", "gemini-2.5-pro-preview"],
    ]);
    for (const [key, price] of pricing) {
      const only = new Map([[key, { ...price, inputPerMtok: 7 }]]);
      const model = viaAnotherId.get(key) ?? key;
      expect(estimateCostParts(model, usage1m(), only).input, key).toBe(7);
    }
  });
});
