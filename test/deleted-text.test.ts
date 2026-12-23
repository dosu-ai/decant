import type { Database } from "bun:sqlite";
import { afterAll, describe, expect, spyOn, test } from "bun:test";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { resetSync } from "@logtape/logtape";
import { runCli } from "../src/cli.ts";
import type { Config } from "../src/config.ts";
import { closeDb, openDb } from "../src/db.ts";
import { type IngestConfig, sync } from "../src/ingest.ts";
import { configureLogging, getDecantLogger } from "../src/logging.ts";
import { regenerate } from "../src/recommendations.ts";
import { purgeDeletedSearchText, searchPurgePending } from "../src/search-purge.ts";
import { handleRequest, serve } from "../src/server.ts";
import { inheritDeletedSessionTombstone, setSessionUserState } from "../src/session-user-state.ts";
import goldenMeta from "./golden/meta.json";
import { archiveValues, columnsHolding } from "./helpers/archive-scan.ts";
import { stageFixtures } from "./helpers/stage-fixtures.ts";

const workDir = mkdtempSync(join(tmpdir(), "decant-deleted-text-"));
afterAll(() => rmSync(workDir, { recursive: true, force: true }));

let caseCount = 0;
function freshConfig(): Config {
  caseCount += 1;
  const root = join(workDir, `case-${caseCount}`);
  return {
    dbPath: join(root, "archive.db"),
    claudeDir: join(root, "claude"),
    codexDir: join(root, "codex"),
    geminiDir: join(root, "gemini"),
    opencodeDir: join(root, "opencode"),
    cursorDir: join(root, "cursor"),
    copilotDir: join(root, "copilot"),
    vscodeCopilotDir: join(root, "vscode"),
    atifDir: join(root, "atif"),
  };
}

function writeSource(path: string, lines: readonly unknown[]): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, toJsonl(lines));
}

function toJsonl(lines: readonly unknown[]): string {
  return lines
    .map((line) => `${typeof line === "string" ? line : JSON.stringify(line)}\n`)
    .join("");
}

/**
 * The search index stores a word without the letters it shares with the word
 * sorted before it, so each phrase starts differently and is matched by its tail.
 */
const DELETED = {
  prompt: "aqpromptsecret",
  reply: "breplysecret",
  toolInput: "cwtoolinputsecret",
  toolOutput: "dztooloutputsecret",
  toolName: "eqtoolnamesecret",
  server: "fkserversecret",
  file: "gvfilesecret",
  folder: "hxfoldersecret",
  badLine: "jbbadlinesecret",
  pendingCall: "kwpendingcallsecret",
  childPrompt: "lzchildpromptsecret",
  childReply: "mqchildreplysecret",
} as const;
const KEPT = "nvkeptphrase";
const tail = (phrase: string): string => phrase.slice(2);

function claudeTurns(
  sessionId: string,
  cwd: string,
  prompt: string,
  content: readonly unknown[],
  result: string,
  extra: Record<string, unknown> = {},
): unknown[] {
  const base = { sessionId, cwd, version: "2.1.0", ...extra };
  const at = (second: number): string =>
    new Date(Date.now() - 60_000 + second * 1000).toISOString();
  return [
    {
      ...base,
      type: "user",
      uuid: `${sessionId}-${prompt}-1`,
      timestamp: at(0),
      message: { role: "user", content: prompt },
    },
    {
      ...base,
      type: "assistant",
      uuid: `${sessionId}-${prompt}-2`,
      parentUuid: `${sessionId}-${prompt}-1`,
      requestId: `req-${prompt}`,
      timestamp: at(1),
      message: {
        id: `msg-${prompt}`,
        role: "assistant",
        model: "claude-opus-4-7",
        usage: { input_tokens: 1000, output_tokens: 200 },
        content,
      },
    },
    {
      ...base,
      type: "user",
      uuid: `${sessionId}-${prompt}-3`,
      parentUuid: `${sessionId}-${prompt}-2`,
      timestamp: at(2),
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: `call-${prompt}`, content: result }],
      },
    },
  ];
}

interface Sources {
  config: Config;
  deletedPath: string;
  childPath: string;
  keptPath: string;
}

function writeClaudeSources(): Sources {
  const config = freshConfig();
  const project = join(config.claudeDir, "project");
  const deletedPath = join(project, "doomed.jsonl");
  const childPath = join(project, "doomed", "subagents", "agent-helper.jsonl");
  const keptPath = join(project, "kept.jsonl");
  const cwd = `/work/${DELETED.folder}`;
  const file = `${cwd}/${DELETED.file}.ts`;
  writeSource(deletedPath, [
    ...claudeTurns(
      "doomed",
      cwd,
      DELETED.prompt,
      [
        { type: "text", text: DELETED.reply },
        { type: "tool_use", id: "read", name: "Read", input: { file_path: file } },
        {
          type: "tool_use",
          id: `call-${DELETED.prompt}`,
          name: `mcp__${DELETED.server}__${DELETED.toolName}`,
          input: { query: DELETED.toolInput },
        },
        {
          type: "tool_use",
          id: "spawn",
          name: "Task",
          input: { prompt: "help", subagent_type: "general" },
        },
        { type: "tool_use", id: "waiting", name: "Bash", input: { command: DELETED.pendingCall } },
      ],
      DELETED.toolOutput,
    ),
    `{"type":"user","broken":"${DELETED.badLine}`,
  ]);
  writeSource(
    childPath,
    claudeTurns(
      "doomed",
      cwd,
      DELETED.childPrompt,
      [{ type: "text", text: DELETED.childReply }],
      "done",
      { isSidechain: true, agentId: "helper" },
    ),
  );
  writeSource(keptPath, [
    ...claudeTurns("kept", "/work/kept", KEPT, [{ type: "text", text: KEPT }], KEPT),
    `{"type":"user","broken":"${KEPT}`,
  ]);
  return { config, deletedPath, childPath, keptPath };
}

function sessionId(db: Database, sourceSessionId: string): number {
  const row = db
    .query<{ id: number }, [string]>("SELECT id FROM session WHERE source_session_id = ?1")
    .get(sourceSessionId);
  if (row == null) {
    throw new Error(`no session ${sourceSessionId}`);
  }
  return row.id;
}

function withArchive<T>(config: Config, read: (db: Database) => T): T {
  const db = openDb(config.dbPath);
  try {
    return read(db);
  } finally {
    closeDb(db);
  }
}

function leftovers(db: Database): Record<string, string[]> {
  return Object.fromEntries(
    Object.entries(DELETED)
      .map(([name, phrase]) => [name, columnsHolding(db, tail(phrase))] as const)
      .filter(([, columns]) => columns.length > 0),
  );
}

function rowsOf(db: Database, id: number): unknown {
  return {
    session: db.query("SELECT * FROM session WHERE id = ?1").all(id),
    messages: db.query("SELECT * FROM message WHERE session_id = ?1").all(id),
    blocks: db.query("SELECT * FROM block WHERE session_id = ?1").all(id),
    calls: db.query("SELECT * FROM tool_call WHERE session_id = ?1").all(id),
    source: db.query("SELECT * FROM ingest_source WHERE session_id = ?1").all(id),
    checkpoint: db
      .query(
        `SELECT * FROM ingest_checkpoint
          WHERE path IN (SELECT path FROM ingest_source WHERE session_id = ?1)`,
      )
      .all(id),
    issues: db
      .query(
        `SELECT * FROM ingest_issue
          WHERE source_path IN (SELECT path FROM ingest_source WHERE session_id = ?1)`,
      )
      .all(id),
  };
}

const deleteRequest = (id: number): Request =>
  new Request(`http://127.0.0.1:3000/api/sessions/${id}/state`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ state: "deleted" }),
  });

const deleteWith: Record<string, (config: Config, id: number) => Promise<void>> = {
  CLI: async (config, id) => {
    const result = await runCli(["--db", config.dbPath, "session", "rm", String(id), "--yes"]);
    expect(result).toMatchObject({ code: 0, stderr: "" });
  },
  "web UI": async (config, id) => {
    const response = await handleRequest(deleteRequest(id), config);
    expect(response.status).toBe(200);
  },
};

