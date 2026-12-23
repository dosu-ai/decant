import { describe, expect, test } from "bun:test";
import { defaultPricing, isPriceable } from "../src/cost.ts";
import {
  canonicalModelId,
  heaviestModel,
  isFastModeId,
  modelLabel,
  modelRowLabel,
  mostUsedModel,
} from "../src/model-identity.ts";

describe("canonicalModelId", () => {
  const SPELLINGS: Record<string, string[]> = {
    "gpt-5.6-sol": [
      "gpt-5.6-sol",
      " GPT-5.6-Sol ",
      "gpt-5.6-sol:NITRO",
      "GPT-5.6 Sol",
      "OpenAI: GPT-5.6 Sol",
      "gpt-5.6",
      "openai/gpt-5.6-sol",
      "openai:gpt-5.6-sol",
      "openrouter/openai/gpt-5.6-sol",
      "openrouter:openai/gpt-5.6-sol",
      "openrouter/openai/gpt-5.6-sol:nitro[1m]",
      "gpt-5.6-sol:nitro",
      "gpt-5.6-sol[1m]:floor",
      "gpt-5.6-sol-xhigh",
      "openai/gpt-5.6-sol:batch",
      "openai/gpt-5.6-sol-fast",
      "openai/gpt-5.6-sol-pro",
      "us.openai.gpt-5.6-sol",
      "openai-gpt-5.6-sol",
      "gpt-5-6-sol",
      "databricks-gpt-5-6-sol",
      "duo-chat-gpt-5-6-sol",
      "gpt-5.6-sol@apac",
      "azure/gpt-5.6-sol@eastus2",
      "azure/gpt-5.6-sol@swedencentral",
      "openai/gpt-5.6-sol:flex",
      "gpt-5.6-sol[context=400k,reasoning=high,fast=false]",
      "gpt-5.6-sol[]",
      "arn:aws:bedrock:us-east-1:1:inference-profile/us.openai.gpt-5.6-sol",
    ],
    "gpt-5.2-chat-latest": ["openai/gpt-5.2-chat", "openai/gpt-5.2-instant"],
    "gpt-5.1": ["openai/gpt-5.1-thinking", "openai/gpt-5.1-thinking-fast"],
    "gpt-5.5": ["gpt-5.5-2026-04-23", "openrouter/openai/gpt-5.5-2026-04-23-high"],
    "gpt-4o-2024-05-13": ["OpenAI: GPT-4o (2024-05-13)", "gpt-4o-2024-05-13"],
    "amazon.nova-pro-v1:0": [
      "us.amazon.nova-pro-v1:0",
      "eu.amazon.nova-pro-v1:0",
      "bedrock/us.amazon.nova-pro-v1:0",
    ],
    "gpt-4-32k": ["gpt-4-32k-0613"],
    "claude-opus-5-6": [
      "claude-opus-5-6",
      "claude-opus-5.6",
      "Claude Opus 5.6",
      "Claude Opus 5.6 Fast",
      "claude-opus-5-6[1m]",
      "claude-opus-5.6-1m",
      "claude-opus-5-6-20261221",
      "claude-opus-5-6@20261221",
      "claude-5.6-opus-high-thinking",
      "anthropic:claude-opus-5-6",
      "openrouter/anthropic/claude-opus-5.6:nitro",
      "us.anthropic.claude-opus-5-6-v1:0",
      "arn:aws:bedrock:us-east-1:1:inference-profile/us.anthropic.claude-opus-5-6-v1:0",
      "databricks-claude-opus-5-6",
      "system.ai.claude-opus-5-6",
      "claude-opus-5-6@eu",
      "claude-opus-5-6@us-east5",
      "anthropic/claude-opus-5.6-batch",
      "anthropic/claude-opus-5.6-fast",
      "claude-opus-5-6-thinking-high-fast",
    ],
    "claude-opus-4-6": [
      "anthropic-claude-opus-4.6",
      "anthropic--claude-4.6-opus",
      "claude-opus4-6",
      "claude-opus-4-6-think",
      "anthropic/claude-opus-4.6:thinking:low",
      "infer/claude-opus-4-6:low-cost",
      "claude-opus-4-6[thinking=true,context=200k,effort=high,fast=false]",
    ],
    "gemini-3.5-flash": ["gemini-3.5-flash-thinking", "databricks-gemini-3-5-flash"],
    "gemini-3-flash": ["google/gemini-3-flash-preview-thinking"],
    "gemini-2.5-flash": [
      "google.gemini-2.5-flash",
      "oci/google.gemini-2.5-flash",
      "google_genai:gemini-2.5-flash",
    ],
    "someone/Custom-Model-7B": ["google_genai:someone/Custom-Model-7B"],
    "glm-5.3": ["us.zai.glm-5.3", "zai-glm-5-3", "fw-glm-5.3"],
    "claude-opus-4": ["claude-opus-4-20250514", "claude-opus-4-0", "claude-4-opus"],
    "claude-haiku-3-5": [
      "Claude 3.5 Haiku",
      "claude-3-5-haiku-20241022",
      "claude-3-5-haiku-latest",
      "claude-haiku-3.5",
    ],
    "claude-opus": ["opus", "claude-opus"],
    "gemini-3.1-pro": [
      "gemini-3.1-pro-preview",
      "gemini-3.1-pro-preview-customtools",
      "google/gemini-3.1-pro-preview-high",
      "google/gemini-3.1-pro-preview-batch",
      "models/gemini-3.1-pro",
      "google/antigravity-gemini-3.1-pro-high",
    ],
    "gemini-2.5-pro-preview": ["gemini-2.5-pro-preview-06-05", "gemini-2.5-pro-exp-03-25"],
    "glm-5.4": [
      "GLM-5.4",
      "openrouter/z-ai/glm-5.4",
      "opencode/glm-5.4-free",
      "glm-5.4-20261215",
      "z-ai/glm-5.4:tee",
      "glm-5.4:CLOUD",
    ],
    "davinci-002": [
      "davinci-002",
      "openai:davinci-002",
      "openai/davinci-002",
      "openrouter:openai/davinci-002",
      "DAVINCI-002",
    ],
    "openrouter/auto": ["openrouter/auto", "openrouter:auto"],
    "deepseek-flash": ["deepseek/deepseek-v4.1-flash-1214", "deepseek-v4.1-flash"],
    "nemotron-3.5-super-vl": [
      "nvidia/nemotron-3.5-super-vl:free",
      "openrouter/nvidia/nemotron-3.5-super-vl",
    ],
  };

  test("resolves every spelling of a model to one ID", () => {
    for (const [id, spellings] of Object.entries(SPELLINGS)) {
      for (const spelling of spellings) {
        expect(canonicalModelId(spelling), spelling).toBe(id);
      }
    }
  });

  test("returns the same ID when given its own output", () => {
    for (const id of Object.keys(SPELLINGS)) {
      expect(canonicalModelId(id)).toBe(id);
    }
  });

  test("keeps different models apart", () => {
    const models = [
      "gpt-5.6-sol",
      "gpt-5.6-latest",
      "gpt-5.6-cyber",
      "gpt-daybreak-blue-latest",
      "gpt-5.4",
      "gpt-5.4-mini",
      "gpt-5.4-pro",
      "gpt-5.4-2099-99-99",
      "gpt-5.4[local]",
      "gpt-5.1-codex",
      "gpt-5.1-codex-max",
      "gpt-5.1-codex-mini",
      "gpt-4o",
      "gpt-4o-2024-05-13",
      "claude-opus-5",
      "claude-opus-5-6",
      "claude-opus-5-60",
      "claude-opus-5-6-faster",
      "claude-fable-5-2",
      "claude-mythos-5-2",
      "gemini-2.5-pro",
      "gemini-2.5-pro-preview",
      "gemini-2.0-flash",
      "gemini-3.8-live-extended",
      "gemini-3.8-live-extended-thinking",
      "gemini-2.0-flash-thinking-exp-01-21",
      "gemini-3.5-flash",
      "gemini-3.5-flash-lite",
      "glm-5.3",
      "glm-5.3-flash",
      "glm-5.3-flashx",
      "kimi-k3.1-pro",
      "kimi-k3.1-pro-highspeed",
      "qwen4-max",
      "qwen4-max-preview",
      "deepseek-flash",
      "deepseek-v4-flash",
    ];
    expect(new Set(models.map(canonicalModelId)).size).toBe(models.length);
  });

  test("never merges a local build with the hosted model", () => {
    for (const model of [
      "gpt-5.6-sol:q4_K_M",
      "claude-opus-5-6:q4_K_M",
      "gpt-5.6-sol@q4_k_m",
      "gpt-5.6-sol@q8",
      "GLM-5.3-Flash:peft:262144",
      "qwen3.8:27b",
      "ollama/glm-5.4",
      "openai:ollama/gpt-5.6-sol",
      "openai:lmstudio/gpt-5.6-sol",
      "openrouter:hosted_vllm/gpt-5.6-sol",
      "llama.cpp/gpt-5.6-sol",
      "opencode/ollama/qwen3.5-27b",
      "lmstudio/qwen3.8-27b",
      "hf.co/example/GLM-5.4-GGUF:Q4_K_M",
      "hf.co/kjarni-ai/Qwen3.5-27B",
      "ollama/hf.co/kjarni-ai/Qwen3.5-27B",
    ]) {
      expect(canonicalModelId(model)).toBe(model);
    }
  });

  test("keeps the recorded form of an ID it cannot identify", () => {
    for (const model of [
      "openrouter/auto",
      "~google/gemini-helium-latest",
      "~anthropic/claude-opus-latest",
      "someone/Custom-Model-7B",
      "example-model",
      "<synthetic>",
      "composer-2",
      "codex-auto-review",
      "",
    ]) {
      expect(canonicalModelId(model)).toBe(model);
    }
  });

  test("reads a snapshot date only when that day exists", () => {
    for (const [dated, model] of [
      ["gpt-5.4-2026-02-28", "gpt-5.4"],
      ["claude-opus-5-6-20261130", "claude-opus-5-6"],
      ["claude-opus-5-6@20261130", "claude-opus-5-6"],
      ["gemini-3.1-pro-2026-02-19", "gemini-3.1-pro"],
      ["gemini-2.5-flash-preview-05-20", "gemini-2.5-flash"],
      ["gemini-2.5-flash-preview-09-2025", "gemini-2.5-flash"],
      ["glm-5.4-20261101", "glm-5.4"],
      ["hy3-202608", "hy3"],
    ] as const) {
      expect(canonicalModelId(dated), dated).toBe(model);
    }
    for (const undated of [
      "openai/gpt-5.4-2026-02-31",
      "gpt-5.4-2026-02-29",
      "claude-opus-5-6-20269999",
      "claude-opus-5-6@20260431",
      "gemini-3.1-pro-2026-99-99",
      "gemini-3.1-pro-20261301",
      "gemini-2.5-flash-preview-02-31",
      "gemini-3.1-pro-02-31",
      "gemini-3.1-pro-9999-99-99",
      "gpt-4-32k-0231",
      "gemini-2.5-flash-preview-13-2025",
      "glm-5.4-99999999",
      "glm-5.4-261301",
      "glm-5.4-202613",
      "glm-5.4-1234567",
    ]) {
      expect(isPriceable(undated), undated).toBe(false);
    }
  });
});

