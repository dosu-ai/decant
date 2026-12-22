const ROUTE_NAMES: ReadonlyMap<string, string> = new Map([
  ["amazon-bedrock", "Amazon Bedrock"],
  ["azure", "Azure"],
  ["azure_ai", "Azure"],
  ["azure_openai", "Azure"],
  ["bedrock", "Amazon Bedrock"],
  ["bedrock_converse", "Amazon Bedrock"],
  ["cerebras", "Cerebras"],
  ["copilot", "GitHub Copilot"],
  ["deepinfra", "DeepInfra"],
  ["fireworks_ai", "Fireworks AI"],
  ["github-copilot", "GitHub Copilot"],
  ["github_copilot", "GitHub Copilot"],
  ["google-vertex", "Google Vertex AI"],
  ["google_vertexai", "Google Vertex AI"],
  ["groq", "Groq"],
  ["hosted_vllm", "vLLM"],
  ["lm-studio", "LM Studio"],
  ["lm_studio", "LM Studio"],
  ["lmstudio", "LM Studio"],
  ["ollama", "Ollama"],
  ["ollama_chat", "Ollama"],
  ["opencode", "OpenCode Zen"],
  ["opencode-go", "OpenCode Go"],
  ["openrouter", "OpenRouter"],
  ["together_ai", "Together AI"],
  ["vercel", "Vercel AI Gateway"],
  ["vertex_ai", "Google Vertex AI"],
  ["vllm", "vLLM"],
]);

/** Names that also say who made a model. OpenRouter and other gateways write
 * `openai/gpt-5.6-sol`, so in a path they do not say where it ran. */
const MAKER_NAMES: ReadonlyMap<string, string> = new Map([
  ["anthropic", "Anthropic"],
  ["google", "Google"],
  ["mistral", "Mistral"],
  ["openai", "OpenAI"],
  ["xai", "xAI"],
]);

const SCHEME = /^([a-z][a-z_-]*):(?!\/)(?=[a-z])/;
const BEDROCK_ID =
  /(?:^|\/)(?:(?:us|us-gov|eu|apac|ap|global|au|ca|in|jp|sa|me)\.(?=[a-z]+\.)|(?:anthropic|amazon)\.)/;
const DATABRICKS_ID = /(?:^|\/)databricks-/;

function providerName(provider: string): string {
  const name = provider.trim();
  const id = name.toLowerCase();
  return ROUTE_NAMES.get(id) ?? MAKER_NAMES.get(id) ?? name;
}

/** Where a model ran, from the providers its source recorded or else from the
 * recorded ID. Null when neither says. */
export function modelRoute(recorded: string, providers: readonly string[] = []): string | null {
  if (providers.length > 0) {
    return [...new Set(providers.map(providerName))].join(", ");
  }
  const id = recorded.trim().toLowerCase();
  const scheme = SCHEME.exec(id)?.[1];
  if (scheme != null) {
    const named = ROUTE_NAMES.get(scheme) ?? MAKER_NAMES.get(scheme);
    if (named != null) {
      return named;
    }
  }
  for (const segment of id.split("/").slice(0, -1)) {
    const named = ROUTE_NAMES.get(segment);
    if (named != null) {
      return named;
    }
  }
  return BEDROCK_ID.test(id) ? "Amazon Bedrock" : DATABRICKS_ID.test(id) ? "Databricks" : null;
}