describe("deleting a session", () => {
  for (const [surface, remove] of Object.entries(deleteWith)) {
    test(`from the ${surface} leaves none of its text in the archive`, async () => {
      const { config } = writeClaudeSources();
      const { id, kept } = withArchive(config, (db) => {
        sync(db, config);
        const before = leftovers(db);
        expect(Object.keys(before).sort()).toEqual(Object.keys(DELETED).sort());
        expect(before.prompt).toContain("ingest_checkpoint.state_blob");
        expect(before.prompt).toContain("block_fts_data.block");
        expect(before.badLine).toContain("ingest_issue.raw_line");
        expect(db.query("SELECT COUNT(*) AS n FROM session").get()).toEqual({ n: 3 });
        return { id: sessionId(db, "doomed"), kept: rowsOf(db, sessionId(db, "kept")) };
      });

      await remove(config, id);

      withArchive(config, (db) => {
        expect(leftovers(db)).toEqual({});
        expect(searchPurgePending(db)).toBe(false);
        expect(rowsOf(db, sessionId(db, "kept"))).toEqual(kept);
        expect(
          db.query("SELECT COUNT(*) AS n FROM block_fts WHERE block_fts MATCH ?1").get(KEPT),
        ).toEqual({ n: 2 });
        db.query("INSERT INTO block_fts(block_fts, rank) VALUES ('integrity-check', 1)").run();
      });
    });
  }

  test("from a running server clears the search index in the background", async () => {
    const { config } = writeClaudeSources();
    const id = withArchive(config, (db) => {
      sync(db, config);
      return sessionId(db, "doomed");
    });
    const server = serve({ config, port: 0 });
    try {
      const response = await fetch(new URL(`/api/sessions/${id}/state`, server.url), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ state: "deleted" }),
      });
      expect(response.status).toBe(200);
      const deadline = Date.now() + 10_000;
      while (withArchive(config, searchPurgePending) && Date.now() < deadline) {
        await Bun.sleep(25);
      }
      expect(withArchive(config, leftovers)).toEqual({});
    } finally {
      await server.stop(true);
    }
  });

  test("leaves nothing after a source file changes on later syncs", () => {
    const { config, deletedPath, childPath } = writeClaudeSources();
    const original = readFileSync(deletedPath, "utf8");
    const more = toJsonl(
      claudeTurns(
        "doomed",
        "/work/x",
        `${DELETED.prompt}2`,
        [{ type: "text", text: DELETED.reply }],
        DELETED.toolOutput,
      ),
    );
    withArchive(config, (db) => {
      sync(db, config);
      setSessionUserState(db, sessionId(db, "doomed"), "deleted");
      const moved = join(config.claudeDir, "other-project", "doomed.jsonl");
      const changes: Record<string, () => void> = {
        unchanged: () => {},
        grown: () => appendFileSync(deletedPath, more),
        "grown again": () => appendFileSync(deletedPath, `{"broken":"${DELETED.badLine}\n`),
        emptied: () => writeFileSync(deletedPath, ""),
        rewritten: () => writeFileSync(deletedPath, `${original}${more}${original}`),
        moved: () => {
          mkdirSync(dirname(moved), { recursive: true });
          renameSync(deletedPath, moved);
        },
        "child grown": () => appendFileSync(childPath, more),
      };
      for (const [change, apply] of Object.entries(changes)) {
        apply();
        sync(db, config);
        expect({ change, left: leftovers(db) }).toEqual({ change, left: {} });
        expect({
          change,
          sessions: db.query("SELECT COUNT(*) AS n FROM message").get(),
        }).toEqual({ change, sessions: { n: 3 } });
      }
    });
  });

  const header: Record<string, { path: (config: Config) => string; lines: unknown[] }> = {
    codex: {
      path: ({ codexDir }) =>
        join(codexDir, "sessions", "rollout-2026-01-01T00-00-00-doomed.jsonl"),
      lines: [
        { type: "session_meta", payload: { id: "doomed", cwd: "/work/doomed" } },
        {
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: DELETED.prompt }],
          },
        },
      ],
    },
    gemini: {
      path: ({ geminiDir }) => join(geminiDir, "project", "chats", "session-doomed.jsonl"),
      lines: [
        { sessionId: "doomed", kind: "main" },
        { id: "user-1", type: "user", content: [{ text: DELETED.prompt }] },
      ],
    },
    copilot: {
      path: ({ copilotDir }) => join(copilotDir, "folder", "events.jsonl"),
      lines: [
        { type: "session.start", data: { sessionId: "doomed" } },
        { type: "user.message", data: { content: DELETED.prompt } },
      ],
    },
  };
  for (const [tool, { path: pathIn, lines }] of Object.entries(header)) {
    test(`stays away when its ${tool} log loses the header that names it`, () => {
      const config = freshConfig();
      const path = pathIn(config);
      const messages = lines.slice(1);
      mkdirSync(dirname(config.dbPath), { recursive: true });
      withArchive(config, (db) => {
        const syncAs = (content: readonly unknown[]): void => {
          writeSource(path, [...content, `{"broken":"${DELETED.badLine}`]);
          sync(db, config);
        };
        syncAs(lines);
        expect(Object.keys(leftovers(db))).toEqual(["prompt", "badLine"]);
        setSessionUserState(db, sessionId(db, "doomed"), "deleted");

        writeFileSync(path, "");
        sync(db, config);
        for (const content of [messages, lines, messages]) {
          syncAs(content);
          expect(leftovers(db)).toEqual({});
          expect(db.query("SELECT source_session_id FROM session").all()).toEqual([]);
        }
      });
    });
  }

  test("comes back after the documented recovery even when its log lost the header", () => {
    const config = freshConfig();
    const { path: pathIn, lines } = header.codex as (typeof header)[string];
    mkdirSync(dirname(config.dbPath), { recursive: true });
    withArchive(config, (db) => {
      writeSource(pathIn(config), lines);
      sync(db, config);
      setSessionUserState(db, sessionId(db, "doomed"), "deleted");
      writeSource(pathIn(config), lines.slice(1));
      sync(db, config);
      db.exec(`
        DELETE FROM session_user_state WHERE state = 'deleted';
        DELETE FROM ingest_source WHERE status = 'skipped_deleted';
      `);
      sync(db, config);
      expect(db.query("SELECT source_session_id FROM session").all()).toHaveLength(1);
    });
  });

  const codexLine = (type: string, payload: object, ordinal: number): object => ({
    ordinal,
    type,
    payload,
  });
  const codexPrompt = (text: string, ordinal: number): object =>
    codexLine(
      "response_item",
      { type: "message", role: "user", content: [{ type: "input_text", text }] },
      ordinal,
    );

  test("a deleted fork does not replace its parent when only the replayed header is left", () => {
    const config = freshConfig();
    const sessions = join(config.codexDir, "sessions");
    const replay = [
      codexLine("session_meta", { id: "parent" }, 1),
      codexPrompt("shared", 2),
      codexPrompt(DELETED.prompt, 3),
    ];
    const forkHeader = {
      id: "fork",
      forked_from_id: "parent",
      parent_thread_id: "parent",
      subagent_history_start_ordinal: 3,
    };
    mkdirSync(dirname(config.dbPath), { recursive: true });
    withArchive(config, (db) => {
      writeSource(join(sessions, "rollout-parent.jsonl"), [
        codexLine("session_meta", { id: "parent" }, 0),
        codexPrompt("shared", 1),
        codexPrompt("only in the parent", 2),
      ]);
      const forkPath = join(sessions, "rollout-fork.jsonl");
      writeSource(forkPath, [codexLine("session_meta", forkHeader, 0), ...replay]);
      sync(db, config);
      const parent = sessionId(db, "parent");
      setSessionUserState(db, sessionId(db, "fork"), "deleted");
      const kept = rowsOf(db, parent);

      writeSource(forkPath, replay);
      sync(db, config);
      sync(db, config);
      expect(leftovers(db)).toEqual({});
      expect(sessionId(db, "parent")).toBe(parent);
      expect(rowsOf(db, parent)).toEqual(kept);
    });
  });

  test.each([
    ["before", false],
    ["after", true],
  ])(
    "stays away when its Codex log is cut to a torn line and archived %s the delete",
    (_, late) => {
      const config = freshConfig();
      const { path: pathIn, lines } = header.codex as (typeof header)[string];
      const path = pathIn(config);
      const archived = path.replace("sessions", "archived_sessions");
      const torn = `{"broken":"${DELETED.badLine}`;
      mkdirSync(dirname(config.dbPath), { recursive: true });
      withArchive(config, (db) => {
        writeSource(path, lines);
        sync(db, config);
        const remove = (): void => {
          setSessionUserState(db, sessionId(db, "doomed"), "deleted");
        };
        const archive = (): void => {
          mkdirSync(dirname(archived), { recursive: true });
          renameSync(path, archived);
        };
        for (const [step, content] of [
          [late ? remove : archive, [torn]],
          [late ? archive : remove, [torn, ""]],
          [() => {}, lines.slice(1)],
          [() => {}, lines],
        ] as const) {
          writeSource(existsSync(archived) ? archived : path, content);
          sync(db, config);
          step();
          sync(db, config);
        }
        expect(leftovers(db)).toEqual({});
        expect(db.query("SELECT source_session_id FROM session").all()).toEqual([]);
      });
    },
  );

  test("stays away when its Codex log is archived and loses its header before a sync", () => {
    const config = freshConfig();
    const { path: pathIn, lines } = header.codex as (typeof header)[string];
    const path = pathIn(config);
    const archived = path.replace("sessions", "archived_sessions");
    mkdirSync(dirname(config.dbPath), { recursive: true });
    withArchive(config, (db) => {
      writeSource(path, lines);
      sync(db, config);
      setSessionUserState(db, sessionId(db, "doomed"), "deleted");
      rmSync(path);
      writeSource(archived, lines.slice(1));
      sync(db, config);
      expect(leftovers(db)).toEqual({});
      expect(db.query("SELECT id FROM session").all()).toEqual([]);
    });
  });

  describe("with ATIF files", () => {
    const trajectory = (text: string, fields: object = {}): object => ({
      schema_version: "ATIF-v1.8",
      steps: [{ step_id: 1, source: "user", message: text }],
      ...fields,
    });
    const refersTo = (
      path: string,
      named: object = { session_id: "summary-run" },
      text: string = DELETED.reply,
    ): object => ({
      steps: [
        { step_id: 1, source: "user", message: text },
        {
          step_id: 2,
          source: "agent",
          message: "",
          tool_calls: [{ tool_call_id: "call-1", function_name: "summarize", arguments: {} }],
          observation: {
            results: [
              {
                source_call_id: "call-1",
                content: "done",
                subagent_trajectory_ref: [{ trajectory_path: path, ...named }],
              },
            ],
          },
        },
      ],
    });
    const withAtif = (
      run: (tools: {
        db: Database;
        write: (name: string, document: object) => void;
        remove: (id: string) => void;
        ids: () => string[];
        dir: string;
        resync: () => void;
      }) => void,
    ): void => {
      const config = freshConfig();
      const dir = config.atifDir as string;
      mkdirSync(dirname(config.dbPath), { recursive: true });
      mkdirSync(dir, { recursive: true });
      withArchive(config, (db) => {
        const resync = (): void => {
          sync(db, config);
        };
        run({
          db,
          dir,
          resync,
          write: (name, document) => {
            writeFileSync(join(dir, name), JSON.stringify(document));
            resync();
          },
          remove: (id) => {
            setSessionUserState(db, sessionId(db, id), "deleted");
          },
          ids: () =>
            db
              .query<{ id: string }, []>("SELECT source_session_id AS id FROM session ORDER BY 1")
              .all()
              .map(({ id }) => id),
        });
      });
    };

    test("stays away when the file loses or changes its trajectory ID", () => {
      withAtif(({ db, write, remove, ids }) => {
        const run = { session_id: "run-1" };
        write("trajectory.json", trajectory(DELETED.prompt, { trajectory_id: "one", ...run }));
        remove("one");
        write("trajectory.json", trajectory(DELETED.prompt, run));
        expect({ left: leftovers(db), ids: ids() }).toEqual({ left: {}, ids: [] });
        write("trajectory.json", trajectory(DELETED.prompt, { trajectory_id: "two", ...run }));
        expect({ left: leftovers(db), ids: ids() }).toEqual({ left: {}, ids: [] });
        write("trajectory.json", trajectory(DELETED.prompt));
        expect({ left: leftovers(db), ids: ids() }).toEqual({ left: {}, ids: [] });
      });
    });

    test("does not replace a remaining session that has the ID it falls back to", () => {
      withAtif(({ db, write, remove, ids }) => {
        const run = { session_id: "run-1" };
        write("kept.json", trajectory("kept", { trajectory_id: "run-1" }));
        write("trajectory.json", trajectory(DELETED.prompt, { trajectory_id: "one", ...run }));
        remove("one");
        const kept = rowsOf(db, sessionId(db, "run-1"));
        write("trajectory.json", trajectory(DELETED.prompt, run));
        expect({ left: leftovers(db), ids: ids() }).toEqual({ left: {}, ids: ["run-1"] });
        expect(rowsOf(db, sessionId(db, "run-1"))).toEqual(kept);
      });
    });

    test("a new run that writes to the same file is imported", () => {
      withAtif(({ write, remove, ids }) => {
        write(
          "trajectory.json",
          trajectory(DELETED.prompt, { trajectory_id: "one", session_id: "run-1" }),
        );
        remove("one");
        write("trajectory.json", trajectory("new", { trajectory_id: "two", session_id: "run-2" }));
        expect(ids()).toEqual(["two"]);
      });
    });

    test("stays away when a file without IDs moves", () => {
      withAtif(({ db, dir, write, ids, resync }) => {
        write("trajectory.json", trajectory(DELETED.prompt));
        setSessionUserState(db, sessionId(db, ids()[0] as string), "deleted");
        mkdirSync(join(dir, "moved"));
        renameSync(join(dir, "trajectory.json"), join(dir, "moved", "trajectory.json"));
        resync();
        expect({ left: leftovers(db), ids: ids() }).toEqual({ left: {}, ids: [] });
      });
    });

    test("stays away when the file moves under another name", () => {
      withAtif(({ db, dir, write, remove, ids, resync }) => {
        write("trajectory.json", trajectory(DELETED.prompt, { session_id: "run-1" }));
        remove("run-1");
        renameSync(join(dir, "trajectory.json"), join(dir, "trial-1.json"));
        resync();
        expect({ left: leftovers(db), ids: ids() }).toEqual({ left: {}, ids: [] });
      });
    });

    test("a remaining copy keeps its session, and its updates, when the original goes", () => {
      withAtif(({ db, dir, write, ids, resync }) => {
        const paths = ["trajectory.json", "copy.json"].map((name) => join(dir, name));
        const time = new Date("2026-01-01T00:00:00Z");
        for (const path of paths) {
          writeFileSync(path, JSON.stringify(trajectory("kept", { session_id: "run-1" })));
          utimesSync(path, time, time);
        }
        resync();
        setSessionUserState(db, sessionId(db, "run-1"), "deleted");
        db.exec("UPDATE ingest_source SET ingest_revision = ingest_revision - 1");
        resync();
        expect(ids()).toEqual(["run-1/copy"]);
        write("copy.json", trajectory("updated", { session_id: "run-1" }));
        expect(columnsHolding(db, "updated")).toContain("block.text");
      });
    });

    test("another file with the same size and time is imported", () => {
      withAtif(({ dir, write, ids, db, resync }) => {
        const deleted = join(dir, "trajectory.json");
        const other = join(dir, "other.json");
        const time = new Date("2026-01-01T00:00:00Z");
        writeFileSync(deleted, JSON.stringify(trajectory("one")));
        utimesSync(deleted, time, time);
        resync();
        const [deletedId = ""] = ids();
        setSessionUserState(db, sessionId(db, deletedId), "deleted");
        writeFileSync(other, JSON.stringify(trajectory("two")));
        utimesSync(other, time, time);
        write("unrelated.json", trajectory("three", { trajectory_id: "unrelated" }));
        expect(ids()).toEqual([expect.stringMatching(/^other-/), "unrelated"]);
      });
    });

    test("a new run with the size and time of a deleted file that is gone is imported", () => {
      withAtif(({ dir, ids, db, resync }) => {
        const deleted = join(dir, "one.json");
        const other = join(dir, "two.json");
        const time = new Date("2026-01-01T00:00:00Z");
        const add = (path: string, id: string): void => {
          writeFileSync(path, JSON.stringify(trajectory(id, { session_id: id })));
          utimesSync(path, time, time);
          resync();
        };
        add(deleted, "one");
        setSessionUserState(db, sessionId(db, "one"), "deleted");
        rmSync(deleted);
        add(other, "two");
        expect(ids()).toEqual(["two"]);
      });
    });

    test("a moved file does not replace a remaining session that has its run ID", () => {
      withAtif(({ db, dir, write, remove, ids, resync }) => {
        const run = { session_id: "run-1" };
        write("kept.json", trajectory("kept", { trajectory_id: "run-1" }));
        write("trajectory.json", trajectory(DELETED.prompt, { trajectory_id: "one", ...run }));
        remove("one");
        write("trajectory.json", trajectory(DELETED.prompt, run));
        const kept = rowsOf(db, sessionId(db, "run-1"));
        renameSync(join(dir, "trajectory.json"), join(dir, "moved.json"));
        resync();
        expect({ left: leftovers(db), ids: ids() }).toEqual({ left: {}, ids: ["run-1"] });
        expect(rowsOf(db, sessionId(db, "run-1"))).toEqual(kept);
      });
    });

    test("a deleted subagent file stays away when a remaining session names its path for another", () => {
      withAtif(({ db, write, remove, ids }) => {
        write("doomed.json", parentOf("summary.json"));
        remove("doomed");
        const named = refersTo("summary.json", { session_id: "another-run" }, "kept");
        write("kept.json", trajectory("", { trajectory_id: "kept", ...named }));
        write("summary.json", subagent);
        expect({ left: leftovers(db), ids: ids() }).toEqual({ left: {}, ids: ["kept"] });
      });
    });

    test("a new run in the same file brings its unnamed embedded subagents with it", () => {
      withAtif(({ write, remove, ids }) => {
        const run = (id: string, child: object): object =>
          trajectory(id, { trajectory_id: id, session_id: id, subagent_trajectories: [child] });
        write("trajectory.json", run("one", trajectory("a", { trajectory_id: "child" })));
        remove("one");
        write("trajectory.json", run("two", trajectory("b")));
        expect(ids()).toEqual(["two", "two:subagent-1"]);
      });
    });

    test("a remaining subagent stays when its metadata names the deleted session", () => {
      withAtif(({ db, write, remove, ids }) => {
        const child = trajectory("kept", { trajectory_id: "child", parent_thread_id: "doomed" });
        write(
          "kept.json",
          trajectory("kept", { trajectory_id: "kept", subagent_trajectories: [child] }),
        );
        write("doomed.json", trajectory(DELETED.prompt, { trajectory_id: "doomed" }));
        remove("doomed");
        write("doomed.json", trajectory(`${DELETED.prompt} again`, { trajectory_id: "doomed" }));
        expect({ left: leftovers(db), ids: ids() }).toEqual({
          left: {},
          ids: ["kept", "kept:child"],
        });
      });
    });

    const subagent = trajectory(DELETED.childPrompt, {
      trajectory_id: "summary",
      session_id: "summary-run",
    });
    const parentOf = (path: string, fields: object = {}): object =>
      trajectory("", { trajectory_id: "doomed", ...refersTo(path), ...fields });

    test("a subagent in its own file stays away when it arrives after the delete", () => {
      withAtif(({ db, write, remove, ids }) => {
        write("doomed.json", parentOf("summary.json"));
        remove("doomed");
        write("summary.json", subagent);
        expect({ left: leftovers(db), ids: ids() }).toEqual({ left: {}, ids: [] });
      });
    });

    test("a subagent in its own file goes when the deleted parent first names it later", () => {
      withAtif(({ db, write, remove, ids }) => {
        write("doomed.json", trajectory(DELETED.prompt, { trajectory_id: "doomed" }));
        remove("doomed");
        write("summary.json", subagent);
        expect(ids()).toEqual(["summary"]);
        write("doomed.json", parentOf("summary.json"));
        expect({ left: leftovers(db), ids: ids() }).toEqual({ left: {}, ids: [] });
      });
    });

    test.each(["absolute", "relative"])(
      "a remaining session in another folder stays when the deleted file names its %s path",
      (kind) => {
        withAtif(({ dir, write, remove, ids }) => {
          mkdirSync(join(dir, "other"));
          mkdirSync(join(dir, "job"));
          write("job/doomed.json", trajectory(DELETED.prompt, { trajectory_id: "doomed" }));
          remove("doomed");
          const kept = { trajectory_id: "kept", session_id: "summary-run" };
          write("other/kept.json", trajectory("kept", kept));
          const path = join("other", "kept.json");
          write(
            "job/doomed.json",
            parentOf(kind === "absolute" ? join(dir, path) : join("..", path)),
          );
          write("other/kept.json", trajectory("kept again", kept));
          expect(ids()).toEqual(["kept"]);
        });
      },
    );

    test("a subagent file that a remaining session also names stays", () => {
      withAtif(({ write, remove, ids }) => {
        write("a-kept.json", parentOf("summary.json", { trajectory_id: "kept" }));
        write("doomed.json", parentOf("summary.json"));
        write("summary.json", subagent);
        remove("doomed");
        write("doomed.json", parentOf("summary.json", { extra: { title: "again" } }));
        write(
          "summary.json",
          trajectory("more", { trajectory_id: "summary", session_id: "summary-run" }),
        );
        expect(ids()).toEqual(["kept", "summary"]);
      });
    });

    test.each(["before", "after"])(
      "a new run brings its own subagent file, read %s the run itself",
      (order) => {
        withAtif(({ write, remove, ids }) => {
          write("trajectory.json", parentOf("summary.json"));
          remove("doomed");
          const files: [string, object][] = [
            ["trajectory.json", parentOf("summary.json", { trajectory_id: "new" })],
            ["summary.json", trajectory("new", { trajectory_id: "s", session_id: "new-run" })],
          ];
          for (const [name, document] of order === "after" ? files : files.reverse()) {
            write(name, document);
          }
          expect(ids()).toEqual(["new", "s"]);
        });
      },
    );

    test("a remaining session stays when the deleted file names its path for another one", () => {
      withAtif(({ write, remove, ids }) => {
        write("doomed.json", trajectory(DELETED.prompt, { trajectory_id: "doomed" }));
        remove("doomed");
        write(
          "summary.json",
          trajectory("kept", {
            trajectory_id: "kept",
            session_id: "another-run",
            subagent_trajectories: [trajectory("kept", { trajectory_id: "child" })],
          }),
        );
        write("doomed.json", parentOf("summary.json"));
        expect(ids()).toEqual(["kept", "kept:child"]);
      });
    });

    test.each([
      ["another trajectory of the same run", { trajectory_id: "x", session_id: "kept-run" }],
      ["a run whose ID is the trajectory ID", { session_id: "kept" }],
    ])("a remaining session stays when the deleted file names %s at its path", (_, named) => {
      withAtif(({ write, remove, ids }) => {
        write("doomed.json", trajectory(DELETED.prompt, { trajectory_id: "doomed" }));
        remove("doomed");
        write(
          "summary.json",
          trajectory("kept", {
            trajectory_id: "kept",
            session_id: "kept-run",
            subagent_trajectories: [trajectory("kept", { trajectory_id: "child" })],
          }),
        );
        write(
          "doomed.json",
          trajectory("", { trajectory_id: "doomed", ...refersTo("summary.json", named) }),
        );
        expect(ids()).toEqual(["kept", "kept:child"]);
      });
    });

    test("the subagent file of a deleted embedded trajectory stays away", () => {
      withAtif(({ db, write, remove, ids }) => {
        const root = (text: string): object =>
          trajectory(text, {
            trajectory_id: "kept",
            subagent_trajectories: [parentOf("summary.json", { trajectory_id: "with/slash" })],
          });
        write("kept.json", root("kept"));
        remove("kept:with/slash");
        write("kept.json", root("kept again"));
        write("summary.json", subagent);
        expect({ left: leftovers(db), ids: ids() }).toEqual({ left: {}, ids: ["kept"] });
      });
    });

    test("a delete made by an earlier release also covers a lost trajectory ID", () => {
      withAtif(({ db, write, remove, ids, resync }) => {
        const run = { session_id: "run-1" };
        write("trajectory.json", trajectory(DELETED.prompt, { trajectory_id: "one", ...run }));
        remove("one");
        db.exec("DELETE FROM session_user_state WHERE tool != 'atif'");
        db.exec("UPDATE ingest_source SET ingest_revision = ingest_revision - 1");
        resync();
        write("trajectory.json", trajectory(DELETED.prompt, run));
        expect({ left: leftovers(db), ids: ids() }).toEqual({ left: {}, ids: [] });
      });
    });

    test("stays away when the file moves over an already-indexed blank file", () => {
      withAtif(({ db, dir, write, remove, ids, resync }) => {
        writeFileSync(join(dir, "other.atif.json"), "");
        write("trajectory.json", trajectory(DELETED.prompt, { session_id: "run-a" }));
        remove("run-a");
        renameSync(join(dir, "trajectory.json"), join(dir, "other.atif.json"));
        resync();
        expect({ left: leftovers(db), ids: ids() }).toEqual({ left: {}, ids: [] });
      });
    });

    test("keeps an unrelated ID-less file that matches a removed deleted file's size and mtime", () => {
      withAtif(({ db, dir, remove, ids, resync }) => {
        const old = JSON.stringify(
          trajectory(DELETED.prompt, { trajectory_id: "one", session_id: "unique-run" }),
        );
        const freshObj = trajectory("kept");
        const baseLen = JSON.stringify(freshObj).length;
        const pad = Math.max(0, old.length - baseLen);
        const fresh = JSON.stringify(trajectory(`kept${" ".repeat(pad)}`));
        expect(fresh.length).toBe(old.length);
        const oldPath = join(dir, "trajectory.json");
        const freshPath = join(dir, "other.json");
        writeFileSync(oldPath, old);
        utimesSync(oldPath, 1_700_000_000, 1_700_000_000);
        resync();
        remove("one");
        rmSync(oldPath);
        writeFileSync(freshPath, fresh);
        utimesSync(freshPath, 1_700_000_000, 1_700_000_000);
        resync();
        expect(ids()).toHaveLength(1);
        expect(leftovers(db)).toEqual({});
      });
    });

    test("keeps a trajectory whose path another parent named for a different ID", () => {
      withAtif(({ db, write, remove, ids }) => {
        write(
          "gone.json",
          trajectory(DELETED.prompt, {
            trajectory_id: "gone",
            ...refersTo("summary.json", { trajectory_id: "old", session_id: "old-run" }),
          }),
        );
        write(
          "keeper.json",
          trajectory("kept", {
            trajectory_id: "keeper",
            ...refersTo("summary.json", { trajectory_id: "new", session_id: "new-run" }),
          }),
        );
        write(
          "summary.json",
          trajectory("kept child", { trajectory_id: "new", session_id: "new-run" }),
        );
        remove("gone");
        expect(ids()).toEqual(["keeper", "new"]);
        expect(columnsHolding(db, DELETED.prompt)).toEqual([]);
        const parent = db
          .query(
            `SELECT p.source_session_id AS sid
               FROM session c LEFT JOIN session p ON p.id = c.parent_session_id
              WHERE c.source_session_id = 'new'`,
          )
          .get() as { sid: string | null } | null;
        expect(parent?.sid).toBe("keeper");
      });
    });

    test("a legacy untyped subagent tombstone matches a child by session_id", () => {
      withAtif(({ db, dir, write, ids, resync }) => {
        const childPath = join(dir, "summary.json");
        db.query(
          `INSERT INTO session_user_state(tool, source_session_id, state, updated_at)
           VALUES ('__decant_internal_atif_file__', ?1, 'deleted', datetime('now'))`,
        ).run(JSON.stringify(["subagent", childPath, "old-run"]));
        write(
          "summary.json",
          trajectory(DELETED.childPrompt, { trajectory_id: "new", session_id: "old-run" }),
        );
        resync();
        expect({ left: leftovers(db), ids: ids() }).toEqual({ left: {}, ids: [] });
      });
    });

    test("stays away when an identified file loses its IDs, syncs, and then moves", () => {
      withAtif(({ db, dir, write, remove, ids, resync }) => {
        write(
          "trajectory.json",
          trajectory(DELETED.prompt, { trajectory_id: "one", session_id: "run-1" }),
        );
        remove("one");
        write("trajectory.json", trajectory(DELETED.prompt));
        renameSync(join(dir, "trajectory.json"), join(dir, "moved.json"));
        resync();
        expect({ left: leftovers(db), ids: ids() }).toEqual({ left: {}, ids: [] });
      });
    });

    test("ignores a legacy subagentFileRefs.ids entry whose ID does not match the child", () => {
      withAtif(({ db, dir, write, remove, ids, resync }) => {
        write("gone.json", trajectory(DELETED.prompt, { trajectory_id: "gone" }));
        db.query(
          `UPDATE session
              SET raw_meta = json_set(
                    COALESCE(raw_meta, '{}'),
                    '$.subagentFileRefs',
                    json(?1)
                  )
            WHERE source_session_id = 'gone'`,
        ).run(JSON.stringify([{ path: join(dir, "summary.json"), ids: ["old-id"] }]));
        rmSync(join(dir, "gone.json"));
        write("summary.json", trajectory("kept child", { trajectory_id: "new", session_id: "r2" }));
        resync();
        remove("gone");
        resync();
        expect(ids()).toEqual(["new"]);
        expect(leftovers(db)).toEqual({});
      });
    });

    test("does not tombstone a same-length replacement ATIF file written before deletion", () => {
      withAtif(({ db, dir, write, remove, ids, resync }) => {
        const original = JSON.stringify(
          trajectory(DELETED.prompt, { trajectory_id: "one", session_id: "run-1" }),
        );
        const replacementBase = trajectory("kept-replacement");
        const pad = Math.max(0, original.length - JSON.stringify(replacementBase).length);
        const replacement = JSON.stringify(trajectory(`kept-replacement${" ".repeat(pad)}`));
        expect(replacement.length).toBe(original.length);
        write("trajectory.json", JSON.parse(original));
        writeFileSync(join(dir, "trajectory.json"), replacement);
        remove("one");
        renameSync(join(dir, "trajectory.json"), join(dir, "replacement.json"));
        resync();
        expect(ids()).toHaveLength(1);
        expect(leftovers(db)).toEqual({});
      });
    });

    test("migration 43 backfills ATIF subagent ref IDs from archived messages and detaches mismatched children", () => {
      const base = freshConfig();
      const atifDir = base.atifDir ?? join(dirname(base.dbPath), "atif");
      const config: Config = { ...base, atifDir };
      mkdirSync(atifDir, { recursive: true });
      const db = openDb(config.dbPath);
      writeFileSync(
        join(atifDir, "gone.json"),
        JSON.stringify(
          trajectory(DELETED.prompt, {
            trajectory_id: "gone",
            ...refersTo("summary.json", { trajectory_id: "old", session_id: "shared-run" }),
          }),
        ),
      );
      writeFileSync(
        join(atifDir, "summary.json"),
        JSON.stringify(
          trajectory("kept child", { trajectory_id: "new", session_id: "shared-run" }),
        ),
      );
      sync(db, config);
      const parentId = sessionId(db, "gone");
      const childId = sessionId(db, "new");
      // Simulate a v36 archive whose subagentFileRefs lacked IDs and linked the child by path.
      db.query(
        `UPDATE session
            SET raw_meta = json_set(raw_meta, '$.subagentFileRefs', json(?1))
          WHERE id = ?2`,
      ).run(JSON.stringify([{ path: join(atifDir, "summary.json") }]), parentId);
      db.query("UPDATE session SET is_subagent = 1, parent_session_id = ?1 WHERE id = ?2").run(
        parentId,
        childId,
      );
      db.exec("DELETE FROM schema_migrations WHERE version >= 42");
      rmSync(join(atifDir, "gone.json"));
      closeDb(db);

      const reopened = openDb(config.dbPath);
      setSessionUserState(reopened, parentId, "deleted");
      purgeDeletedSearchText(reopened);
      const remaining = (
        reopened
          .query("SELECT source_session_id FROM session ORDER BY source_session_id")
          .all() as { source_session_id: string }[]
      ).map((row) => row.source_session_id);
      expect(remaining).toEqual(["new"]);
      expect(columnsHolding(reopened, DELETED.prompt)).toEqual([]);
      closeDb(reopened);
    });

    test("stays away when an ATIF file moves inside a directory or filename containing # or .json#", () => {
      for (const [dirName, fileName] of [
        ["dir.json#folder", "trajectory.json"],
        ["dir.json#folder", "file#1.json"],
        ["plain", "file.json#1.json"],
      ] as const) {
        const base = freshConfig();
        const atifDir = join(dirname(base.dbPath), dirName);
        const config: Config = { ...base, atifDir };
        mkdirSync(atifDir, { recursive: true });
        const db = openDb(config.dbPath);
        const from = join(atifDir, fileName);
        const to = join(atifDir, "moved.json");
        writeFileSync(from, JSON.stringify(trajectory(DELETED.prompt, { session_id: "run-hash" })));
        sync(db, config);
        setSessionUserState(db, nextSession(db) as number, "deleted");
        renameSync(from, to);
        sync(db, config);
        purgeDeletedSearchText(db);
        expect(columnsHolding(db, DELETED.prompt)).toEqual([]);
        closeDb(db);
      }
    });

    test("migration 45 preserves valid typed v43 refs and detaches embedded-polluted legacy refs", () => {
      // 1. v43 archive with two valid typed refs to same path where only second observation was archived
      {
        const base = freshConfig();
        const atifDir = base.atifDir ?? join(dirname(base.dbPath), "atif");
        const config: Config = { ...base, atifDir };
        mkdirSync(atifDir, { recursive: true });
        const db = openDb(config.dbPath);
        writeFileSync(
          join(atifDir, "parent.json"),
          JSON.stringify({
            schema_version: "ATIF-v1.8",
            trajectory_id: "parent",
            steps: [
              { step_id: 1, source: "user", message: DELETED.prompt },
              {
                step_id: 2,
                source: "agent",
                message: "",
                observation: {
                  results: [
                    {
                      subagent_trajectory_ref: [
                        { trajectory_path: "summary.json", trajectory_id: "first" },
                      ],
                    },
                  ],
                },
              },
              {
                step_id: 3,
                source: "agent",
                message: "call second",
                tool_calls: [{ tool_call_id: "c2", function_name: "run", arguments: {} }],
                observation: {
                  results: [
                    {
                      source_call_id: "c2",
                      content: "done",
                      subagent_trajectory_ref: [
                        { trajectory_path: "summary.json", trajectory_id: "second" },
                      ],
                    },
                  ],
                },
              },
            ],
          }),
        );
        writeFileSync(
          join(atifDir, "summary.json"),
          JSON.stringify(trajectory(DELETED.childPrompt, { trajectory_id: "first" })),
        );
        sync(db, config);
        const parentId = sessionId(db, "parent");
        db.exec("DELETE FROM schema_migrations WHERE version >= 44");
        rmSync(join(atifDir, "parent.json"));
        closeDb(db);

        const reopened = openDb(config.dbPath);
        setSessionUserState(reopened, parentId, "deleted");
        purgeDeletedSearchText(reopened);
        expect(reopened.query("SELECT id FROM session").all()).toEqual([]);
        expect(columnsHolding(reopened, DELETED.childPrompt)).toEqual([]);
        closeDb(reopened);
      }

      // 2. v36 archive with embedded ref preceding unarchived external ref at same path
      {
        const base = freshConfig();
        const atifDir = base.atifDir ?? join(dirname(base.dbPath), "atif");
        const config: Config = { ...base, atifDir };
        mkdirSync(atifDir, { recursive: true });
        const db = openDb(config.dbPath);
        writeFileSync(
          join(atifDir, "gone.json"),
          JSON.stringify({
            schema_version: "ATIF-v1.8",
            trajectory_id: "gone",
            subagent_trajectories: [trajectory(DELETED.childPrompt, { trajectory_id: "emb" })],
            steps: [
              { step_id: 1, source: "user", message: DELETED.prompt },
              {
                step_id: 2,
                source: "agent",
                message: "embed",
                tool_calls: [{ tool_call_id: "c1", function_name: "run", arguments: {} }],
                observation: {
                  results: [
                    {
                      source_call_id: "c1",
                      content: "done",
                      subagent_trajectory_ref: [
                        { trajectory_path: "summary.json", trajectory_id: "emb" },
                      ],
                    },
                  ],
                },
              },
              {
                step_id: 3,
                source: "agent",
                message: "",
                observation: {
                  results: [
                    {
                      subagent_trajectory_ref: [
                        { trajectory_path: "summary.json", trajectory_id: "ext" },
                      ],
                    },
                  ],
                },
              },
            ],
          }),
        );
        writeFileSync(
          join(atifDir, "summary.json"),
          JSON.stringify(trajectory("kept child", { trajectory_id: "unrelated" })),
        );
        sync(db, config);
        const parentId = sessionId(db, "gone");
        const childId = sessionId(db, "unrelated");
        db.query(
          `UPDATE session
              SET raw_meta = json_set(raw_meta, '$.subagentFileRefs', json(?1))
            WHERE id = ?2`,
        ).run(JSON.stringify([{ path: join(atifDir, "summary.json") }]), parentId);
        db.query("UPDATE session SET is_subagent = 1, parent_session_id = ?1 WHERE id = ?2").run(
          parentId,
          childId,
        );
        db.exec("DELETE FROM schema_migrations WHERE version >= 42");
        rmSync(join(atifDir, "gone.json"));
        closeDb(db);

        const reopened = openDb(config.dbPath);
        sync(reopened, config);
        setSessionUserState(reopened, parentId, "deleted");
        purgeDeletedSearchText(reopened);
        const remaining = (
          reopened
            .query("SELECT source_session_id FROM session ORDER BY source_session_id")
            .all() as { source_session_id: string }[]
        ).map((row) => row.source_session_id);
        expect(remaining).toEqual(["unrelated"]);
        expect(columnsHolding(reopened, DELETED.prompt)).toEqual([]);
        closeDb(reopened);
      }

      // 3. v36 archive with deleted embedded child and two untyped refs where second matches by call ID
      {
        const base = freshConfig();
        const atifDir = base.atifDir ?? join(dirname(base.dbPath), "atif");
        const config: Config = { ...base, atifDir };
        mkdirSync(atifDir, { recursive: true });
        const db = openDb(config.dbPath);
        writeFileSync(
          join(atifDir, "gone.json"),
          JSON.stringify({
            schema_version: "ATIF-v1.8",
            trajectory_id: "gone",
            steps: [
              { step_id: 1, source: "user", message: DELETED.prompt },
              {
                step_id: 2,
                source: "agent",
                message: "",
                observation: {
                  results: [
                    {
                      subagent_trajectory_ref: [
                        { trajectory_path: "summary.json", trajectory_id: "first" },
                      ],
                    },
                  ],
                },
              },
              {
                step_id: 3,
                source: "agent",
                message: "call second",
                tool_calls: [{ tool_call_id: "c2", function_name: "run", arguments: {} }],
                observation: {
                  results: [
                    {
                      source_call_id: "c2",
                      content: "done",
                      subagent_trajectory_ref: [
                        { trajectory_path: "summary.json", trajectory_id: "second" },
                      ],
                    },
                  ],
                },
              },
            ],
          }),
        );
        writeFileSync(
          join(atifDir, "summary.json"),
          JSON.stringify(trajectory(DELETED.childPrompt, { trajectory_id: "second" })),
        );
        sync(db, config);
        const parentId = sessionId(db, "gone");
        const childId = sessionId(db, "second");
        db.query(
          `UPDATE session
              SET raw_meta = json_set(raw_meta, '$.subagentFileRefs', json(?1))
            WHERE id = ?2`,
        ).run(
          JSON.stringify([
            { path: join(atifDir, "summary.json"), spawnToolUseId: null },
            { path: join(atifDir, "summary.json"), spawnToolUseId: "c2" },
          ]),
          parentId,
        );
        db.query("UPDATE session SET is_subagent = 1, parent_session_id = ?1 WHERE id = ?2").run(
          parentId,
          childId,
        );
        db.exec("DELETE FROM schema_migrations WHERE version >= 42");
        rmSync(join(atifDir, "gone.json"));
        closeDb(db);

        const reopened = openDb(config.dbPath);
        setSessionUserState(reopened, parentId, "deleted");
        purgeDeletedSearchText(reopened);
        expect(reopened.query("SELECT id FROM session").all()).toEqual([]);
        expect(columnsHolding(reopened, DELETED.childPrompt)).toEqual([]);
        closeDb(reopened);
      }

      // 4. Legacy metadata-only hash on file.json#1.json beside file.json, moved before upgraded sync
      {
        const base = freshConfig();
        const atifDir = base.atifDir ?? join(dirname(base.dbPath), "atif");
        const config: Config = { ...base, atifDir };
        mkdirSync(atifDir, { recursive: true });
        const db = openDb(config.dbPath);
        writeFileSync(
          join(atifDir, "file.json"),
          JSON.stringify(trajectory("kept sibling", { trajectory_id: "sibling" })),
        );
        const from = join(atifDir, "file.json#1.json");
        const to = join(atifDir, "moved.json");
        writeFileSync(from, JSON.stringify(trajectory(DELETED.prompt, { session_id: "run-hash" })));
        sync(db, config);
        setSessionUserState(db, sessionId(db, "run-hash/file.json#1"), "deleted");
        writeFileSync(
          join(atifDir, "file.json"),
          JSON.stringify(trajectory("kept sibling updated", { trajectory_id: "sibling" })),
        );
        db.exec(
          "UPDATE ingest_source SET hash = substr(hash, 1, instr(hash, '|') - 1) WHERE instr(hash, '|') > 0",
        );
        renameSync(from, to);
        sync(db, config);
        purgeDeletedSearchText(db);
        expect(columnsHolding(db, DELETED.prompt)).toEqual([]);
        expect(
          (
            db.query("SELECT source_session_id FROM session").all() as {
              source_session_id: string;
            }[]
          ).map((r) => r.source_session_id),
        ).toEqual(["sibling"]);
        closeDb(db);
      }

      // 5. Unrelated tombstone gone:second does not detach a verified external child second
      {
        const base = freshConfig();
        const atifDir = base.atifDir ?? join(dirname(base.dbPath), "atif");
        const config: Config = { ...base, atifDir };
        mkdirSync(atifDir, { recursive: true });
        const db = openDb(config.dbPath);
        writeFileSync(
          join(atifDir, "gone.json"),
          JSON.stringify(
            trajectory(DELETED.prompt, {
              trajectory_id: "gone",
              ...refersTo("summary.json", { trajectory_id: "second" }),
            }),
          ),
        );
        writeFileSync(
          join(atifDir, "summary.json"),
          JSON.stringify(trajectory(DELETED.childPrompt, { trajectory_id: "second" })),
        );
        sync(db, config);
        const parentId = sessionId(db, "gone");
        db.query(
          `INSERT OR IGNORE INTO session_user_state(tool, source_session_id, state, updated_at)
           VALUES ('atif', 'gone:second', 'deleted', datetime('now'))`,
        ).run();
        db.exec("DELETE FROM schema_migrations WHERE version >= 44");
        rmSync(join(atifDir, "gone.json"));
        closeDb(db);

        const reopened = openDb(config.dbPath);
        setSessionUserState(reopened, parentId, "deleted");
        purgeDeletedSearchText(reopened);
        expect(reopened.query("SELECT id FROM session").all()).toEqual([]);
        expect(columnsHolding(reopened, DELETED.childPrompt)).toEqual([]);
        closeDb(reopened);
      }

      // 6. Reparented embedded grandchild + deleted embedded parent preserves unrelated external file
      {
        const base = freshConfig();
        const atifDir = base.atifDir ?? join(dirname(base.dbPath), "atif");
        const config: Config = { ...base, atifDir };
        mkdirSync(atifDir, { recursive: true });
        const db = openDb(config.dbPath);
        writeFileSync(
          join(atifDir, "root.json"),
          JSON.stringify({
            schema_version: "ATIF-v1.8",
            trajectory_id: "root",
            steps: [
              { step_id: 1, source: "user", message: DELETED.prompt },
              {
                step_id: 2,
                source: "agent",
                message: "",
                observation: {
                  results: [
                    {
                      content: "embedded A",
                      subagent_trajectory_ref: [
                        { trajectory_path: "summary.json", trajectory_id: "A" },
                      ],
                    },
                    {
                      subagent_trajectory_ref: [
                        { trajectory_path: "summary.json", trajectory_id: "missing-ext" },
                      ],
                    },
                  ],
                },
              },
            ],
            subagent_trajectories: [
              {
                schema_version: "ATIF-v1.8",
                trajectory_id: "A",
                steps: [{ step_id: 1, source: "user", message: "embedded A prompt" }],
                subagent_trajectories: [
                  {
                    schema_version: "ATIF-v1.8",
                    trajectory_id: "C",
                    steps: [{ step_id: 1, source: "user", message: "embedded C prompt" }],
                  },
                ],
              },
              {
                schema_version: "ATIF-v1.8",
                trajectory_id: "B",
                steps: [
                  { step_id: 1, source: "user", message: "embedded B prompt" },
                  {
                    step_id: 2,
                    source: "agent",
                    message: "",
                    observation: {
                      results: [
                        {
                          source_call_id: "reparent-c",
                          subagent_trajectory_ref: [{ trajectory_id: "C" }],
                        },
                      ],
                    },
                  },
                ],
              },
            ],
          }),
        );
        writeFileSync(
          join(atifDir, "summary.json"),
          JSON.stringify(trajectory("unrelated kept A", { trajectory_id: "A" })),
        );
        sync(db, config);
        const rootId = sessionId(db, "root");
        const embeddedAId = sessionId(db, "root:A");
        const externalAId = sessionId(db, "A");
        setSessionUserState(db, embeddedAId, "deleted");
        // Simulate pre-v43 archive state: untyped ref and stale parent link to unrelated external file.
        db.query(
          `UPDATE session
              SET raw_meta = json_set(raw_meta, '$.subagentFileRefs', json(?1))
            WHERE id = ?2`,
        ).run(JSON.stringify([{ path: join(atifDir, "summary.json") }]), rootId);
        db.query("UPDATE session SET is_subagent = 1, parent_session_id = ?1 WHERE id = ?2").run(
          rootId,
          externalAId,
        );
        db.exec("DELETE FROM schema_migrations WHERE version >= 43");
        rmSync(join(atifDir, "root.json"));
        closeDb(db);

        const reopened = openDb(config.dbPath);
        setSessionUserState(reopened, rootId, "deleted");
        purgeDeletedSearchText(reopened);
        expect(
          (
            reopened
              .query("SELECT source_session_id FROM session ORDER BY source_session_id")
              .all() as { source_session_id: string }[]
          ).map((r) => r.source_session_id),
        ).toEqual(["A"]);
        closeDb(reopened);
      }

      // 7. Session-only external ref without call ID stays linked when an embedded grandchild was deleted
      {
        const base = freshConfig();
        const atifDir = base.atifDir ?? join(dirname(base.dbPath), "atif");
        const config: Config = { ...base, atifDir };
        mkdirSync(atifDir, { recursive: true });
        const db = openDb(config.dbPath);
        writeFileSync(
          join(atifDir, "root.json"),
          JSON.stringify({
            schema_version: "ATIF-v1.8",
            trajectory_id: "root",
            steps: [
              { step_id: 1, source: "user", message: DELETED.prompt },
              {
                step_id: 2,
                source: "agent",
                message: "",
                observation: {
                  results: [
                    {
                      content: "external child result",
                      subagent_trajectory_ref: [
                        { trajectory_path: "ext.json", session_id: "ext-sess" },
                      ],
                    },
                  ],
                },
              },
            ],
            subagent_trajectories: [
              {
                schema_version: "ATIF-v1.8",
                trajectory_id: "mid",
                steps: [{ step_id: 1, source: "user", message: "mid prompt" }],
                subagent_trajectories: [
                  {
                    schema_version: "ATIF-v1.8",
                    trajectory_id: "grand",
                    steps: [{ step_id: 1, source: "user", message: "grand prompt" }],
                  },
                ],
              },
            ],
          }),
        );
        writeFileSync(
          join(atifDir, "ext.json"),
          JSON.stringify(trajectory(DELETED.childPrompt, { session_id: "ext-sess" })),
        );
        sync(db, config);
        const rootId = sessionId(db, "root");
        setSessionUserState(db, sessionId(db, "root:grand"), "deleted");
        db.query(
          `UPDATE session
              SET raw_meta = json_set(raw_meta, '$.subagentFileRefs', json(?1))
            WHERE id = ?2`,
        ).run(JSON.stringify([{ path: join(atifDir, "ext.json") }]), rootId);
        db.exec("DELETE FROM schema_migrations WHERE version >= 43");
        rmSync(join(atifDir, "root.json"));
        closeDb(db);

        const reopened = openDb(config.dbPath);
        setSessionUserState(reopened, rootId, "deleted");
        purgeDeletedSearchText(reopened);
        expect(reopened.query("SELECT id FROM session").all()).toEqual([]);
        expect(columnsHolding(reopened, DELETED.childPrompt)).toEqual([]);
        closeDb(reopened);
      }

      // 8. Re-ingesting file.json preserves embedded subagents belonging to sibling file.json#1.json
      {
        const base = freshConfig();
        const atifDir = base.atifDir ?? join(dirname(base.dbPath), "atif");
        const config: Config = { ...base, atifDir };
        mkdirSync(atifDir, { recursive: true });
        const db = openDb(config.dbPath);
        writeFileSync(
          join(atifDir, "file.json"),
          JSON.stringify(trajectory("plain root v1", { trajectory_id: "plain-root" })),
        );
        writeFileSync(
          join(atifDir, "file.json#1.json"),
          JSON.stringify({
            schema_version: "ATIF-v1.8",
            trajectory_id: "hash-root",
            steps: [{ step_id: 1, source: "user", message: "hash sibling root" }],
            subagent_trajectories: [
              {
                schema_version: "ATIF-v1.8",
                trajectory_id: "nested",
                steps: [{ step_id: 1, source: "user", message: "hash sibling nested child" }],
              },
            ],
          }),
        );
        sync(db, config);
        writeFileSync(
          join(atifDir, "file.json"),
          JSON.stringify(trajectory("plain root v2 updated", { trajectory_id: "plain-root" })),
        );
        sync(db, config);
        sync(db, config);
        expect(
          (
            db.query("SELECT source_session_id FROM session ORDER BY source_session_id").all() as {
              source_session_id: string;
            }[]
          ).map((r) => r.source_session_id),
        ).toEqual(["hash-root", "hash-root:nested", "plain-root"]);
        closeDb(db);
      }

      // 9. Duplicate embedded keys (X, X, X#2 -> X#2#2 deleted) never delete unrelated external X#2
      {
        const base = freshConfig();
        const atifDir = base.atifDir ?? join(dirname(base.dbPath), "atif");
        const config: Config = { ...base, atifDir };
        mkdirSync(atifDir, { recursive: true });
        const db = openDb(config.dbPath);
        writeFileSync(
          join(atifDir, "root.json"),
          JSON.stringify({
            schema_version: "ATIF-v1.8",
            trajectory_id: "root",
            steps: [
              { step_id: 1, source: "user", message: DELETED.prompt },
              {
                step_id: 2,
                source: "agent",
                message: "",
                observation: {
                  results: [
                    {
                      content: "embedded X#2",
                      subagent_trajectory_ref: [
                        { trajectory_path: "summary.json", trajectory_id: "X#2" },
                      ],
                    },
                    {
                      subagent_trajectory_ref: [
                        { trajectory_path: "summary.json", trajectory_id: "missing-ext" },
                      ],
                    },
                  ],
                },
              },
            ],
            subagent_trajectories: [
              {
                schema_version: "ATIF-v1.8",
                trajectory_id: "X",
                steps: [{ step_id: 1, source: "user", message: "first X" }],
              },
              {
                schema_version: "ATIF-v1.8",
                trajectory_id: "X",
                steps: [{ step_id: 1, source: "user", message: "second X" }],
              },
              {
                schema_version: "ATIF-v1.8",
                trajectory_id: "X#2",
                steps: [{ step_id: 1, source: "user", message: "third X#2" }],
              },
            ],
          }),
        );
        writeFileSync(
          join(atifDir, "summary.json"),
          JSON.stringify(trajectory("unrelated kept X#2", { trajectory_id: "X#2" })),
        );
        sync(db, config);
        const rootId = sessionId(db, "root");
        const externalId = sessionId(db, "X#2");
        setSessionUserState(db, sessionId(db, "root:X#2#2"), "deleted");
        db.query(
          `UPDATE session
              SET raw_meta = json_set(raw_meta, '$.subagentFileRefs', json(?1))
            WHERE id = ?2`,
        ).run(JSON.stringify([{ path: join(atifDir, "summary.json") }]), rootId);
        db.query("UPDATE session SET is_subagent = 1, parent_session_id = ?1 WHERE id = ?2").run(
          rootId,
          externalId,
        );
        db.exec("DELETE FROM schema_migrations WHERE version >= 43");
        rmSync(join(atifDir, "root.json"));
        closeDb(db);

        const reopened = openDb(config.dbPath);
        setSessionUserState(reopened, rootId, "deleted");
        purgeDeletedSearchText(reopened);
        expect(
          (
            reopened
              .query("SELECT source_session_id FROM session ORDER BY source_session_id")
              .all() as { source_session_id: string }[]
          ).map((r) => r.source_session_id),
        ).toEqual(["X#2"]);
        closeDb(reopened);
      }

      // 10. Deleting duplicate embedded X (tombstone #X#2) preserves verified external child X#2
      {
        const base = freshConfig();
        const atifDir = base.atifDir ?? join(dirname(base.dbPath), "atif");
        const config: Config = { ...base, atifDir };
        mkdirSync(atifDir, { recursive: true });
        const db = openDb(config.dbPath);
        writeFileSync(
          join(atifDir, "root.json"),
          JSON.stringify({
            schema_version: "ATIF-v1.8",
            trajectory_id: "root",
            steps: [
              { step_id: 1, source: "user", message: DELETED.prompt },
              {
                step_id: 2,
                source: "agent",
                message: "",
                observation: {
                  results: [
                    {
                      source_call_id: "call-ext",
                      subagent_trajectory_ref: [
                        { trajectory_path: "ext.json", trajectory_id: "X#2" },
                      ],
                    },
                  ],
                },
              },
            ],
            subagent_trajectories: [
              {
                schema_version: "ATIF-v1.8",
                trajectory_id: "X",
                steps: [{ step_id: 1, source: "user", message: "first X" }],
              },
              {
                schema_version: "ATIF-v1.8",
                trajectory_id: "X",
                steps: [{ step_id: 1, source: "user", message: "second X" }],
              },
            ],
          }),
        );
        writeFileSync(
          join(atifDir, "ext.json"),
          JSON.stringify(trajectory(DELETED.childPrompt, { trajectory_id: "X#2" })),
        );
        sync(db, config);
        const rootId = sessionId(db, "root");
        setSessionUserState(db, sessionId(db, "root:X#2"), "deleted");
        db.query(
          `UPDATE session
              SET raw_meta = json_set(raw_meta, '$.subagentFileRefs', json(?1))
            WHERE id = ?2`,
        ).run(
          JSON.stringify([{ path: join(atifDir, "ext.json"), spawnToolUseId: "call-ext" }]),
          rootId,
        );
        db.exec("DELETE FROM schema_migrations WHERE version >= 43");
        rmSync(join(atifDir, "root.json"));
        closeDb(db);

        const reopened = openDb(config.dbPath);
        setSessionUserState(reopened, rootId, "deleted");
        purgeDeletedSearchText(reopened);
        expect(reopened.query("SELECT id FROM session").all()).toEqual([]);
        expect(columnsHolding(reopened, DELETED.childPrompt)).toEqual([]);
        closeDb(reopened);
      }

      // 11. Intermediate v43/v48 upgrades repair/recover refs and re-link children immediately
      {
        const base = freshConfig();
        const atifDir = base.atifDir ?? join(dirname(base.dbPath), "atif");
        const config: Config = { ...base, atifDir };
        mkdirSync(atifDir, { recursive: true });
        const db = openDb(config.dbPath);
        writeFileSync(
          join(atifDir, "root.json"),
          JSON.stringify({
            schema_version: "ATIF-v1.8",
            trajectory_id: "root",
            steps: [
              { step_id: 1, source: "user", message: DELETED.prompt },
              {
                step_id: 2,
                source: "agent",
                message: "",
                observation: {
                  results: [
                    {
                      content: "external child result",
                      subagent_trajectory_ref: [
                        { trajectory_path: "ext.json", session_id: "ext-sess" },
                      ],
                    },
                  ],
                },
              },
            ],
            subagent_trajectories: [
              {
                schema_version: "ATIF-v1.8",
                trajectory_id: "mid",
                steps: [{ step_id: 1, source: "user", message: "mid prompt" }],
                subagent_trajectories: [
                  {
                    schema_version: "ATIF-v1.8",
                    trajectory_id: "grand",
                    steps: [{ step_id: 1, source: "user", message: "grand prompt" }],
                  },
                ],
              },
            ],
          }),
        );
        writeFileSync(
          join(atifDir, "ext.json"),
          JSON.stringify(trajectory(DELETED.childPrompt, { session_id: "ext-sess" })),
        );
        sync(db, config);
        const rootId = sessionId(db, "root");
        const childId = sessionId(db, "ext-sess/ext");
        setSessionUserState(db, sessionId(db, "root:grand"), "deleted");
        db.query(
          "UPDATE session SET raw_meta = json_remove(raw_meta, '$.subagentFileRefs') WHERE id = ?1",
        ).run(rootId);
        db.query(
          "UPDATE session SET is_subagent = 0, parent_session_id = NULL, spawn_depth = NULL WHERE id = ?1",
        ).run(childId);
        db.exec("DELETE FROM schema_migrations WHERE version >= 49");
        rmSync(join(atifDir, "root.json"));
        closeDb(db);

        const reopened = openDb(config.dbPath);
        setSessionUserState(reopened, rootId, "deleted");
        purgeDeletedSearchText(reopened);
        expect(reopened.query("SELECT id FROM session").all()).toEqual([]);
        expect(columnsHolding(reopened, DELETED.childPrompt)).toEqual([]);
        closeDb(reopened);
      }

      // 11b. Intermediate v43 archive with polluted embedded ref repairs and re-links child before sync
      {
        const base = freshConfig();
        const atifDir = base.atifDir ?? join(dirname(base.dbPath), "atif");
        const config: Config = { ...base, atifDir };
        mkdirSync(atifDir, { recursive: true });
        const db = openDb(config.dbPath);
        writeFileSync(
          join(atifDir, "root.json"),
          JSON.stringify({
            schema_version: "ATIF-v1.8",
            trajectory_id: "root",
            steps: [
              { step_id: 1, source: "user", message: DELETED.prompt },
              {
                step_id: 2,
                source: "agent",
                message: "",
                observation: {
                  results: [
                    {
                      source_call_id: "call-1",
                      subagent_trajectory_ref: [
                        { trajectory_path: "ext.json", trajectory_id: "emb" },
                        { trajectory_path: "ext.json", trajectory_id: "real-ext" },
                      ],
                    },
                  ],
                },
              },
            ],
            subagent_trajectories: [
              {
                schema_version: "ATIF-v1.8",
                trajectory_id: "emb",
                steps: [{ step_id: 1, source: "user", message: "embedded prompt" }],
              },
            ],
          }),
        );
        writeFileSync(
          join(atifDir, "ext.json"),
          JSON.stringify(trajectory(DELETED.childPrompt, { trajectory_id: "real-ext" })),
        );
        sync(db, config);
        const rootId = sessionId(db, "root");
        const childId = sessionId(db, "real-ext");
        db.query(
          `UPDATE session
              SET raw_meta = json_set(raw_meta, '$.subagentFileRefs', json(?1))
            WHERE id = ?2`,
        ).run(
          JSON.stringify([
            {
              path: join(atifDir, "ext.json"),
              spawnToolUseId: "call-1",
              trajectoryId: "emb",
              sessionId: null,
            },
          ]),
          rootId,
        );
        db.query(
          "UPDATE session SET is_subagent = 0, parent_session_id = NULL, spawn_depth = NULL WHERE id = ?1",
        ).run(childId);
        db.exec("DELETE FROM schema_migrations WHERE version >= 44");
        rmSync(join(atifDir, "root.json"));
        closeDb(db);

        const reopened = openDb(config.dbPath);
        setSessionUserState(reopened, rootId, "deleted");
        purgeDeletedSearchText(reopened);
        expect(reopened.query("SELECT id FROM session").all()).toEqual([]);
        expect(columnsHolding(reopened, DELETED.childPrompt)).toEqual([]);
        closeDb(reopened);
      }

      // 12. Deleting an ATIF root cascades recursively to grandchildren synced before child and rewritten root
      {
        const base = freshConfig();
        const atifDir = base.atifDir ?? join(dirname(base.dbPath), "atif");
        const config: Config = { ...base, atifDir };
        mkdirSync(atifDir, { recursive: true });
        const db = openDb(config.dbPath);
        const rootPath = join(atifDir, "z-root.json");
        const childPath = join(atifDir, "m-child.json");
        const grandPath = join(atifDir, "a-grand.json");
        writeFileSync(
          rootPath,
          JSON.stringify(trajectory(DELETED.prompt, { trajectory_id: "root-a" })),
        );
        sync(db, config);
        setSessionUserState(db, sessionId(db, "root-a"), "deleted");
        // Sync discovers alphabetically: a-grand.json, m-child.json, z-root.json
        writeFileSync(
          grandPath,
          JSON.stringify(trajectory(DELETED.reply, { trajectory_id: "grand-c" })),
        );
        writeFileSync(
          childPath,
          JSON.stringify(
            trajectory(DELETED.childPrompt, {
              trajectory_id: "child-b",
              ...refersTo("a-grand.json", { trajectory_id: "grand-c" }),
            }),
          ),
        );
        writeFileSync(
          rootPath,
          JSON.stringify(
            trajectory(`${DELETED.prompt} rewritten`, {
              trajectory_id: "root-a",
              ...refersTo("m-child.json", { trajectory_id: "child-b" }),
            }),
          ),
        );
        sync(db, config);
        sync(db, config);
        purgeDeletedSearchText(db);
        expect(db.query("SELECT id FROM session").all()).toEqual([]);
        expect(columnsHolding(db, DELETED.reply)).toEqual([]);
        expect(columnsHolding(db, DELETED.childPrompt)).toEqual([]);
        closeDb(db);
      }
    });

    test("stays away when a session-ID ATIF file with a legacy metadata-only hash moves before sync", () => {
      withAtif(({ db, dir, write, remove, ids, resync }) => {
        write("trajectory.json", trajectory(DELETED.prompt, { session_id: "run-legacy" }));
        remove("run-legacy");
        // Strip the digest suffix to simulate an archive written by an earlier commit.
        db.exec(
          "UPDATE ingest_source SET hash = substr(hash, 1, instr(hash, '|') - 1) WHERE instr(hash, '|') > 0",
        );
        renameSync(join(dir, "trajectory.json"), join(dir, "moved-legacy.json"));
        resync();
        expect({ left: leftovers(db), ids: ids() }).toEqual({ left: {}, ids: [] });
      });
    });

    test("migration 44 drops unverified legacy subagentFileRefs with no archived observation message", () => {
      const base = freshConfig();
      const atifDir = base.atifDir ?? join(dirname(base.dbPath), "atif");
      const config: Config = { ...base, atifDir };
      mkdirSync(atifDir, { recursive: true });
      const db = openDb(config.dbPath);
      writeFileSync(
        join(atifDir, "gone.json"),
        JSON.stringify({
          schema_version: "ATIF-v1.8",
          trajectory_id: "gone",
          steps: [
            { step_id: 1, source: "user", message: DELETED.prompt },
            {
              step_id: 2,
              source: "agent",
              message: "",
              observation: {
                results: [
                  {
                    subagent_trajectory_ref: [
                      { trajectory_path: "summary.json", trajectory_id: "old" },
                    ],
                  },
                ],
              },
            },
          ],
        }),
      );
      writeFileSync(
        join(atifDir, "summary.json"),
        JSON.stringify(trajectory("kept child", { trajectory_id: "new" })),
      );
      sync(db, config);
      const parentId = sessionId(db, "gone");
      const childId = sessionId(db, "new");
      db.query(
        `UPDATE session
            SET raw_meta = json_set(raw_meta, '$.subagentFileRefs', json(?1))
          WHERE id = ?2`,
      ).run(JSON.stringify([{ path: join(atifDir, "summary.json") }]), parentId);
      db.query("UPDATE session SET is_subagent = 1, parent_session_id = ?1 WHERE id = ?2").run(
        parentId,
        childId,
      );
      db.exec("DELETE FROM schema_migrations WHERE version >= 44");
      rmSync(join(atifDir, "gone.json"));
      closeDb(db);

      const reopened = openDb(config.dbPath);
      sync(reopened, config);
      setSessionUserState(reopened, parentId, "deleted");
      purgeDeletedSearchText(reopened);
      const remaining = (
        reopened
          .query("SELECT source_session_id FROM session ORDER BY source_session_id")
          .all() as { source_session_id: string }[]
      ).map((row) => row.source_session_id);
      expect(remaining).toEqual(["new"]);
      expect(columnsHolding(reopened, DELETED.prompt)).toEqual([]);
      closeDb(reopened);
    });
  });

  test("takes a grandchild that was read before its parent", () => {
    const config = freshConfig();
    const chats = join(config.geminiDir, "project", "chats");
    const chat = (id: string, kind: string, text: string) => [
      { sessionId: id, kind },
      { id: "user-1", type: "user", content: [{ text }] },
    ];
    mkdirSync(dirname(config.dbPath), { recursive: true });
    withArchive(config, (db) => {
      writeSource(join(chats, "session-root.jsonl"), chat("root", "main", DELETED.prompt));
      sync(db, config);
      setSessionUserState(db, sessionId(db, "root"), "deleted");
      writeSource(join(chats, "child", "grand.jsonl"), chat("grand", "subagent", DELETED.reply));
      sync(db, config);
      expect(Object.keys(leftovers(db))).toEqual(["reply"]);
      writeSource(
        join(chats, "root", "child.jsonl"),
        chat("child", "subagent", DELETED.childPrompt),
      );
      sync(db, config);
      expect(leftovers(db)).toEqual({});
      expect(db.query("SELECT id FROM session").all()).toEqual([]);
    });
  });

  const parentRecords: Record<string, object> = {
    atif: { parentSessionId: "child" },
    codex: { parent_thread_id: "child" },
    cursor: { store: { subagentInfo: { parentAgentId: "child" } } },
    gemini: { parentSessionId: "child" },
    hermes: { parentSessionId: "child" },
    opencode: { parentSessionId: "child" },
  };
  test.each(Object.entries(parentRecords))(
    "takes a %s grandchild when its parent turns out to be deleted",
    (tool, rawMeta) => {
      const config = freshConfig();
      mkdirSync(dirname(config.dbPath), { recursive: true });
      withArchive(config, (db) => {
        db.query(
          `INSERT INTO session(tool, source_session_id, is_subagent, raw_meta)
           VALUES (?1, 'grand', 1, ?2)`,
        ).run(tool, JSON.stringify(rawMeta));
        db.query(
          `INSERT INTO session_user_state(tool, source_session_id, state, updated_at)
           VALUES (?1, 'root', 'deleted', datetime('now'))`,
        ).run(tool);
        inheritDeletedSessionTombstone(db, tool, "child", "root");
        expect(db.query("SELECT id FROM session").all()).toEqual([]);
      });
    },
  );

  test("skips an unchanged deleted file without reading it", () => {
    const { config, deletedPath } = writeClaudeSources();
    withArchive(config, (db) => {
      sync(db, config);
      setSessionUserState(db, sessionId(db, "doomed"), "deleted");
      const source = () =>
        db.query("SELECT * FROM ingest_source WHERE path = ?1").get(deletedPath) as object;
      const before = source();
      expect(before).toMatchObject({ session_id: null, status: "skipped_deleted" });
      expect(sync(db, config)).toMatchObject({ scanned: 3, ingested: 0, skipped: 3, issues: 0 });
      expect(source()).toEqual(before);
    });
  });

  test("clears the diagnostics of a path the source file moved away from", () => {
    const { config, deletedPath } = writeClaudeSources();
    withArchive(config, (db) => {
      sync(db, config);
      const moved = join(config.claudeDir, "other-project", "doomed.jsonl");
      mkdirSync(dirname(moved), { recursive: true });
      renameSync(deletedPath, moved);
      sync(db, config);

      setSessionUserState(db, sessionId(db, "doomed"), "deleted");
      purgeDeletedSearchText(db);

      expect(leftovers(db)).toEqual({});
      sync(db, config);
      expect(leftovers(db)).toEqual({});
    });
  });
});