describe("isFastModeId", () => {
  test("reads fast mode from the ID, whatever route it came through", () => {
    expect(isFastModeId("anthropic/claude-opus-5.5-fast")).toBe(true);
    expect(isFastModeId("openrouter/anthropic/claude-opus-5.5-fast:nitro")).toBe(true);
    expect(isFastModeId("claude-opus-5-6-fast@eu")).toBe(true);
    expect(isFastModeId("Claude Opus 5.6 Fast")).toBe(true);
    expect(isFastModeId("claude-opus-5-6-fast-batch")).toBe(true);
    expect(isFastModeId("anthropic-claude-opus-4.8-fast")).toBe(true);
    expect(isFastModeId("claude-opus-4-8[thinking=true,fast=true]")).toBe(true);
    expect(isFastModeId("claude-opus-4-8[thinking=true,fast=false]")).toBe(false);
    expect(isFastModeId("claude-opus-5-5@eu")).toBe(false);
  });
});

describe("heaviestModel", () => {
  test("adds up the spellings of one model and answers with its heaviest", () => {
    expect(
      heaviestModel([
        ["gpt-5.4", { output: 100 }],
        ["gpt-5.6-sol", { output: 50 }],
        ["openai/gpt-5.6-sol", { output: 60 }],
      ]),
    ).toBe("openai/gpt-5.6-sol");
  });

  test("breaks a tie by messages, then by which came first", () => {
    const even = { output: 5, messages: 1 };
    expect(
      heaviestModel([
        ["b", even],
        ["a", even],
      ]),
    ).toBe("b");
    expect(
      heaviestModel([
        ["b", even],
        ["a", { output: 5, messages: 2 }],
      ]),
    ).toBe("a");
    expect(heaviestModel([])).toBeNull();
  });
});

