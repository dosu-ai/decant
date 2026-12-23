import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db.ts";
import { upsertSession } from "../src/ingest.ts";
import {
  getSession,
  getSessionOutline,
  getSessionSummary,
  type ListFilter,
  listProjects,
  listSessions,
  listToolCalls,
  search,
  searchPage,
  sessionIngestIssues,
  sessionSearchIndex,
} from "../src/query.ts";
import { SEARCH_MATCH_END, SEARCH_MATCH_START } from "../src/search-query.ts";
import { setSessionUserState } from "../src/session-user-state.ts";
import { parseClaudeSession } from "../src/sources/claude.ts";
import { mcpUsage, toolUsage } from "../src/stats.ts";
import { preview } from "../src/tools.ts";
import { syntheticOpenCodeSession } from "./opencode-session.ts";

const workDir = mkdtempSync(join(tmpdir(), "decant-query-test-"));
afterAll(() => rmSync(workDir, { recursive: true, force: true }));

let dbCounter = 0;
function recordIngestIssueAsSyncDoes(
  db: Database,
  issue: {
    sourcePath: string | null;
    error: string;
    code: string;
    lineNo?: number;
    rawLine?: string;
  },
): void {
  db.query(
    `INSERT INTO ingest_issue (source_path, line_no, error, raw_line, code, created_at)
     VALUES (?1, ?2, ?3, ?4, ?5, datetime('now'))`,
  ).run(issue.sourcePath, issue.lineNo ?? null, issue.error, issue.rawLine ?? null, issue.code);
}

function freshDb(): Database {
  dbCounter += 1;
  return openDb(join(workDir, `query-${dbCounter}.db`));
}

function seeded(): Database {
  const db = freshDb();
  const content = readFileSync(
    join(import.meta.dir, "..", "fixtures", "claude", "sample.jsonl"),
    "utf8",
  );
  const parsed = parseClaudeSession("sess-claude-1", content);
  upsertSession(db, parsed, "/x.jsonl", 1, 2, "h");
  return db;
}