describe("a file two sessions were read from", () => {
  function shareFile(): { config: Config; path: string; db: Database } {
    const config = freshConfig();
    const path = join(config.codexDir, "sessions", "rollout-shared.jsonl");
    const read = (id: string, phrase: string): void => {
      writeSource(path, [
        { type: "session_meta", payload: { id, cwd: "/work/kept" } },
        { type: "event_msg", payload: { type: "user_message", message: phrase } },
        `{"type":"user","broken":"${phrase}`,
      ]);
    };
    mkdirSync(dirname(config.dbPath), { recursive: true });
    const db = openDb(config.dbPath);
    read("earlier", KEPT);
    sync(db, config);
    read("later", DELETED.prompt);
    sync(db, config);
    return { config, path, db };
  }

  test("loses its diagnostics with the session it was last read as", () => {
    const { config, path, db } = shareFile();
    const kept = db.query("SELECT * FROM session WHERE id = ?1").get(sessionId(db, "earlier"));
    expect(columnsHolding(db, tail(DELETED.prompt))).toContain("ingest_issue.raw_line");

    setSessionUserState(db, sessionId(db, "later"), "deleted");
    purgeDeletedSearchText(db);

    expect(columnsHolding(db, tail(DELETED.prompt))).toEqual([]);
    expect(db.query("SELECT * FROM session WHERE id = ?1").get(sessionId(db, "earlier"))).toEqual(
      kept,
    );
    expect(db.query("SELECT status FROM ingest_source WHERE path = ?1").get(path)).toEqual({
      status: "skipped_deleted",
    });
    sync(db, config);
    expect(columnsHolding(db, tail(DELETED.prompt))).toEqual([]);
    closeDb(db);
  });

  test("keeps its diagnostics when the other session is deleted", () => {
    const { db } = shareFile();
    const later = sessionId(db, "later");
    const before = rowsOf(db, later);

    setSessionUserState(db, sessionId(db, "earlier"), "deleted");
    purgeDeletedSearchText(db);

    expect(rowsOf(db, later)).toEqual(before);
    expect(columnsHolding(db, tail(KEPT))).toEqual([]);
    closeDb(db);
  });
});