describe("mostUsedModel", () => {
  test("counts the spellings of a model together and returns the most used one", () => {
    expect(
      mostUsedModel([
        ["private-model", 3],
        ["claude-opus-5-6", 1],
        ["anthropic/claude-opus-5.6", 2],
        ["claude-opus-5-6[1m]", 1],
      ]),
    ).toBe("anthropic/claude-opus-5.6");
  });

  test("prefers a served model to a locally generated record", () => {
    expect(
      mostUsedModel([
        ["<synthetic>", 5],
        ["claude-opus-5-6", 1],
      ]),
    ).toBe("claude-opus-5-6");
    expect(mostUsedModel([["<synthetic>", 5]])).toBe("<synthetic>");
    expect(mostUsedModel([])).toBeNull();
  });
});

describe("modelLabel", () => {
  test("names a model the way its provider writes it, whatever the route", () => {
    for (const [recorded, label] of [
      ["openrouter/openai/gpt-5.6-sol", "GPT-5.6 Sol"],
      ["openai/gpt-5.6-sol", "GPT-5.6 Sol"],
      ["gpt-5.6-sol:nitro", "GPT-5.6 Sol"],
      ["gpt-5.4-mini", "GPT-5.4 mini"],
      ["gpt-5.1-codex-max", "GPT-5.1-Codex-Max"],
      ["openai/gpt-5.2-chat", "GPT-5.2 Chat"],
      ["gpt-4o-2024-08-06", "GPT-4o"],
      ["o4-mini", "o4-mini"],
      ["claude-opus-5-6[1m]", "Claude Opus 5.6"],
      ["claude-3-5-haiku-20241022", "Claude Haiku 3.5"],
      ["opus", "Claude Opus"],
      ["google/gemini-3.5-flash-lite", "Gemini 3.5 Flash-Lite"],
      ["z-ai/glm-5.3-flashx", "GLM-5.3-FlashX"],
      ["moonshotai/kimi-k3.1-pro-highspeed", "Kimi K3.1 Pro HighSpeed"],
      ["qwen3.8-2.4t-a95b", "Qwen3.8 2.4T A95B"],
      ["xiaomi/mimo-v2.6-pro", "MiMo-V2.6-Pro"],
      ["tencent/hy4", "Hy4"],
    ] as const) {
      expect(modelLabel(recorded), recorded).toBe(label);
    }
  });

  test("shows an ID it has no name for, and a local build, as recorded", () => {
    for (const model of [
      "gpt-5.6-latest",
      "gpt-5.6-chat",
      "gpt-5.6-chat-latest",
      "gpt-oss-120b",
      "qwen3.8:27b",
      "gpt-5.6-sol:q4_K_M",
      "ollama/qwen3.8-27b",
      "someone/Custom-Model-7B",
      "(unknown)",
    ]) {
      expect(modelLabel(model)).toBe(model);
    }
  });

  test("keeps the capitals of a name it does not know", () => {
    expect(modelLabel("custom/gpt-5.6-myThing")).toBe("gpt-5.6-myThing");
    expect(modelLabel("openai/gpt-5.6-latest:nitro")).toBe("gpt-5.6-latest");
    expect(modelLabel("openai/o3-2025-04-16")).toBe("o3");
    expect(
      modelRowLabel({
        key: "gpt-5.6-mything",
        recorded_models: [{ model: "custom/gpt-5.6-myThing" }],
      }),
    ).toBe("gpt-5.6-myThing");
    expect(modelRowLabel({ key: "(unknown)", recorded_models: [] })).toBe("(unknown)");
  });

  test("gives every priced model a label that names only that model", () => {
    for (const id of new Set([...defaultPricing().keys()].map(canonicalModelId))) {
      expect(canonicalModelId(modelLabel(id)), modelLabel(id)).toBe(id);
    }
  });
});
