import type { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { resolveConfig } from "../src/config.ts";
import { closeDb, openDb } from "../src/db.ts";
import { type DiscoveryWarn, discover, type IngestConfig, sync } from "../src/ingest.ts";
import { setSessionUserState } from "../src/session-user-state.ts";
import { buildCursorChat } from "./cursor-fixture.ts";
import {
  assertDatabaseIntegrity,
  captureCanonicalSnapshot,
  captureFtsResults,
} from "./helpers/ingest-oracle.ts";
import { buildHermesDb, buildHermesFixtureDb } from "./hermes-fixture.ts";
import { buildOpenCodeFixtureDb } from "./opencode-fixture.ts";

const fixtureRoot = join(import.meta.dir, "..", "fixtures");
const workDir = realpathSync(mkdtempSync(join(tmpdir(), "decant-emptied-source-test-")));
afterAll(() => rmSync(workDir, { recursive: true, force: true }));

let caseCounter = 0;
function withArchive(run: (db: Database, config: Required<Roots>, dir: string) => void): void {
  caseCounter += 1;
  const dir = join(workDir, `case-${caseCounter}`);
  mkdirSync(dir, { recursive: true });
  const db = openDb(join(dir, "archive.db"));
  try {
    run(db, rootsIn(dir), dir);
    assertDatabaseIntegrity(db);
  } finally {
    closeDb(db);
  }
}

type Roots = Pick<
  IngestConfig,
  | "claudeDir"
  | "codexDir"
  | "geminiDir"
  | "copilotDir"
  | "vscodeCopilotDir"
  | "atifDir"
  | "piDir"
  | "cursorDir"
  | "hermesDir"
  | "opencodeDir"
>;

function rootsIn(dir: string): Required<Roots> {
  return {
    claudeDir: join(dir, "claude"),
    codexDir: join(dir, "codex"),
    geminiDir: join(dir, "gemini"),
    copilotDir: join(dir, "copilot"),
    vscodeCopilotDir: join(dir, "vscode"),
    atifDir: join(dir, "atif"),
    piDir: join(dir, "pi"),
    cursorDir: join(dir, "cursor"),
    hermesDir: join(dir, "hermes"),
    opencodeDir: join(dir, "opencode"),
  };
}

function write(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function jsonl(records: object[]): string {
  return `${records.map((record) => JSON.stringify(record)).join("\n")}\n`;
}

function fixture(...parts: string[]): string {
  return readFileSync(join(fixtureRoot, ...parts), "utf8");
}

interface FileSource {
  name: string;
  path: (roots: Required<Roots>) => string;
  content: string;
}

const VSCODE_SESSION = "55555555-0000-4000-8000-000000000005";
const vscodeState = {
  version: 3,
  sessionId: VSCODE_SESSION,
  creationDate: 1_767_322_800_000,
  requests: [
    {
      requestId: "request_1",
      timestamp: 1_767_322_801_000,
      modelId: "copilot/gpt-5",
      message: { text: "Explain the synthetic parser" },
      response: [{ value: "It reads one line at a time." }],
    },
  ],
};

const FILE_SOURCES: FileSource[] = [
  {
    name: "Claude Code",
    path: (r) => join(r.claudeDir, "project", "sample.jsonl"),
    content: fixture("claude", "sample.jsonl"),
  },
  {
    name: "Codex",
    path: (r) => join(r.codexDir, "sessions", "rollout-sample.jsonl"),
    content: fixture("codex", "sample.jsonl"),
  },
  {
    name: "Gemini CLI",
    path: (r) => join(r.geminiDir, "project", "chats", "session-sample.jsonl"),
    content: fixture("gemini", "sample.jsonl"),
  },
  {
    name: "Copilot CLI",
    path: (r) => join(r.copilotDir, "sample", "events.jsonl"),
    content: fixture("copilot", "sample", "events.jsonl"),
  },
  {
    name: "VS Code log named after its session",
    path: (r) => join(vscodeChats(r), `${VSCODE_SESSION}.jsonl`),
    content: jsonl([{ kind: 0, v: vscodeState }]),
  },
  {
    name: "VS Code pretty-printed JSON",
    path: (r) => join(vscodeChats(r), "copied.json"),
    content: JSON.stringify(vscodeState, null, 2),
  },
  {
    name: "ATIF",
    path: (r) => join(r.atifDir, "embedded.atif.json"),
    content: fixture("atif", "embedded.atif.json"),
  },
  {
    name: "Pi",
    path: (r) => join(r.piDir, "--synthetic--", "sample.jsonl"),
    content: fixture("pi", "sample.jsonl"),
  },
];

function vscodeChats(roots: Required<Roots>): string {
  return join(roots.vscodeCopilotDir, "globalStorage", "emptyWindowChatSessions");
}

const WITHOUT_RECORDS: { name: string; content: (original: string) => string; issues: boolean }[] =
  [
    { name: "zero bytes", content: () => "", issues: false },
    { name: "blank lines", content: () => "\n  \n\t\n", issues: false },
    { name: "a partial record", content: (original) => original.slice(0, 20), issues: true },
    { name: "null bytes", content: () => "\0".repeat(64), issues: true },
  ];

function archived(db: Database) {
  const { ingest_issue: _diagnostics, ...rows } = captureCanonicalSnapshot(db);
  return {
    rows,
    search: captureFtsResults(db, ["the", "synthetic"]),
    billed: db.query("SELECT * FROM billed_request ORDER BY request_id").all(),
    ids: db.query("SELECT id, session_id, seq FROM message ORDER BY id").all(),
  };
}

function count(db: Database, table: string): number {
  return (db.query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
}

describe("a source file with no records left", () => {
  for (const source of FILE_SOURCES) {
    for (const state of WITHOUT_RECORDS) {
      test(`${source.name}: ${state.name} keeps what a deleted file keeps`, () => {
        withArchive((db, roots) => {
          const path = source.path(roots);
          write(path, source.content);
          sync(db, roots);
          const before = archived(db);
          expect(before.rows.message.length).toBeGreaterThan(0);

          write(path, state.content(source.content));
          expect(sync(db, roots)).toMatchObject({ scanned: 1, ingested: 0, skipped: 1, failed: 0 });
          expect(count(db, "ingest_issue") > 0).toBe(state.issues);
          expect(archived(db)).toEqual(before);

          expect(sync(db, roots)).toMatchObject({ ingested: 0, skipped: 1, issues: 0, failed: 0 });

          rmSync(path);
          sync(db, roots);
          expect(archived(db)).toEqual(before);
        });
      });

      test(`${source.name}: ${state.name} at first, then written, is one session`, () => {
        withArchive((db, roots, dir) => {
          const path = source.path(roots);
          write(path, state.content(source.content));
          sync(db, roots);
          expect(count(db, "message")).toBe(0);
          write(path, source.content);
          expect(sync(db, roots).ingested).toBe(1);

          const fresh = openDb(join(dir, "fresh.db"));
          try {
            sync(fresh, roots);
            expect(captureCanonicalSnapshot(db)).toEqual(captureCanonicalSnapshot(fresh));
          } finally {
            closeDb(fresh);
          }
        });
      });
    }

    test(`${source.name}: restoring an emptied file adds nothing twice`, () => {
      withArchive((db, roots) => {
        const path = source.path(roots);
        const modified = new Date("2026-11-01T12:00:00.000Z");
        write(path, source.content);
        utimesSync(path, modified, modified);
        sync(db, roots);
        const before = archived(db);
        write(path, "");
        sync(db, roots);
        write(path, source.content);
        utimesSync(path, modified, modified);
        expect(sync(db, roots).ingested).toBe(1);
        expect(archived(db)).toEqual(before);
      });
    });
  }
});

const MODEL = "claude-sonnet-5";
function claudeTurn(session: string, n: number, copiedFrom?: string): object[] {
  const at = `2026-11-01T10:0${n}`;
  const marker = (uuid: string): object =>
    copiedFrom == null ? {} : { forkedFrom: { sessionId: copiedFrom, messageUuid: uuid } };
  return [
    {
      type: "user",
      uuid: `u${n}`,
      sessionId: session,
      timestamp: `${at}:00.000Z`,
      cwd: "/work/synthetic",
      message: { role: "user", content: `Question ${n}` },
      ...marker(`u${n}`),
    },
    {
      type: "assistant",
      uuid: `a${n}`,
      parentUuid: `u${n}`,
      sessionId: session,
      timestamp: `${at}:05.000Z`,
      requestId: `req_${n}`,
      message: {
        id: `msg_${n}`,
        role: "assistant",
        model: MODEL,
        stop_reason: "end_turn",
        usage: { input_tokens: 1_000 * n, output_tokens: 100 * n },
        content: [{ type: "text", text: `Answer ${n}` }],
      },
      ...marker(`a${n}`),
    },
  ];
}

const ORIGINAL = "aaaaaaaa-0000-4000-8000-000000000001";
const FORK = "bbbbbbbb-0000-4000-8000-000000000002";

function hermesCopy(path: string, reply: string, at: number): void {
  mkdirSync(dirname(path), { recursive: true });
  buildHermesDb(path, [
    `INSERT INTO sessions(id, source, started_at) VALUES ('shared', 'cli', ${at});
     INSERT INTO messages(session_id, role, content, timestamp)
       VALUES ('shared', 'user', 'Synthetic question', ${at}),
              ('shared', 'assistant', '${reply}', ${at + 1});`,
  ]);
}

function claudePath(roots: Required<Roots>, session: string, project = "project"): string {
  return join(roots.claudeDir, project, `${session}.jsonl`);
}

function texts(db: Database): string[] {
  return (
    db
      .query(
        `SELECT b.text FROM block b JOIN message m ON m.id = b.message_id
          WHERE b.text IS NOT NULL ORDER BY m.session_id, m.seq, b.ordinal`,
      )
      .all() as { text: string }[]
  ).map((row) => row.text);
}

function costs(db: Database): unknown[] {
  return db
    .query(
      `SELECT source_session_id, message_count, total_input_tokens, total_output_tokens,
              estimated_cost_usd
         FROM session ORDER BY source_session_id`,
    )
    .all();
}

describe("records written after a file was emptied", () => {
  const REMOVALS: [string, (path: string) => void][] = [
    ["emptied", (path) => writeFileSync(path, "")],
    ["deleted", (path) => rmSync(path)],
  ];
  test.each(REMOVALS)("replace the session of an %s file, and later lines append", (_, remove) => {
    withArchive((db, roots) => {
      const path = claudePath(roots, ORIGINAL);
      write(path, jsonl([...claudeTurn(ORIGINAL, 1), ...claudeTurn(ORIGINAL, 2)]));
      sync(db, roots);
      remove(path);
      sync(db, roots);

      appendFileSync(path, jsonl(claudeTurn(ORIGINAL, 3)));
      expect(sync(db, roots).ingested).toBe(1);
      expect(texts(db)).toEqual(["Question 3", "Answer 3"]);

      appendFileSync(path, jsonl(claudeTurn(ORIGINAL, 4)));
      expect(sync(db, roots).ingested).toBe(1);
      expect(texts(db)).toEqual(["Question 3", "Answer 3", "Question 4", "Answer 4"]);
      expect(count(db, "billed_request")).toBe(2);
    });
  });

  test("clear the diagnostic a partial record left", () => {
    withArchive((db, roots) => {
      const path = claudePath(roots, ORIGINAL);
      const content = jsonl(claudeTurn(ORIGINAL, 1));
      write(path, content);
      sync(db, roots);
      write(path, content.slice(0, 40));
      expect(sync(db, roots).issuesByCode).toEqual({ unparsed_line: 1 });
      write(path, content.slice(0, 60));
      sync(db, roots);
      expect(count(db, "ingest_issue")).toBe(1);
      write(path, content);
      sync(db, roots);
      expect(count(db, "ingest_issue")).toBe(0);
      expect(texts(db)).toEqual(["Question 1", "Answer 1"]);
    });
  });
});

describe("diagnostics and re-parsing", () => {
  test("emptying a torn file clears its diagnostic and announces the session", () => {
    withArchive((db, roots) => {
      const path = claudePath(roots, ORIGINAL);
      const content = jsonl(claudeTurn(ORIGINAL, 1));
      write(path, content);
      sync(db, roots);
      const { id } = db.query("SELECT id FROM session").get() as { id: number };
      write(path, content.slice(0, 40));
      sync(db, roots);

      write(path, "");
      const changed: number[] = [];
      sync(db, roots, undefined, undefined, {
        onSessionChanged: (sessionId) => changed.push(sessionId),
      });
      expect(changed).toContain(id);
      expect(count(db, "ingest_issue")).toBe(0);
      expect(db.query("SELECT status FROM ingest_source").get()).toEqual({ status: "ok" });
      expect(texts(db)).toEqual(["Question 1", "Answer 1"]);
    });
  });

  test("a changed Claude sidecar does not re-parse an emptied transcript", () => {
    withArchive((db, roots) => {
      const path = join(roots.claudeDir, "project", ORIGINAL, "subagents", "agent-one.jsonl");
      const sidecar = path.replace(/\.jsonl$/, ".meta.json");
      const content = jsonl(claudeTurn(ORIGINAL, 1));
      write(path, content);
      write(sidecar, JSON.stringify({ agentType: "Explore" }));
      sync(db, roots);
      write(path, content.slice(0, 40));
      expect(sync(db, roots).issuesByCode).toEqual({ unparsed_line: 1 });
      const before = archived(db);

      write(sidecar, JSON.stringify({ agentType: "Plan" }));
      for (let run = 0; run < 2; run += 1) {
        expect(sync(db, roots)).toMatchObject({ ingested: 0, skipped: 1, issues: 0 });
      }
      expect(archived(db)).toEqual(before);

      write(path, content);
      sync(db, roots);
      expect(db.query("SELECT agent_type FROM session").get()).toEqual({ agent_type: "Plan" });
      write(sidecar, JSON.stringify({ agentType: "Explore" }));
      expect(sync(db, roots).ingested).toBe(1);
      expect(db.query("SELECT agent_type FROM session").get()).toEqual({ agent_type: "Explore" });
    });
  });

  test("a transcript first seen torn is reported once when its sidecar changes", () => {
    withArchive((db, roots) => {
      const path = join(roots.claudeDir, "project", ORIGINAL, "subagents", "agent-one.jsonl");
      const sidecar = path.replace(/\.jsonl$/, ".meta.json");
      write(path, jsonl(claudeTurn(ORIGINAL, 1)).slice(0, 40));
      write(sidecar, JSON.stringify({ agentType: "Explore" }));
      expect(sync(db, roots).issuesByCode).toEqual({ unparsed_line: 1 });
      write(sidecar, JSON.stringify({ agentType: "Plan" }));
      expect(sync(db, roots)).toMatchObject({ ingested: 0, skipped: 1, issues: 0 });
    });
  });

  test("records of the same size written in the same second are read", () => {
    withArchive((db, roots) => {
      const path = claudePath(roots, ORIGINAL);
      const content = jsonl(claudeTurn(ORIGINAL, 1));
      const second = 1_793_534_400;
      write(path, content);
      sync(db, roots);
      write(path, " ".repeat(Buffer.byteLength(content)));
      utimesSync(path, second + 0.25, second + 0.25);
      sync(db, roots);
      write(path, content.replace("Question 1", "Question 9"));
      utimesSync(path, second + 0.75, second + 0.75);
      expect(sync(db, roots).ingested).toBe(1);
      expect(texts(db)).toEqual(["Question 9", "Answer 1"]);
    });
  });

  test.each(["", "\n  \n"])("a new blank ATIF file (%j) is not reported", (content) => {
    withArchive((db, roots) => {
      write(join(roots.atifDir, "blank.atif.json"), content);
      expect(sync(db, roots)).toMatchObject({ issues: 0, failed: 0 });
      expect(count(db, "ingest_issue")).toBe(0);
    });
  });
});

describe("a file whose session ID changes", () => {
  test.each(["Copilot CLI", "Codex"])(
    "%s keeps an earlier session that has no messages",
    (name) => {
      withArchive((db, roots) => {
        const source = FILE_SOURCES.find((candidate) => candidate.name === name);
        if (source == null) {
          throw new Error(`no ${name} source`);
        }
        const path = source.path(roots);
        const earlierId = name === "Codex" ? "rollout-sample" : "sample";
        const lines = source.content.trimEnd().split("\n");
        const recorded =
          name === "Codex"
            ? [lines[0]?.replace("sess-codex-1", earlierId)]
            : [lines[0]?.replace("copilot-sample-session", earlierId), lines.at(-1)];
        write(path, `${recorded.join("\n")}\n`);
        sync(db, roots);
        const earlier = () =>
          db.query("SELECT * FROM session WHERE source_session_id = ?1").get(earlierId) as {
            message_count: number;
            estimated_cost_usd: number;
          } | null;
        const before = earlier();
        expect(before?.message_count).toBe(0);
        if (name === "Copilot CLI") {
          expect(before?.estimated_cost_usd).toBeGreaterThan(0);
        }

        write(path, source.content);
        sync(db, roots);
        expect(earlier()).toEqual(before);
        expect(count(db, "session")).toBe(2);
      });
    },
  );

  test("a session that recorded only its reasoning effort stays", () => {
    withArchive((db, roots) => {
      const effortOnly = { type: "turn_context", payload: { effort: "high" } };
      write(join(roots.codexDir, "sessions", "rollout-sample.jsonl"), jsonl([effortOnly]));
      sync(db, roots);
      const before = db.query("SELECT * FROM session").get();
      expect(before).toMatchObject({ message_count: 0, reasoning_effort: "high" });

      write(
        join(roots.codexDir, "sessions", "other", "rollout-sample.jsonl"),
        fixture("codex", "sample.jsonl"),
      );
      sync(db, roots);
      expect(count(db, "session")).toBe(2);

      write(
        join(roots.codexDir, "sessions", "rollout-sample.jsonl"),
        fixture("codex", "enriched.jsonl"),
      );
      sync(db, roots);
      expect(
        db
          .query("SELECT reasoning_effort FROM session WHERE source_session_id = 'rollout-sample'")
          .get(),
      ).toEqual({ reasoning_effort: "high" });
    });
  });

  const piHeader = { type: "session", version: 3, id: "pi-other", cwd: "/work/synthetic" };
  const zeroUsage = {
    input_tokens: 0,
    cached_input_tokens: 0,
    output_tokens: 0,
    reasoning_output_tokens: 0,
    total_tokens: 0,
  };
  const RECORDED: {
    name: string;
    path: (r: Required<Roots>) => string;
    first: object;
    next: string;
  }[] = [
    {
      name: "a title that reads []",
      path: (r) => join(r.piDir, "--synthetic--", "sample.jsonl"),
      first: { type: "session_info", name: "[]" },
      next: jsonl([piHeader]),
    },
    {
      name: "zero usage",
      path: (r) => join(r.codexDir, "sessions", "rollout-sample.jsonl"),
      first: {
        type: "event_msg",
        payload: {
          type: "token_count",
          info: { total_token_usage: zeroUsage, last_token_usage: zeroUsage },
        },
      },
      next: fixture("codex", "sample.jsonl"),
    },
  ];
  test.each(RECORDED)("a session that recorded only $name stays", ({ path, first, next }) => {
    withArchive((db, roots) => {
      write(path(roots), jsonl([first]));
      sync(db, roots);
      const { id } = db.query("SELECT id FROM session").get() as { id: number };
      write(path(roots), next);
      sync(db, roots);
      expect(count(db, "session")).toBe(2);
      expect(db.query("SELECT id FROM session WHERE id = ?1").get(id)).toEqual({ id });
    });
  });

  test("replacing a moved blank session keeps the records of the path's own session", () => {
    withArchive((db, roots) => {
      const path = join(roots.codexDir, "sessions", "rollout-sample.jsonl");
      write(path, `${fixture("codex", "sample.jsonl")}{"torn`);
      sync(db, roots);
      const bookkeeping = () => ({
        source: db.query("SELECT * FROM ingest_source WHERE path = ?1").get(path),
        issues: db.query("SELECT * FROM ingest_issue WHERE source_path = ?1").all(path),
        checkpoint: db.query("SELECT path FROM ingest_checkpoint WHERE path = ?1").all(path),
      });
      const before = bookkeeping();
      expect(before.issues).toHaveLength(1);
      expect(before.checkpoint).toHaveLength(1);
      db.query(
        "INSERT INTO session(tool, source_session_id, source_path) VALUES ('codex', 'rollout-sample', ?1)",
      ).run(path);

      rmSync(path);
      write(
        join(roots.codexDir, "archived_sessions", "rollout-sample.jsonl"),
        fixture("codex", "sample.jsonl").replaceAll("sess-codex-1", "sess-codex-2"),
      );
      sync(db, roots);
      expect(
        db.query("SELECT source_session_id FROM session ORDER BY source_session_id").all(),
      ).toEqual([{ source_session_id: "sess-codex-1" }, { source_session_id: "sess-codex-2" }]);
      expect(bookkeeping()).toEqual(before);
    });
  });

  test("a file that loses its session to a copy has no diagnostics or issue status", () => {
    withArchive((db, roots) => {
      const first = join(roots.codexDir, "sessions", "rollout-sample.jsonl");
      write(first, `${fixture("codex", "sample.jsonl")}{"torn`);
      sync(db, roots);
      write(
        join(roots.codexDir, "sessions", "copy", "rollout-sample.jsonl"),
        fixture("codex", "sample.jsonl"),
      );
      sync(db, roots);
      expect(count(db, "ingest_issue")).toBe(0);
      expect(db.query("SELECT status FROM ingest_source WHERE path = ?1").get(first)).toEqual({
        status: "ok",
      });
    });
  });

  test("a blank Codex session stays while its own file is still there", () => {
    withArchive((db, roots) => {
      write(join(roots.codexDir, "sessions", "rollout-sample.jsonl"), "");
      sync(db, roots);
      write(
        join(roots.codexDir, "archived_sessions", "rollout-sample.jsonl"),
        fixture("codex", "sample.jsonl"),
      );
      sync(db, roots);
      expect(count(db, "session")).toBe(2);
    });
  });

  const WORKSPACES: { name: string; describe: (path: string) => void }[] = [
    {
      name: "Gemini CLI",
      describe: (path) =>
        write(join(dirname(dirname(path)), ".project_root"), "/synthetic/workspace"),
    },
    {
      name: "VS Code pretty-printed JSON",
      describe: (path) =>
        write(
          join(dirname(dirname(path)), "workspace.json"),
          JSON.stringify({ folder: "file:///synthetic/workspace" }),
        ),
    },
  ];
  test.each(WORKSPACES)("$name replaces a blank session that has a workspace", (workspace) => {
    withArchive((db, roots) => {
      const source = FILE_SOURCES.find((candidate) => candidate.name === workspace.name);
      if (source == null) {
        throw new Error(`no ${workspace.name} source`);
      }
      const path =
        workspace.name === "Gemini CLI"
          ? source.path(roots)
          : join(roots.vscodeCopilotDir, "workspaceStorage", "abc", "chatSessions", "copied.json");
      workspace.describe(path);
      write(path, "");
      sync(db, roots);
      expect(db.query("SELECT cwd FROM session").all()).toEqual([{ cwd: "/synthetic/workspace" }]);
      write(path, source.content);
      sync(db, roots);
      expect(count(db, "session")).toBe(1);
      expect(count(db, "message")).toBeGreaterThan(0);
    });
  });

  test.each([
    ["first seen torn", false],
    ["torn after it was archived", true],
  ])("a Codex rollout %s and then moved leaves no text after it is deleted", (_, seenFirst) => {
    withArchive((db, roots) => {
      const path = join(roots.codexDir, "sessions", "rollout-sample.jsonl");
      const content = fixture("codex", "sample.jsonl");
      if (seenFirst) {
        write(path, content);
        sync(db, roots);
      }
      write(path, content.slice(0, 40));
      sync(db, roots);
      expect(count(db, "ingest_issue")).toBe(1);
      const moved = join(roots.codexDir, "archived_sessions", "rollout-sample.jsonl");
      mkdirSync(dirname(moved), { recursive: true });
      renameSync(path, moved);
      write(moved, content);
      sync(db, roots);
      expect(count(db, "session")).toBe(1);
      const { id } = db.query("SELECT id FROM session").get() as { id: number };
      setSessionUserState(db, id, "deleted");
      expect(count(db, "ingest_issue")).toBe(0);
      expect(db.query("SELECT path FROM ingest_checkpoint WHERE path = ?1").all(path)).toEqual([]);
    });
  });

  describe.each(WITHOUT_RECORDS)("a Codex rollout holding $name", ({ content }) => {
    const original = fixture("codex", "sample.jsonl");
    function emptyThenMove(db: Database, roots: Required<Roots>, beforeMove?: () => void): string {
      const path = join(roots.codexDir, "sessions", "rollout-sample.jsonl");
      write(path, original);
      sync(db, roots);
      write(path, content(original));
      sync(db, roots);
      beforeMove?.();
      const target = join(roots.codexDir, "archived_sessions", "rollout-sample.jsonl");
      mkdirSync(dirname(target), { recursive: true });
      renameSync(path, target);
      sync(db, roots);
      return target;
    }

    test("keeps its one session when it moves to the archive", () => {
      withArchive((db, roots) => {
        const target = emptyThenMove(db, roots);
        expect(
          db
            .query("SELECT source_session_id, message_count, source_path, is_archived FROM session")
            .all(),
        ).toEqual([
          {
            source_session_id: "sess-codex-1",
            message_count: 4,
            source_path: target,
            is_archived: 1,
          },
        ]);
        expect(db.query("SELECT path FROM ingest_source").all()).toEqual([{ path: target }]);
        expect(sync(db, roots)).toMatchObject({ ingested: 0, skipped: 1, issues: 0 });

        const { id } = db.query("SELECT id FROM session").get() as { id: number };
        setSessionUserState(db, id, "deleted");
        expect(count(db, "session")).toBe(0);
        expect(count(db, "ingest_issue")).toBe(0);
      });
    });

    test("keeps its one session when it is emptied and moved before the next sync", () => {
      withArchive((db, roots) => {
        const path = join(roots.codexDir, "sessions", "2026", "05", "02", "rollout-sample.jsonl");
        write(path, original);
        sync(db, roots);
        const before = db.query("SELECT id, message_count FROM session").all();
        rmSync(path);
        write(join(roots.codexDir, "archived_sessions", "rollout-sample.jsonl"), content(original));
        expect(sync(db, roots)).toMatchObject({ ingested: 0, skipped: 1, failed: 0 });
        expect(db.query("SELECT id, message_count FROM session").all()).toEqual(before);
        expect(sync(db, roots)).toMatchObject({ ingested: 0, skipped: 1, issues: 0 });
      });
    });

    test("keeps its one session when it moves back and forth", () => {
      withArchive((db, roots) => {
        const target = emptyThenMove(db, roots);
        const path = join(roots.codexDir, "sessions", "rollout-sample.jsonl");
        for (const [from, to, archivedFlag] of [
          [target, path, 0],
          [path, target, 1],
          [target, path, 0],
        ] as const) {
          renameSync(from, to);
          sync(db, roots);
          expect(
            db.query("SELECT source_session_id, source_path, is_archived FROM session").all(),
          ).toEqual([
            { source_session_id: "sess-codex-1", source_path: to, is_archived: archivedFlag },
          ]);
        }
        const { id } = db.query("SELECT id FROM session").get() as { id: number };
        setSessionUserState(db, id, "deleted");
        expect(count(db, "ingest_issue")).toBe(0);
        expect(count(db, "session")).toBe(0);
      });
    });

    test("is found again where Decant once read it whole", () => {
      withArchive((db, roots) => {
        const target = join(roots.codexDir, "archived_sessions", "rollout-sample.jsonl");
        const path = join(roots.codexDir, "sessions", "rollout-sample.jsonl");
        write(target, original);
        sync(db, roots);
        mkdirSync(dirname(path), { recursive: true });
        renameSync(target, path);
        sync(db, roots);
        write(path, content(original));
        sync(db, roots);
        renameSync(path, target);
        sync(db, roots);
        expect(
          db.query("SELECT source_path, is_archived, message_count FROM session").all(),
        ).toEqual([{ source_path: target, is_archived: 1, message_count: 4 }]);
      });
    });

    test("is not mistaken for a file of the same name in another Codex home", () => {
      withArchive((db, roots, dir) => {
        const path = join(roots.codexDir, "sessions", "rollout-sample.jsonl");
        write(path, original);
        sync(db, roots);
        rmSync(path);
        const other = join(dir, "other-codex");
        write(join(other, "archived_sessions", "rollout-sample.jsonl"), content(original));
        sync(db, { ...roots, codexDir: other });
        expect(
          db
            .query("SELECT source_path FROM session WHERE source_session_id = 'sess-codex-1'")
            .get(),
        ).toEqual({ source_path: path });
      });
    });

    test("is one session when it was never read whole and moves there and back", () => {
      withArchive((db, roots) => {
        const path = join(roots.codexDir, "sessions", "rollout-sample.jsonl");
        const target = join(roots.codexDir, "archived_sessions", "rollout-sample.jsonl");
        write(path, content(original));
        sync(db, roots);
        mkdirSync(dirname(target), { recursive: true });
        renameSync(path, target);
        sync(db, roots);
        rmSync(target);
        write(path, original);
        sync(db, roots);
        expect(db.query("SELECT source_session_id FROM session").all()).toEqual([
          { source_session_id: "sess-codex-1" },
        ]);
        expect(count(db, "ingest_issue")).toBe(0);
      });
    });

    test("stays deleted when it moves to the archive", () => {
      withArchive((db, roots) => {
        const target = emptyThenMove(db, roots, () => {
          const { id } = db.query("SELECT id FROM session").get() as { id: number };
          setSessionUserState(db, id, "deleted");
        });
        expect(count(db, "session")).toBe(0);
        expect(count(db, "ingest_issue")).toBe(0);
        write(target, original);
        sync(db, roots);
        expect(count(db, "session")).toBe(0);
      });
    });
  });

  describe("a Codex home given as a relative path", () => {
    const original = fixture("codex", "sample.jsonl");
    const torn = original.slice(0, 40);
    const rollout = (home: string) => join(home, "sessions", "rollout-sample.jsonl");
    const archivedRollout = (home: string) =>
      join(home, "archived_sessions", "rollout-sample.jsonl");
    function syncFrom(db: Database, roots: Required<Roots>, cwd: string, codexDir: string): void {
      const previous = process.cwd();
      process.chdir(cwd);
      try {
        sync(db, { ...roots, codexDir: resolveConfig({ codexDir }).codexDir });
      } finally {
        process.chdir(previous);
      }
    }
    function move(from: string, to: string): void {
      mkdirSync(dirname(to), { recursive: true });
      renameSync(from, to);
    }

    test("keeps a deleted session deleted when its torn file moves", () => {
      withArchive((db, roots) => {
        const home = roots.codexDir;
        write(rollout(home), original);
        syncFrom(db, roots, home, ".");
        write(rollout(home), torn);
        syncFrom(db, roots, home, ".");
        const { id } = db.query("SELECT id FROM session").get() as { id: number };
        setSessionUserState(db, id, "deleted");
        move(rollout(home), archivedRollout(home));
        syncFrom(db, roots, dirname(home), "codex");
        expect(db.query("SELECT path FROM ingest_source").all()).toEqual([
          { path: archivedRollout(home) },
        ]);
        expect(count(db, "session")).toBe(0);
        expect(count(db, "ingest_issue")).toBe(0);
      });
    });

    function syncPathFrom(db: Database, roots: Required<Roots>, cwd: string, path: string) {
      const previous = process.cwd();
      process.chdir(cwd);
      try {
        return sync(db, { ...roots, sourcePaths: [path] });
      } finally {
        process.chdir(previous);
      }
    }

    test("is the same file when it is named with a relative --path", () => {
      withArchive((db, roots) => {
        const home = roots.codexDir;
        const named = join("sessions", "rollout-sample.jsonl");
        write(rollout(home), original);
        syncFrom(db, roots, home, ".");
        const before = db.query("SELECT * FROM session").all();
        expect(syncPathFrom(db, roots, home, named)).toMatchObject({ ingested: 0, skipped: 1 });
        expect(db.query("SELECT * FROM session").all()).toEqual(before);

        write(rollout(home), "");
        syncPathFrom(db, roots, home, named);
        write(rollout(home), original.replaceAll("List", "tsiL"));
        syncFrom(db, roots, home, ".");
        expect(
          db.query("SELECT source_session_id, source_path, message_count FROM session").all(),
        ).toEqual([
          { source_session_id: "sess-codex-1", source_path: rollout(home), message_count: 4 },
        ]);
        expect(db.query("SELECT path FROM ingest_source").all()).toEqual([{ path: rollout(home) }]);
      });
    });

    function syncStoringRelativePaths(db: Database, roots: Required<Roots>, home: string): void {
      const previous = process.cwd();
      process.chdir(home);
      try {
        sync(db, { ...roots, codexDir: "." });
      } finally {
        process.chdir(previous);
      }
    }
    const NAMED = join("sessions", "rollout-sample.jsonl");
    const indexLine = (id: string, name: string): string => jsonl([{ id, thread_name: name }]);

    describe("stored as a relative path by an earlier release", () => {
      function upgraded(
        run: (db: Database, roots: Required<Roots>, home: string, stored: object) => void,
      ): void {
        withArchive((db, roots, dir) => {
          const home = roots.codexDir;
          write(rollout(home), original);
          write(join(home, "session_index.jsonl"), indexLine("sess-codex-1", "Synthetic title"));
          syncStoringRelativePaths(db, roots, home);
          expect(db.query("SELECT path FROM ingest_source").all()).toEqual([{ path: NAMED }]);
          const stored = db.query("SELECT * FROM session").get() as object;
          run(db, { ...roots, codexDir: join(dir, "default-codex") }, home, stored);
        });
      }
      const sessions = (db: Database): unknown[] => db.query("SELECT * FROM session").all();
      const paths = (db: Database): unknown[] =>
        db
          .query(
            "SELECT path FROM ingest_source UNION ALL SELECT path || '#checkpoint' FROM ingest_checkpoint",
          )
          .all();

      test("is renamed without being read again, even without a title index", () => {
        upgraded((db, roots, home, stored) => {
          rmSync(join(home, "session_index.jsonl"));
          expect(syncPathFrom(db, roots, home, NAMED)).toMatchObject({ ingested: 0, skipped: 1 });
          expect(sessions(db)).toEqual([{ ...stored, source_path: rollout(home) }]);
          expect(paths(db)).toEqual([
            { path: rollout(home) },
            { path: `${rollout(home)}#checkpoint` },
          ]);
          assertDatabaseIntegrity(db);
        });
      });

      test.each(WITHOUT_RECORDS)("keeps one session when it now holds $name", ({ content }) => {
        upgraded((db, roots, home, stored) => {
          write(rollout(home), content(original));
          syncFrom(db, roots, home, ".");
          expect(sessions(db)).toEqual([{ ...stored, source_path: rollout(home) }]);
          assertDatabaseIntegrity(db);
        });
      });

      test("stays deleted when it is now torn", () => {
        upgraded((db, roots, home) => {
          const { id } = db.query("SELECT id FROM session").get() as { id: number };
          setSessionUserState(db, id, "deleted");
          write(rollout(home), torn);
          syncFrom(db, roots, home, ".");
          expect(count(db, "session")).toBe(0);
          expect(count(db, "ingest_issue")).toBe(0);
        });
      });

      test("is left alone when another directory holds a file at the same relative path", () => {
        upgraded((db, roots, home) => {
          const other = join(dirname(home), "other-codex");
          write(archivedRollout(other), torn);
          syncFrom(db, roots, other, ".");
          syncFrom(db, roots, dirname(home), "other-codex");
          expect(db.query("SELECT source_path FROM session WHERE message_count > 0").all()).toEqual(
            [{ source_path: NAMED }],
          );
        });
      });
    });

    test("takes its title from its own directory first", () => {
      withArchive((db, roots, dir) => {
        const first = join(dir, "first");
        const second = join(dir, "second");
        const secondPath = join(second, "sessions", "rollout-second.jsonl");
        write(rollout(first), original);
        write(secondPath, original.replaceAll("sess-codex-1", "sess-codex-2"));
        write(
          join(first, "session_index.jsonl"),
          indexLine("sess-codex-1", "First") + indexLine("sess-codex-2", "Stale second"),
        );
        write(
          join(second, "session_index.jsonl"),
          indexLine("sess-codex-1", "Stale first") + indexLine("sess-codex-2", "Second"),
        );
        sync(db, { ...roots, codexDir: first, sourcePaths: [rollout(first), secondPath] });
        expect(db.query("SELECT title FROM session ORDER BY source_session_id").all()).toEqual([
          { title: "First" },
          { title: "Second" },
        ]);
      });
    });

    test("is archived when it is named from inside archived_sessions", () => {
      withArchive((db, roots) => {
        const path = archivedRollout(roots.codexDir);
        write(path, original);
        syncPathFrom(db, roots, dirname(path), "rollout-sample.jsonl");
        expect(db.query("SELECT source_path, is_archived FROM session").all()).toEqual([
          { source_path: path, is_archived: 1 },
        ]);
      });
    });

    test("replaces a blank session when its file moves and is written", () => {
      withArchive((db, roots) => {
        const home = roots.codexDir;
        write(rollout(home), "");
        syncFrom(db, roots, home, ".");
        move(rollout(home), archivedRollout(home));
        write(archivedRollout(home), original);
        syncFrom(db, roots, home, ".");
        expect(db.query("SELECT source_session_id FROM session").all()).toEqual([
          { source_session_id: "sess-codex-1" },
        ]);
      });
    });

    test.each([
      ["resolved", syncFrom],
      [
        "stored as given",
        (db: Database, roots: Required<Roots>, cwd: string, codexDir: string) => {
          const previous = process.cwd();
          process.chdir(cwd);
          try {
            sync(db, { ...roots, codexDir });
          } finally {
            process.chdir(previous);
          }
        },
      ],
    ])("does not mix up two homes synced from inside each (%s)", (_, run) => {
      withArchive((db, roots, dir) => {
        const first = join(dir, "first");
        const second = join(dir, "second");
        write(rollout(first), original);
        write(archivedRollout(second), torn);
        run(db, roots, first, ".");
        const before = db
          .query("SELECT id, source_path, is_archived, message_count FROM session")
          .get();
        run(db, roots, second, ".");
        expect(
          db
            .query(
              "SELECT id, source_path, is_archived, message_count FROM session WHERE source_session_id = 'sess-codex-1'",
            )
            .get(),
        ).toEqual(before);
      });
    });
  });

  test("a Codex rollout first seen empty and then archived is one session", () => {
    withArchive((db, roots) => {
      const path = join(roots.codexDir, "sessions", "rollout-sample.jsonl");
      write(path, "");
      sync(db, roots);
      expect(count(db, "session")).toBe(1);
      const moved = join(roots.codexDir, "archived_sessions", "rollout-sample.jsonl");
      mkdirSync(dirname(moved), { recursive: true });
      renameSync(path, moved);
      write(moved, fixture("codex", "sample.jsonl"));
      sync(db, roots);
      expect(db.query("SELECT source_session_id FROM session").all()).toEqual([
        { source_session_id: "sess-codex-1" },
      ]);
    });
  });
});

describe("a rewrite that still holds records", () => {
  test("removes the messages the file no longer has", () => {
    withArchive((db, roots) => {
      const path = claudePath(roots, ORIGINAL);
      write(path, jsonl([...claudeTurn(ORIGINAL, 1), ...claudeTurn(ORIGINAL, 2)]));
      sync(db, roots);
      write(path, `${jsonl(claudeTurn(ORIGINAL, 1))}{"type":"user","mess`);
      expect(sync(db, roots).ingested).toBe(1);
      expect(texts(db)).toEqual(["Question 1", "Answer 1"]);
    });
  });

  test("clears the messages when only session metadata is left", () => {
    withArchive((db, roots) => {
      const path = claudePath(roots, ORIGINAL);
      write(path, jsonl(claudeTurn(ORIGINAL, 1)));
      sync(db, roots);
      write(path, jsonl([{ type: "summary", summary: "Synthetic summary", leafUuid: "a1" }]));
      expect(sync(db, roots).ingested).toBe(1);
      expect(count(db, "message")).toBe(0);
    });
  });
});

describe("other sessions", () => {
  test("a fork keeps its share of the cost when either file is emptied", () => {
    for (const emptied of [ORIGINAL, FORK]) {
      withArchive((db, roots) => {
        const other = emptied === ORIGINAL ? FORK : ORIGINAL;
        write(
          claudePath(roots, ORIGINAL),
          jsonl([...claudeTurn(ORIGINAL, 1), ...claudeTurn(ORIGINAL, 2)]),
        );
        write(
          claudePath(roots, FORK),
          jsonl([...claudeTurn(FORK, 1, ORIGINAL), ...claudeTurn(FORK, 3)]),
        );
        sync(db, roots);
        const before = archived(db);
        expect(before.billed).toHaveLength(3);
        expect(count(db, "unbilled_request")).toBe(1);

        write(claudePath(roots, emptied), "");
        sync(db, roots);
        expect(archived(db)).toEqual(before);

        const emptiedCost = (): unknown =>
          db
            .query(
              "SELECT * FROM billed_request WHERE session_id = (SELECT id FROM session WHERE source_session_id = ?1) ORDER BY request_id",
            )
            .all(emptied);
        const claims = emptiedCost();
        const costBefore = costs(db).find(
          (row) => (row as { source_session_id: string }).source_session_id === emptied,
        );
        appendFileSync(claudePath(roots, other), jsonl(claudeTurn(other, 4)));
        expect(sync(db, roots).ingested).toBe(1);
        expect(emptiedCost()).toEqual(claims);
        expect(costs(db)).toContainEqual(costBefore);
      });
    }
  });

  test("a fork that repeats a reply bills the same whether a file is emptied or deleted", () => {
    const repeated = (session: string, copiedFrom?: string): object[] => {
      const [question, reply] = claudeTurn(session, 1, copiedFrom);
      return [
        question,
        reply,
        { ...reply, uuid: "a1-again", requestId: "req_1_again" },
      ] as object[];
    };
    for (const removed of [ORIGINAL, FORK]) {
      const other = removed === ORIGINAL ? FORK : ORIGINAL;
      const [emptied, deleted] = [
        (path: string) => writeFileSync(path, ""),
        (path: string) => rmSync(path),
      ].map((remove) => {
        let result: unknown[] = [];
        withArchive((db, roots) => {
          write(claudePath(roots, ORIGINAL), jsonl(repeated(ORIGINAL)));
          write(
            claudePath(roots, FORK),
            jsonl([...repeated(FORK, ORIGINAL), ...claudeTurn(FORK, 2)]),
          );
          sync(db, roots);
          expect(count(db, "unbilled_request")).toBe(2);
          const before = costs(db);
          remove(claudePath(roots, removed));
          sync(db, roots);
          expect(costs(db)).toEqual(before);
          appendFileSync(claudePath(roots, other), jsonl(claudeTurn(other, 3)));
          sync(db, roots);
          const appended = costs(db);
          write(claudePath(roots, removed), jsonl(claudeTurn(removed, 4)));
          sync(db, roots);
          result = [appended, costs(db)];
          expect(count(db, "unbilled_request")).toBe(0);
        });
        return result;
      });
      expect(emptied).toEqual(deleted);
    }
  });

  test("an empty file elsewhere with the same session ID leaves the session alone", () => {
    withArchive((db, roots) => {
      write(claudePath(roots, ORIGINAL), jsonl(claudeTurn(ORIGINAL, 1)));
      sync(db, roots);
      const before = archived(db);
      write(claudePath(roots, ORIGINAL, "worktree"), "");
      sync(db, roots);
      expect(archived(db)).toEqual(before);
      expect(sync(db, roots)).toMatchObject({ scanned: 2, ingested: 0, skipped: 2 });
    });
  });

  test("another copy of a deleted session does not bring its text back", () => {
    withArchive((db, roots) => {
      const content = jsonl(claudeTurn(ORIGINAL, 1));
      const older = claudePath(roots, ORIGINAL);
      write(older, content);
      sync(db, roots);
      write(claudePath(roots, ORIGINAL, "worktree"), content);
      sync(db, roots);
      const { id } = db.query("SELECT id FROM session").get() as { id: number };
      setSessionUserState(db, id, "deleted");

      write(older, content.slice(0, 40));
      expect(sync(db, roots)).toMatchObject({ ingested: 0, issues: 0, failed: 0 });
      expect(count(db, "ingest_issue")).toBe(0);
      expect(count(db, "session")).toBe(0);
    });
  });

  test("a deleted session stays deleted when its file is emptied", () => {
    withArchive((db, roots) => {
      const path = join(roots.codexDir, "sessions", "rollout-sample.jsonl");
      write(path, fixture("codex", "sample.jsonl"));
      sync(db, roots);
      const { id } = db.query("SELECT id FROM session").get() as { id: number };
      setSessionUserState(db, id, "deleted");
      write(path, "{");
      expect(sync(db, roots)).toMatchObject({ ingested: 0, skipped: 1, issues: 0 });
      expect(count(db, "session")).toBe(0);
      expect(db.query("SELECT status, session_id FROM ingest_source").get()).toEqual({
        status: "skipped_deleted",
        session_id: null,
      });
      write(path, fixture("codex", "sample.jsonl"));
      sync(db, roots);
      expect(count(db, "session")).toBe(0);
    });
  });
});

describe("an emptied SQLite store", () => {
  const STORES: { name: string; build: (roots: Required<Roots>) => string }[] = [
    {
      name: "Cursor",
      build: (r) => {
        const chat = join(r.cursorDir, "workspace", "sample");
        buildCursorChat(chat);
        return join(chat, "store.db");
      },
    },
    {
      name: "Hermes",
      build: (r) => {
        mkdirSync(r.hermesDir, { recursive: true });
        const path = join(r.hermesDir, "state.db");
        buildHermesFixtureDb(path, ["sample.sql"]);
        return path;
      },
    },
    {
      name: "OpenCode",
      build: (r) => {
        mkdirSync(r.opencodeDir, { recursive: true });
        const path = join(r.opencodeDir, "opencode.db");
        buildOpenCodeFixtureDb(path, ["sample.sql"]);
        return path;
      },
    },
  ];
  for (const store of STORES) {
    test(`${store.name} keeps its sessions without a failure or a warning`, () => {
      withArchive((db, roots) => {
        const path = store.build(roots);
        sync(db, roots);
        const before = archived(db);
        expect(before.rows.message.length).toBeGreaterThan(0);

        writeFileSync(path, "");
        const warnings: string[] = [];
        const warn: DiscoveryWarn = (message) => warnings.push(message);
        discover(roots, warn);
        expect(warnings).toEqual([]);
        for (let run = 0; run < 2; run += 1) {
          expect(sync(db, roots)).toMatchObject({ ingested: 0, issues: 0, failed: 0 });
          expect(archived(db)).toEqual(before);
        }
      });
    });
  }

  test("an emptied Hermes profile is not replaced by an older copy of the session", () => {
    withArchive((db, roots) => {
      hermesCopy(join(roots.hermesDir, "state.db"), "Older reply", 1_767_322_800);
      const newer = join(roots.hermesDir, "profiles", "work", "state.db");
      hermesCopy(newer, "Newer reply", 1_767_409_200);
      sync(db, roots);
      expect(texts(db)).toEqual(["Synthetic question", "Newer reply"]);

      writeFileSync(newer, "");
      for (let run = 0; run < 2; run += 1) {
        expect(sync(db, roots)).toMatchObject({ ingested: 0, skipped: 1, failed: 0 });
        expect(texts(db)).toEqual(["Synthetic question", "Newer reply"]);
      }
    });
  });
});