describe("recommendations about a deleted session", () => {
  function markedToolCard(
    calls: { kept?: [name: string, server?: string]; deleted: [name: string, server?: string] },
    failing: "kept" | "deleted",
    change: (db: Database) => void,
  ): { marked: string[]; left: string[]; holding: string[] } {
    const config = freshConfig();
    mkdirSync(dirname(config.dbPath), { recursive: true });
    return withArchive(config, (db) => {
      const call = db.prepare(
        `INSERT INTO tool_call(session_id, tool_kind, tool_name, mcp_server, is_error)
         VALUES (?1, 'mcp', ?2, ?3, 1)`,
      );
      for (const [id, name] of [
        [1, "kept"],
        [2, "deleted"],
      ] as const) {
        db.query(
          `INSERT INTO session(id, tool, source_session_id, started_at)
           VALUES (?1, 'claude_code', ?2, datetime('now'))`,
        ).run(id, name);
        const [tool, server] = calls[name] ?? [];
        for (let n = 0; tool != null && n < (failing === name ? 25 : 1); n += 1) {
          call.run(id, tool, server ?? null);
        }
      }
      call.finalize();
      regenerate(db);
      db.exec(
        `UPDATE recommendation SET status = 'implemented', status_source = 'user', note = 'mine'
          WHERE kind = 'signal'`,
      );
      const cards = () =>
        (
          db.query("SELECT key FROM recommendation WHERE note = 'mine'").all() as { key: string }[]
        ).map(({ key }) => key);
      const marked = cards();
      change(db);
      setSessionUserState(db, 2, "deleted");
      return { marked, left: cards(), holding: columnsHolding(db, tail(DELETED.toolName)) };
    });
  }

  test("go when the transcript lost the name before the delete", () => {
    const { marked, left, holding } = markedToolCard(
      { deleted: [DELETED.toolName] },
      "deleted",
      (db) => db.exec("DELETE FROM tool_call WHERE session_id = 2"),
    );
    expect(marked).toHaveLength(1);
    expect({ left, holding }).toEqual({ left: [], holding: [] });
  });

  test("go when only the end of a long name tells it from a remaining one", () => {
    const long = `long${"+".repeat(120)}`;
    const { marked, left, holding } = markedToolCard(
      { kept: [`${long}kept`], deleted: [`${long}${DELETED.toolName}`] },
      "deleted",
      () => {},
    );
    expect(marked).toHaveLength(1);
    expect({ left, holding }).toEqual({ left: [], holding: [] });
  });

  test("stay when a remaining tool prints the same short name", () => {
    const { marked, left } = markedToolCard(
      { kept: ["mcp__example__search", "example"], deleted: ["search"] },
      "kept",
      () => {},
    );
    expect(marked).toHaveLength(1);
    expect(left).toEqual(marked);
  });

  test.each([
    ["stay", "claude-sonnet-4-5"],
    ["go", "claude-opus-4-1"],
  ])("about a model %s when the remaining session is stored as %s", (outcome, storedModel) => {
    const config = freshConfig();
    mkdirSync(dirname(config.dbPath), { recursive: true });
    withArchive(config, (db) => {
      db.query(
        `INSERT INTO session(id, tool, source_session_id, model)
         VALUES (1, 'claude_code', 'kept', ?1), (2, 'claude_code', 'deleted', NULL)`,
      ).run(storedModel);
      db.exec(
        `INSERT INTO recommendation(key, kind, title, status, status_source, note)
         VALUES ('signal:cost-concentration', 'signal',
                 '60% of spend is on "anthropic/claude-sonnet-4-5-20250929"',
                 'implemented', 'user', 'mine')`,
      );
      setSessionUserState(db, 2, "deleted");
      expect(db.query("SELECT title, note FROM recommendation").all()).toEqual(
        outcome === "stay"
          ? [{ title: '60% of spend is on "claude-sonnet-4-5"', note: "mine" }]
          : [],
      );
    });
  });

  test("go once nothing left in the archive has the names they quote", () => {
    const { config } = writeClaudeSources();
    withArchive(config, (db) => {
      sync(db, config);
      const insert = db.prepare(
        `INSERT INTO recommendation(key, kind, title, detail, status, status_source, note)
         VALUES (?1, ?2, ?3, '', ?4, ?5, ?6)`,
      );
      const add = (
        key: string,
        title: string,
        status = "open",
        source: string | null = null,
        note: string | null = null,
        kind = "signal",
      ): void => {
        insert.run(key, kind, title, status, source, note);
      };
      const file = `${DELETED.file}.ts`;
      add("file", `Agents re-read "${file}"`);
      add("resolved", `Agents re-read "${file}"`, "implemented", "activity");
      add("marked", `Agents re-read "${file}"`, "implemented", "user", "done");
      add("tool", `"${DELETED.toolName}" on "${DELETED.server}" fails`);
      add("project", `Work in the "${DELETED.folder}" repository`);
      add("shared", 'Agents work in "kept"');
      add("model", '40% of spend is on "claude-opus-4-7"', "implemented", "user", "done");
      add("session-model", '40% of spend is on "deleted-only-model"');
      add("shared-session-model", '40% of spend is on "session-row-model"');
      add("tip", `Try "${DELETED.folder}"`, "open", null, null, "practice");
      insert.finalize();
      const doomed = sessionId(db, "doomed");
      db.query("UPDATE session SET model = 'deleted-only-model' WHERE id = ?1").run(doomed);
      db.query(
        "UPDATE session_model_usage SET model = 'session-row-model' WHERE session_id = ?1",
      ).run(doomed);
      db.query(
        "UPDATE session SET model = 'session-row-model' WHERE source_session_id = 'kept'",
      ).run();

      setSessionUserState(db, doomed, "deleted");

      const left = db
        .query(
          "SELECT key FROM recommendation WHERE kind = 'signal' AND key NOT LIKE 'signal:%' ORDER BY key",
        )
        .all() as { key: string }[];
      expect(left.map(({ key }) => key)).toEqual(["model", "shared", "shared-session-model"]);
    });
  });
});

