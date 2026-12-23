import { afterAll, describe, expect, test } from "bun:test";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { closeDb, openDb } from "../src/db.ts";
import { facets, fileRefs } from "../src/enrich.ts";
import {
  discover,
  discoverSourcePaths,
  INGEST_PIPELINE_REVISION,
  type IngestConfig,
  sync,
} from "../src/ingest.ts";
import type { RouteUsage } from "../src/model-provider.ts";
import { listSessions } from "../src/query.ts";
import {
  mcpBaseName,
  parseVscodeCopilotSession,
  uriPath,
  vscodeModelId,
} from "../src/sources/vscode-copilot.ts";
import { byDimension, totals as statsTotals } from "../src/stats.ts";

const workDir = realpathSync(mkdtempSync(join(tmpdir(), "decant-vscode-copilot-test-")));
afterAll(() => rmSync(workDir, { recursive: true, force: true }));

const fixtureUser = join(import.meta.dir, "..", "fixtures", "vscode-copilot", "User");
const workspaceFixture = join(fixtureUser, "workspaceStorage", "5f3e9c1a");

let caseCounter = 0;
function freshDir(): string {
  caseCounter += 1;
  const dir = join(workDir, `case-${caseCounter}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function write(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function sampleLog(): string {
  return readFileSync(
    join(workspaceFixture, "chatSessions", "vscode-sample-session.jsonl"),
    "utf8",
  );
}

function workspace(): unknown {
  return JSON.parse(readFileSync(join(workspaceFixture, "workspace.json"), "utf8"));
}

function logWith(request: Record<string, unknown>, extra: unknown[] = []): string {
  const initial = {
    kind: 0,
    v: {
      version: 3,
      sessionId: "case-session",
      creationDate: Date.UTC(2026, 9, 6, 8),
      requests: [
        {
          requestId: "request_case",
          timestamp: Date.UTC(2026, 9, 6, 8, 0, 1),
          message: { text: "hello", parts: [] },
          variableData: { variables: [] },
          modelId: "copilot/claude-sonnet-4.5",
          response: [],
          ...request,
        },
      ],
    },
  };
  return `${[initial, ...extra].map((line) => JSON.stringify(line)).join("\n")}\n`;
}

describe("parseVscodeCopilotSession", () => {
  test("normalizes the synthetic mutation-log session", () => {
    const parsed = parseVscodeCopilotSession("fallback", sampleLog(), {
      workspace: workspace() as never,
    });
    const { session } = parsed;
    expect(parsed.issues).toEqual([]);
    expect(session).toMatchObject({
      tool: "vscode_copilot",
      sourceSessionId: "vscode-sample-session",
      projectPath: "/synthetic/vscode-project",
      cwd: "/synthetic/vscode-project",
      gitBranch: "main",
      title: "Fix the README greeting",
      model: "claude-sonnet-4.5",
      reasoningEffort: "high",
      startedAt: "2026-10-06T08:59:30.000Z",
      endedAt: "2026-10-06T09:06:02.000Z",
      reasoningSource: "none",
      estReasoningTokens: 0,
    });
    expect(session.totals).toMatchObject({ input: 25000, output: 1020, cacheRead: 0 });
    expect(session.messages.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "tool",
      "assistant",
      "tool",
      "assistant",
      "tool",
      "assistant",
      "tool",
      "assistant",
      "user",
      "assistant",
      "user",
      "assistant",
      "other",
      "user",
      "other",
    ]);
    expect(session.rawMeta).toMatchObject({ storage: "log", responderUsername: "GitHub Copilot" });
  });

  test("links each tool call to its result by ID and keeps the model's arguments", () => {
    const { session } = parseVscodeCopilotSession("fallback", sampleLog());
    const uses = session.messages.flatMap((message) =>
      message.blocks.filter((block) => block.blockType === "tool_use"),
    );
    const results = session.messages.flatMap((message) =>
      message.blocks.filter((block) => block.blockType === "tool_result"),
    );
    expect(uses.map((block) => [block.toolName, block.toolUseId])).toEqual([
      ["read_file", "toolu_read_1__vscode-1"],
      ["replace_string_in_file", "toolu_edit_2__vscode-2"],
      ["run_in_terminal", "toolu_term_3__vscode-3"],
      ["mcp__docs__search_docs", "toolu_mcp_4__vscode-4"],
    ]);
    expect(uses[1]?.toolInput).toEqual({
      filePath: "/synthetic/vscode-project/README.md",
      oldString: "hello",
      newString: "hello.",
    });
    expect(uses[0]?.calledAt).toBe("2026-10-06T09:00:04.000Z");
    expect(results.map((block) => [block.toolUseId, block.toolResult, block.isError])).toEqual([
      ["toolu_read_1__vscode-1", "# Example\nhello\n", false],
      ["toolu_edit_2__vscode-2", "The file was edited.", false],
      ["toolu_term_3__vscode-3", "1 failing: greeting says hello", true],
      ["toolu_mcp_4__vscode-4", "Greetings end with an exclamation mark.", false],
    ]);
  });

  test("keeps thinking, inline references, and the raw response parts", () => {
    const { session } = parseVscodeCopilotSession("fallback", sampleLog());
    const first = session.messages[1];
    expect(first?.blocks.map((block) => [block.blockType, block.text])).toEqual([
      ["thinking", "The user wants the greeting fixed. Read the file first."],
      ["text", "I'll read README.md first."],
      ["tool_use", null],
    ]);
    expect(first?.raw).toMatchObject({ requestId: "request_aaaa1111" });
    const last = session.messages[9];
    expect(last?.blocks[0]?.text).toContain("I updated README.md to match.");
    expect(session.messages[0]?.raw).toMatchObject({ requestId: "request_aaaa1111" });
    expect(session.messages[0]?.raw).not.toHaveProperty("response");
  });

  test("dates the auto model's turn by the model it routed to", () => {
    const { session } = parseVscodeCopilotSession("fallback", sampleLog());
    const auto = session.messages[11];
    expect(auto).toMatchObject({ role: "assistant", model: "gpt-5.4" });
    expect(auto?.usage).toMatchObject({ input: 13000, output: 120 });
    expect(auto?.timestamp).toBe("2026-10-06T09:02:03.000Z");
  });

  test("records cancellations and failures, and counts a cancellation as an interruption", () => {
    const { session } = parseVscodeCopilotSession("fallback", sampleLog());
    const other = session.messages.filter((message) => message.role === "other");
    expect(other.map((message) => message.blocks[0]?.text)).toEqual([
      "Canceled",
      "Sorry, the synthetic service is unavailable.",
    ]);
    expect(facets(session)).toMatchObject({
      interruptionCount: 1,
      turnCount: 4,
      agentSpawnCount: 0,
    });
  });

  test("reads file references from Copilot's file tools", () => {
    const { session } = parseVscodeCopilotSession("fallback", sampleLog(), {
      workspace: workspace() as never,
    });
    expect(fileRefs(session).map((ref) => [ref.operation, ref.relPath])).toEqual([
      ["read", "README.md"],
      ["edit", "README.md"],
    ]);
  });

  test("parses a whole-file snapshot that has no usage", () => {
    const content = readFileSync(
      join(workspaceFixture, "chatSessions", "vscode-legacy-session.json"),
      "utf8",
    );
    const parsed = parseVscodeCopilotSession("fallback", content);
    expect(parsed.issues).toEqual([]);
    expect(parsed.session.rawMeta).toMatchObject({ storage: "json" });
    expect(parsed.session.totals).toMatchObject({ input: 0, output: 0 });
    expect(parsed.session.messages.every((message) => message.usage == null)).toBe(true);
    const result = parsed.session.messages[2]?.blocks[0];
    expect(result).toMatchObject({
      blockType: "tool_result",
      toolResult: "/synthetic/vscode-project/src/greeting.ts",
    });
    expect(parsed.session.messages[3]?.blocks[0]?.text).toBe("It is defined in greeting.ts.");
  });

  test("an empty window's session has no project", () => {
    const content = readFileSync(
      join(
        fixtureUser,
        "globalStorage",
        "emptyWindowChatSessions",
        "vscode-empty-window-session.jsonl",
      ),
      "utf8",
    );
    const { session } = parseVscodeCopilotSession("fallback", content);
    expect(session).toMatchObject({ projectPath: null, cwd: null, model: "gpt-5.4" });
    expect(session.totals).toMatchObject({ input: 2500, output: 40 });
  });

  test("replays pushes that truncate, sets, and deletes", () => {
    const content = logWith({ response: [{ value: "draft" }] }, [
      { kind: 2, k: ["requests", 0, "response"], i: 0, v: [{ value: "final" }] },
      { kind: 1, k: ["requests", 0, "completionTokens"], v: 7 },
      { kind: 1, k: ["customTitle"], v: "Temporary" },
      { kind: 3, k: ["customTitle"] },
    ]);
    const { session, issues } = parseVscodeCopilotSession("fallback", content);
    expect(issues).toEqual([]);
    expect(session.title).toBe("hello");
    expect(session.messages[1]?.blocks[0]?.text).toBe("final");
    expect(session.messages[1]?.usage).toMatchObject({ input: 0, output: 7 });
  });

  test("reports malformed lines and unknown records without losing the rest", () => {
    const content = `${logWith({ response: [{ value: "kept" }, { kind: "futurePart", x: 1 }] }, [
      { kind: 1, k: ["requests", 4, "modelState"], v: { value: 1 } },
      { kind: 9, k: ["requests"] },
    ])}{not json\n`;
    const { session, issues } = parseVscodeCopilotSession("fallback", content);
    expect(session.messages[1]?.blocks[0]?.text).toBe("kept");
    expect(session.messages[1]?.raw).toMatchObject({ response: [{}, { kind: "futurePart" }] });
    expect(issues.map((issue) => [issue.code, issue.lineNo])).toEqual([
      ["unparsed_line", 2],
      ["unparsed_line", 4],
      ["unknown_record_type", 3],
      ["unknown_record_type", null],
    ]);
    expect(issues[3]?.error).toContain("futurePart");
  });

  test("reports invalid array truncation without throwing or losing later updates", () => {
    const content = logWith({ response: [{ value: "kept" }] }, [
      { kind: 2, k: ["requests", 0, "response"], i: 0.5, v: [{ value: "bad" }] },
      { kind: 1, k: ["requests", 0, "completionTokens"], v: 7 },
    ]);
    const { session, issues } = parseVscodeCopilotSession("fallback", content);
    expect(issues).toMatchObject([{ code: "unparsed_line", lineNo: 2 }]);
    expect(session.messages[1]?.blocks[0]?.text).toBe("kept");
    expect(session.totals.output).toBe(7);
  });

  test("rejects a mutation that would replace the session object's prototype", () => {
    const content = logWith({}, [
      { kind: 1, k: ["__proto__"], v: { customTitle: "inherited title" } },
      { kind: 1, k: ["requests", 0, "completionTokens"], v: 7 },
    ]);
    const { session, issues } = parseVscodeCopilotSession("fallback", content);
    expect(issues).toMatchObject([{ code: "unparsed_line", lineNo: 2 }]);
    expect(session.title).toBe("hello");
    expect(session.totals.output).toBe(7);
  });

  test("rejects an invalid replacement state and preserves later valid updates", () => {
    const content = logWith({ response: [{ value: "kept" }] }, [
      { kind: 0, v: null },
      { kind: 1, k: ["requests", 0, "completionTokens"], v: 7 },
    ]);
    const { session, issues } = parseVscodeCopilotSession("fallback", content);
    expect(issues).toMatchObject([{ code: "unparsed_line", lineNo: 2 }]);
    expect(session.messages[1]?.blocks[0]?.text).toBe("kept");
    expect(session.totals.output).toBe(7);
  });

  test("replays a large response append without a function-argument overflow", () => {
    const content = logWith({}, [
      {
        kind: 2,
        k: ["requests", 0, "response"],
        v: Array.from({ length: 150000 }, () => ({ value: "x" })),
      },
    ]);
    const { session, issues } = parseVscodeCopilotSession("fallback", content);
    expect(issues).toEqual([]);
    expect(session.messages[1]?.blocks[0]?.text?.length).toBe(150000);
  });

  test("falls back to the session file's name when the session has no ID", () => {
    const { session } = parseVscodeCopilotSession("from-name", '{"version":3,"requests":[]}');
    expect(session).toMatchObject({ sourceSessionId: "from-name", messages: [] });
  });

  test("marks a denied tool call as an error", () => {
    const content = logWith({
      response: [
        {
          kind: "toolInvocationSerialized",
          toolId: "run_in_terminal",
          toolCallId: "call_denied",
          isConfirmed: { type: 0 },
          isComplete: true,
          toolSpecificData: { kind: "terminal", commandLine: { original: "rm -rf /tmp/example" } },
          pastTenseMessage: { value: "Skipped `rm -rf /tmp/example`" },
        },
      ],
    });
    const { session } = parseVscodeCopilotSession("fallback", content);
    expect(session.messages[1]?.blocks[0]).toMatchObject({
      toolName: "run_in_terminal",
      toolInput: { command: "rm -rf /tmp/example" },
    });
    expect(session.messages[2]?.blocks[0]).toMatchObject({ isError: true });
  });

  test("keeps the vendor VS Code put before a model that answered", () => {
    const answer = [{ value: "Hello" }];
    const routesOf = (request: Record<string, unknown>) => {
      const { rawMeta } = parseVscodeCopilotSession("case", logWith(request)).session;
      const routes = (rawMeta as { model_routes?: RouteUsage[] }).model_routes;
      return routes?.map(({ model, provider }) => [model, provider]);
    };
    expect(routesOf({ modelId: "copilot/claude-sonnet-4.5", response: answer })).toEqual([
      ["claude-sonnet-4.5", "copilot"],
    ]);
    expect(routesOf({ modelId: "example-vendor/group/example-model", response: answer })).toEqual([
      ["example-model", "example-vendor"],
    ]);
    expect(routesOf({ modelId: "example-model", response: answer })).toBeUndefined();
    expect(routesOf({ modelId: "openrouter/example-model", isCanceled: true })).toBeUndefined();
    expect(
      routesOf({
        modelId: "copilot/gpt-5.6-sol",
        isCanceled: true,
        response: [{ kind: "mcpServersStarting", didStartServerIds: [] }],
        promptTokens: 0,
        completionTokens: 0,
      }),
    ).toBeUndefined();
  });

  test("records no usage for a canceled request that got no answer", () => {
    const { session } = parseVscodeCopilotSession(
      "case",
      logWith({
        modelId: "copilot/openrouter/openai/gpt-5.6-sol",
        isCanceled: true,
        response: [{ kind: "mcpServersStarting", didStartServerIds: [] }],
        promptTokens: 0,
        completionTokens: 0,
      }),
    );
    const replies = session.messages.filter(({ role }) => role === "assistant");
    expect(replies.map(({ usage }) => usage)).toEqual([null]);
  });

  test("does not let canceled requests pick the session's model", () => {
    const request = (id: string, modelId: string, fields: object) => ({
      requestId: id,
      timestamp: 1_790_000_000_000,
      message: { text: "hi", parts: [] },
      modelId,
      ...fields,
    });
    const canceled = { isCanceled: true, promptTokens: 0, completionTokens: 0, response: [] };
    const parse = (...requests: object[]) =>
      parseVscodeCopilotSession(
        "case",
        JSON.stringify({ version: 3, sessionId: "s", creationDate: 1_790_000_000_000, requests }),
      ).session.model;
    const twice = [
      request("r2", "copilot/openrouter/openai/gpt-5.6-sol", canceled),
      request("r3", "copilot/gpt-5.6-sol", canceled),
    ];
    const answered = request("r1", "copilot/gpt-5.4", { response: [{ value: "Hello" }] });
    expect(parse(...twice, answered)).toBe("gpt-5.4");
    expect(parse(...twice)).toBe("openrouter/openai/gpt-5.6-sol");
    const tie = (id: string, modelId: string) =>
      request(id, modelId, {
        response: [{ value: "ok" }],
        promptTokens: 10,
        completionTokens: 1,
      });
    expect(
      parse(
        request("c1", "copilot/openrouter/openai/gpt-5.6-sol", canceled),
        tie("r1", "copilot/gpt-5.4"),
        tie("r2", "copilot/gpt-5.6-sol"),
      ),
    ).toBe("gpt-5.4");
  });

  test("keeps a request that never finished, using its last recorded usage", () => {
    const terminal = (pastTense: string) => ({
      kind: "toolInvocationSerialized",
      toolId: "run_in_terminal",
      toolCallId: "call_term",
      isComplete: true,
      toolSpecificData: { kind: "terminal", commandLine: { original: "ls" } },
      pastTenseMessage: { value: pastTense },
    });
    const content = logWith(
      {
        modelId: "copilot/auto",
        promptTokens: 900,
        completionTokens: 20,
        response: [{ kind: "markdownContent", content: { value: "Looking around." } }],
      },
      [
        { kind: 1, k: ["requests", 0, "modelState"], v: { value: 0 } },
        { kind: 1, k: ["requests", 0, "completionTokens"], v: 70 },
        { kind: 1, k: ["requests", 0, "promptTokens"], v: 1200 },
        {
          kind: 2,
          k: ["requests", 0, "response"],
          i: 1,
          v: [
            {
              kind: "toolInvocationSerialized",
              toolId: "copilot_listDirectory",
              toolCallId: "call_list",
              isComplete: true,
              invocationMessage: { value: "Reading [](file:///synthetic)" },
            },
            {
              kind: "thinking",
              value: "",
              id: "encrypted",
              metadata: { vscodeReasoningDone: true },
            },
            terminal("Running `ls`"),
          ],
        },
        { kind: 2, k: ["requests", 0, "response"], i: 3, v: [terminal("Ran `ls`")] },
      ],
    );
    const { session, issues } = parseVscodeCopilotSession("fallback", content);
    expect(issues).toEqual([]);
    const blocks = session.messages.flatMap((message) => message.blocks);
    expect(blocks.some((block) => block.blockType === "thinking")).toBe(false);
    expect(
      blocks.filter((block) => block.blockType === "tool_use").map((block) => block.toolName),
    ).toEqual(["list_dir", "run_in_terminal"]);
    expect(session.totals).toMatchObject({ input: 1200, output: 70 });
  });
});

describe("VS Code naming helpers", () => {
  test("strips VS Code's MCP prefix from tool names", () => {
    expect(mcpBaseName("mcp_github_create_issue", ["github", null])).toBe("create_issue");
    expect(mcpBaseName("mcp_github2_create_issue", ["github", null])).toBe("create_issue");
    expect(mcpBaseName("mcp_my-very-long-s_list_items", ["My Very Long Server", null])).toBe(
      "list_items",
    );
    expect(mcpBaseName("mcp_other_tool", [null, null])).toBe("tool");
    expect(mcpBaseName("plain_tool", ["x", null])).toBe("plain_tool");
  });

  test("reads model IDs without hosted vendor prefixes while preserving local and alias prefixes", () => {
    expect(vscodeModelId("copilot/claude-sonnet-4.5")).toBe("claude-sonnet-4.5");
    expect(vscodeModelId("copilot/openrouter/openai/gpt-5.6-sol")).toBe(
      "openrouter/openai/gpt-5.6-sol",
    );
    expect(vscodeModelId("copilot/ollama/gpt-5.6-sol")).toBe("ollama/gpt-5.6-sol");
    expect(vscodeModelId("copilot/auto")).toBe("auto");
    expect(vscodeModelId("anthropic/group/claude-opus-4")).toBe("claude-opus-4");
    expect(vscodeModelId("openrouter/openai/gpt-5.6-sol")).toBe("gpt-5.6-sol");
    expect(vscodeModelId("ollama/gpt-5.6-sol")).toBe("ollama/gpt-5.6-sol");
    expect(vscodeModelId("Ollama/gpt-5.6-sol")).toBe("Ollama/gpt-5.6-sol");
    expect(vscodeModelId("ollama/group/gpt-5.6-sol")).toBe("ollama/group/gpt-5.6-sol");
    expect(vscodeModelId("ollama/hf.co/kjarni-ai/Qwen3.5-27B")).toBe(
      "ollama/hf.co/kjarni-ai/Qwen3.5-27B",
    );
    expect(vscodeModelId("ollama/gpt-5.6-sol:cloud")).toBe("ollama/gpt-5.6-sol:cloud");
    expect(vscodeModelId("lmstudio/gpt-5.6-sol")).toBe("lmstudio/gpt-5.6-sol");
    expect(vscodeModelId("hosted_vllm/gpt-5.6-sol")).toBe("hosted_vllm/gpt-5.6-sol");
    expect(vscodeModelId("vllm/glm-5.4")).toBe("vllm/glm-5.4");
    expect(vscodeModelId("openrouter/~openai/gpt-5.6-sol")).toBe("openrouter/~openai/gpt-5.6-sol");
    expect(vscodeModelId("openrouter/auto")).toBe("openrouter/auto");
    expect(vscodeModelId("openrouter/openrouter/auto")).toBe("openrouter/auto");
    expect(vscodeModelId("openrouter/Team/openrouter/auto")).toBe("openrouter/auto");
    expect(vscodeModelId("openrouter/openrouter/free")).toBe("openrouter/free");
    expect(vscodeModelId("gpt-5.4")).toBe("gpt-5.4");
    expect(vscodeModelId("")).toBeNull();
    expect(vscodeModelId("   ")).toBeNull();
  });

  test("does not treat OpenRouter routers as Copilot auto routing", () => {
    for (const modelId of [
      "openrouter/auto",
      "openrouter/openrouter/auto",
      "openrouter/Team/openrouter/auto",
    ]) {
      const { session } = parseVscodeCopilotSession(
        "router",
        logWith({
          modelId,
          response: [{ value: "hello" }],
          result: { metadata: { resolvedModel: "gpt-5.6-sol" } },
        }),
      );
      expect(session.model).toBe("openrouter/auto");
    }
  });

  test("turns serialized URIs into paths", () => {
    expect(uriPath("file:///synthetic/a%20b/c.ts")).toBe("/synthetic/a b/c.ts");
    expect(uriPath("file:///c%3A/synthetic/project")).toBe("c:/synthetic/project");
    expect(uriPath({ scheme: "vscode-remote", path: "/home/example/project" })).toBe(
      "/home/example/project",
    );
    expect(uriPath("not a uri")).toBeNull();
  });
});

describe("VS Code Copilot discovery and ingest", () => {
  function stageUser(root: string): string {
    const userDir = join(root, "Code", "User");
    cpSync(fixtureUser, userDir, { recursive: true });
    return userDir;
  }

  function config(root: string, extra: Partial<IngestConfig> = {}): IngestConfig {
    return {
      claudeDir: join(root, "none", "claude"),
      codexDir: join(root, "none", "codex"),
      ...extra,
    };
  }

  test("finds workspace and empty-window sessions, preferring a session's log", () => {
    const root = freshDir();
    const userDir = stageUser(root);
    const chats = join(userDir, "workspaceStorage", "5f3e9c1a", "chatSessions");
    write(join(chats, "vscode-sample-session.json"), '{"version":3,"requests":[]}');
    write(join(userDir, "workspaceStorage", "5f3e9c1a", "state.json"), "{}");
    write(join(userDir, "globalStorage", "transferredChatSessions", "moved.json"), "{}");
    const found = discover(config(root, { vscodeCopilotDir: userDir }));
    expect(found.map((file) => [file.tool, file.path.slice(userDir.length + 1)])).toEqual([
      ["vscode_copilot", "globalStorage/emptyWindowChatSessions/vscode-empty-window-session.jsonl"],
      ["vscode_copilot", "workspaceStorage/5f3e9c1a/chatSessions/vscode-legacy-session.json"],
      ["vscode_copilot", "workspaceStorage/5f3e9c1a/chatSessions/vscode-sample-session.jsonl"],
    ]);
  });

  test("keeps the most recently written copy of a session moved between windows", () => {
    const root = freshDir();
    const userDir = join(root, "User");
    const older = join(userDir, "globalStorage", "emptyWindowChatSessions", "moved.jsonl");
    const newer = join(userDir, "workspaceStorage", "abc", "chatSessions", "moved.jsonl");
    write(older, logWith({}));
    write(newer, logWith({}));
    utimesSync(older, new Date(2026, 0, 1), new Date(2026, 0, 1));
    utimesSync(newer, new Date(2026, 0, 2), new Date(2026, 0, 2));
    expect(discover(config(root, { vscodeCopilotDir: userDir })).map((file) => file.path)).toEqual([
      newer,
    ]);
  });

  test("reads VS Code Insiders beside VS Code", () => {
    const root = freshDir();
    const stable = join(root, "Code", "User");
    const insiders = join(root, "Code - Insiders", "User");
    write(join(stable, "workspaceStorage", "a", "chatSessions", "one.jsonl"), logWith({}));
    write(join(insiders, "workspaceStorage", "b", "chatSessions", "two.jsonl"), logWith({}));
    const found = discover(
      config(root, { vscodeCopilotDir: stable, vscodeCopilotInsidersDir: insiders }),
    );
    expect(found.map((file) => file.path)).toEqual([
      join(insiders, "workspaceStorage", "b", "chatSessions", "two.jsonl"),
      join(stable, "workspaceStorage", "a", "chatSessions", "one.jsonl"),
    ]);
  });

  test("--path claims chat session files only in VS Code's storage layout", () => {
    const root = freshDir();
    const userDir = stageUser(root);
    const chats = join(userDir, "workspaceStorage", "5f3e9c1a", "chatSessions");
    write(join(chats, "vscode-sample-session.json"), '{"version":3,"requests":[]}');
    write(join(root, "elsewhere", "chatSessions", "x.json"), "{}");
    const files = discoverSourcePaths([join(userDir, "workspaceStorage"), join(root, "elsewhere")]);
    expect(files.map((file) => [file.tool, file.path.slice(root.length + 1)])).toEqual([
      [
        "vscode_copilot",
        "Code/User/workspaceStorage/5f3e9c1a/chatSessions/vscode-legacy-session.json",
      ],
      [
        "vscode_copilot",
        "Code/User/workspaceStorage/5f3e9c1a/chatSessions/vscode-sample-session.jsonl",
      ],
    ]);
  });

  test("explicit storage imports exclude extension journals for default and relocated roots", () => {
    for (const relocated of [false, true]) {
      const root = freshDir();
      const userDir = join(root, relocated ? "relocated" : "User");
      cpSync(fixtureUser, userDir, { recursive: true });
      write(join(userDir, "workspaceStorage", "abc", "extension", "events.jsonl"), "not JSON");
      write(join(userDir, "globalStorage", "extension", "events.jsonl"), "not JSON");
      write(join(userDir, "globalStorage", "extension", "opencode.db"), "not a database");
      const ingestConfig = config(root, { vscodeCopilotDir: userDir, sourcePaths: [userDir] });
      const files = discover(ingestConfig);
      expect(files).toHaveLength(3);
      expect(files.every((file) => file.tool === "vscode_copilot")).toBe(true);
      if (!relocated) expect(discoverSourcePaths([userDir])).toEqual(files);
      const db = openDb(join(root, "archive.db"));
      try {
        expect(sync(db, ingestConfig)).toMatchObject({
          scanned: 3,
          ingested: 3,
          issues: 0,
          failed: 0,
        });
      } finally {
        closeDb(db);
      }
    }
  });

  test("ingests sessions, and a session with no usage shows cost as unavailable", () => {
    const root = freshDir();
    const userDir = stageUser(root);
    const db = openDb(join(root, "archive.db"));
    try {
      const ingestConfig = config(root, { vscodeCopilotDir: userDir });
      expect(sync(db, ingestConfig)).toMatchObject({
        scanned: 3,
        ingested: 3,
        issues: 0,
        failed: 0,
      });
      expect(sync(db, ingestConfig)).toMatchObject({ scanned: 3, ingested: 0, skipped: 3 });
      const sessions = new Map(
        listSessions(db).map((session) => [session.source_session_id, session]),
      );
      expect(sessions.get("vscode-sample-session")).toMatchObject({
        tool: "vscode_copilot",
        project_path: "/synthetic/vscode-project",
        usage_available: true,
        total_input_tokens: 25000,
        total_output_tokens: 1020,
      });
      expect(sessions.get("vscode-sample-session")?.estimated_cost_usd).toBeGreaterThan(0);
      expect(sessions.get("vscode-legacy-session")).toMatchObject({
        usage_available: false,
        estimated_cost_usd: 0,
      });
      expect(statsTotals(db, { source: "vscode_copilot" })).toMatchObject({
        sessions: 3,
        usage_sessions: 2,
      });
    } finally {
      closeDb(db);
    }
  });

  test("keeps local-runtime and moving-alias VS Code models unpriced and separate from hosted rows", () => {
    const root = freshDir();
    const userDir = join(root, "Code", "User");
    const chats = join(userDir, "globalStorage", "emptyWindowChatSessions");
    const writeSession = (id: string, modelId: string, extra: Record<string, unknown> = {}) =>
      write(
        join(chats, `${id}.jsonl`),
        logWith({
          requestId: `req-${id}`,
          modelId,
          promptTokens: 1_000_000,
          completionTokens: 100_000,
          response: [{ value: `answer from ${id}` }],
          ...extra,
        }).replace('"sessionId":"case-session"', `"sessionId":"${id}"`),
      );
    writeSession("hosted", "copilot/gpt-5.6-sol");
    writeSession("local-ollama", "ollama/gpt-5.6-sol");
    writeSession("local-lmstudio", "lmstudio/gpt-5.6-sol");
    writeSession("ollama-cloud", "ollama/gpt-5.6-sol:cloud");
    writeSession("moving-alias", "openrouter/~openai/gpt-5.6-sol");
    writeSession("nested-router-resolved", "openrouter/openrouter/auto", {
      result: { metadata: { resolvedModel: "gpt-5.6-sol" } },
    });
    writeSession("grouped-router-plain", "openrouter/Team/openrouter/auto");
    writeSession("nested-free-router", "openrouter/openrouter/free");
    writeSession("copilot-auto", "copilot/auto");

    const db = openDb(join(root, "archive.db"));
    try {
      const ingestConfig = config(root, { vscodeCopilotDir: userDir });
      expect(sync(db, ingestConfig)).toMatchObject({
        scanned: 9,
        ingested: 9,
        issues: 0,
        failed: 0,
      });

      const byId = new Map(listSessions(db).map((s) => [s.source_session_id, s]));
      expect(byId.get("hosted")?.estimated_cost_usd).toBeGreaterThan(0);
      expect(byId.get("ollama-cloud")?.estimated_cost_usd).toBeCloseTo(
        byId.get("hosted")?.estimated_cost_usd ?? 0,
        10,
      );
      expect(byId.get("local-ollama")).toMatchObject({
        model: "ollama/gpt-5.6-sol",
        estimated_cost_usd: 0,
        model_routes: [{ model: "ollama/gpt-5.6-sol", provider: "ollama" }],
      });
      expect(byId.get("local-lmstudio")).toMatchObject({
        model: "lmstudio/gpt-5.6-sol",
        estimated_cost_usd: 0,
        model_routes: [{ model: "lmstudio/gpt-5.6-sol", provider: "lmstudio" }],
      });
      expect(byId.get("moving-alias")).toMatchObject({
        model: "openrouter/~openai/gpt-5.6-sol",
        estimated_cost_usd: 0,
        model_routes: [{ model: "openrouter/~openai/gpt-5.6-sol", provider: "openrouter" }],
      });
      expect(byId.get("nested-router-resolved")).toMatchObject({
        model: "openrouter/auto",
        estimated_cost_usd: 0,
        model_routes: [{ model: "openrouter/auto", provider: "openrouter" }],
      });
      expect(byId.get("grouped-router-plain")).toMatchObject({
        model: "openrouter/auto",
        estimated_cost_usd: 0,
        model_routes: [{ model: "openrouter/auto", provider: "openrouter" }],
      });
      expect(byId.get("nested-free-router")).toMatchObject({
        model: "openrouter/free",
        estimated_cost_usd: 0,
        model_routes: [{ model: "openrouter/free", provider: "openrouter" }],
      });
      expect(byId.get("copilot-auto")).toMatchObject({
        model: "auto",
        estimated_cost_usd: 0,
      });

      // Model filter for hosted GPT-5.6 Sol matches only hosted + ollama:cloud, never local builds, aliases, or routers.
      expect(
        listSessions(db, { model: "gpt-5.6-sol" })
          .map((s) => s.source_session_id)
          .sort(),
      ).toEqual(["hosted", "ollama-cloud"]);
      expect(
        listSessions(db, { model: "ollama/gpt-5.6-sol" }).map((s) => s.source_session_id),
      ).toEqual(["local-ollama"]);
      expect(
        listSessions(db, { model: "openrouter/auto" })
          .map((s) => s.source_session_id)
          .sort(),
      ).toEqual(["grouped-router-plain", "nested-router-resolved"]);
      expect(listSessions(db, { model: "auto" }).map((s) => s.source_session_id)).toEqual([
        "copilot-auto",
      ]);

      // Breakdown keeps hosted GPT-5.6 Sol, local builds, moving aliases, OpenRouter routers, and Copilot auto apart.
      const rows = new Map(byDimension(db, "model").map((row) => [row.key, row]));
      expect([...rows.keys()].sort()).toEqual([
        "auto",
        "gpt-5.6-sol",
        "lmstudio/gpt-5.6-sol",
        "ollama/gpt-5.6-sol",
        "openrouter/auto",
        "openrouter/free",
        "~openai/gpt-5.6-sol",
      ]);
      expect(rows.get("gpt-5.6-sol")?.sessions).toBe(2);
      expect(rows.get("openrouter/auto")?.sessions).toBe(2);
      expect(rows.get("openrouter/auto")?.estimated_cost_usd).toBe(0);
      expect(rows.get("openrouter/free")?.estimated_cost_usd).toBe(0);
      expect(rows.get("ollama/gpt-5.6-sol")?.estimated_cost_usd).toBe(0);
      expect(rows.get("lmstudio/gpt-5.6-sol")?.estimated_cost_usd).toBe(0);
      expect(rows.get("~openai/gpt-5.6-sol")?.estimated_cost_usd).toBe(0);

      // Simulate an archive written at the previous ingest revision with the old stripped model ID.
      db.query(
        "UPDATE session SET model = 'gpt-5.6-sol', estimated_cost_usd = 99 WHERE source_session_id = 'local-ollama'",
      ).run();
      db.query("UPDATE ingest_source SET ingest_revision = ?1").run(INGEST_PIPELINE_REVISION - 1);
      expect(sync(db, ingestConfig)).toMatchObject({ scanned: 9, ingested: 9, failed: 0 });
      expect(
        listSessions(db, { model: "ollama/gpt-5.6-sol" }).map((s) => ({
          id: s.source_session_id,
          model: s.model,
          cost: s.estimated_cost_usd,
        })),
      ).toEqual([{ id: "local-ollama", model: "ollama/gpt-5.6-sol", cost: 0 }]);
    } finally {
      closeDb(db);
    }
  });
});

test("unknown response part diagnostics hide non-identifier labels", () => {
  const secret = "SYNTHETIC_SECRET_TOKEN";
  const { issues } = parseVscodeCopilotSession(
    "privacy",
    logWith({ response: [{ kind: `${secret} invalid` }] }),
  );
  expect(issues).toHaveLength(1);
  expect(issues[0]?.error).toContain("(unprintable type)");
  expect(JSON.stringify(issues)).not.toContain(secret);
});
