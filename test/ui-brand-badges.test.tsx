import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { displayModelLabel, ModelBadge, providerIdentity, ToolBadge } from "../src/ui/badges.tsx";
import { PaletteSessionMeta } from "../src/ui/command-palette-view.tsx";
import { TranscriptBlock } from "../src/ui/transcript.tsx";
import { DosuProvenanceBadge } from "../src/ui/views/sessions.tsx";

describe("model labels", () => {
  test("shows only the model, as a button that opens its route", () => {
    for (const [id, label, theme] of [
      ["gpt-6.3-astra", "GPT-6.3 Astra", "astra"],
      ["OpenAI:GPT-6.3-ASTRA", "GPT-6.3 Astra", "astra"],
      ["openai/gpt-6.2-astra", "GPT-6.2 Astra", "astra"],
      ["gpt-6.2-sol", "GPT-6.2 Sol", "sol"],
      ["gpt-6-luna", "GPT-6 Luna", "luna"],
      ["gpt-5.6-sol", "GPT-5.6 Sol", "sol"],
      ["openrouter/openai/gpt-5.6-sol", "GPT-5.6 Sol", "sol"],
      ["gpt-5.6-sol:nitro", "GPT-5.6 Sol", "sol"],
    ] as const) {
      const html = renderToStaticMarkup(<ModelBadge model={id} />);
      expect(html).toContain('type="button"');
      expect(html).toContain('aria-haspopup="dialog"');
      expect(html).toContain('aria-expanded="false"');
      expect(Array.from(html.matchAll(/>([^<]+)</g), (match) => match[1])).toEqual([label]);
      expect(html).not.toContain("has-routes");
      expect(html).toContain(`model-${theme}`);
      expect(html).toContain('class="brand-mark"');
      expect(html).toContain(`<span class="model-label">${label}</span>`);
    }
  });

  test("every OpenAI model has the OpenAI logo", () => {
    for (const id of ["o1", "openai/o4-mini", "o4-mini-deep-research", "davinci-002", "gpt-4.1"]) {
      expect(renderToStaticMarkup(<ModelBadge model={id} />)).toContain('class="brand-mark"');
    }
    expect(renderToStaticMarkup(<ModelBadge model="olmo-3" />)).not.toContain("brand-mark");
  });

  test("keeps variants distinct and strips transcript markup", () => {
    expect(displayModelLabel("gpt-6.3-astra-preview")).toBe("GPT-6.3 Astra Preview");
    expect(displayModelLabel("custom-gpt-6.3-astra")).toBe("custom-gpt-6.3-astra");
    expect(displayModelLabel("<model>gpt-6.3-astra</model>")).toBe("GPT-6.3 Astra");
    expect(displayModelLabel("  ")).toBeNull();
  });

  test("marks a badge only when its model came through more than one route", () => {
    const badge = (...ids: string[]) =>
      renderToStaticMarkup(
        <ModelBadge
          model="claude-opus-5-6"
          recorded={ids.map((model) => ({ model, provider: null }))}
        />,
      );
    expect(badge("claude-opus-5-6", "claude-opus-5-6[1m]")).not.toContain("has-routes");
    expect(badge("claude-opus-5-6", "openrouter/anthropic/claude-opus-5.6")).toContain(
      "has-routes",
    );
  });

  test("a row with no recorded ID has nothing to open", () => {
    const html = renderToStaticMarkup(<ModelBadge model="(unknown)" recorded={[]} />);
    expect(html).toContain("(unknown)");
    expect(html).not.toContain("<button");
  });

  test("palette highlights still point to the family name after formatting", () => {
    const html = renderToStaticMarkup(
      <PaletteSessionMeta
        highlights={{ model: [[8, 13]] }}
        row={{
          id: 1,
          model: "gpt-6.3-astra",
          project: null,
          started_at: null,
          title: null,
          tool: "codex",
        }}
      />,
    );
    expect(html).toContain("<span>GPT-6.3 </span><mark>Astra</mark>");
  });
});

describe("source and provenance marks", () => {
  test("Cursor has a brand mark in source badges and assistant turns", () => {
    const html = renderToStaticMarkup(<ToolBadge tool="cursor" />);
    expect(html).toContain('class="brand-mark"');
    expect(html).toContain("<path d=");
    expect(html).toContain("Cursor");
    expect(providerIdentity("cursor").icon).toBe("cursor");
  });

  test("Copilot Chat in VS Code has a brand mark in source badges and assistant turns", () => {
    const html = renderToStaticMarkup(<ToolBadge tool="vscode_copilot" />);
    expect(html).toContain('class="brand-mark"');
    expect(html).toContain("Copilot Chat");
    expect(providerIdentity("vscode_copilot")).toEqual({
      key: "assistant",
      label: "Copilot Chat",
      tone: "accent",
      icon: "copilot",
    });
  });

  test("Hermes Agent has a labeled badge without a brand mark", () => {
    const html = renderToStaticMarkup(<ToolBadge tool="hermes" />);
    expect(html).not.toContain('class="brand-mark"');
    expect(html).toContain("Hermes");
    expect(providerIdentity("hermes")).toEqual({
      key: "assistant",
      label: "Hermes",
      tone: "accent",
      icon: null,
    });
  });

  test("Pi has a labeled badge without a brand mark", () => {
    const html = renderToStaticMarkup(<ToolBadge tool="pi" />);
    expect(html).not.toContain('class="brand-mark"');
    expect(html).toContain("Pi");
    expect(providerIdentity("pi")).toEqual({
      key: "assistant",
      label: "Pi",
      tone: "accent",
      icon: null,
    });
  });

  test("GitHub Copilot CLI has a brand mark in source badges and assistant turns", () => {
    const html = renderToStaticMarkup(<ToolBadge tool="copilot" />);
    expect(html).toContain('class="brand-mark"');
    expect(html).toContain("<path d=");
    expect(html).toContain("Copilot");
    expect(providerIdentity("copilot")).toEqual({
      key: "assistant",
      label: "Copilot",
      tone: "accent",
      icon: "copilot",
    });
  });

  test("Dosu session evidence has an accessible logo with no visible label", () => {
    const html = renderToStaticMarkup(
      <DosuProvenanceBadge session={{ dosu_mcp_direct_calls: 2, dosu_mcp_tree_calls: 5 }} />,
    );
    expect(html).toContain('aria-label="Optimized with Dosu; Dosu MCP used 5 times"');
    expect(html).toContain('tabindex="0"');
    expect(html).toContain('<img alt=""');
    expect(html).toMatch(/<a\b[^>]*><img\b[^>]*\/><\/a>$/);
    expect(
      renderToStaticMarkup(
        <DosuProvenanceBadge session={{ dosu_mcp_direct_calls: 0, dosu_mcp_tree_calls: 0 }} />,
      ),
    ).toBe("");
  });

  test("Dosu tool calls keep their logo and name without a visible optimization claim", () => {
    const html = renderToStaticMarkup(
      <TranscriptBlock
        block={{
          ordinal: 0,
          block_type: "tool_use",
          text: null,
          tool_name: "mcp__dosu__read_knowledge",
          tool_use_id: "synthetic-call",
          tool_input: null,
          tool_result: null,
        }}
      />,
    );
    expect(html).toContain('aria-label="Dosu MCP tool call"');
    expect(html).toContain('class="dosu-tool-mark"');
    expect(html).toContain("mcp__dosu__read_knowledge");
    expect(html).not.toContain("Optimized");
  });
});