describe("text an earlier release left behind", () => {
  function deleteAsVersion36Did(db: Database, sourceSessionId: string): void {
    const doomed = db
      .query(
        "SELECT id, source_path FROM session WHERE source_session_id = ?1 OR parent_session_id = ?2",
      )
      .all(sourceSessionId, sessionId(db, sourceSessionId)) as {
      id: number;
      source_path: string;
    }[];
    for (const { id, source_path } of doomed) {
      db.query(
        `INSERT INTO session_user_state(tool, source_session_id, state, updated_at)
         SELECT tool, source_session_id, 'deleted', datetime('now') FROM session WHERE id = ?1`,
      ).run(id);
      db.query("UPDATE session SET parent_session_id = NULL WHERE parent_session_id = ?1").run(id);
      db.query("DELETE FROM session WHERE id = ?1").run(id);
      db.query(
        "UPDATE ingest_source SET session_id = NULL, status = 'skipped_deleted' WHERE path = ?1",
      ).run(source_path);
    }
    db.exec("DELETE FROM schema_migrations WHERE version > 36");
  }

  function upgradedArchive(): Sources & { kept: unknown } {
    const sources = writeClaudeSources();
    const kept = withArchive(sources.config, (db) => {
      sync(db, sources.config);
      db.exec(
        `INSERT INTO recommendation(key, kind, title, status, status_source)
         VALUES ('signal:old', 'signal', 'Agents re-read "${DELETED.file}.ts"', 'implemented', 'activity')`,
      );
      const before = rowsOf(db, sessionId(db, "kept"));
      deleteAsVersion36Did(db, "doomed");
      expect(Object.keys(leftovers(db))).toEqual(
        expect.arrayContaining(["prompt", "badLine", "toolInput", "file", "folder"]),
      );
      return before;
    });
    rmSync(sources.deletedPath);
    rmSync(sources.childPath);
    return { ...sources, kept };
  }

  test("goes with the first sync after the upgrade, even when the source file is gone", () => {
    const { config, kept } = upgradedArchive();
    withArchive(config, (db) => {
      expect(new Set(Object.values(leftovers(db)).flat())).toEqual(
        new Set(["block_fts_data.block"]),
      );
      sync(db, config);
      expect(leftovers(db)).toEqual({});
      expect(rowsOf(db, sessionId(db, "kept"))).toEqual(kept);
    });
  });

  test("goes from recommendations that were marked as done", () => {
    const { config } = writeClaudeSources();
    withArchive(config, (db) => {
      sync(db, config);
      const mark = db.prepare(
        `INSERT INTO recommendation(key, kind, title, prompt, status, status_source, note)
         VALUES (?1, 'signal', 'title', ?2, 'implemented', 'user', 'done')`,
      );
      mark.run("file", `Work in the "kept" repository. Read "${DELETED.file}.ts".`);
      mark.run("project", `Work in the "${DELETED.folder}" repository.`);
      mark.run("tool", `The "mcp__${DELETED.server}__${DELETED.toolName}" tool is failing.`);
      mark.run("cut-off", `Read "${DELETED.file}…".`);
      mark.run("signal:error-tail", `"${DELETED.toolName}" on "${DELETED.server}"`);
      mark.run("kept-project", 'Work in the "kept" repository at "/work/kept".');
      mark.run("kept-model", 'Spend is on "claude-opus-4-7".');
      mark.run("unnamed", "Sessions end abandoned.");
      mark.finalize();
      deleteAsVersion36Did(db, "doomed");
    });
    withArchive(config, (db) => {
      const left = db
        .query("SELECT key FROM recommendation WHERE note = 'done' ORDER BY key")
        .all() as { key: string }[];
      expect(left.map(({ key }) => key)).toEqual(["kept-model", "kept-project", "unnamed"]);
    });
  });

  test.each([
    ["stays, without the deleted name,", "claude-sonnet-4-5", 36],
    ["stays, without the deleted name,", "claude-sonnet-4-5", 40],
    ["goes", "claude-opus-4-1", 36],
  ])("a mark on a model %s when %s is left in a version %d archive", (outcome, left, version) => {
    const { config } = writeClaudeSources();
    const route = `${DELETED.server}/anthropic/claude-sonnet-4-5-20250929`;
    withArchive(config, (db) => {
      sync(db, config);
      deleteAsVersion36Did(db, "doomed");
      db.query("UPDATE session_model_usage SET model = ?1").run(left);
      db.query("UPDATE session SET model = ?1").run(left);
      db.exec("DELETE FROM recommendation");
      db.query(
        `INSERT INTO recommendation(key, kind, title, prompt, status, status_source, note)
         VALUES ('signal:cost-concentration', 'signal', ?1, ?1, 'implemented', 'user', 'mine')`,
      ).run(`Spend is on "${route}"`);
      db.query(
        `WITH RECURSIVE v(n) AS (VALUES (37) UNION SELECT n + 1 FROM v WHERE n < 40)
         INSERT INTO schema_migrations(version, applied_at)
         SELECT n, datetime('now') FROM v WHERE n <= ?1`,
      ).run(version);
    });
    withArchive(config, (db) => {
      const text = `Spend is on "${left}"`;
      expect(
        db.query("SELECT title, prompt, status, status_source, note FROM recommendation").all(),
      ).toEqual(
        outcome === "goes"
          ? []
          : [
              {
                title: text,
                prompt: text,
                status: "implemented",
                status_source: "user",
                note: "mine",
              },
            ],
      );
    });
  });

  test("leaves every recommendation about a remaining session as the user marked it", () => {
    const { config } = writeClaudeSources();
    const longFile = `src/${"nested/".repeat(20)}hot.ts`;
    const marks = (db: Database) =>
      db.query("SELECT * FROM recommendation WHERE note = 'mine' ORDER BY key").all() as {
        key: string;
      }[];
    const settings: { project: string; hotFile: string }[] = [
      { project: '/work/my  "odd"\tproject', hotFile: "AGENTS  notes.md" },
      { project: `/work/${"long-folder-".repeat(12)}`, hotFile: longFile },
    ];
    const before = withArchive(config, (db) => {
      sync(db, config);
      db.transaction(() => {
        for (const [index, { project, hotFile }] of settings.entries()) {
          const projectId = 100 + index;
          db.query("INSERT INTO project(id, path) VALUES (?1, ?2)").run(projectId, project);
          for (let n = 0; n < 20; n += 1) {
            const id = 1000 * (index + 1) + n;
            db.query(
              `INSERT INTO session(id, tool, source_session_id, project_id, started_at, outcome,
                                   search_count, estimated_cost_usd)
               VALUES (?1, 'claude_code', 'busy-' || ?1, ?2, datetime('now'), 'abandoned', 90, 5)`,
            ).run(id, projectId);
            db.query(
              `INSERT INTO file_ref(session_id, path, rel_path, operation)
               VALUES (?1, ?2, ?2, 'read'), (?1, ?3, ?3, 'edit')`,
            ).run(id, hotFile, index === 0 ? "src/churn.ts" : `src/${n}.ts`);
          }
        }
        const call = db.prepare(
          `INSERT INTO tool_call(session_id, tool_kind, tool_name, mcp_server, is_error)
           VALUES (1000, 'mcp', ?1, ?2, ?3)`,
        );
        const servers = ["claude_ai_Linear", "linear", "plugin_docs_search", "local_db", "other"];
        for (const [index, server] of servers.entries()) {
          for (let n = 0; n < 60; n += 1) {
            call.run(`mcp__${server}__run_query`, server, n < 30 - index ? 1 : 0);
          }
        }
        call.finalize();
      })();
      regenerate(db);
      db.exec(
        `UPDATE recommendation SET status = 'implemented', status_source = 'user', note = 'mine'
          WHERE kind = 'signal'`,
      );
      deleteAsVersion36Did(db, "doomed");
      return marks(db);
    });

    expect(before.map(({ key }) => key.split(":")[1]?.split(".")[0])).toEqual(
      expect.arrayContaining([
        "abandoned-rate",
        "churn",
        "cost-concentration",
        "error",
        "error-tail",
        "heavy-server",
        "hot-context",
        "search-heavy",
      ]),
    );
    expect(withArchive(config, marks)).toEqual(before);
  });

  test.each([
    ["as they were", false],
    ["emptied", true],
  ])("stays away, and marks stay, when the upgrade re-reads sources left %s", (_, emptied) => {
    const { config, deletedPath, childPath, keptPath } = writeClaudeSources();
    const marks = (db: Database): unknown =>
      db
        .query(
          `SELECT key, status, status_source, note FROM recommendation
            WHERE note = 'mine' ORDER BY key`,
        )
        .all();
    const messages = (db: Database): unknown =>
      db.query("SELECT session_id, seq, role FROM message ORDER BY session_id, seq").all();
    const before = withArchive(config, (db) => {
      sync(db, config);
      const mark = db.prepare(
        `INSERT OR REPLACE INTO recommendation(key, kind, title, status, status_source, note)
         VALUES (?1, 'signal', ?2, 'implemented', 'user', 'mine')`,
      );
      mark.run("signal:cost-concentration", '80% of spend is on "claude-opus-4-7"');
      mark.run("signal:abandoned-rate", "Sessions end abandoned");
      mark.run("signal:search-heavy", 'Searches in "/work/kept"');
      mark.finalize();
      deleteAsVersion36Did(db, "doomed");
      db.exec("UPDATE ingest_source SET ingest_revision = 1");
      return { marks: marks(db), messages: messages(db) };
    });
    if (emptied) {
      for (const path of [deletedPath, childPath, keptPath]) {
        writeFileSync(path, "");
      }
    }
    withArchive(config, (db) => {
      expect(sync(db, config)).toMatchObject(
        emptied ? { ingested: 0, skipped: 3 } : { ingested: 1, skipped: 2 },
      );
      expect(leftovers(db)).toEqual({});
      expect({ marks: marks(db), messages: messages(db) }).toEqual(before);
    });
  });

  test("goes from archives an earlier commit of this migration opened", () => {
    const { config, deletedPath } = writeClaudeSources();
    const long = `long${"+".repeat(120)}`;
    withArchive(config, (db) => {
      sync(db, config);
      const moved = join(config.claudeDir, "other-project", "doomed.jsonl");
      mkdirSync(dirname(moved), { recursive: true });
      renameSync(deletedPath, moved);
      sync(db, config);
      db.query("UPDATE tool_call SET tool_name = ?1 WHERE session_id = ?2").run(
        `${long}kept`,
        sessionId(db, "kept"),
      );
      const mark = db.prepare(
        `INSERT INTO recommendation(key, kind, title, prompt, status, status_source, note)
         VALUES (?1, 'signal', 'title', 'prompt', 'implemented', 'user', 'done')`,
      );
      mark.run(`signal:error:long-${DELETED.toolName}.h0123456789abcdef.h0123456789abcdef`);
      mark.run("signal:heavy-tool:Read");
      mark.finalize();
      deleteAsVersion36Did(db, "doomed");
      db.exec("DELETE FROM ingest_checkpoint WHERE path NOT LIKE '%kept%'");
      db.exec(
        "WITH RECURSIVE v(n) AS (VALUES (37) UNION SELECT n + 1 FROM v WHERE n < 39) INSERT INTO schema_migrations(version, applied_at) SELECT n, datetime('now') FROM v",
      );
      expect(columnsHolding(db, tail(DELETED.badLine))).toEqual(["ingest_issue.raw_line"]);
      db.query("INSERT INTO tool_call(session_id, tool_name) VALUES (?1, 'Read')").run(
        sessionId(db, "kept"),
      );
    });
    withArchive(config, (db) => {
      expect(columnsHolding(db, tail(DELETED.badLine))).toEqual([]);
      expect(db.query("SELECT key FROM recommendation WHERE note = 'done'").all()).toEqual([
        { key: "signal:heavy-tool:Read" },
      ]);
    });
  });

  test("goes when a server starts without syncing", async () => {
    const { config } = upgradedArchive();
    const server = serve({ config, port: 0 });
    try {
      const deadline = Date.now() + 10_000;
      while (withArchive(config, searchPurgePending) && Date.now() < deadline) {
        await Bun.sleep(25);
      }
      expect(withArchive(config, leftovers)).toEqual({});
    } finally {
      await server.stop(true);
    }
  });

  test("is not looked for in an archive without deletions", () => {
    const { config } = writeClaudeSources();
    withArchive(config, (db) => {
      sync(db, config);
      db.exec("DELETE FROM schema_migrations WHERE version > 36");
    });
    withArchive(config, (db) => {
      expect(searchPurgePending(db)).toBe(false);
      expect(db.query("SELECT COUNT(*) AS n FROM ingest_checkpoint").get()).toEqual({ n: 3 });
    });
  });
});

