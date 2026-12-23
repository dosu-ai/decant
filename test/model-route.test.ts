import { describe, expect, test } from "bun:test";
import { modelRoute } from "../src/model-route.ts";

describe("modelRoute", () => {
  test("names the provider the source recorded, before anything in the ID", () => {
    for (const [id, provider, route] of [
      ["gpt-5.6-sol", "openai", "OpenAI"],
      ["openai/gpt-5.6-sol", "openrouter", "OpenRouter"],
      ["openrouter/openai/gpt-5.6-sol", "my-proxy", "my-proxy"],
      ["glm-5.4", "opencode-go", "OpenCode Go"],
      ["claude-opus-5-6", "bedrock", "Amazon Bedrock"],
      ["openrouter/openai/gpt-5.6-sol", " ", "OpenRouter"],
    ] as const) {
      expect(modelRoute(id, provider)).toBe(route);
    }
  });

  test("reads a gateway or host from the ID", () => {
    for (const [id, route] of [
      ["openrouter/openai/gpt-5.6-sol", "OpenRouter"],
      ["openrouter:openai/gpt-5.6-sol", "OpenRouter"],
      ["OpenRouter/z-ai/glm-5.4:nitro", "OpenRouter"],
      ["azure_ai/anthropic/claude-opus-5-6", "Azure"],
      ["vertex_ai/gemini-4-neon", "Google Vertex AI"],
      ["openai:gpt-5.6-sol", "OpenAI"],
      ["anthropic.claude-opus-5-6-v1:0", "Amazon Bedrock"],
      ["us.anthropic.claude-opus-5-6-v1:0", "Amazon Bedrock"],
      ["us.amazon.nova-pro-v1:0", "Amazon Bedrock"],
      ["databricks-claude-opus-5-6", "Databricks"],
      ["ollama/qwen3:8b", "Ollama"],
    ] as const) {
      expect(modelRoute(id)).toBe(route);
    }
  });

  test("does not guess from a bare name, a maker, a variant, or a local tag", () => {
    for (const id of [
      "gpt-5.6-sol",
      "gpt-5.6-sol:nitro",
      "gpt-5.6-sol:q4_K_M",
      "openai/gpt-5.6-sol",
      "anthropic/claude-opus-5.6",
      "z-ai/glm-5.4",
      "google.gemini-4-neon",
      "constructor",
      "",
    ]) {
      expect(modelRoute(id)).toBeNull();
    }
  });
});