describe("query reads", () => {
  test("the model filter finds a model by any recorded ID or by its name", () => {
    const db = freshDb();
    db.exec(`
      INSERT INTO session(id, tool, source_session_id, model, started_at, is_subagent)
      VALUES
        (1, 'codex', 'plain', 'gpt-5.6-sol', '2026-05-03T10:00:00.000Z', 0),
        (2, 'opencode', 'router', 'openrouter/openai/gpt-5.6-sol', '2026-05-03T09:00:00.000Z', 0),
        (3, 'opencode', 'local', 'gpt-5.6-sol:q4_K_M', '2026-05-03T08:00:00.000Z', 0),
        (4, 'opencode', 'mini', 'gpt-5.4-mini', '2026-05-03T07:00:00.000Z', 0),
        (5, 'cursor', 'none', NULL, '2026-05-03T06:00:00.000Z', 0),
        (6, 'opencode', 'local-lower', 'gpt-5.6-sol:q4_k_m', '2026-05-03T05:00:00.000Z', 0),
        (7, 'opencode', 'named', 'GPT-5.4 mini', '2026-05-03T04:00:00.000Z', 0),
        (8, 'opencode', 'lab', 'MyLab/Atlas', '2026-05-03T03:00:00.000Z', 0),
        (9, 'opencode', 'lab-lower', 'mylab/atlas', '2026-05-03T02:00:00.000Z', 0);
      INSERT INTO message(session_id, seq, role, raw)
      SELECT id, 0, 'user', '{}' FROM session;
    `);
    const found = (model: string) => listSessions(db, { model }).map((row) => row.id);
    for (const spelling of [
      "gpt-5.6-sol",
      "openrouter/openai/gpt-5.6-sol",
      "gpt-5.6-sol:nitro",
      "GPT-5.6 Sol",
    ]) {
      expect(found(spelling), spelling).toEqual([1, 2]);
    }
    expect(found("gpt-5.6-sol:q4_K_M")).toEqual([3]);
    expect(found("gpt-5.6-sol:q4_k_m")).toEqual([6]);
    expect(found("MyLab/Atlas")).toEqual([8]);
    expect(found("gpt-5.4 MINI")).toEqual([4, 7]);
    expect(found("gpt-5.4")).toEqual([]);
    expect(found("")).toEqual([5]);
    expect(listSessions(db, { model: "gpt-5.6-sol" })[1]?.model).toBe(
      "openrouter/openai/gpt-5.6-sol",
    );
    db.close();
  });

  test("derives archive visibility through ancestry while preserving direct child state", () => {
    const db = seeded();
    const root = listSessions(db)[0];
    if (root == null) {
      throw new Error("seeded root must exist");
    }
    const archivedChildId = 0;
    const inheritedChildId = root.id + 1;
    db.exec(`
      UPDATE session
      SET is_archived = 1
      WHERE id = ${root.id};
      INSERT INTO session(
        id, tool, source_session_id, project_id, title, started_at,
        is_subagent, parent_session_id, estimated_cost_usd
      )
      SELECT ${archivedChildId}, 'codex', 'archived-child', project_id, 'Archived child',
             '2026-05-01T10:00:30.000Z', 1, id, 2.5
      FROM session WHERE id = ${root.id}
      UNION ALL
      SELECT ${inheritedChildId}, 'codex', 'inherited-child', project_id, 'Inherited child',
             '2026-05-01T10:00:31.000Z', 1, id, 3.5
      FROM session WHERE id = ${root.id};
      INSERT INTO message(id, session_id, seq, role, raw)
      VALUES
        (9001, ${archivedChildId}, 0, 'user', '{}'),
        (9002, ${inheritedChildId}, 0, 'user', '{}');
      INSERT INTO block(message_id, session_id, ordinal, type, text)
      VALUES
        (9001, ${archivedChildId}, 0, 'text', 'archivedtreeneedle'),
        (9002, ${inheritedChildId}, 0, 'text', 'inheritedtreeneedle');
      INSERT INTO tool_call(session_id, message_id, ordinal, tool_kind, tool_name)
      VALUES
        (${archivedChildId}, 9001, 0, 'builtin', 'ArchivedTreeTool'),
        (${inheritedChildId}, 9002, 0, 'builtin', 'InheritedTreeTool');
    `);

    expect(setSessionUserState(db, archivedChildId, "archived")).toBe(true);
    expect(listSessions(db, { includeNestedSubagents: true })[0]).toMatchObject({
      id: root.id,
      subagent_count: 1,
      subagents: [expect.objectContaining({ id: inheritedChildId, user_state: null })],
    });
    expect(searchPage(db, "archivedtreeneedle", { includeSubagents: true }).total).toBe(0);
    expect(listToolCalls(db, { tool: "ArchivedTreeTool" }).total).toBe(0);

    expect(setSessionUserState(db, root.id, "archived")).toBe(true);
    expect(listSessions(db)).toEqual([]);
    expect(getSession(db, root.id)?.summary).toMatchObject({
      user_state: "archived",
      is_user_archived: true,
      is_archived: true,
    });
    expect(listProjects(db)[0]).toMatchObject({
      sessions: 0,
      estimated_cost_usd: 0,
      session_tools: [],
    });

    const archived = listSessions(db, {
      includeArchived: true,
      includeNestedSubagents: true,
    });
    expect(archived).toHaveLength(1);
    expect(archived[0]).toMatchObject({
      id: root.id,
      is_archived: true,
      user_state: "archived",
      is_user_archived: true,
      subagent_count: 2,
    });
    const archivedChildren = archived[0]?.subagents ?? [];
    expect(archivedChildren.find((session) => session.id === archivedChildId)).toMatchObject({
      user_state: "archived",
      is_user_archived: true,
    });
    expect(archivedChildren.find((session) => session.id === inheritedChildId)).toMatchObject({
      user_state: null,
      is_user_archived: true,
    });

    expect(setSessionUserState(db, root.id, "visible")).toBe(true);
    expect(listSessions(db, { includeNestedSubagents: true })[0]).toMatchObject({
      id: root.id,
      is_archived: true,
      user_state: null,
      is_user_archived: false,
      subagent_count: 1,
      subagents: [
        expect.objectContaining({
          id: inheritedChildId,
          user_state: null,
          is_user_archived: false,
        }),
      ],
    });
    expect(searchPage(db, "archivedtreeneedle", { includeSubagents: true }).total).toBe(0);
    expect(searchPage(db, "inheritedtreeneedle", { includeSubagents: true }).total).toBe(1);
    expect(listToolCalls(db, { tool: "ArchivedTreeTool" }).total).toBe(0);
    expect(listToolCalls(db, { tool: "InheritedTreeTool" }).total).toBe(1);
    expect(getSession(db, archivedChildId)?.summary).toMatchObject({
      user_state: "archived",
      is_user_archived: true,
    });
    db.close();
  });

  test("search pages through more than one page of hits without repeating or dropping any", () => {
    const db = freshDb();
    db.exec(`
      INSERT INTO session(id, tool, source_session_id, title, started_at)
      VALUES (1, 'codex', 'paged', 'Paged', '2026-05-01T10:00:00Z');
      INSERT INTO message(id, session_id, seq, role, raw) VALUES (1, 1, 0, 'user', '{}');
    `);
    const insert = db.prepare(
      "INSERT INTO block(message_id, session_id, ordinal, type, text) VALUES (1, 1, ?, 'text', ?)",
    );
    for (let index = 0; index < 230; index += 1) {
      insert.run(index, `pagedneedle entry ${index}`);
    }

    const pages = [0, 100, 200].flatMap(
      (offset) =>
        searchPage(db, "pagedneedle", { includeSubagents: true, limit: 100, offset }).results,
    );
    expect(pages).toHaveLength(230);
    const found = search(db, "pagedneedle", 1000);
    expect(found.map((hit) => hit.block_id)).toEqual(pages.map((hit) => hit.block_id));
    expect(search(db, "pagedneedle", 200)).toHaveLength(200);
    expect(search(db, "pagedneedle", 150).map((hit) => hit.block_id)).toEqual(
      pages.slice(0, 150).map((hit) => hit.block_id),
    );
    expect(search(db, "absentneedle", 250)).toEqual([]);
    db.close();
  });

  test("reads a session summary without the transcript", () => {
    const db = seeded();
    const id = listSessions(db)[0]?.id ?? 0;
    expect(getSessionSummary(db, id)).toEqual(getSession(db, id)?.summary ?? null);
    expect(setSessionUserState(db, id, "archived")).toBe(true);
    expect(getSessionSummary(db, id)).toMatchObject({
      user_state: "archived",
      is_user_archived: true,
    });
    expect(getSessionSummary(db, id + 999)).toBeNull();
    db.close();
  });

  test("lists, gets, and searches sessions", () => {
    const db = seeded();

    const list = listSessions(db);
    expect(list).toHaveLength(1);
    expect(list[0]?.title).toBe("Fix the failing auth test");

    const detail = getSession(db, list[0]?.id ?? 0);
    expect(detail).not.toBeNull();
    expect(detail?.messages).toHaveLength(4);
    expect(
      detail?.messages
        .flatMap((message) => message.blocks)
        .find((block) => block.block_type === "tool_result"),
    ).toMatchObject({ tool_name: "Read", tool_use_id: "toolu_1" });

    const hits = search(db, "auth", 10);
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0]?.tool).toBe("claude_code");
    db.close();
  });

  test("returns the normalized levels behind a mixed effort summary", () => {
    const db = freshDb();
    const parsed = parseClaudeSession(
      "mixed-effort",
      [
        '{"type":"assistant","effort":"high","message":{"role":"assistant","content":[]}}',
        '{"type":"assistant","effort":"max","message":{"role":"assistant","content":[]}}',
      ].join("\n"),
    );
    const id = upsertSession(db, parsed, "/mixed.jsonl", 1, 2, "mixed");

    expect(listSessions(db)[0]).toMatchObject({
      id,
      reasoning_effort: "mixed",
      reasoning_effort_levels: ["high", "max"],
    });
    expect(getSession(db, id)?.summary).toMatchObject({
      reasoning_effort: "mixed",
      reasoning_effort_levels: ["high", "max"],
    });

    db.query("UPDATE session SET reasoning_effort_levels = '' WHERE id = ?").run(id);
    expect(listSessions(db)[0]?.reasoning_effort_levels).toEqual([]);
    expect(getSession(db, id)?.summary.reasoning_effort_levels).toEqual([]);
    db.close();
  });

  test("pages session messages and returns a lightweight complete navigation outline", () => {
    const db = seeded();
    const id = listSessions(db)[0]?.id ?? 0;

    expect(getSession(db, id, { messageLimit: 2, messageOffset: 0 })).toMatchObject({
      messages: [{ seq: 0 }, { seq: 1 }],
      message_offset: 0,
      message_limit: 2,
      has_more_messages: true,
    });
    expect(getSession(db, id, { messageLimit: 2, messageOffset: 2 })).toMatchObject({
      messages: [{ seq: 2 }, { seq: 3 }],
      message_offset: 2,
      message_limit: 2,
      has_more_messages: false,
    });
    expect(getSessionOutline(db, id)).toEqual([
      {
        seq: 0,
        text: "Fix the failing auth test",
        kind: "prompt",
        ordinal: -1,
      },
    ]);
    expect(getSessionOutline(db, 999_999)).toBeNull();
    db.close();
  });

  test("session totals cover the whole session, not the requested page", () => {
    const db = seeded();
    const id = listSessions(db)[0]?.id ?? 0;

    const whole = getSession(db, id);
    const totals = whole?.totals;
    if (totals == null) {
      throw new Error("a real session read must carry totals");
    }
    expect(totals.reply_count).toBeGreaterThan(0);
    expect(totals.tool_call_count).toBeGreaterThan(0);

    const firstPage = getSession(db, id, { messageLimit: 1, messageOffset: 0 });
    expect(firstPage?.has_more_messages).toBe(true);
    expect(firstPage?.totals).toEqual(totals);

    const repliesOnPage = (firstPage?.messages ?? []).filter(
      (message) => message.role === "assistant",
    ).length;
    expect(repliesOnPage).toBeLessThan(totals.reply_count ?? 0);

    const renderable = (whole?.messages ?? []).filter(
      (message) =>
        message.is_compact_boundary ||
        message.blocks.some((block) =>
          block.block_type === "text" || block.block_type === "thinking"
            ? (block.text ?? "").trim() !== ""
            : block.block_type === "tool_use" || block.block_type === "tool_result",
        ),
    );
    expect(renderable.filter((message) => message.role === "assistant").length).toBe(
      totals.reply_count,
    );
    expect(
      renderable.reduce(
        (sum, message) =>
          sum + message.blocks.filter((block) => block.block_type === "tool_use").length,
        0,
      ),
    ).toBe(totals.tool_call_count);

    for (const subagent of whole?.subagents ?? []) {
      expect(subagent.totals).toBeUndefined();
    }
    db.close();
  });

  test("listSessions filters by tool, offset, and uses the default limit", () => {
    const db = seeded();
    upsertSession(
      db,
      parseClaudeSession(
        "sess-claude-2",
        readFileSync(join(import.meta.dir, "..", "fixtures", "claude", "enriched.jsonl"), "utf8"),
      ),
      "/y.jsonl",
      1,
      2,
      "h2",
    );
    const claude = listSessions(db, { tool: "claude_code", limit: 10 });
    expect(claude).toHaveLength(2);

    const codex = listSessions(db, { tool: "codex", limit: 10 });
    expect(codex).toEqual([]);

    const defaulted = listSessions(db, { limit: 0 } satisfies ListFilter);
    expect(defaulted).toHaveLength(2);
    expect(listSessions(db, { limit: 1, offset: 1 })).toHaveLength(1);
    db.close();
  });

  test("session summaries use the first real user prompt as the display title", () => {
    const db = freshDb();
    const realPrompt =
      "Given this thread with Joseph, what I would like to do is have this application proactively use Apollo to get information about all of the leads, targets, and connections that we have stored in the app.";
    db.exec(`
      INSERT INTO session(id, tool, source_session_id, title, started_at, is_subagent)
      VALUES (1, 'claude_code', 'wrapped', '<local-command-caveat>Caveat text</local-command-caveat>', '2026-07-05T00:00:00Z', 0);
      INSERT INTO message(id, session_id, seq, role, raw)
      VALUES
        (1, 1, 0, 'user', '{}'),
        (2, 1, 1, 'user', '{}'),
        (3, 1, 2, 'user', '{}'),
        (4, 1, 3, 'user', '{}'),
        (5, 1, 4, 'user', '{}');
      INSERT INTO block(message_id, session_id, ordinal, type, text)
      VALUES
        (1, 1, 0, 'text', '<permissions instructions>Filesystem sandboxing defines which files can be read or written.</permissions instructions>'),
        (2, 1, 0, 'text', '<environment_context><cwd>/repo</cwd><shell>zsh</shell></environment_context>'),
        (3, 1, 0, 'text', 'The following is the Codex agent history whose request action you are reviewing.'),
        (4, 1, 0, 'text', '<local-command-stdout>Set model to Fable 5 and saved as your default for new sessions</local-command-stdout>'),
        (5, 1, 0, 'text', '${realPrompt}');
    `);

    expect(listSessions(db)[0]?.title).toBe(preview(realPrompt, 180));
    expect(getSession(db, 1)?.summary.title).toBe(preview(realPrompt, 180));
    db.close();
  });

  test("the title prefilter skips Cursor's system_reminder but not Claude's system-reminder", () => {
    const db = freshDb();
    db.exec(`
      INSERT INTO session(id, tool, source_session_id, started_at, is_subagent)
      VALUES
        (1, 'cursor', 'cursor-reminder', '2026-07-05T00:00:00Z', 0),
        (2, 'claude_code', 'claude-reminder', '2026-07-05T00:00:01Z', 0);
      INSERT INTO message(id, session_id, seq, role, raw)
      VALUES (1, 1, 0, 'user', '{}'), (2, 1, 1, 'user', '{}'),
             (3, 2, 0, 'user', '{}'), (4, 2, 1, 'user', '{}');
      INSERT INTO block(message_id, session_id, ordinal, type, text)
      VALUES
        (1, 1, 0, 'text', '<system_reminder>You are a subagent.</system_reminder>'),
        (2, 1, 0, 'text', 'Cursor prompt'),
        (3, 2, 0, 'text', '<system-reminder>Hook context</system-reminder>'),
        (4, 2, 0, 'text', 'Claude prompt');
    `);
    expect(getSession(db, 1)?.summary.title).toBe("Cursor prompt");
    expect(getSession(db, 2)?.summary.title).toBe(
      "<system-reminder>Hook context</system-reminder>",
    );
    db.close();
  });

  test("a real user prompt takes precedence over a stored summary title", () => {
    const db = freshDb();
    db.exec(`
      INSERT INTO session(id, tool, source_session_id, title, started_at, is_subagent)
      VALUES (1, 'codex', 'summary-first', 'Stored parser summary', '2026-07-05T00:00:00Z', 0);
      INSERT INTO message(id, session_id, seq, role, raw)
      VALUES (1, 1, 0, 'user', '{"type":"response_item","payload":{"type":"message","role":"user"}}');
      INSERT INTO block(message_id, session_id, ordinal, type, text)
      VALUES (1, 1, 0, 'text', 'The actual first user request');
    `);

    expect(listSessions(db)[0]?.title).toBe("The actual first user request");
    db.close();
  });

  test("session summaries hide local-command-only artifacts and reject generated titles", () => {
    const db = freshDb();
    db.exec(`
      INSERT INTO session(id, tool, source_session_id, title, started_at, is_subagent, model)
      VALUES
        (1, 'codex', 'permissions', '<permissions instructions>Filesystem sandboxing defines which files can be read or written.</permissions instructions>', '2026-07-05T00:00:00Z', 0, 'gpt-5'),
        (2, 'claude_code', 'command', '<local-command-caveat>Caveat: generated by local command</local-command-caveat>', '2026-07-05T00:00:01Z', 0, NULL);
    `);

    expect(listSessions(db, { limit: 10 }).map((session) => session.title)).toEqual([null]);
    db.close();
  });

  test("local command context remains visible when a human prompt or assistant reply follows", () => {
    const db = freshDb();
    db.exec(`
      INSERT INTO session(id, tool, source_session_id, title, started_at, is_subagent)
      VALUES
        (1, 'claude_code', 'human-after-command',
         '<local-command-caveat>Generated command context</local-command-caveat>',
         '2026-07-05T00:00:00Z', 0),
        (2, 'claude_code', 'assistant-after-command',
         '<local-command-caveat>Generated command context</local-command-caveat>',
         '2026-07-05T00:00:01Z', 0);
      INSERT INTO message(id, session_id, seq, role, raw)
      VALUES
        (1, 1, 0, 'user', '{}'),
        (2, 1, 1, 'user', '{}'),
        (3, 2, 0, 'user', '{}'),
        (4, 2, 1, 'assistant', '{}');
      INSERT INTO block(message_id, session_id, ordinal, type, text)
      VALUES
        (1, 1, 0, 'text', '<command-name>/model</command-name>'),
        (2, 1, 0, 'text', 'Continue with my actual request'),
        (3, 2, 0, 'text', '<command-name>/model</command-name>'),
        (4, 2, 0, 'text', 'Assistant response');
    `);

    expect(listSessions(db, { limit: 10 }).map((session) => session.source_session_id)).toEqual([
      "assistant-after-command",
      "human-after-command",
    ]);
    expect(listSessions(db, { limit: 10 })[1]?.title).toBe("Continue with my actual request");
    db.close();
  });

  test("Codex threads that never ran a turn stay hidden until a message arrives", () => {
    const db = freshDb();
    db.exec(`
      INSERT INTO session(id, tool, source_session_id, started_at, is_subagent, model)
      VALUES
        (1, 'codex', 'never-prompted', '2026-07-05T00:00:00Z', 0, NULL),
        (2, 'codex', 'prompted', '2026-07-05T00:00:01Z', 0, NULL);
      INSERT INTO message(id, session_id, seq, role, raw)
      VALUES (1, 2, 0, 'user', '{}');
    `);

    expect(listSessions(db).map((session) => session.source_session_id)).toEqual(["prompted"]);
    expect(getSession(db, 1)?.summary.source_session_id).toBe("never-prompted");

    db.exec("INSERT INTO message(id, session_id, seq, role, raw) VALUES (2, 1, 0, 'user', '{}')");
    expect(listSessions(db).map((session) => session.source_session_id)).toEqual([
      "prompted",
      "never-prompted",
    ]);
    db.close();
  });

  test("session summaries ignore Codex developer prompts and use the first source user message", () => {
    const db = freshDb();
    db.exec(`
      INSERT INTO session(id, tool, source_session_id, title, started_at, is_subagent)
      VALUES (1, 'codex', 'developer-context',
              'You are \`/root\`, the primary agent in a team of agents.',
              '2026-07-05T00:00:00Z', 0);
      INSERT INTO message(id, session_id, seq, role, raw)
      VALUES
        (1, 1, 0, 'user', '{"type":"response_item","payload":{"type":"message","role":"developer"}}'),
        (2, 1, 1, 'user', '{"type":"response_item","payload":{"type":"message","role":"developer"}}'),
        (3, 1, 2, 'user', '{"type":"response_item","payload":{"type":"message","role":"user"}}'),
        (4, 1, 3, 'user', '{"type":"response_item","payload":{"type":"message","role":"user"}}');
      INSERT INTO block(message_id, session_id, ordinal, type, text)
      VALUES
        (1, 1, 0, 'text', '<permissions instructions>Sandbox policy</permissions instructions>'),
        (2, 1, 0, 'text', 'You are \`/root\`, the primary agent in a team of agents.'),
        (3, 1, 0, 'text', '# AGENTS.md instructions for /repo <INSTRUCTIONS>Generated repo context</INSTRUCTIONS>'),
        (4, 1, 0, 'text', 'Build the first meaningful human request');
    `);

    expect(listSessions(db)[0]?.title).toBe("Build the first meaningful human request");
    expect(getSession(db, 1)?.summary.title).toBe("Build the first meaningful human request");
    db.close();
  });

  test("subagent titles use their own sidechain task and extract fork directives", () => {
    const db = freshDb();
    const fork = [
      "<fork-boilerplate>You are a worker fork.</fork-boilerplate>",
      "",
      "Your directive: Reconcile origin/main into the current branch.",
      "",
      "SITUATION: main advanced.",
    ].join("\n");
    db.exec(`
      INSERT INTO session(
        id, tool, source_session_id, title, started_at, is_subagent,
        context_window_tokens, peak_context_tokens, compaction_count
      )
      VALUES
        (1, 'claude_code', 'parent', NULL, '2026-07-05T00:00:00Z', 0, 200000, 100000, 1),
        (2, 'claude_code', 'child', '${fork}', '2026-07-05T00:00:01Z', 1, 200000, 160000, 2);
      INSERT INTO message(id, session_id, seq, role, raw)
      VALUES
        (1, 1, 0, 'user', '{"isSidechain":true}'),
        (2, 1, 1, 'user', '{}'),
        (3, 2, 0, 'user', '{"isSidechain":true}');
      INSERT INTO block(message_id, session_id, ordinal, type, text)
      VALUES
        (1, 1, 0, 'text', 'Child-only task embedded in the parent'),
        (2, 1, 0, 'text', 'Human parent prompt'),
        (3, 2, 0, 'text', '${fork}');
    `);

    expect(listSessions(db)[0]?.title).toBe("Human parent prompt");
    expect(listSessions(db, { includeSubagents: true })[0]).toMatchObject({
      title: "Reconcile origin/main into the current branch.",
      context_window_tokens: 200000,
      peak_context_tokens: 160000,
      compaction_count: 2,
    });
    db.close();
  });

  test("subagent titles use the full teammate summary instead of the parser fallback", () => {
    const db = freshDb();
    const summary =
      "Review the complete feature branch for correctness, regressions, and missing focused tests";
    db.exec(`
      INSERT INTO session(id, tool, source_session_id, title, started_at, is_subagent)
      VALUES (1, 'claude_code', 'teammate-child', NULL, '2026-07-05T00:00:00Z', 1);
      INSERT INTO message(id, session_id, seq, role, raw)
      VALUES (1, 1, 0, 'user', '{}');
      INSERT INTO block(message_id, session_id, ordinal, type, text)
      VALUES (
        1, 1, 0, 'text',
        '<teammate-message teammate_id="reviewer" summary="${summary}">Generated coordination details</teammate-message>'
      );
    `);

    expect(listSessions(db, { includeSubagents: true })[0]?.title).toBe(summary);
    db.close();
  });

  test("getSession returns null for an unknown id", () => {
    const db = seeded();
    expect(getSession(db, 999_999)).toBeNull();
    db.close();
  });

  test("getSession assembles nested subagent trees with display titles", () => {
    const db = freshDb();
    db.exec(`
      INSERT INTO session(id, tool, source_session_id, title, started_at, is_subagent,
                          parent_session_id, spawn_tool_use_id, agent_id, agent_type,
                          spawn_depth, estimated_cost_usd, message_count)
      VALUES
        (1, 'claude_code', 'root', NULL, '2026-07-01T00:00:00Z', 0, NULL, NULL, NULL, NULL, NULL, 1.0, 1),
        (2, 'claude_code', 'kid-a', NULL, '2026-07-01T00:01:00Z', 1, 1, 'tu-a', 'agent-a', 'Explore', 1, 0.5, 1),
        (3, 'claude_code', 'kid-b', NULL, '2026-07-01T00:02:00Z', 1, 1, 'tu-b', 'agent-b', 'Plan', 1, 0.25, 1),
        (4, 'claude_code', 'grandkid', NULL, '2026-07-01T00:03:00Z', 1, 2, 'tu-c', 'agent-c', 'Explore', 2, 0.125, 1);
      INSERT INTO message(id, session_id, seq, role, raw) VALUES
        (1, 1, 0, 'user', '{}'),
        (2, 2, 0, 'user', '{}'),
        (3, 3, 0, 'user', '{}'),
        (4, 4, 0, 'user', '{}');
      INSERT INTO block(message_id, session_id, ordinal, type, text) VALUES
        (1, 1, 0, 'text', 'Root prompt'),
        (2, 2, 0, 'text', 'Child A prompt'),
        (3, 3, 0, 'text', 'Child B prompt'),
        (4, 4, 0, 'text', 'Grandchild prompt');
    `);

    const detail = getSession(db, 1);
    expect(detail?.summary.title).toBe("Root prompt");
    expect(detail?.summary.subagent_count).toBe(2);
    expect(detail?.summary.subagent_estimated_cost_usd).toBeCloseTo(0.75);
    expect(detail?.messages).toHaveLength(1);
    expect(detail?.subagents.map((child) => child.summary.title)).toEqual([
      "Child A prompt",
      "Child B prompt",
    ]);
    expect(detail?.subagents[0]).toMatchObject({
      spawn_tool_use_id: "tu-a",
      agent_id: "agent-a",
      agent_type: "Explore",
      spawn_depth: 1,
    });
    expect(detail?.subagents[0]?.messages).toEqual([]);
    expect(detail?.subagents[0]?.subagents.map((child) => child.summary.title)).toEqual([
      "Grandchild prompt",
    ]);
    expect(detail?.subagents[1]?.subagents).toEqual([]);
    db.close();
  });

  test("getSession caps subagent nesting at five levels below the root", () => {
    const db = freshDb();
    const rows: string[] = ["(1, 'claude_code', 'chain-0', '2026-07-01T00:00:00Z', 0, NULL)"];
    for (let id = 2; id <= 8; id += 1) {
      rows.push(
        `(${id}, 'claude_code', 'chain-${id - 1}', '2026-07-01T00:0${id - 1}:00Z', 1, ${id - 1})`,
      );
    }
    db.exec(`
      INSERT INTO session(id, tool, source_session_id, started_at, is_subagent, parent_session_id)
      VALUES ${rows.join(", ")};
    `);

    const detail = getSession(db, 1);
    let level = 0;
    let cursor = detail?.subagents ?? [];
    while (cursor.length > 0) {
      level += 1;
      cursor = cursor[0]?.subagents ?? [];
    }
    expect(level).toBe(5);
    db.close();
  });

  test("derives Dosu provenance only from exact normalized MCP evidence", () => {
    const db = freshDb();
    db.exec(`
      INSERT INTO session(id, tool, source_session_id, title, started_at, is_subagent,
                          parent_session_id, model)
      VALUES
        (1, 'claude_code', 'dosu-root', 'Root', '2026-07-01T00:00:00Z', 0, NULL, NULL),
        (2, 'codex', 'dosu-child', 'Child', '2026-07-01T00:01:00Z', 1, 1, 'gpt-5'),
        (3, 'claude_code', 'text-only', 'Dosu mentioned in text',
         '2026-07-01T00:02:00Z', 0, NULL, NULL);
      INSERT INTO message(id, session_id, seq, role, raw)
      VALUES
        (1, 3, 0, 'user', '{}'),
        (2, 1, 0, 'user', '{}'),
        (3, 1, 1, 'assistant', '{}'),
        (4, 1, 2, 'assistant', '{}');
      INSERT INTO block(message_id, session_id, ordinal, type, text)
      VALUES
        (1, 3, 0, 'text', 'Dosu was mentioned, but no MCP call happened.'),
        (2, 1, 0, 'text', 'Investigate the failing workflow.');
      INSERT INTO tool_call(
        session_id, message_id, ordinal, tool_kind, tool_name, mcp_server, tool_base_name
      )
      VALUES
        (1, 3, 0, 'mcp', 'mcp__dosu__read_knowledge', 'dosu', 'read_knowledge'),
        (1, 4, 0, 'mcp', 'mcp__claude_ai_Dosu__search', 'claude_ai_Dosu', 'search'),
        (1, NULL, 0, 'mcp', 'mcp__github__search', 'github', 'search'),
        (1, NULL, 0, 'mcp', 'mcp__my_dosu_proxy__search', 'my_dosu_proxy', 'search'),
        (1, NULL, 0, 'builtin', 'dosu', 'dosu', 'dosu'),
        (2, NULL, 0, 'mcp', 'mcp__dosu__save_topic', 'dosu', 'save_topic');
    `);

    const roots = listSessions(db, { includeNestedSubagents: true, limit: 10 });
    const root = roots.find((session) => session.id === 1);
    const textOnly = roots.find((session) => session.id === 3);
    expect(root).toMatchObject({
      dosu_mcp_direct_calls: 2,
      dosu_mcp_tree_calls: 3,
      subagents: [
        expect.objectContaining({
          id: 2,
          dosu_mcp_direct_calls: 1,
          dosu_mcp_tree_calls: 1,
        }),
      ],
    });
    expect(textOnly).toMatchObject({
      dosu_mcp_direct_calls: 0,
      dosu_mcp_tree_calls: 0,
    });
    expect(listSessions(db, { limit: 1 })[0]).toMatchObject({
      id: 3,
      dosu_mcp_direct_calls: 0,
      dosu_mcp_tree_calls: 0,
    });

    const detail = getSession(db, 1);
    expect(detail?.summary).toMatchObject({
      dosu_mcp_direct_calls: 2,
      dosu_mcp_tree_calls: 3,
    });
    expect(detail?.subagents[0]?.summary).toMatchObject({
      dosu_mcp_direct_calls: 1,
      dosu_mcp_tree_calls: 1,
    });
    expect(getSessionOutline(db, 1)).toEqual([
      {
        seq: 0,
        text: "Investigate the failing workflow.",
        kind: "prompt",
        ordinal: -1,
      },
      { seq: 1, text: "read_knowledge", kind: "dosu", ordinal: 0 },
      { seq: 2, text: "search", kind: "dosu", ordinal: 0 },
    ]);
    db.close();
  });

  test("sessionIngestIssues returns typed rows joined by source path", () => {
    const db = freshDb();
    const content = readFileSync(
      join(import.meta.dir, "..", "fixtures", "claude", "sample.jsonl"),
      "utf8",
    );
    const withBadLine = `${content}not json\n`;
    const sessionId = upsertSession(
      db,
      parseClaudeSession("sess-issues", withBadLine),
      "/issues.jsonl",
      1,
      2,
      "h",
    );
    recordIngestIssueAsSyncDoes(db, {
      sourcePath: "/issues.jsonl",
      lineNo: 99,
      error: "x",
      rawLine: "not json",
      code: "unparsed_line",
    });
    const issues = sessionIngestIssues(db, sessionId);
    expect(issues).toEqual([
      {
        id: expect.any(Number),
        code: "unparsed_line",
        line_no: 99,
        error: "x",
        raw_line: "not json",
        created_at: expect.any(String),
      },
    ]);
    expect(sessionIngestIssues(db, 999_999)).toBeNull();
    const detail = getSession(db, sessionId);
    expect(detail?.summary.ingest_issue_count).toBe(1);
    expect(listSessions(db)[0]?.ingest_issue_count).toBe(1);

    db.exec("INSERT INTO session(tool, source_session_id) VALUES ('claude_code', 'no-source')");
    recordIngestIssueAsSyncDoes(db, { sourcePath: null, error: "y", code: "x" });
    const pathless = db
      .query("SELECT id FROM session WHERE source_session_id = 'no-source'")
      .get() as { id: number };
    expect(sessionIngestIssues(db, pathless.id)).toEqual([]);
    db.close();
  });

  test("session summaries separate actionable ingest failures from informational sensors", () => {
    const db = seeded();
    const sessionId = listSessions(db)[0]?.id ?? 0;
    recordIngestIssueAsSyncDoes(db, {
      sourcePath: "/x.jsonl",
      lineNo: 9,
      error: "unknown record",
      code: "unknown_record_type",
    });

    expect(getSession(db, sessionId)?.summary).toMatchObject({
      ingest_issue_count: 0,
      informational_ingest_issue_count: 1,
    });
    expect(listSessions(db)[0]).toMatchObject({
      ingest_issue_count: 0,
      informational_ingest_issue_count: 1,
    });
    db.close();
  });

  test("search with no match returns empty", () => {
    const db = seeded();
    expect(search(db, "zzznotpresentzzz", 10)).toEqual([]);
    db.close();
  });

  test("builds a lightweight search index from visible non-archived sessions", () => {
    const db = seeded();
    const root = listSessions(db)[0];
    if (root == null) {
      throw new Error("seeded root must exist");
    }
    db.exec(`
      INSERT INTO session(
        id, tool, source_session_id, project_id, title, model, started_at,
        is_subagent, parent_session_id
      )
      SELECT 7000, 'codex', 'index-no-messages', project_id, 'Index without messages',
             'gpt-5', '2026-05-04T00:00:00Z', 0, NULL
      FROM session WHERE id = ${root.id}
      UNION ALL
      SELECT 7001, 'claude_code', 'index-generated-command', project_id,
             '<local-command-caveat>generated</local-command-caveat>',
             NULL, '2026-05-05T00:00:00Z', 0, NULL
      FROM session WHERE id = ${root.id}
      UNION ALL
      SELECT 7002, 'codex', 'index-archived-parent', project_id, 'Archived parent',
             'gpt-5', '2026-05-06T00:00:00Z', 0, NULL
      FROM session WHERE id = ${root.id}
      UNION ALL
      SELECT 7003, 'codex', 'index-archived-child', project_id, 'Archived child',
             'gpt-5', '2026-05-06T00:01:00Z', 1, 7002
      FROM session WHERE id = ${root.id}
      UNION ALL
      SELECT 7004, 'codex', 'index-visible-child', project_id, 'Visible child',
             'gpt-5', '2026-05-06T00:02:00Z', 1, 7000
      FROM session WHERE id = ${root.id};
    `);
    expect(setSessionUserState(db, 7002, "archived")).toBe(true);

    const index = sessionSearchIndex(db);
    expect(index.find((row) => row.id === 7000)).toEqual({
      id: 7000,
      title: "Index without messages",
      project: "/Users/dev/proj",
      tool: "codex",
      model: "gpt-5",
      started_at: "2026-05-04T00:00:00Z",
    });
    expect(index.some((row) => row.id === 7001)).toBe(false);
    expect(index.some((row) => row.id === 7002)).toBe(false);
    expect(index.some((row) => row.id === 7003)).toBe(false);
    expect(index.some((row) => row.id === 7004)).toBe(false);
    expect(Object.keys(index[0] ?? {}).sort()).toEqual([
      "id",
      "model",
      "project",
      "started_at",
      "title",
      "tool",
    ]);
    db.close();
  });

  test("search returns matching-column snippets, deep links, totals, and pagination", () => {
    const db = seeded();
    const page = searchPage(db, "auth", { limit: 1 });
    expect(page.total).toBeGreaterThan(1);
    expect(page.results).toHaveLength(1);
    expect(page.elapsed_ms).toBeGreaterThanOrEqual(0);
    expect(page.total_is_capped).toBe(false);
    expect(page.results[0]).toMatchObject({
      session_title: "Fix the failing auth test",
      tool: "claude_code",
      project: "/Users/dev/proj",
      role: expect.any(String),
      block_type: expect.any(String),
      message_seq: expect.any(Number),
      timestamp: expect.any(String),
      href: expect.stringMatching(/^\/sessions\/\d+#message-\d+$/),
    });

    const second = searchPage(db, "auth", { limit: 1, offset: 1 });
    expect(second.total).toBe(page.total);
    expect(second.results).toHaveLength(1);
    expect(second.results[0]?.block_id).not.toBe(page.results[0]?.block_id);

    const toolInputHit = searchPage(db, "auth_test.py").results.find(
      (hit) => hit.block_type === "tool_use",
    );
    expect(toolInputHit?.snippet).toContain(`${SEARCH_MATCH_START}auth_test.py${SEARCH_MATCH_END}`);
    expect(toolInputHit?.snippet).not.toBe("Read");

    expect(searchPage(db, "auth", { includeTotal: false, limit: 1 })).toMatchObject({
      results: [expect.any(Object)],
      total: null,
      total_is_capped: false,
      elapsed_ms: expect.any(Number),
    });
    db.close();
  });

  test("search caps pages at 100 and applies session visibility and scope filters", () => {
    const db = seeded();
    const visibleSessionId = listSessions(db)[0]?.id ?? 0;
    const visibleMessageId = (
      db
        .query("SELECT id FROM message WHERE session_id = ? ORDER BY seq LIMIT 1")
        .get(visibleSessionId) as { id: number }
    ).id;
    const insertBlock = db.prepare(
      "INSERT INTO block(message_id, session_id, ordinal, type, text) VALUES (?, ?, ?, 'text', ?)",
    );
    for (let index = 0; index < 110; index += 1) {
      insertBlock.run(visibleMessageId, visibleSessionId, 1000 + index, `bulkneedle ${index}`);
    }
    expect(searchPage(db, "bulkneedle", { limit: 10_000 })).toMatchObject({
      total: 110,
      results: expect.any(Array),
    });
    expect(searchPage(db, "bulkneedle", { limit: 10_000 }).results).toHaveLength(100);
    expect(searchPage(db, "bulkneedle", { limit: 100, offset: 100 }).results).toHaveLength(10);
    expect(search(db, "bulkneedle", 500)).toHaveLength(110);
    for (let index = 0; index < 1_001; index += 1) {
      insertBlock.run(visibleMessageId, visibleSessionId, 2_000 + index, `capneedle ${index}`);
    }
    expect(searchPage(db, "capneedle")).toMatchObject({
      total: 1_000,
      total_is_capped: true,
    });

    db.exec(`
      INSERT INTO session(id, tool, source_session_id, title, started_at, is_subagent)
      VALUES
        (100, 'claude_code', 'search-subagent', 'subagent', '2026-05-01T00:00:00Z', 1),
        (101, 'claude_code', 'search-hidden', '<local-command-caveat>hidden</local-command-caveat>', '2026-05-01T00:00:00Z', 0);
      INSERT INTO message(id, session_id, seq, role, raw)
      VALUES
        (100, 100, 0, 'user', '{}'),
        (101, 101, 0, 'user', '{}');
      INSERT INTO block(message_id, session_id, ordinal, type, text)
      VALUES
        (100, 100, 0, 'text', 'visibilityneedle'),
        (101, 101, 0, 'text', '<local-command-stdout>visibilityneedle</local-command-stdout>');
    `);
    insertBlock.run(visibleMessageId, visibleSessionId, 999, "visibilityneedle");

    expect(searchPage(db, "visibilityneedle").total).toBe(1);
    expect(searchPage(db, "visibilityneedle", { includeSubagents: true }).total).toBe(2);
    expect(searchPage(db, "auth", { tool: "codex" }).total).toBe(0);
    expect(searchPage(db, "auth", { project: "/Users/dev/proj" }).total).toBeGreaterThan(0);
    expect(searchPage(db, "auth", { project: "/elsewhere" }).total).toBe(0);
    expect(searchPage(db, "auth", { from: "2026-05-02" }).total).toBe(0);
    expect(searchPage(db, "auth", { to: "2026-04-30" }).total).toBe(0);
    db.close();
  });

  test("lists tool calls with drill-down metadata, tri-state errors, filters, and pagination", () => {
    const db = seeded();
    const session = listSessions(db)[0];
    if (session == null) {
      throw new Error("seeded session must exist");
    }
    db.query(
      `INSERT INTO tool_call(
         session_id, tool_kind, tool_name, mcp_server, is_error, has_result, ordinal
       ) VALUES (?, NULL, NULL, 'legacy-server', NULL, NULL, 99)`,
    ).run(session.id);

    const page = listToolCalls(db);
    expect(page).toMatchObject({
      total: 2,
      limit: 50,
      offset: 0,
      summary: {
        calls: 2,
        errors: 0,
        p50_ms: 1000,
        p95_ms: 1000,
      },
    });
    expect(page.calls[0]).toMatchObject({
      session_id: session.id,
      session_title: "Fix the failing auth test",
      project: "/Users/dev/proj",
      tool_name: "Read",
      tool_kind: "builtin",
      mcp_server: null,
      input_preview: expect.stringContaining("auth_test.py"),
      input_bytes: expect.any(Number),
      output_preview: "def test_auth(): assert login()",
      output_bytes: expect.any(Number),
      is_error: false,
      has_result: true,
      duration_ms: 1000,
      timestamp: "2026-05-01T10:00:05.000Z",
      seq: expect.any(Number),
    });
    expect(page.calls[1]).toMatchObject({
      tool_name: null,
      tool_kind: null,
      mcp_server: "legacy-server",
      input_preview: null,
      input_bytes: null,
      output_preview: null,
      output_bytes: null,
      is_error: null,
      has_result: null,
      duration_ms: null,
      timestamp: null,
      seq: null,
    });

    expect(listToolCalls(db, { server: "legacy-server" }).calls).toHaveLength(1);
    expect(listToolCalls(db, { tool: "Read", minMs: 1000 }).calls).toHaveLength(1);
    expect(listToolCalls(db, { tool: "Read", minMs: 1001 }).calls).toHaveLength(0);
    expect(listToolCalls(db, { sessionId: session.id }).total).toBe(2);
    expect(listToolCalls(db, { project: "/Users/dev/proj" }).total).toBe(2);
    expect(listToolCalls(db, { from: "2026-05-01", to: "2026-05-01" }).total).toBe(1);
    expect(listToolCalls(db, { errorsOnly: true }).total).toBe(0);
    expect(listToolCalls(db, { tool: "Read", minMs: 1000 }).summary).toEqual({
      calls: 1,
      errors: 0,
      p50_ms: 1000,
      p95_ms: 1000,
    });
    expect(listToolCalls(db, { tool: "missing" }).summary).toEqual({
      calls: 0,
      errors: 0,
      p50_ms: null,
      p95_ms: null,
    });
    expect(listToolCalls(db, { limit: 10_000 }).limit).toBe(100);
    expect(listToolCalls(db, { limit: 1, offset: 1 })).toMatchObject({
      total: 2,
      limit: 1,
      offset: 1,
      calls: [expect.objectContaining({ mcp_server: "legacy-server" })],
      summary: null,
    });
    db.close();
  });

  test("tool-call summary covers the complete filtered result rather than one page", () => {
    const db = seeded();
    const sessionId = listSessions(db)[0]?.id ?? 0;
    const insert = db.prepare(
      `INSERT INTO tool_call(
         session_id, tool_kind, tool_name, is_error, duration_ms, timestamp, ordinal
       ) VALUES (?, 'builtin', 'Bulk', ?, ?, ?, ?)`,
    );
    for (let duration = 1; duration <= 100; duration += 1) {
      insert.run(
        sessionId,
        duration === 100 ? 1 : 0,
        duration,
        `2026-05-01T11:${String(Math.floor(duration / 60)).padStart(2, "0")}:${String(
          duration % 60,
        ).padStart(2, "0")}.000Z`,
        100 + duration,
      );
    }

    const page = listToolCalls(db, { tool: "Bulk", limit: 1 });
    expect(page.calls).toHaveLength(1);
    expect(page.summary).toEqual({
      calls: 100,
      errors: 1,
      p50_ms: 50,
      p95_ms: 95,
    });
    expect(page.summary).not.toBeNull();
    expect(page.total).toBe(page.summary?.calls ?? 0);
    db.close();
  });

  test("tool-call pages retain timestamp and id ordering with large input payloads", () => {
    const db = freshDb();
    db.exec(`
      INSERT INTO session(id, tool, source_session_id, model)
      VALUES (1, 'codex', 'paged-large-input', 'gpt-5');
    `);
    const input = `${"payload ".repeat(20_000)}end-of-input`;
    const insert = db.prepare(`
      INSERT INTO tool_call(session_id, tool_kind, tool_name, input, duration_ms, timestamp)
      VALUES (1, 'builtin', 'Read', ?, ?, ?)
    `);
    for (let id = 1; id <= 6; id += 1) {
      insert.run(input, id, id < 3 ? null : "2026-05-01T10:00:00Z");
    }
    insert.finalize();

    const first = listToolCalls(db, { limit: 2 });
    const second = listToolCalls(db, { limit: 2, offset: 2 });
    const last = listToolCalls(db, { limit: 2, offset: 4 });
    expect(first.calls.map((call) => call.id)).toEqual([6, 5]);
    expect(second.calls.map((call) => call.id)).toEqual([4, 3]);
    expect(last.calls.map((call) => call.id)).toEqual([2, 1]);
    expect(first.calls[0]?.input_preview).toEndWith("end-of-input");
    expect(first.calls[0]?.input_preview?.length).toBeLessThan(600);
    expect(first.summary).toEqual({ calls: 6, errors: 0, p50_ms: 3, p95_ms: 6 });
    expect(last.total).toBe(6);
    expect(last.summary).toBeNull();
    db.close();
  });

  test("tool-call summary shares the usage tables' session-start date scope", () => {
    const db = freshDb();
    db.exec(`
      INSERT INTO session(id, tool, source_session_id, title, started_at)
      VALUES (1, 'claude_code', 'late-night', 'Late night', '2026-05-01T23:50:00Z'),
             (2, 'claude_code', 'next-day', 'Next day', '2026-05-02T09:00:00Z');
      INSERT INTO tool_call(
        session_id, tool_kind, tool_name, mcp_server, is_error, duration_ms, timestamp, ordinal
      ) VALUES
        (1, 'mcp', 'search', 'docs', 0, 100, '2026-05-02T00:10:00Z', 0),
        (2, 'builtin', 'Read', NULL, 0, 200, '2026-05-02T09:01:00Z', 0);
    `);

    const window = { from: "2026-05-02", to: "2026-05-02" };
    const page = listToolCalls(db, window);
    expect(page.calls.map((call) => call.tool_name)).toEqual(["Read", "search"]);
    expect(page.total).toBe(2);
    expect(page.summary).toEqual({ calls: 1, errors: 0, p50_ms: 200, p95_ms: 200 });
    expect(toolUsage(db, false, 50, window).map((row) => row.tool_name)).toEqual(["Read"]);
    expect(mcpUsage(db, 50, window)).toEqual([]);

    const earlier = { from: "2026-05-01", to: "2026-05-01" };
    expect(listToolCalls(db, earlier)).toMatchObject({
      calls: [],
      total: 0,
      summary: { calls: 1, errors: 0, p50_ms: 100, p95_ms: 100 },
    });
    expect(toolUsage(db, false, 50, earlier)).toMatchObject([{ tool_name: "search", calls: 1 }]);
    expect(listToolCalls(db, { ...earlier, server: "docs" }).summary?.calls).toBe(1);
    expect(listToolCalls(db, { ...earlier, tool: "Read" }).summary?.calls).toBe(0);
    db.close();
  });

  test("errors-only and minimum-elapsed narrow tool-call rows but not the summary", () => {
    const db = freshDb();
    db.exec(`
      INSERT INTO session(id, tool, source_session_id, title, started_at)
      VALUES (1, 'claude_code', 'mixed', 'Mixed results', '2026-05-01T10:00:00Z');
      INSERT INTO tool_call(
        session_id, tool_kind, tool_name, is_error, duration_ms, timestamp, ordinal
      ) VALUES
        (1, 'builtin', 'Bash', 1, 50, '2026-05-01T10:01:00Z', 0),
        (1, 'builtin', 'Bash', 0, 2000, '2026-05-01T10:02:00Z', 1),
        (1, 'builtin', 'Bash', 0, 100, '2026-05-01T10:03:00Z', 2),
        (1, 'builtin', 'Read', 0, 10, '2026-05-01T10:04:00Z', 3);
    `);
    const whole = { calls: 4, errors: 1, p50_ms: 50, p95_ms: 2000 };

    expect(listToolCalls(db).summary).toEqual(whole);
    const errors = listToolCalls(db, { errorsOnly: true });
    expect(errors.total).toBe(1);
    expect(errors.calls).toHaveLength(1);
    expect(errors.summary).toEqual(whole);
    const slow = listToolCalls(db, { minMs: 1000 });
    expect(slow.total).toBe(1);
    expect(slow.calls.map((call) => call.duration_ms)).toEqual([2000]);
    expect(slow.summary).toEqual(whole);
    expect(listToolCalls(db, { tool: "Bash", errorsOnly: true, minMs: 60 })).toMatchObject({
      calls: [],
      total: 0,
      summary: { calls: 3, errors: 1, p50_ms: 100, p95_ms: 2000 },
    });
    db.close();
  });

  test("tool-call browse and summary exclude generated local-command-only sessions", () => {
    const db = freshDb();
    db.exec(`
      INSERT INTO session(id, tool, source_session_id, title, started_at)
      VALUES (
        1,
        'claude_code',
        'hidden-command',
        '<local-command-caveat>Generated command context</local-command-caveat>',
        '2026-07-05T00:00:00Z'
      );
      INSERT INTO message(id, session_id, seq, role, raw)
      VALUES (1, 1, 0, 'user', '{}');
      INSERT INTO block(message_id, session_id, ordinal, type, text)
      VALUES (1, 1, 0, 'text', '<command-name>/exit</command-name>');
      INSERT INTO tool_call(
        session_id, tool_kind, tool_name, mcp_server, is_error, duration_ms, ordinal
      ) VALUES (1, 'mcp', 'HiddenCommandTool', 'hidden', 1, 500, 0);
    `);

    expect(listToolCalls(db)).toMatchObject({
      calls: [],
      total: 0,
      summary: {
        calls: 0,
        errors: 0,
        p50_ms: null,
        p95_ms: null,
      },
    });
    db.close();
  });

  test("listProjects rolls up session counts and cost", () => {
    const db = seeded();
    const projects = listProjects(db);
    expect(projects).toHaveLength(1);
    expect(projects[0]?.sessions).toBe(1);
    expect(projects[0]?.path).toBe("/Users/dev/proj");
    expect(projects[0]?.estimated_cost_usd).toBeGreaterThan(0);
    db.close();
  });

  test("listProjects exposes worktree source metadata and top-level session counts", () => {
    const db = freshDb();
    db.exec(`
      INSERT INTO project(id, path, name, is_worktree, root_path, worktree_label, worktree_tool, root_source)
      VALUES
        (1, '/repo/decant', 'decant', 0, '/repo/decant', NULL, NULL, 'self'),
        (2, '/repo/decant/.claude-worktrees/feature-auth', 'feature-auth', 1, '/repo/decant', 'feature-auth', 'claude', 'intree');
      INSERT INTO session(tool, source_session_id, project_id, estimated_cost_usd, is_subagent, model)
      VALUES
        ('claude_code', 'root', 1, 1.25, 0, NULL),
        ('codex', 'child', 1, 0.25, 1, 'gpt-5'),
        ('claude_code', 'worktree', 2, 0.5, 0, NULL);
    `);

    const root = listProjects(db).find((project) => project.path === "/repo/decant");
    const worktree = listProjects(db).find((project) => project.is_worktree);
    expect(root).toMatchObject({
      sessions: 1,
      estimated_cost_usd: 1.5,
      worktree_count: 1,
      session_tools: ["claude_code", "codex"],
    });
    expect(worktree).toMatchObject({
      is_worktree: true,
      root_path: "/repo/decant",
      worktree_label: "feature-auth",
      worktree_tool: "claude",
      root_source: "intree",
    });
    db.close();
  });

  test("query functions propagate database errors", () => {
    const bare = new Database(":memory:");
    expect(() => search(bare, "x", 10)).toThrow();
    expect(() => getSession(bare, 1)).toThrow();
    expect(() => listProjects(bare)).toThrow();
    bare.close();
  });

  test("getSession propagates message query errors after summary lookup succeeds", () => {
    const db = seeded();
    const id = listSessions(db)[0]?.id ?? 0;
    db.exec("PRAGMA foreign_keys = OFF; DROP TABLE message;");
    expect(() => getSession(db, id)).toThrow();
    db.close();
  });
});