describe("purging the search index", () => {
  test("a failed purge does not turn a finished delete into an error", async () => {
    const { config } = writeClaudeSources();
    const db = openDb(config.dbPath);
    const logged: string[] = [];
    configureLogging({ write: (line) => logged.push(line) });
    try {
      sync(db, config);
      const id = sessionId(db, "doomed");
      const query = db.query.bind(db);
      const lockedIndex = spyOn(db, "query").mockImplementation(((sql: string) => {
        if (sql.startsWith("INSERT INTO block_fts(block_fts, rank)")) {
          throw new Error("database is locked");
        }
        return query(sql);
      }) as typeof db.query);
      const response = await handleRequest(deleteRequest(id), config, {
        db,
        logger: getDecantLogger("test"),
      });
      lockedIndex.mockRestore();

      expect({ status: response.status, body: await response.json() }).toEqual({
        status: 200,
        body: { ok: true, id, state: "deleted" },
      });
      expect(logged.join("")).toContain("http.server.search_purge.failed");
      expect(searchPurgePending(db)).toBe(true);
      sync(db, config);
      expect(searchPurgePending(db)).toBe(false);
      expect(leftovers(db)).toEqual({});
    } finally {
      resetSync();
      closeDb(db);
    }
  });

  test("stops when cancelled and finishes on the next call", () => {
    const { config } = writeClaudeSources();
    withArchive(config, (db) => {
      sync(db, config);
      setSessionUserState(db, sessionId(db, "doomed"), "deleted");
      expect(purgeDeletedSearchText(db, { aborted: true })).toBe(false);
      expect(searchPurgePending(db)).toBe(true);
      expect(purgeDeletedSearchText(db)).toBe(true);
      expect(searchPurgePending(db)).toBe(false);
      expect(leftovers(db)).toEqual({});
    });
  });

  test("finishes when another writer adds sessions between its steps", () => {
    const { config } = writeClaudeSources();
    withArchive(config, (db) => {
      sync(db, config);
      const kept = sessionId(db, "kept");
      const message = db
        .query<{ id: number }, [number]>("SELECT id FROM message WHERE session_id = ?1 LIMIT 1")
        .get(kept)?.id;
      const addBlock = db.prepare(
        `INSERT INTO block(message_id, session_id, ordinal, type, text)
         VALUES (${message}, ${kept}, ?1, 'text', ?2)`,
      );
      const words = (from: number, count: number): string =>
        Array.from({ length: count }, (_, n) => Bun.hash(`${from + n}`).toString(36)).join(" ");
      db.transaction(() => {
        for (let block = 0; block < 400; block += 1) {
          addBlock.run(100 + block, words(block * 1000, 1000));
        }
      })();
      db.exec("INSERT INTO block_fts(block_fts) VALUES ('optimize')");
      setSessionUserState(db, sessionId(db, "doomed"), "deleted");

      let steps = 0;
      purgeDeletedSearchText(db, {
        get aborted(): boolean {
          steps += 1;
          if (steps === 1) {
            for (let block = 0; block < 3; block += 1) {
              addBlock.run(1000 + block, words(block, 3));
            }
          }
          return false;
        },
      });
      addBlock.finalize();

      expect(steps).toBeGreaterThan(2);
      expect(leftovers(db)).toEqual({});
    });
  });
});

