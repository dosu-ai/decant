import type { ReactNode } from "react";
import { canonicalModelId, modelLabel } from "../model-identity.ts";
import { Popover } from "./common.tsx";
import { effortDisplayLabel, effortTooltip } from "./effort.ts";
import { capitalize, formatInt } from "./format.ts";
import { BrandMark } from "./icons.tsx";
import { ModelRoutes, modelRouteLines, type RecordedId } from "./model-routes.tsx";
import { stripMarkupTags } from "./session-title.ts";
import type { BadgeTone, BrandIconName } from "./types.ts";

export function Badge({
  children,
  className,
  mono = false,
  title,
  tone = "neutral",
}: {
  children: ReactNode;
  className?: string;
  mono?: boolean;
  title?: string;
  tone?: BadgeTone;
}) {
  return (
    <span
      className={`badge tone-${tone}${mono ? " is-mono" : ""}${className ? ` ${className}` : ""}`}
      title={title}
    >
      {children}
    </span>
  );
}

const TOOL_LABELS: Record<string, string> = {
  claude_code: "Claude",
  codex: "Codex",
  gemini: "Gemini",
  opencode: "OpenCode",
  cursor: "Cursor",
  copilot: "Copilot",
  vscode_copilot: "Copilot Chat",
  atif: "ATIF",
  hermes: "Hermes",
  pi: "Pi",
};

export function toolLabel(tool: string): string {
  return TOOL_LABELS[tool] ?? tool;
}

export function ToolBadge({ tool }: { tool: string | null | undefined }) {
  if (tool === "claude_code") {
    return (
      <Badge tone="claude">
        <BrandMark name="claude" />
        {toolLabel(tool)}
      </Badge>
    );
  }
  if (tool === "codex") {
    return (
      <Badge tone="openai">
        <BrandMark name="openai" />
        {toolLabel(tool)}
      </Badge>
    );
  }
  if (tool === "gemini") {
    return (
      <Badge tone="gemini">
        <BrandMark name="gemini" />
        {toolLabel(tool)}
      </Badge>
    );
  }
  if (tool === "opencode") {
    return (
      <Badge tone="opencode">
        <BrandMark name="opencode" />
        {toolLabel(tool)}
      </Badge>
    );
  }
  if (tool === "cursor") {
    return (
      <Badge tone="accent">
        <BrandMark name="cursor" />
        {toolLabel(tool)}
      </Badge>
    );
  }
  if (tool === "copilot") {
    return (
      <Badge tone="accent">
        <BrandMark name="copilot" />
        {toolLabel(tool)}
      </Badge>
    );
  }
  if (tool === "vscode_copilot") {
    return (
      <Badge tone="accent">
        <BrandMark name="copilot" />
        {toolLabel(tool)}
      </Badge>
    );
  }
  if (tool === "atif") {
    return <Badge tone="info">{toolLabel(tool)}</Badge>;
  }
  // No brand mark: Decant ships only marks published under an open license.
  if (tool === "hermes" || tool === "pi") {
    return <Badge tone="accent">{toolLabel(tool)}</Badge>;
  }
  return <Badge>{tool ?? "-"}</Badge>;
}

function modelRecordings(
  model: string | null | undefined,
  providers: readonly (string | null)[],
): RecordedId[] {
  return model == null
    ? []
    : (providers.length > 0 ? providers : [null]).map((provider) => ({
        model: model.trim(),
        provider,
      }));
}

export function ModelBadge({
  model,
  providers = [],
  recorded = modelRecordings(model, providers),
}: {
  model: string | null | undefined;
  /** The providers the source recorded for `model`, null where it named none. */
  providers?: readonly (string | null)[];
  /** Every ID a breakdown row counts, in place of `model` alone. */
  recorded?: readonly RecordedId[];
}) {
  const label = displayModelLabel(model);
  if (model == null || label == null) {
    return <span className="faint">-</span>;
  }
  const id = canonicalModelId(stripMarkupTags(model));
  const tone = brandTone(id);
  const theme = modelTheme(id);
  const icon = modelBrandIcon(id, tone);
  const badge = (
    <Badge mono tone={tone} className={theme == null ? undefined : `model-${theme}`}>
      {icon == null ? null : <BrandMark name={icon} />}
      <span className="model-label">{label}</span>
    </Badge>
  );
  if (recorded.length === 0) {
    return badge;
  }
  const lines = modelRouteLines(recorded);
  return (
    <Popover content={<ModelRoutes lines={lines} />} label={`Where ${label} ran`}>
      {(popoverProps) => (
        <button
          {...popoverProps}
          className={`badge-button model-badge${lines.length > 1 ? " has-routes" : ""}`}
          type="button"
        >
          {badge}
        </button>
      )}
    </Popover>
  );
}

export type ModelTheme = "astra" | "sol" | "luna";

const THEMED_MODEL = /^gpt-(?:5\.6|6(?:\.\d+)?)-(astra|sol|luna)$/;

export function modelTheme(id: string): ModelTheme | null {
  return (THEMED_MODEL.exec(id)?.[1] as ModelTheme | undefined) ?? null;
}