describe("search query plans", () => {
  function searchPlans(filter: Parameters<typeof searchPage>[2] = {}): string[] {
    const db = seeded();
    const statements: string[] = [];
    const query = db.query.bind(db);
    (db as unknown as { query: (sql: string) => unknown }).query = (sql: string) => {
      statements.push(sql);
      return query(sql);
    };
    searchPage(db, "assistant", filter);
    const plans = statements
      .filter((sql) => sql.includes("block_fts MATCH"))
      .map((sql) => {
        const params = (sql.match(/\?/g) ?? []).map((_, index) =>
          index === 0 ? '"assistant"' : 30,
        );
        return (query(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as { detail: string }[])
          .map((row) => row.detail)
          .join("\n");
      });
    db.close();
    return plans;
  }

  test("filter matches through the block-to-session index, not block rows", () => {
    const plans = searchPlans();
    expect(plans).toHaveLength(2);
    for (const plan of plans) {
      expect(plan).toContain("COVERING INDEX idx_block_id_session");
    }
  });

  test("read messages and snippets for the page's rows only", () => {
    for (const filter of [{}, { project: "/x" }, { tool: "claude_code", from: "2026-01-01" }]) {
      const page = searchPlans(filter).find((plan) => plan.includes("CO-ROUTINE page")) ?? "";
      const outer = page.slice(page.indexOf("SCAN page"));
      expect(outer.startsWith("SCAN page")).toBe(true);
      expect(outer).toMatch(/SCAN block_fts VIRTUAL TABLE INDEX \d+:=/);
      expect(outer).not.toContain("AUTOMATIC");
    }
  });
});

describe("cost source", () => {
  test("labels sessions by where their cost came from", () => {
    const db = seeded();
    const ingest = (id: string, requests: Parameters<typeof syntheticOpenCodeSession>[1]) =>
      upsertSession(db, syntheticOpenCodeSession(id, requests), `/tmp/opencode.db#${id}`, 1, 0, id);
    const decant = ingest("ses_decant", [
      { model: "glm-5.3-flash", cost: 0.1, input: 100, output: 10 },
    ]);
    const reported = ingest("ses_reported", [
      { model: "example-unpriced", cost: 0.2, input: 100, output: 10 },
    ]);
    const mixed = ingest("ses_mixed", [
      { model: "glm-5.3-flash", cost: 0.1, input: 100, output: 10 },
      { model: "example-unpriced", cost: 0.3, input: 100, output: 10 },
    ]);
    expect(getSessionSummary(db, decant)).toMatchObject({
      cost_source: "decant",
      model_provider: "example",
      model_routes: [{ model: "glm-5.3-flash", provider: "example" }],
    });
    expect(getSession(db, decant)?.messages.map((m) => [m.model, m.model_provider])).toContainEqual(
      ["glm-5.3-flash", "example"],
    );
    expect(getSessionSummary(db, reported)).toMatchObject({
      cost_source: "reported",
      model_provider: "example",
    });
    expect(getSessionSummary(db, mixed)).toMatchObject({ cost_source: "mixed" });
    const claude = listSessions(db, { tool: "claude_code" })[0];
    expect(claude).toMatchObject({
      cost_source: "decant",
      model_provider: null,
      model_routes: [{ model: claude?.model ?? "", provider: null }],
    });
    expect(
      Object.fromEntries(
        listSessions(db, { tool: "opencode" }).map((s) => [s.source_session_id, s.cost_source]),
      ),
    ).toEqual({ ses_decant: "decant", ses_reported: "reported", ses_mixed: "mixed" });
    db.close();
  });

  test("follows the read-time pricing rule when a model gains a rate", () => {
    const db = seeded();
    const ingest = (id: string, requests: Parameters<typeof syntheticOpenCodeSession>[1]) =>
      upsertSession(db, syntheticOpenCodeSession(id, requests), `/tmp/opencode.db#${id}`, 1, 0, id);
    const stale = (sessionId: number, model: string) =>
      db
        .query(
          "UPDATE session_model_usage SET reported_cost_usd = 5 WHERE session_id = ? AND model = ?",
        )
        .run(sessionId, model);
    const allNowPriced = ingest("ses_now_priced", [
      { model: "glm-5.3-flash", cost: 0.1, input: 100, output: 10 },
    ]);
    stale(allNowPriced, "glm-5.3-flash");
    const partlyNowPriced = ingest("ses_partly_priced", [
      { model: "glm-5.3-flash", cost: 0.1, input: 100, output: 10 },
      { model: "example-unpriced", cost: 0.3, input: 100, output: 10 },
    ]);
    stale(partlyNowPriced, "glm-5.3-flash");
    stale(partlyNowPriced, "example-unpriced");

    const listPrice = getSessionSummary(
      db,
      ingest("ses_list_price", [{ model: "glm-5.3-flash", cost: 0.1, input: 100, output: 10 }]),
    );
    const priced = getSessionSummary(db, allNowPriced);
    expect(priced?.cost_source).toBe("decant");
    expect(priced?.estimated_cost_usd).toBe(listPrice?.estimated_cost_usd ?? Number.NaN);
    expect(listPrice?.estimated_cost_usd).toBeGreaterThan(0);
    expect(getSessionSummary(db, partlyNowPriced)?.cost_source).toBe("mixed");
    db.close();
  });
});