test("the purge ends while another process keeps adding text", () => {
  const { config } = writeClaudeSources();
  withArchive(config, (db) => {
    sync(db, config);
    const kept = sessionId(db, "kept");
    setSessionUserState(db, sessionId(db, "doomed"), "deleted");
    withArchive(config, (writer) => {
      const add = writer.prepare(
        `INSERT INTO block(message_id, session_id, ordinal, type, text)
         SELECT MIN(id), session_id, ?1, 'text', ?2 FROM message WHERE session_id = ${kept}`,
      );
      let steps = 0;
      const purged = purgeDeletedSearchText(db, {
        get aborted(): boolean {
          steps += 1;
          add.run(1000 + steps * 2, `more${steps}`);
          add.run(1001 + steps * 2, `text${steps}`);
          return steps > 100;
        },
      });
      add.finalize();
      expect({ purged, left: leftovers(db) }).toEqual({ purged: true, left: {} });
    });
  });
});

describe("db vacuum after a delete", () => {
  function bytesHolding(config: Config): string[] {
    return ["", "-wal"].flatMap((suffix) => {
      const path = `${config.dbPath}${suffix}`;
      const bytes = existsSync(path) ? readFileSync(path).toString("latin1").toLowerCase() : "";
      return Object.entries(DELETED)
        .filter(([, phrase]) => bytes.includes(tail(phrase)))
        .map(([name]) => `${suffix}:${name}`);
    });
  }

  for (const command of ["vacuum", "compact"]) {
    test(`${command} removes the text from the file and its WAL while a server is open`, async () => {
      const { config } = writeClaudeSources();
      const reader = openDb(config.dbPath);
      try {
        const id = withArchive(config, (db) => {
          sync(db, config);
          return sessionId(db, "doomed");
        });
        expect(reader.query("SELECT COUNT(*) AS n FROM session").get()).toEqual({ n: 3 });
        const db = ["--db", config.dbPath];
        expect(await runCli([...db, "session", "rm", String(id), "--yes"])).toMatchObject({
          code: 0,
        });
        expect(bytesHolding(config)).not.toEqual([]);

        const result = await runCli([...db, "db", command]);

        expect(result.code).toBe(0);
        expect(result.stderr).not.toContain("warning:");
        expect(bytesHolding(config)).toEqual([]);
      } finally {
        closeDb(reader);
      }
    });
  }

  test("clears an earlier delete whose records the documented recovery removed", async () => {
    const { config, deletedPath, childPath } = writeClaudeSources();
    withArchive(config, (db) => {
      sync(db, config);
      db.exec(`
        DELETE FROM session WHERE source_session_id != 'kept';
        DELETE FROM ingest_source WHERE session_id IS NULL;
        DELETE FROM project WHERE id NOT IN (SELECT project_id FROM session);
        DELETE FROM recommendation;
        DELETE FROM schema_migrations WHERE version > 36;
      `);
    });
    rmSync(deletedPath);
    rmSync(childPath);
    withArchive(config, (db) => {
      expect(new Set(Object.values(leftovers(db)).flat())).toEqual(
        new Set(["block_fts_data.block", "ingest_issue.error", "ingest_issue.raw_line"]),
      );
    });

    expect(await runCli(["--db", config.dbPath, "db", "vacuum"])).toMatchObject({ code: 0 });

    expect(withArchive(config, leftovers)).toEqual({});
    expect(bytesHolding(config)).toEqual([]);
  });

  test("warns when a reader keeps the old WAL alive", async () => {
    const { config } = writeClaudeSources();
    const reader = openDb(config.dbPath);
    try {
      withArchive(config, (db) => sync(db, config));
      reader.exec("BEGIN");
      reader.query("SELECT COUNT(*) FROM session").get();
      const result = await runCli(["--db", config.dbPath, "db", "vacuum"]);
      expect(result.code).toBe(0);
      expect(result.stderr).toContain("may still hold deleted text");
    } finally {
      reader.exec("ROLLBACK");
      closeDb(reader);
    }
  }, 15_000);
});