export function EffortBadge({
  effort,
  labeled = false,
  levels = [],
}: {
  effort: string | null | undefined;
  labeled?: boolean;
  levels?: string[];
}) {
  const label = effort?.trim().toLowerCase();
  const displayLabel = effortDisplayLabel(effort, labeled);
  if (label == null || label === "") {
    return (
      <span className="faint" title={effortTooltip(effort, levels)}>
        {displayLabel}
      </span>
    );
  }
  return (
    <Badge
      mono
      title={effortTooltip(effort, levels) ?? effortDisplayLabel(effort)}
      tone={label === "mixed" ? "warning" : "info"}
    >
      {displayLabel}
    </Badge>
  );
}

export function ThinkingBadge({ tokens, source }: { tokens: number; source: string | null }) {
  const observed =
    source === "inferred"
      ? `Reasoning estimated from output: ~${formatInt(tokens)} tokens`
      : `Extended thinking observed: ${formatInt(tokens)} reported reasoning tokens`;
  return (
    <Badge
      mono
      title={`${observed}. This source does not record a discrete effort level.`}
      tone="info"
    >
      thinking on
    </Badge>
  );
}

export function ReasoningBadge({
  effort,
  levels,
  totalReasoningTokens,
  reasoningSource,
  labeled = false,
}: {
  effort: string | null | undefined;
  levels: string[];
  totalReasoningTokens: number;
  reasoningSource: string | null;
  labeled?: boolean;
}) {
  if ((effort ?? "").trim() === "" && totalReasoningTokens > 0) {
    return <ThinkingBadge tokens={totalReasoningTokens} source={reasoningSource} />;
  }
  return <EffortBadge effort={effort} labeled={labeled} levels={levels} />;
}

export function displayModelLabel(model: string | null | undefined): string | null {
  if (model == null) {
    return null;
  }
  const trimmed = model.trim();
  if (trimmed === "") {
    return null;
  }
  const tagOnly = trimmed.match(/^<([a-z][a-z0-9_-]*)>$/i);
  if (tagOnly != null) {
    return capitalize((tagOnly[1] ?? "").replace(/[-_]+/g, " "));
  }
  const stripped = stripMarkupTags(trimmed);
  if (stripped === "") {
    return null;
  }
  return modelLabel(stripped);
}

export function modelBrandIcon(model: string, tone: BadgeTone): BrandIconName | null {
  if (tone === "openai") {
    return "openai";
  }
  if (tone === "claude") {
    return model.toLowerCase().includes("anthropic") && !model.toLowerCase().includes("claude")
      ? "anthropic"
      : "claude";
  }
  if (tone === "gemini") {
    return "gemini";
  }
  if (tone === "zai") {
    return "zai";
  }
  if (tone === "meta") {
    return "meta";
  }
  return null;
}

export function brandTone(model: string | null | undefined): BadgeTone {
  const normalized = (model ?? "").toLowerCase();
  if (
    normalized.includes("claude") ||
    normalized.includes("anthropic") ||
    normalized.includes("opus") ||
    normalized.includes("sonnet") ||
    normalized.includes("haiku")
  ) {
    return "claude";
  }
  if (
    normalized.includes("gpt") ||
    normalized.includes("openai") ||
    normalized.includes("codex") ||
    /(?:^|\/)(?:o\d(?:$|-)|(?:davinci|babbage)-002$)/.test(normalized)
  ) {
    return "openai";
  }
  if (normalized.includes("gemini") || normalized.includes("gemma")) {
    return "gemini";
  }
  if (/(?:^|\/)glm-/.test(normalized)) {
    return "zai";
  }
  if (/(?:^|\/)muse-/.test(normalized)) {
    return "meta";
  }
  return "neutral";
}

export function toneName(tone: string | null | undefined): BadgeTone {
  return tone === "success" ||
    tone === "warning" ||
    tone === "danger" ||
    tone === "info" ||
    tone === "accent"
    ? tone
    : "neutral";
}

export function providerIdentity(tool: string): {
  key: "assistant" | "claude" | "openai" | "gemini" | "opencode";
  label: string;
  tone: BadgeTone;
  icon: BrandIconName | null;
} {
  if (tool === "claude_code") {
    return { key: "claude", label: "Claude", tone: "claude", icon: "claude" };
  }
  if (tool === "codex") {
    return { key: "openai", label: "Codex", tone: "openai", icon: "openai" };
  }
  if (tool === "gemini") {
    return { key: "gemini", label: "Gemini", tone: "gemini", icon: "gemini" };
  }
  if (tool === "opencode") {
    return { key: "opencode", label: "OpenCode", tone: "opencode", icon: "opencode" };
  }
  if (tool === "cursor") {
    return { key: "assistant", label: "Cursor", tone: "accent", icon: "cursor" };
  }
  if (tool === "copilot") {
    return { key: "assistant", label: "Copilot", tone: "accent", icon: "copilot" };
  }
  if (tool === "vscode_copilot") {
    return { key: "assistant", label: "Copilot Chat", tone: "accent", icon: "copilot" };
  }
  if (tool === "atif") {
    return { key: "assistant", label: "Agent", tone: "info", icon: null };
  }
  if (tool === "hermes") {
    return { key: "assistant", label: "Hermes", tone: "accent", icon: null };
  }
  if (tool === "pi") {
    return { key: "assistant", label: "Pi", tone: "accent", icon: null };
  }
  return { key: "assistant", label: "Assistant", tone: "accent", icon: null };
}