test("no source brings text back when its deleted files are emptied and read again", () => {
  const root = join(workDir, "emptied-sources");
  const config: IngestConfig = stageFixtures(root, goldenMeta.fixtures);
  const db = openDb(join(root, "archive.db"));
  sync(db, config);
  const recorded = db.query("SELECT DISTINCT tool, path FROM ingest_source").all() as {
    tool: string;
    path: string;
  }[];
  expect(new Set(recorded.map(({ tool }) => tool)).size).toBe(10);
  for (let next = nextSession(db); next != null; next = nextSession(db)) {
    setSessionUserState(db, next, "deleted");
  }
  const files = new Map(
    recorded
      .map(({ path }) => (existsSync(path) ? path : path.slice(0, path.lastIndexOf("#"))))
      .map((path) => [path, readFileSync(path)]),
  );
  const readAgain = (): void => {
    db.exec("UPDATE ingest_source SET ingest_revision = 1");
    sync(db, config);
    expect(tablesWithRows(db)).toEqual(TABLES_KEPT_AFTER_DELETING_EVERYTHING);
  };

  for (const path of files.keys()) {
    writeFileSync(path, "");
  }
  sync(db, config);
  readAgain();
  for (const [path, content] of files) {
    writeFileSync(path, content);
  }
  readAgain();
  closeDb(db);
});

test("stays away when a truncated, emptied, or headerless Gemini or Copilot file moves", () => {
  const geminiSample = readFileSync(
    join(import.meta.dir, "../fixtures/gemini/sample.jsonl"),
    "utf8",
  ).replace("Inspect the synthetic example.", DELETED.prompt);
  const copilotSample = readFileSync(
    join(import.meta.dir, "../fixtures/copilot/sample/events.jsonl"),
    "utf8",
  )
    .split("\n")
    .slice(0, 6)
    .join("\n")
    .concat("\n")
    .replace("hello, please fix the greeting in README.md", DELETED.prompt);

  const cases = [
    {
      name: "gemini",
      from: (c: Config) => join(c.geminiDir, "prj", "chats", "session-abc.jsonl"),
      to: (c: Config) => join(c.geminiDir, "other", "chats", "session-abc.jsonl"),
      content: geminiSample,
    },
    {
      name: "copilot",
      from: (c: Config) => join(c.copilotDir, "abc", "events.jsonl"),
      to: (c: Config) => join(c.copilotDir, "xyz", "events.jsonl"),
      content: copilotSample,
    },
  ];
  for (const entry of cases) {
    for (const seq of ["truncate-move", "empty-move-strip", "strip-move"] as const) {
      const config = freshConfig();
      mkdirSync(dirname(config.dbPath), { recursive: true });
      const db = openDb(config.dbPath);
      const from = entry.from(config);
      const to = entry.to(config);
      mkdirSync(dirname(from), { recursive: true });
      mkdirSync(dirname(to), { recursive: true });
      writeFileSync(from, entry.content);
      sync(db, config);
      const id = nextSession(db);
      expect(id).not.toBeNull();
      setSessionUserState(db, id as number, "deleted");
      const truncatedLine =
        (entry.content.split("\n").find((l) => l.includes(DELETED.prompt)) ?? "").split(
          DELETED.prompt,
        )[0] + DELETED.prompt;
      const headerless = entry.content.split("\n").slice(1).join("\n");
      if (seq === "truncate-move") {
        writeFileSync(from, truncatedLine);
        sync(db, config);
        renameSync(from, to);
        sync(db, config);
      } else if (seq === "empty-move-strip") {
        writeFileSync(from, "");
        sync(db, config);
        renameSync(from, to);
        sync(db, config);
        writeFileSync(to, headerless);
        sync(db, config);
      } else {
        writeFileSync(from, headerless);
        sync(db, config);
        renameSync(from, to);
        sync(db, config);
      }
      purgeDeletedSearchText(db);
      expect(columnsHolding(db, DELETED.prompt)).toEqual([]);
      closeDb(db);
    }
  }
});

test("stays away across repeated moves of a headerless Copilot file", () => {
  const copilotSample = readFileSync(
    join(import.meta.dir, "../fixtures/copilot/sample/events.jsonl"),
    "utf8",
  )
    .split("\n")
    .slice(0, 6)
    .join("\n")
    .concat("\n")
    .replace("hello, please fix the greeting in README.md", DELETED.prompt);
  const config = freshConfig();
  mkdirSync(dirname(config.dbPath), { recursive: true });
  const db = openDb(config.dbPath);
  const p1 = join(config.copilotDir, "one", "events.jsonl");
  const p2 = join(config.copilotDir, "two", "events.jsonl");
  const p3 = join(config.copilotDir, "three", "events.jsonl");
  for (const p of [p1, p2, p3]) {
    mkdirSync(dirname(p), { recursive: true });
  }
  writeFileSync(p1, copilotSample);
  sync(db, config);
  setSessionUserState(db, nextSession(db) as number, "deleted");
  writeFileSync(p1, copilotSample.split("\n").slice(1).join("\n"));
  sync(db, config);
  renameSync(p1, p2);
  sync(db, config);
  renameSync(p2, p3);
  sync(db, config);
  purgeDeletedSearchText(db);
  expect(columnsHolding(db, DELETED.prompt)).toEqual([]);
  closeDb(db);
});

test("keeps an unrelated same-size same-second Claude, Gemini, or Copilot log after a deleted log is removed", () => {
  const claudeLine = readFileSync(
    join(import.meta.dir, "../fixtures/claude/sample.jsonl"),
    "utf8",
  ).split("\n")[0] as string;
  const geminiBody = readFileSync(join(import.meta.dir, "../fixtures/gemini/sample.jsonl"), "utf8")
    .split("\n")
    .slice(1)
    .join("\n");
  const copilotBody = readFileSync(
    join(import.meta.dir, "../fixtures/copilot/sample/events.jsonl"),
    "utf8",
  )
    .split("\n")
    .slice(1, 6)
    .join("\n")
    .concat("\n");

  const cases = [
    {
      from: (c: Config) => join(c.claudeDir, "proj", "claude-old.jsonl"),
      to: (c: Config) => join(c.claudeDir, "proj", "claude-new.jsonl"),
      oldContent: `${claudeLine.replace("Fix the failing auth test", "deleted-secret-aaa")}\n`,
      newContent: `${claudeLine.replace("Fix the failing auth test", "unrelated-kept-bbb")}\n`,
      expectedId: "claude-new",
    },
    {
      from: (c: Config) => join(c.geminiDir, "p1", "chats", "session-old.jsonl"),
      to: (c: Config) => join(c.geminiDir, "p2", "chats", "session-new.jsonl"),
      oldContent: geminiBody.replace("Inspect the synthetic example.", "deleted-secret-aaa"),
      newContent: geminiBody.replace("Inspect the synthetic example.", "unrelated-kept-bbb"),
      expectedId: "session-new",
    },
    {
      from: (c: Config) => join(c.copilotDir, "old", "events.jsonl"),
      to: (c: Config) => join(c.copilotDir, "new", "events.jsonl"),
      oldContent: copilotBody.replace(
        "hello, please fix the greeting",
        "deleted-secret-aaaaaaaaaaaaaaa",
      ),
      newContent: copilotBody.replace(
        "hello, please fix the greeting",
        "unrelated-kept-bbbbbbbbbbbbbbb",
      ),
      expectedId: "new",
    },
  ];
  for (const entry of cases) {
    expect(Buffer.byteLength(entry.oldContent)).toBe(Buffer.byteLength(entry.newContent));
    const config = freshConfig();
    mkdirSync(dirname(config.dbPath), { recursive: true });
    const db = openDb(config.dbPath);
    const from = entry.from(config);
    const to = entry.to(config);
    mkdirSync(dirname(from), { recursive: true });
    mkdirSync(dirname(to), { recursive: true });
    writeFileSync(from, entry.oldContent);
    utimesSync(from, 1_700_000_000, 1_700_000_000);
    sync(db, config);
    setSessionUserState(db, nextSession(db) as number, "deleted");
    rmSync(from);
    writeFileSync(to, entry.newContent);
    utimesSync(to, 1_700_000_000, 1_700_000_000);
    sync(db, config);
    const rows = db.query("SELECT source_session_id FROM session").all() as {
      source_session_id: string;
    }[];
    expect(rows.map((row) => row.source_session_id)).toEqual([entry.expectedId]);
    closeDb(db);
  }
});

test("stays away when a headerless Copilot file moves before deletion, with duplicates, or under a # folder", () => {
  const copilotHeaderless = readFileSync(
    join(import.meta.dir, "../fixtures/copilot/sample/events.jsonl"),
    "utf8",
  )
    .split("\n")
    .slice(1, 6)
    .join("\n")
    .concat("\n")
    .replace("hello, please fix the greeting in README.md", DELETED.prompt);

  // 1. Move before deletion
  {
    const config = freshConfig();
    mkdirSync(dirname(config.dbPath), { recursive: true });
    const db = openDb(config.dbPath);
    const p1 = join(config.copilotDir, "one", "events.jsonl");
    const p2 = join(config.copilotDir, "two", "events.jsonl");
    mkdirSync(dirname(p1), { recursive: true });
    mkdirSync(dirname(p2), { recursive: true });
    writeFileSync(p1, copilotHeaderless);
    sync(db, config);
    renameSync(p1, p2);
    setSessionUserState(db, nextSession(db) as number, "deleted");
    sync(db, config);
    purgeDeletedSearchText(db);
    expect(columnsHolding(db, DELETED.prompt)).toEqual([]);
    closeDb(db);
  }

  // 2. Two identical deleted logs both moved before one sync
  {
    const config = freshConfig();
    mkdirSync(dirname(config.dbPath), { recursive: true });
    const db = openDb(config.dbPath);
    const a1 = join(config.copilotDir, "a1", "events.jsonl");
    const a2 = join(config.copilotDir, "a2", "events.jsonl");
    const b1 = join(config.copilotDir, "b1", "events.jsonl");
    const b2 = join(config.copilotDir, "b2", "events.jsonl");
    for (const p of [a1, a2, b1, b2]) {
      mkdirSync(dirname(p), { recursive: true });
    }
    writeFileSync(a1, copilotHeaderless);
    writeFileSync(b1, copilotHeaderless);
    sync(db, config);
    for (let next = nextSession(db); next != null; next = nextSession(db)) {
      setSessionUserState(db, next, "deleted");
    }
    renameSync(a1, a2);
    renameSync(b1, b2);
    sync(db, config);
    purgeDeletedSearchText(db);
    expect(columnsHolding(db, DELETED.prompt)).toEqual([]);
    closeDb(db);
  }

  // 3. Literal '#' in Copilot source directory name
  {
    const base = freshConfig();
    const config: Config = {
      ...base,
      copilotDir: join(dirname(base.dbPath), "copilot#folder"),
    };
    mkdirSync(dirname(config.dbPath), { recursive: true });
    const db = openDb(config.dbPath);
    const p1 = join(config.copilotDir, "one", "events.jsonl");
    const p2 = join(config.copilotDir, "two", "events.jsonl");
    mkdirSync(dirname(p1), { recursive: true });
    mkdirSync(dirname(p2), { recursive: true });
    writeFileSync(p1, copilotHeaderless);
    sync(db, config);
    setSessionUserState(db, nextSession(db) as number, "deleted");
    renameSync(p1, p2);
    sync(db, config);
    purgeDeletedSearchText(db);
    expect(columnsHolding(db, DELETED.prompt)).toEqual([]);
    closeDb(db);
  }
});

test("deleting every session clears the text of every source", () => {
  const root = join(workDir, "all-sources");
  const config: IngestConfig = stageFixtures(root, goldenMeta.fixtures);
  const db = openDb(join(root, "archive.db"));
  sync(db, config);
  regenerate(db);
  const tools = db.query("SELECT DISTINCT tool FROM session ORDER BY tool").all();
  expect(tools).toHaveLength(10);
  const sentences = (
    db
      .query("SELECT DISTINCT text FROM block WHERE type IN ('text', 'thinking') AND text != ''")
      .all() as { text: string }[]
  ).map(({ text }) => text.toLowerCase());
  expect(sentences.length).toBeGreaterThan(50);

  for (let next = nextSession(db); next != null; next = nextSession(db)) {
    setSessionUserState(db, next, "deleted");
  }
  purgeDeletedSearchText(db);

  const holding = [...archiveValues(db)].filter(({ text }) =>
    sentences.some((sentence) => sentence.length > 8 && text.includes(sentence)),
  );
  expect(holding).toEqual([]);
  expect(tablesWithRows(db)).toEqual(TABLES_KEPT_AFTER_DELETING_EVERYTHING);

  sync(db, config);
  expect(tablesWithRows(db)).toEqual(TABLES_KEPT_AFTER_DELETING_EVERYTHING);
  closeDb(db);
});

const TABLES_KEPT_AFTER_DELETING_EVERYTHING = [
  "block_fts_config",
  "block_fts_data",
  "ingest_source",
  "model_pricing",
  "recommendation",
  "schema_migrations",
  "session_user_state",
  "sqlite_stat1",
  "sync_state",
];

function nextSession(db: Database): number | null {
  return (
    db.query<{ id: number }, []>("SELECT id FROM session ORDER BY id LIMIT 1").get()?.id ?? null
  );
}

function tablesWithRows(db: Database): string[] {
  return [
    ...new Set([...archiveValues(db)].map(({ column }) => column.slice(0, column.indexOf(".")))),
  ].sort();
}
