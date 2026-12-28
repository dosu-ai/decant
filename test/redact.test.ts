import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeDb, openDb } from "../src/db.ts";
import { INGEST_PIPELINE_REVISION, type IngestConfig, sync, upsertSession } from "../src/ingest.ts";
import { canonicalJson, get } from "../src/json.ts";
import { decodeFactoredSkeleton, isFactoredMessageRaw } from "../src/message-storage.ts";
import { search } from "../src/query.ts";
import { redactJson, redactSecrets } from "../src/redact.ts";
import { parseClaudeSession } from "../src/sources/claude.ts";
import { parseCursorSession, readCursorSource } from "../src/sources/cursor.ts";
import { parseSourceJson } from "../src/sources/shared.ts";
import { resolveWorktreeRoots } from "../src/worktree.ts";
import { writeCursorStore } from "./cursor-fixture.ts";
import { buildOpenCodeDb } from "./opencode-fixture.ts";

const rootDir = mkdtempSync(join(tmpdir(), "decant-redact-"));
afterAll(() => rmSync(rootDir, { recursive: true, force: true }));

const BODY = "Ab1".repeat(16);
const GITHUB = `ghp_${BODY}`;
const SAMPLES: [string, string][] = [
  ["github_token", GITHUB],
  ["github_token", `github_pat_${BODY}_${BODY}`],
  ["anthropic_key", `sk-ant-api03-${BODY}`],
  ["openai_key", `sk-proj-${BODY}T3BlbkFJ${BODY}`],
  ["aws_access_key_id", `AKIA${"Q7".repeat(8)}`],
  ["slack_token", `xoxb-${BODY}`],
  ["stripe_key", `sk_live_${BODY}`],
  ["npm_token", `npm_${"Ab1".repeat(12)}`],
  ["gitlab_token", `glpat-${BODY}`],
  [
    "private_key",
    `-----BEGIN RSA PRIVATE KEY-----\n${BODY}\n${BODY}\n-----END RSA PRIVATE KEY-----`, // public-ok: synthetic key body made of repeated "Ab1"
  ],
];

function archivedText(dbPath: string): string {
  const db = new Database(dbPath, { readonly: true });
  try {
    const tables = db
      .query<{ name: string }, []>("SELECT name FROM sqlite_schema WHERE type = 'table'")
      .all();
    const cells: string[] = [];
    for (const { name } of tables) {
      for (const row of db.query<Record<string, unknown>, []>(`SELECT * FROM "${name}"`).all()) {
        for (const value of Object.values(row)) {
          if (value instanceof Uint8Array) {
            const bytes = Buffer.from(value);
            cells.push(bytes.toString("latin1"));
            if (isFactoredMessageRaw(value)) {
              cells.push(decodeFactoredSkeleton(value));
            } else if (bytes.length >= 4 && bytes.readUInt32LE(0) === 0xfd2fb528) {
              cells.push(Buffer.from(Bun.zstdDecompressSync(bytes)).toString("utf8"));
            }
          } else if (typeof value === "string") {
            cells.push(value);
          }
        }
      }
    }
    return cells.join("\n");
  } finally {
    db.close();
  }
}

function claudeRecords(
  turn: number,
  prompt: string,
  result: string,
  options: { sessionId?: string; cwd?: string } = {},
): string {
  const base = {
    sessionId: options.sessionId ?? "s1",
    cwd: options.cwd ?? "/home/dev/app",
    timestamp: "2026-11-01T10:00:00.000Z",
  };
  const id = `tool-${turn}`;
  return [
    { ...base, type: "user", uuid: `u${turn}`, message: { role: "user", content: prompt } },
    {
      ...base,
      type: "assistant",
      uuid: `a${turn}`,
      requestId: `r${turn}`,
      message: {
        id: `m${turn}`,
        role: "assistant",
        model: "claude-sonnet-4-6",
        usage: { input_tokens: 1, output_tokens: 1 },
        content: [{ type: "tool_use", id, name: "Bash", input: { command: `echo ${prompt}` } }],
      },
    },
    {
      ...base,
      type: "user",
      uuid: `t${turn}`,
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: id, content: result }],
      },
    },
  ]
    .map((record) => `${JSON.stringify(record)}\n`)
    .join("");
}

function codexRollout(sessionId: string, prompt: string): string {
  return [
    {
      timestamp: "2026-11-01T10:00:00.000Z",
      type: "session_meta",
      payload: { id: sessionId, cwd: "/home/dev/app", cli_version: "0.1.0" },
    },
    {
      timestamp: "2026-11-01T10:00:01.000Z",
      type: "event_msg",
      payload: { type: "user_message", message: prompt },
    },
  ]
    .map((record) => `${JSON.stringify(record)}\n`)
    .join("");
}

function freshCase(name: string): {
  dir: string;
  dbPath: string;
  config: IngestConfig;
  claudeDir: string;
  codexDir: string;
  claudeLog: string;
} {
  const dir = join(rootDir, name);
  const claudeDir = join(dir, "claude");
  const codexDir = join(dir, "codex");
  mkdirSync(join(claudeDir, "proj"), { recursive: true });
  mkdirSync(codexDir, { recursive: true });
  return {
    dir,
    dbPath: join(dir, "decant.db"),
    config: { claudeDir, codexDir },
    claudeDir,
    codexDir,
    claudeLog: join(claudeDir, "proj", "s1.jsonl"),
  };
}

describe("redactSecrets", () => {
  test.each(SAMPLES)("replaces a %s with a typed placeholder", (kind, secret) => {
    expect(redactSecrets(`before\n${secret} after`)).toBe(`before\n[REDACTED:${kind}] after`);
    expect(JSON.parse(redactSecrets(JSON.stringify(`x\n${secret}\ny`)))).toBe(
      `x\n[REDACTED:${kind}]\ny`,
    );
  });

  test.each([
    "const token = process.env.GITHUB_TOKEN;",
    "API_KEY=changeme",
    "sk-ant-short",
    "task-list-with-a-very-long-kebab-case-name-that-goes-on-and-on",
    "3f786850e387550fdab836ed7e6dc881de23001b",
    "-----BEGIN PUBLIC KEY-----\nabc\n-----END PUBLIC KEY-----",
  ])("leaves ordinary text alone: %s", (text) => {
    expect(redactSecrets(text)).toBe(text);
  });
});

const PEM_BEGIN = "-----BEGIN PRIVATE KEY-----"; // public-ok: delimiter only
const PEM_END = "-----END PRIVATE KEY-----"; // public-ok: delimiter only

describe("redacting parsed records", () => {
  test("a key block split across two JSON strings keeps the record intact", () => {
    const nested = `{"a":"x ${PEM_BEGIN}","b":{"c":"y ${PEM_END}"},"d":1}`;
    const siblings = `{"a":"x ${PEM_BEGIN}","b":"y ${PEM_END}","d":1}`;
    expect(redactJson(parseSourceJson(nested))).toEqual({
      a: `x ${PEM_BEGIN}`,
      b: { c: `y ${PEM_END}` },
      d: 1,
    });
    expect(redactJson(parseSourceJson(siblings))).toEqual({
      a: `x ${PEM_BEGIN}`,
      b: `y ${PEM_END}`,
      d: 1,
    });
    expect(redactSecrets(nested)).toBe(nested);
    expect(redactSecrets(siblings)).toBe(siblings);
  });

  test("a complete key block inside one JSON string is redacted", () => {
    const [, key] = SAMPLES.find(([kind]) => kind === "private_key") as [string, string];
    expect(redactJson(parseSourceJson(JSON.stringify({ a: `x ${key} y`, d: 1 })))).toEqual({
      a: "x [REDACTED:private_key] y",
      d: 1,
    });
  });

  test("two secret keys in one object both survive", () => {
    const other = `ghp_${"Zz9".repeat(16)}`;
    expect(redactJson({ [GITHUB]: 1, [other]: 2, keep: 3 })).toEqual({
      keep: 3,
      "[REDACTED:github_token]": 1,
      "[REDACTED:github_token]#2": 2,
    });
  });

  test("many colliding secret keys are renamed in linear time without losing preexisting keys", () => {
    const input: Record<string, number> = { "[REDACTED:github_token]#2": -1 };
    const total = 4_000;
    for (let i = 0; i < total; i += 1) {
      input[`ghp_${String(i).padStart(36, "0")}`] = i;
    }
    const started = performance.now();
    const out = redactJson(input) as Record<string, number>;
    expect(performance.now() - started).toBeLessThan(1000);
    expect(Object.keys(out)).toHaveLength(total + 1);
    expect(out["[REDACTED:github_token]#2"]).toBe(-1);
    expect(out["[REDACTED:github_token]"]).toBe(0);
    expect(out["[REDACTED:github_token]#3"]).toBe(1);
  });

  test("preserves __proto__ as an own property without mutating the prototype", () => {
    const parsed = parseSourceJson('{"__proto__":{"keep":1,"type":"user"},"safe":1}');
    const redacted = redactJson(parsed) as Record<string, unknown>;
    expect(Object.getPrototypeOf(redacted)).toBe(Object.prototype);
    expect(Object.hasOwn(redacted, "__proto__")).toBe(true);
    expect(get(redacted as never, "type")).toBeUndefined();
    expect(canonicalJson(redacted as never)).toBe(
      '{"__proto__":{"keep":1,"type":"user"},"safe":1}',
    );

    const record = '{"__proto__":{"type":"user","message":{"content":"inherited prompt"}}}\n';
    const session = parseClaudeSession("proto-test", record);
    expect(session.session.messages).toHaveLength(1);
    expect(session.session.messages[0]?.role).toBe("other");
    expect(session.issues[0]?.code).toBe("unknown_record_type");
  });

  test("a complete key block larger than 16 KB is still redacted in linear time", () => {
    const bigBody = `${BODY}\n`.repeat(600);
    expect(bigBody.length).toBeGreaterThan(24_000);
    const bigKey = `${PEM_BEGIN}\n${bigBody}${PEM_END}`;
    const started = performance.now();
    expect(redactSecrets(`before ${bigKey} after`)).toBe("before [REDACTED:private_key] after");
    expect(performance.now() - started).toBeLessThan(1000);
  });

  test("a long run of key prefixes is scanned in linear time", () => {
    const started = performance.now();
    expect(redactSecrets("sk-".repeat(100_000))).toBe("sk-".repeat(100_000));
    expect(performance.now() - started).toBeLessThan(1000);
  });

  test("a Cursor title from a long first prompt is redacted before it is cut", () => {
    const dir = join(rootDir, "cursor");
    mkdirSync(dir, { recursive: true });
    const store = join(dir, "store.db");
    writeCursorStore(store, { agentId: "c1", name: "New Agent", createdAt: 1752489000000 }, [
      { role: "user", content: [{ type: "text", text: `${"x".repeat(190)} ${GITHUB}` }] },
    ]);
    const { session } = parseCursorSession("c1", readCursorSource(store));
    expect(session.title).not.toContain(GITHUB.slice(0, 8));
  });
});

describe("secrets at ingest", () => {
  test("INGEST_PIPELINE_REVISION is past revision 35 so current main archives backfill", () => {
    expect(INGEST_PIPELINE_REVISION).toBeGreaterThanOrEqual(36);
  });

  test("no table holds a secret after a full sync, an append, or a torn append", () => {
    const { dbPath, config, claudeLog } = freshCase("append");
    writeFileSync(
      claudeLog,
      claudeRecords(1, `deploy with\n${GITHUB}`, `${"log line\n".repeat(2000)}${GITHUB}`),
    );
    const db = openDb(dbPath);
    try {
      expect(sync(db, config).ingested).toBe(1);
      expect(archivedText(dbPath)).not.toContain(GITHUB);
      expect(search(db, "deploy", 10)).not.toHaveLength(0);
      expect(search(db, BODY, 10)).toHaveLength(0);

      appendFileSync(claudeLog, claudeRecords(2, `again ${GITHUB}`, GITHUB));
      sync(db, config);
      expect(archivedText(dbPath)).not.toContain(GITHUB);

      appendFileSync(claudeLog, `{"type":"user","message":"${GITHUB}`);
      sync(db, config);
      const text = archivedText(dbPath);
      expect(text).not.toContain(GITHUB);
      expect(text).toContain("again [REDACTED:github_token]");
    } finally {
      closeDb(db);
    }
  });

  test("incremental append redacts multi-part Claude tool_result the same as full ingest", () => {
    const { dbPath, config, claudeLog } = freshCase("multipart-append");
    writeFileSync(claudeLog, claudeRecords(1, "hello", "ok"));
    const db = openDb(dbPath);
    try {
      expect(sync(db, config).ingested).toBe(1);
      const base = { sessionId: "s1", cwd: "/home/dev/app", timestamp: "2026-11-01T10:01:00.000Z" };
      appendFileSync(
        claudeLog,
        [
          {
            ...base,
            type: "assistant",
            uuid: "a2",
            requestId: "r2",
            message: {
              id: "m2",
              role: "assistant",
              model: "claude-sonnet-4-6",
              usage: { input_tokens: 1, output_tokens: 1 },
              content: [
                { type: "tool_use", id: "tool-2", name: "Bash", input: { command: "cat" } },
              ],
            },
          },
          {
            ...base,
            type: "user",
            uuid: "t2",
            message: {
              role: "user",
              content: [
                {
                  type: "tool_result",
                  tool_use_id: "tool-2",
                  content: [
                    { type: "text", text: `${PEM_BEGIN}\n${BODY}` },
                    { type: "text", text: `${BODY}\n${PEM_END}` },
                  ],
                },
              ],
            },
          },
        ]
          .map((record) => `${JSON.stringify(record)}\n`)
          .join(""),
      );
      expect(sync(db, config).ingested).toBe(1);
      const block = db
        .query<{ tool_result: string | null }, []>(
          "SELECT tool_result FROM block WHERE tool_use_id = 'tool-2' AND type = 'tool_result'",
        )
        .get();
      const call = db
        .query<{ output_preview: string | null }, []>(
          "SELECT output_preview FROM tool_call WHERE tool_use_id = 'tool-2'",
        )
        .get();
      expect(block?.tool_result).toBe("[REDACTED:private_key]");
      expect(call?.output_preview).toBe("[REDACTED:private_key]");
    } finally {
      closeDb(db);
    }
  });

  test("a title cut inside a secret does not keep its first half", () => {
    const { dbPath, config, claudeLog } = freshCase("title");
    writeFileSync(claudeLog, claudeRecords(1, `${"x".repeat(98)} ${GITHUB}`, "ok"));
    const db = openDb(dbPath);
    try {
      sync(db, config);
      expect(archivedText(dbPath)).not.toContain(GITHUB.slice(0, 12));
    } finally {
      closeDb(db);
    }
  });

  test("sources without incremental ingest are redacted too", () => {
    const { dbPath, config } = freshCase("gemini");
    const geminiDir = join(rootDir, "gemini", "gemini");
    mkdirSync(join(geminiDir, "p", "chats"), { recursive: true });
    writeFileSync(
      join(geminiDir, "p", "chats", "session-1.jsonl"),
      [
        { sessionId: "g1", startTime: "2026-06-03T10:00:00.000Z", kind: "main" },
        { id: "u1", timestamp: "2026-06-03T10:00:01.000Z", type: "user", content: `use ${GITHUB}` },
      ]
        .map((record) => `${JSON.stringify(record)}\n`)
        .join(""),
    );
    const db = openDb(dbPath);
    try {
      expect(sync(db, { ...config, geminiDir }).ingested).toBe(1);
      const text = archivedText(dbPath);
      expect(text).not.toContain(GITHUB);
      expect(text).toContain("use [REDACTED:github_token]");
    } finally {
      closeDb(db);
    }
  });

  test("the next sync scrubs a session archived by an earlier revision", () => {
    const { dbPath, config, claudeLog } = freshCase("upgrade");
    writeFileSync(claudeLog, claudeRecords(1, `use ${GITHUB}`, "ok"));
    const db = openDb(dbPath);
    try {
      sync(db, config);
      db.query("UPDATE block SET text = ?1 WHERE text LIKE 'use %'").run(`use ${GITHUB}`);
      db.query("UPDATE ingest_source SET ingest_revision = ?1").run(INGEST_PIPELINE_REVISION - 1);
      expect(archivedText(dbPath)).toContain(GITHUB);
      expect(archivedText(dbPath).toLowerCase()).toContain(BODY.toLowerCase());
      sync(db, config);
      expect(archivedText(dbPath).toLowerCase()).not.toContain(BODY.toLowerCase());
    } finally {
      closeDb(db);
    }
  });

  test("moving a legacy session to a new path still purges old FTS index terms", () => {
    const { dbPath, config, claudeDir, claudeLog } = freshCase("moved-legacy");
    writeFileSync(claudeLog, claudeRecords(1, `use ${GITHUB}`, "ok"));
    const db = openDb(dbPath);
    try {
      sync(db, config);
      db.query("UPDATE block SET text = ?1 WHERE text LIKE 'use %'").run(`use ${GITHUB}`);
      db.query("UPDATE ingest_source SET ingest_revision = ?1").run(INGEST_PIPELINE_REVISION - 1);
      const movedDir = join(claudeDir, "proj-moved");
      mkdirSync(movedDir, { recursive: true });
      const movedLog = join(movedDir, "s1.jsonl");
      renameSync(claudeLog, movedLog);
      expect(archivedText(dbPath).toLowerCase()).toContain(BODY.toLowerCase());
      sync(db, config);
      expect(archivedText(dbPath).toLowerCase()).not.toContain(BODY.toLowerCase());
    } finally {
      closeDb(db);
    }
  });

  test("temporarily emptying and restoring a legacy session still purges old FTS index terms", () => {
    const { dbPath, config, claudeLog } = freshCase("emptied-legacy");
    const original = claudeRecords(1, `use ${GITHUB}`, "ok");
    writeFileSync(claudeLog, original);
    const db = openDb(dbPath);
    try {
      sync(db, config);
      db.query("UPDATE block SET text = ?1 WHERE text LIKE 'use %'").run(`use ${GITHUB}`);
      db.query("UPDATE ingest_source SET ingest_revision = ?1").run(INGEST_PIPELINE_REVISION - 1);
      writeFileSync(claudeLog, "");
      sync(db, config);
      expect(archivedText(dbPath).toLowerCase()).toContain(BODY.toLowerCase());
      writeFileSync(claudeLog, original);
      sync(db, config);
      expect(archivedText(dbPath).toLowerCase()).not.toContain(BODY.toLowerCase());
    } finally {
      closeDb(db);
    }
  });

  test("unreadable Claude sidecar metadata from a legacy archive is redacted in checkpoints", () => {
    const { dbPath, config, claudeDir } = freshCase("sidecar-legacy");
    const subDir = join(claudeDir, "proj", "s-root", "subagents");
    mkdirSync(subDir, { recursive: true });
    const subLog = join(subDir, "agent-a1.jsonl");
    const sidecarPath = join(subDir, "agent-a1.meta.json");
    writeFileSync(subLog, claudeRecords(1, "subagent work", "ok", { sessionId: "s-root" }));
    writeFileSync(sidecarPath, JSON.stringify({ agentType: "Explore", toolUseId: "tool-parent" }));
    const db = openDb(dbPath);
    try {
      sync(db, config);
      db.query("UPDATE session SET raw_meta = ?1 WHERE source_path = ?2").run(
        JSON.stringify({
          sessionId: "s-root",
          isSubagent: true,
          spawnToolUseId: "tool-parent",
          agentType: `custom-${GITHUB}`,
          spawnDepth: 1,
        }),
        subLog,
      );
      db.query("UPDATE ingest_source SET ingest_revision = ?1 WHERE path = ?2").run(
        INGEST_PIPELINE_REVISION - 1,
        subLog,
      );
      writeFileSync(sidecarPath, "{not-valid-json");
      sync(db, config);
      expect(archivedText(dbPath)).not.toContain(GITHUB);
      expect(archivedText(dbPath)).toContain("custom-[REDACTED:github_token]");
    } finally {
      closeDb(db);
    }
  });

  test("retained VS Code Copilot Chat sessions redact unapplicable diagnostic lines", () => {
    const { dir, dbPath, config } = freshCase("vscode-retained");
    const userDir = join(dir, "vscode-user");
    const sessionsDir = join(userDir, "workspaceStorage", "ws1", "chatSessions");
    mkdirSync(sessionsDir, { recursive: true });
    const logPath = join(sessionsDir, "vs1.jsonl");
    const initial = `${JSON.stringify({
      kind: 0,
      v: {
        sessionId: "vs1",
        creationDate: 1752489000000,
        requests: [
          {
            requestId: "r1",
            message: { text: "hello" },
            response: [{ value: "hi" }],
          },
        ],
      },
    })}\n`;
    writeFileSync(logPath, initial);
    const db = openDb(dbPath);
    try {
      expect(sync(db, { ...config, vscodeCopilotDir: userDir }).ingested).toBe(1);
      writeFileSync(
        logPath,
        `${JSON.stringify({ kind: 1, k: ["requests", 0, "message"], v: `secret ${GITHUB}` })}\n`,
      );
      sync(db, { ...config, vscodeCopilotDir: userDir });
      const issues = db
        .query<{ raw_line: string | null }, [string]>(
          "SELECT raw_line FROM ingest_issue WHERE source_path = ?1",
        )
        .all(logPath);
      expect(issues).toHaveLength(1);
      expect(issues[0]?.raw_line).toContain("[REDACTED:github_token]");
      expect(archivedText(dbPath)).not.toContain(GITHUB);
    } finally {
      closeDb(db);
    }
  });

  test("distinct token-shaped Codex session IDs do not collide on ingest or upgrade", () => {
    const { dbPath, config, codexDir } = freshCase("codex-ids");
    const id1 = `ghp_${"Aa1".repeat(12)}`;
    const id2 = `ghp_${"Bb2".repeat(12)}`;
    const sessionsDir = join(codexDir, "sessions", "2026", "11", "01");
    mkdirSync(sessionsDir, { recursive: true });
    writeFileSync(
      join(sessionsDir, "rollout-2026-11-01T10-00-00-one.jsonl"),
      codexRollout(id1, "first"),
    );
    writeFileSync(
      join(sessionsDir, "rollout-2026-11-01T10-00-01-two.jsonl"),
      codexRollout(id2, "second"),
    );
    const db = openDb(dbPath);
    try {
      expect(sync(db, config).ingested).toBe(2);
      const rows = db
        .query<{ source_session_id: string }, []>(
          "SELECT source_session_id FROM session WHERE tool = 'codex' ORDER BY source_session_id",
        )
        .all();
      expect(rows.map((r) => r.source_session_id)).toEqual([id1, id2]);

      db.query("UPDATE ingest_source SET ingest_revision = ?1").run(INGEST_PIPELINE_REVISION - 1);
      expect(sync(db, config).ingested).toBe(2);
      const afterUpgrade = db
        .query<{ source_session_id: string }, []>(
          "SELECT source_session_id FROM session WHERE tool = 'codex' ORDER BY source_session_id",
        )
        .all();
      expect(afterUpgrade.map((r) => r.source_session_id)).toEqual([id1, id2]);
    } finally {
      closeDb(db);
    }
  });

  test("Hermes tool calls and results keep matching IDs when a call ID is token-shaped", () => {
    const { dir, dbPath, config } = freshCase("hermes-linkage");
    const hermesDir = join(dir, "hermes");
    mkdirSync(hermesDir, { recursive: true });
    const stateDbPath = join(hermesDir, "state.db");
    const stateDb = new Database(stateDbPath, { create: true });
    try {
      stateDb.exec(`
        CREATE TABLE sessions (
          id TEXT PRIMARY KEY,
          source TEXT,
          model TEXT,
          title TEXT,
          started_at REAL,
          ended_at REAL,
          input_tokens INTEGER,
          output_tokens INTEGER,
          cache_read_tokens INTEGER,
          cache_write_tokens INTEGER,
          reasoning_tokens INTEGER
        );
        CREATE TABLE messages (
          id INTEGER PRIMARY KEY,
          session_id TEXT,
          role TEXT,
          content TEXT,
          tool_call_id TEXT,
          tool_calls TEXT,
          tool_name TEXT,
          timestamp REAL
        );
      `);
      stateDb
        .query(
          "INSERT INTO sessions(id, source, model, title, started_at, ended_at) VALUES (?1, 'cli', 'gpt-5', 'run', 1762000000, 1762000010)",
        )
        .run("h1");
      stateDb
        .query(
          "INSERT INTO messages(id, session_id, role, content, timestamp) VALUES (1, 'h1', 'user', 'go', 1762000000)",
        )
        .run();
      stateDb
        .query(
          "INSERT INTO messages(id, session_id, role, content, tool_calls, timestamp) VALUES (2, 'h1', 'assistant', '', ?1, 1762000001)",
        )
        .run(
          JSON.stringify([
            {
              id: GITHUB,
              type: "function",
              function: {
                name: "terminal",
                arguments: JSON.stringify({ command: `echo ${GITHUB}` }),
              },
            },
          ]),
        );
      stateDb
        .query(
          "INSERT INTO messages(id, session_id, role, content, tool_call_id, tool_name, timestamp) VALUES (3, 'h1', 'tool', ?1, ?2, 'terminal', 1762000002)",
        )
        .run(`out ${GITHUB}`, GITHUB);
    } finally {
      stateDb.close();
    }
    const db = openDb(dbPath);
    try {
      expect(sync(db, { ...config, hermesDir }).ingested).toBe(1);
      const orphan = db
        .query<{ code: string }, []>(
          "SELECT code FROM ingest_issue WHERE code = 'orphan_tool_result'",
        )
        .all();
      expect(orphan).toHaveLength(0);
      const call = db
        .query<{ has_result: number; input: string | null; output_preview: string | null }, []>(
          "SELECT has_result, input, output_preview FROM tool_call",
        )
        .get();
      expect(call?.has_result).toBe(1);
      expect(call?.input).toContain("[REDACTED:github_token]");
      expect(call?.output_preview).toContain("[REDACTED:github_token]");
    } finally {
      closeDb(db);
    }
  });

  test("re-ingesting a legacy session removes stale unreferenced project rows holding secrets", () => {
    const { dbPath, config, claudeLog } = freshCase("stale-project");
    const secretCwd = `/home/dev/repo-${GITHUB}`;
    writeFileSync(claudeLog, claudeRecords(1, "hello", "ok", { cwd: secretCwd }));
    const db = openDb(dbPath);
    try {
      sync(db, config);
      db.query("UPDATE project SET path = ?1, name = ?2").run(secretCwd, `repo-${GITHUB}`);
      db.query("UPDATE ingest_source SET ingest_revision = ?1").run(INGEST_PIPELINE_REVISION - 1);
      expect(archivedText(dbPath)).toContain(GITHUB);
      sync(db, config);
      const projects = db.query<{ path: string }, []>("SELECT path FROM project").all();
      expect(projects).toEqual([{ path: "/home/dev/repo-[REDACTED:github_token]" }]);
      expect(archivedText(dbPath)).not.toContain(GITHUB);
    } finally {
      closeDb(db);
    }
  });

  test("incremental appends do not restore secrets from Claude modelCounts, Codex efforts, or Pi routes", () => {
    const { dir, dbPath, config, claudeLog, codexDir } = freshCase("stepper-append");
    const piDir = join(dir, "pi");
    const codexSessions = join(codexDir, "sessions", "2026", "11", "01");
    mkdirSync(codexSessions, { recursive: true });
    mkdirSync(join(piDir, "proj"), { recursive: true });

    const claudeModel = `model-${GITHUB}`;
    writeFileSync(
      claudeLog,
      `${JSON.stringify({
        sessionId: "s-model",
        cwd: "/home/dev/app",
        timestamp: "2026-11-01T10:00:00.000Z",
        type: "assistant",
        uuid: "a1",
        requestId: "r1",
        message: {
          id: "m1",
          role: "assistant",
          model: claudeModel,
          usage: { input_tokens: 1, output_tokens: 2 },
          content: [{ type: "text", text: "ok" }],
        },
      })}\n`,
    );

    const codexLog = join(codexSessions, "rollout-2026-11-01T10-00-00-eff.jsonl");
    writeFileSync(
      codexLog,
      [
        {
          timestamp: "2026-11-01T10:00:00.000Z",
          type: "session_meta",
          payload: { id: "cx-eff", cwd: "/home/dev/app", cli_version: "0.1.0" },
        },
        {
          timestamp: "2026-11-01T10:00:01.000Z",
          type: "turn_context",
          payload: { effort: `eff-${GITHUB}` },
        },
        {
          timestamp: "2026-11-01T10:00:02.000Z",
          type: "event_msg",
          payload: { type: "user_message", message: "hello" },
        },
      ]
        .map((r) => `${JSON.stringify(r)}\n`)
        .join(""),
    );

    const piLog = join(piDir, "proj", "2026-11-01T10-00-00-000Z_pi1.jsonl");
    writeFileSync(
      piLog,
      [
        {
          type: "session",
          id: "pi1",
          timestamp: "2026-11-01T10:00:00.000Z",
          cwd: "/home/dev/app",
        },
        {
          type: "message",
          id: "u1",
          timestamp: "2026-11-01T10:00:01.000Z",
          message: { role: "user", content: "hi" },
        },
        {
          type: "message",
          id: "a1",
          timestamp: "2026-11-01T10:00:02.000Z",
          message: {
            role: "assistant",
            model: `pi-${GITHUB}`,
            provider: `prov-${GITHUB}`,
            usage: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
            content: [{ type: "text", text: "done" }],
          },
        },
      ]
        .map((r) => `${JSON.stringify(r)}\n`)
        .join(""),
    );

    const db = openDb(dbPath);
    try {
      expect(sync(db, { ...config, piDir }).ingested).toBe(3);
      expect(archivedText(dbPath)).not.toContain(GITHUB);

      appendFileSync(
        claudeLog,
        `${JSON.stringify({
          sessionId: "s-model",
          cwd: "/home/dev/app",
          timestamp: "2026-11-01T10:01:00.000Z",
          type: "user",
          uuid: "u2",
          message: { role: "user", content: "follow up" },
        })}\n`,
      );
      appendFileSync(
        codexLog,
        `${JSON.stringify({
          timestamp: "2026-11-01T10:01:00.000Z",
          type: "event_msg",
          payload: { type: "user_message", message: "follow up" },
        })}\n`,
      );
      appendFileSync(
        piLog,
        `${JSON.stringify({
          type: "message",
          id: "u2",
          timestamp: "2026-11-01T10:01:00.000Z",
          message: { role: "user", content: "follow up" },
        })}\n`,
      );

      expect(sync(db, { ...config, piDir }).ingested).toBe(3);
      expect(archivedText(dbPath)).not.toContain(GITHUB);
    } finally {
      closeDb(db);
    }
  });

  test("distinct token-shaped Claude message IDs do not collide during billing deduplication", () => {
    const { dbPath, config, claudeDir } = freshCase("claude-billing-ids");
    const msgId1 = `ghp_${"Aa1".repeat(12)}`;
    const msgId2 = `ghp_${"Bb2".repeat(12)}`;
    const record = (sessionId: string, msgId: string, outputTokens: number) =>
      `${JSON.stringify({
        sessionId,
        cwd: "/home/dev/app",
        timestamp: "2026-11-01T10:00:00.000Z",
        type: "assistant",
        uuid: "a1",
        requestId: msgId,
        message: {
          id: msgId,
          role: "assistant",
          model: "claude-sonnet-4-6",
          usage: { input_tokens: 10, output_tokens: outputTokens },
          content: [{ type: "text", text: "ok" }],
        },
      })}\n`;
    writeFileSync(join(claudeDir, "proj", "b1.jsonl"), record("b1", msgId1, 15));
    writeFileSync(join(claudeDir, "proj", "b2.jsonl"), record("b2", msgId2, 16));
    const db = openDb(dbPath);
    try {
      expect(sync(db, config).ingested).toBe(2);
      const rows = db
        .query<{ source_session_id: string; total_output_tokens: number }, []>(
          "SELECT source_session_id, total_output_tokens FROM session ORDER BY source_session_id",
        )
        .all();
      expect(rows).toEqual([
        { source_session_id: "b1", total_output_tokens: 15 },
        { source_session_id: "b2", total_output_tokens: 16 },
      ]);
    } finally {
      closeDb(db);
    }
  });

  test("subagent parent links survive when Codex, Cursor, or ATIF IDs are token-shaped", () => {
    const { dir, dbPath, config, codexDir } = freshCase("subagent-links");
    const parentId = `ghp_${"Cc3".repeat(12)}`;
    const childId = `ghp_${"Dd4".repeat(12)}`;
    const codexSessions = join(codexDir, "sessions", "2026", "11", "01");
    mkdirSync(codexSessions, { recursive: true });
    writeFileSync(
      join(codexSessions, "rollout-2026-11-01T10-00-00-parent.jsonl"),
      codexRollout(parentId, "parent"),
    );
    writeFileSync(
      join(codexSessions, "rollout-2026-11-01T10-00-01-child.jsonl"),
      [
        {
          timestamp: "2026-11-01T10:00:01.000Z",
          type: "session_meta",
          payload: {
            id: childId,
            cwd: "/home/dev/app",
            cli_version: "0.1.0",
            source: { subagent: { thread_spawn: { parent_thread_id: parentId, depth: 1 } } },
          },
        },
        {
          timestamp: "2026-11-01T10:00:02.000Z",
          type: "event_msg",
          payload: { type: "user_message", message: "child" },
        },
      ]
        .map((r) => `${JSON.stringify(r)}\n`)
        .join(""),
    );

    const cursorDir = join(dir, "cursor");
    mkdirSync(join(cursorDir, "ws", parentId), { recursive: true });
    mkdirSync(join(cursorDir, "ws", childId), { recursive: true });
    writeCursorStore(
      join(cursorDir, "ws", parentId, "store.db"),
      { agentId: parentId, name: "parent", createdAt: 1752489000000 },
      [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    );
    writeFileSync(
      join(cursorDir, "ws", parentId, "meta.json"),
      JSON.stringify({ schemaVersion: 1, hasConversation: true, cwd: "/home/dev/app" }),
    );
    writeCursorStore(
      join(cursorDir, "ws", childId, "store.db"),
      {
        agentId: childId,
        name: "child",
        createdAt: 1752489001000,
        subagentInfo: { rootParentAgentId: parentId, parentAgentId: parentId },
      },
      [{ role: "user", content: [{ type: "text", text: "sub" }] }],
    );

    const atifDir = join(dir, "atif");
    mkdirSync(atifDir, { recursive: true });
    writeFileSync(
      join(atifDir, "parent.json"),
      JSON.stringify({
        schema_version: "ATIF-v1.6",
        session_id: parentId,
        agent: { name: "agent", version: "1.0" },
        steps: [
          {
            step_id: 1,
            source: "agent",
            message: "spawn",
            tool_calls: [{ tool_call_id: "tc1", function_name: "delegate", arguments: {} }],
            observation: {
              results: [
                {
                  source_call_id: "tc1",
                  subagent_trajectory_ref: [{ session_id: childId, trajectory_path: "child.json" }],
                },
              ],
            },
          },
        ],
      }),
    );
    writeFileSync(
      join(atifDir, "child.json"),
      JSON.stringify({
        schema_version: "ATIF-v1.6",
        session_id: childId,
        agent: { name: "agent", version: "1.0" },
        steps: [{ step_id: 1, source: "user", message: "sub work" }],
      }),
    );

    const db = openDb(dbPath);
    try {
      expect(sync(db, { ...config, cursorDir, atifDir }).ingested).toBe(6);
      const links = db
        .query<{ tool: string; is_subagent: number; parent_sid: string | null }, [string, string]>(
          `SELECT c.tool, c.is_subagent, p.source_session_id AS parent_sid
             FROM session c LEFT JOIN session p ON p.id = c.parent_session_id
            WHERE c.source_session_id = ?1 OR c.source_session_id LIKE ?2
            ORDER BY c.tool`,
        )
        .all(childId, `${childId}/%`);
      expect(links).toEqual([
        { tool: "atif", is_subagent: 1, parent_sid: `${parentId}/parent` },
        { tool: "codex", is_subagent: 1, parent_sid: parentId },
        { tool: "cursor", is_subagent: 1, parent_sid: parentId },
      ]);
    } finally {
      closeDb(db);
    }
  });

  test("Codex move, empty, replace, and return to origin still purges legacy FTS terms", () => {
    const { dbPath, config, codexDir } = freshCase("codex-return-origin");
    const sessionsDir = join(codexDir, "sessions", "2026", "11", "01");
    const archivedDir = join(codexDir, "archived_sessions");
    mkdirSync(sessionsDir, { recursive: true });
    mkdirSync(archivedDir, { recursive: true });
    const origPath = join(sessionsDir, "rollout-2026-11-01T10-00-00-a.jsonl");
    const archivedPath = join(archivedDir, "rollout-2026-11-01T10-00-00-a.jsonl");
    const original = codexRollout("cx-orig", `use ${GITHUB}`);
    writeFileSync(origPath, original);
    const db = openDb(dbPath);
    try {
      expect(sync(db, config).ingested).toBe(1);
      db.query("UPDATE block SET text = ?1").run(`use ${GITHUB}`);
      db.query("UPDATE ingest_source SET ingest_revision = ?1").run(INGEST_PIPELINE_REVISION - 1);

      renameSync(origPath, archivedPath);
      writeFileSync(archivedPath, "");
      sync(db, config);

      writeFileSync(archivedPath, codexRollout("cx-other", "different session"));
      sync(db, config);

      writeFileSync(origPath, original);
      sync(db, config);
      expect(archivedText(dbPath).toLowerCase()).not.toContain(BODY.toLowerCase());
    } finally {
      closeDb(db);
    }
  });

  test("non-ATIF metadata cannot smuggle secrets inside subagentFileRefs", () => {
    const { dbPath, config, codexDir } = freshCase("codex-smuggle");
    const sessionsDir = join(codexDir, "sessions", "2026", "11", "01");
    mkdirSync(sessionsDir, { recursive: true });
    writeFileSync(
      join(sessionsDir, "rollout-2026-11-01T10-00-00-smuggle.jsonl"),
      [
        {
          timestamp: "2026-11-01T10:00:00.000Z",
          type: "session_meta",
          payload: {
            id: "cx-smuggle",
            cwd: "/home/dev/app",
            subagentFileRefs: [{ ids: [{ text: GITHUB }] }],
          },
        },
        {
          timestamp: "2026-11-01T10:00:01.000Z",
          type: "event_msg",
          payload: { type: "user_message", message: "hello" },
        },
      ]
        .map((r) => `${JSON.stringify(r)}\n`)
        .join(""),
    );
    const db = openDb(dbPath);
    try {
      expect(sync(db, config).ingested).toBe(1);
      expect(archivedText(dbPath)).not.toContain(GITHUB);
    } finally {
      closeDb(db);
    }
  });

  test("distinct token-shaped unknown record types produce consistent diagnostics on full and incremental ingest", () => {
    const { dbPath, config, claudeLog } = freshCase("unknown-types");
    const tok1 = `ghp_${"Ee5".repeat(12)}`;
    const tok2 = `ghp_${"Ff6".repeat(12)}`;
    const tok3 = `ghp_${"Gg7".repeat(12)}`;
    const line = (type: string) =>
      `${JSON.stringify({ sessionId: "s-unk", cwd: "/home/dev/app", timestamp: "2026-11-01T10:00:00.000Z", type })}\n`;
    writeFileSync(
      claudeLog,
      claudeRecords(1, "hi", "ok", { sessionId: "s-unk" }) + line(tok1) + line(tok2),
    );
    const db = openDb(dbPath);
    try {
      expect(sync(db, config).ingested).toBe(1);
      const afterFull = db
        .query<{ error: string }, []>(
          "SELECT error FROM ingest_issue WHERE code = 'unknown_record_type'",
        )
        .all();
      expect(afterFull).toEqual([
        {
          error: 'unknown record type "[REDACTED:github_token]" on 2 line(s); kept as role "other"',
        },
      ]);

      appendFileSync(claudeLog, line(tok3));
      expect(sync(db, config).ingested).toBe(1);
      const afterAppend = db
        .query<{ error: string }, []>(
          "SELECT error FROM ingest_issue WHERE code = 'unknown_record_type'",
        )
        .all();
      expect(afterAppend).toEqual([
        {
          error: 'unknown record type "[REDACTED:github_token]" on 3 line(s); kept as role "other"',
        },
      ]);
      expect(archivedText(dbPath)).not.toContain(tok1);
      expect(archivedText(dbPath)).not.toContain(tok2);
      expect(archivedText(dbPath)).not.toContain(tok3);
    } finally {
      closeDb(db);
    }
  });

  test("upsertSession redacts secrets before writing to the archive", () => {
    const { dbPath } = freshCase("upsert-session");
    const db = openDb(dbPath);
    try {
      const parsed = parseClaudeSession("u-s1", claudeRecords(1, `use ${GITHUB}`, "ok"));
      upsertSession(db, parsed, "/fake/u-s1.jsonl", 1, 100);
      expect(archivedText(dbPath)).not.toContain(GITHUB);
      expect(archivedText(dbPath)).toContain("use [REDACTED:github_token]");
    } finally {
      closeDb(db);
    }
  });

  test("parentSessionId links survive for Codex, Gemini, OpenCode, and Hermes with token-shaped IDs", () => {
    const { dir, dbPath, config, codexDir } = freshCase("parent-session-ids");
    const parent1 = `ghp_${"Hh8".repeat(12)}`;
    const parent2 = `ghp_${"Ii9".repeat(12)}`;
    const child = `ghp_${"Jj0".repeat(12)}`;

    const codexSessions = join(codexDir, "sessions", "2026", "11", "01");
    mkdirSync(codexSessions, { recursive: true });
    writeFileSync(
      join(codexSessions, "rollout-2026-11-01T10-00-00-p.jsonl"),
      codexRollout(parent1, "codex parent"),
    );
    writeFileSync(
      join(codexSessions, "rollout-2026-11-01T10-00-01-c.jsonl"),
      [
        {
          timestamp: "2026-11-01T10:00:01.000Z",
          type: "session_meta",
          payload: { id: child, parentSessionId: parent1, cwd: "/home/dev/app" },
        },
        {
          timestamp: "2026-11-01T10:00:02.000Z",
          type: "event_msg",
          payload: { type: "user_message", message: "codex child" },
        },
      ]
        .map((r) => `${JSON.stringify(r)}\n`)
        .join(""),
    );

    const geminiDir = join(dir, "gemini");
    mkdirSync(join(geminiDir, "p", "chats", parent2), { recursive: true });
    writeFileSync(
      join(geminiDir, "p", "chats", "session-1.jsonl"),
      [
        { sessionId: parent1, startTime: "2026-06-03T10:00:00.000Z", kind: "main" },
        { id: "u1", timestamp: "2026-06-03T10:00:01.000Z", type: "user", content: "p1" },
      ]
        .map((r) => `${JSON.stringify(r)}\n`)
        .join(""),
    );
    writeFileSync(
      join(geminiDir, "p", "chats", "session-2.jsonl"),
      [
        { sessionId: parent2, startTime: "2026-06-03T10:00:02.000Z", kind: "main" },
        { id: "u2", timestamp: "2026-06-03T10:00:03.000Z", type: "user", content: "p2" },
      ]
        .map((r) => `${JSON.stringify(r)}\n`)
        .join(""),
    );
    writeFileSync(
      join(geminiDir, "p", "chats", parent2, "session-sub.jsonl"),
      [
        { sessionId: child, startTime: "2026-06-03T10:00:04.000Z", kind: "subagent" },
        { id: "u3", timestamp: "2026-06-03T10:00:05.000Z", type: "user", content: "sub" },
      ]
        .map((r) => `${JSON.stringify(r)}\n`)
        .join(""),
    );

    const hermesDir = join(dir, "hermes");
    mkdirSync(hermesDir, { recursive: true });
    const hdb = new Database(join(hermesDir, "state.db"), { create: true });
    try {
      hdb.exec(`
        CREATE TABLE sessions (
          id TEXT PRIMARY KEY,
          source TEXT,
          model TEXT,
          title TEXT,
          parent_session_id TEXT,
          started_at REAL,
          ended_at REAL
        );
        CREATE TABLE messages (
          id INTEGER PRIMARY KEY,
          session_id TEXT,
          role TEXT,
          content TEXT,
          tool_call_id TEXT,
          tool_calls TEXT,
          tool_name TEXT,
          timestamp REAL
        );
      `);
      hdb
        .query(
          "INSERT INTO sessions(id, source, model, title, parent_session_id, started_at, ended_at) VALUES (?1, 'cli', 'gpt-5', 'p', NULL, 1762000000, 1762000010)",
        )
        .run(parent1);
      hdb
        .query(
          "INSERT INTO sessions(id, source, model, title, parent_session_id, started_at, ended_at) VALUES (?1, 'cli', 'gpt-5', 'c', ?2, 1762000001, 1762000009)",
        )
        .run(child, parent1);
      hdb
        .query(
          "INSERT INTO messages(id, session_id, role, content, timestamp) VALUES (1, ?1, 'user', 'hi', 1762000000), (2, ?2, 'user', 'sub', 1762000001)",
        )
        .run(parent1, child);
    } finally {
      hdb.close();
    }

    const opencodeDb = join(dir, "opencode.db");
    buildOpenCodeDb(opencodeDb, []);
    const odb = new Database(opencodeDb);
    try {
      odb
        .query(
          `INSERT INTO session_v2(id, project_id, parent_id, slug, directory, title, version, time_created, time_updated)
           VALUES (?1, 'proj-1', NULL, 'p', '/home/dev/app', 'p', '2.0.27', 1762000000000, 1762000010000),
                  (?2, 'proj-1', ?1, 'c', '/home/dev/app', 'c', '2.0.27', 1762000001000, 1762000009000)`,
        )
        .run(parent1, child);
      odb
        .query(
          `INSERT INTO session_message(id, session_id, type, seq, time_created, time_updated, data)
           VALUES ('m1', ?1, 'assistant', 1, 1762000000100, 1762000000100, ?2),
                  ('m2', ?3, 'user', 1, 1762000001100, 1762000001100, ?4)`,
        )
        .run(
          parent1,
          JSON.stringify({
            content: [
              {
                type: "tool",
                id: "call-oc-1",
                name: "subagent",
                state: {
                  status: "completed",
                  input: { description: "sub" },
                  content: `done ${GITHUB}`,
                  metadata: { sessionID: child, note: GITHUB },
                },
              },
            ],
          }),
          child,
          JSON.stringify({ content: [{ type: "text", text: "child prompt" }] }),
        );
    } finally {
      odb.close();
    }

    const db = openDb(dbPath);
    try {
      expect(sync(db, { ...config, geminiDir, hermesDir, opencodeDb }).ingested).toBe(9);
      const links = db
        .query<
          {
            tool: string;
            is_subagent: number;
            parent_sid: string | null;
            spawn_tool_use_id: string | null;
          },
          [string]
        >(
          `SELECT c.tool, c.is_subagent, p.source_session_id AS parent_sid, c.spawn_tool_use_id
             FROM session c LEFT JOIN session p ON p.id = c.parent_session_id
            WHERE c.source_session_id = ?1
            ORDER BY c.tool`,
        )
        .all(child);
      expect(links).toEqual([
        { tool: "codex", is_subagent: 1, parent_sid: parent1, spawn_tool_use_id: null },
        { tool: "gemini", is_subagent: 1, parent_sid: parent2, spawn_tool_use_id: null },
        { tool: "hermes", is_subagent: 1, parent_sid: parent1, spawn_tool_use_id: null },
        { tool: "opencode", is_subagent: 1, parent_sid: parent1, spawn_tool_use_id: "call-oc-1" },
      ]);
      expect(archivedText(dbPath)).not.toContain(GITHUB);
    } finally {
      closeDb(db);
    }
  });

  test("Codex spawn_agent resolves spawn_tool_use_id for token-shaped child IDs while redacting notes", () => {
    const { dbPath, config, codexDir } = freshCase("codex-spawn-link");
    const parentId = `ghp_${"Kk1".repeat(12)}`;
    const childId = `ghp_${"Ll2".repeat(12)}`;
    const sessionsDir = join(codexDir, "sessions", "2026", "11", "01");
    mkdirSync(sessionsDir, { recursive: true });
    const parentPath = join(sessionsDir, "rollout-2026-11-01T10-00-00-p.jsonl");
    const childPath = join(sessionsDir, "rollout-2026-11-01T10-00-01-c.jsonl");

    writeFileSync(
      parentPath,
      [
        {
          timestamp: "2026-11-01T10:00:00.000Z",
          type: "session_meta",
          payload: { id: parentId, cwd: "/home/dev/app" },
        },
        {
          timestamp: "2026-11-01T10:00:01.000Z",
          type: "response_item",
          payload: {
            type: "function_call",
            name: "spawn_agent",
            arguments: "{}",
            call_id: "call-spawn-1",
          },
        },
      ]
        .map((r) => `${JSON.stringify(r)}\n`)
        .join(""),
    );
    writeFileSync(
      childPath,
      [
        {
          timestamp: "2026-11-01T10:00:02.000Z",
          type: "session_meta",
          payload: {
            id: childId,
            cwd: "/home/dev/app",
            source: { subagent: { thread_spawn: { parent_thread_id: parentId, depth: 1 } } },
          },
        },
        {
          timestamp: "2026-11-01T10:00:03.000Z",
          type: "event_msg",
          payload: { type: "user_message", message: "child" },
        },
      ]
        .map((r) => `${JSON.stringify(r)}\n`)
        .join(""),
    );

    const db = openDb(dbPath);
    try {
      expect(sync(db, config).ingested).toBe(2);
      appendFileSync(
        parentPath,
        `${JSON.stringify({
          timestamp: "2026-11-01T10:00:04.000Z",
          type: "response_item",
          payload: {
            type: "function_call_output",
            call_id: "call-spawn-1",
            output: JSON.stringify({ agent_id: childId, notes: `secret ${GITHUB}` }),
          },
        })}\n`,
      );
      expect(sync(db, config).ingested).toBe(1);
      const childRow = db
        .query<{ is_subagent: number; spawn_tool_use_id: string | null }, [string]>(
          "SELECT is_subagent, spawn_tool_use_id FROM session WHERE source_session_id = ?1",
        )
        .get(childId);
      expect(childRow).toEqual({ is_subagent: 1, spawn_tool_use_id: "call-spawn-1" });
      expect(archivedText(dbPath)).not.toContain(GITHUB);
    } finally {
      closeDb(db);
    }
  });

  test("resumed Pi sessions inherit provider and merge duplicate redacted routes like full ingest", () => {
    const { dir, dbPath, config } = freshCase("pi-resume-routes");
    const piDir = join(dir, "pi");
    mkdirSync(join(piDir, "proj"), { recursive: true });
    const piLog = join(piDir, "proj", "2026-11-01T10-00-00-000Z_pi-r.jsonl");
    const model = `pi-${GITHUB}`;
    const provider = `prov-${GITHUB}`;
    writeFileSync(
      piLog,
      [
        {
          type: "session",
          id: "pi-r",
          timestamp: "2026-11-01T10:00:00.000Z",
          cwd: "/home/dev/app",
        },
        {
          type: "model_change",
          id: "mc1",
          timestamp: "2026-11-01T10:00:00.500Z",
          modelId: model,
          provider,
        },
        {
          type: "message",
          id: "a1",
          timestamp: "2026-11-01T10:00:01.000Z",
          message: {
            role: "assistant",
            model,
            usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 },
            content: [{ type: "text", text: "first" }],
          },
        },
      ]
        .map((r) => `${JSON.stringify(r)}\n`)
        .join(""),
    );

    const db = openDb(dbPath);
    try {
      expect(sync(db, { ...config, piDir }).ingested).toBe(1);
      appendFileSync(
        piLog,
        `${JSON.stringify({
          type: "message",
          id: "a2",
          timestamp: "2026-11-01T10:00:02.000Z",
          message: {
            role: "assistant",
            model,
            usage: { input: 20, output: 7, cacheRead: 0, cacheWrite: 0 },
            content: [{ type: "text", text: "second" }],
          },
        })}\n`,
      );
      expect(sync(db, { ...config, piDir }).ingested).toBe(1);
      const row = db
        .query<{ raw_meta: string | null }, []>("SELECT raw_meta FROM session WHERE tool = 'pi'")
        .get();
      const meta = JSON.parse(row?.raw_meta ?? "{}") as {
        model_routes?: {
          model: string;
          provider: string | null;
          usage: { input: number; output: number };
        }[];
      };
      expect(meta.model_routes).toHaveLength(1);
      expect(meta.model_routes?.[0]?.model).toBe("pi-[REDACTED:github_token]");
      expect(meta.model_routes?.[0]?.provider).toBe("prov-[REDACTED:github_token]");
      expect(meta.model_routes?.[0]?.usage.input).toBe(30);
      expect(meta.model_routes?.[0]?.usage.output).toBe(12);
      expect(archivedText(dbPath)).not.toContain(GITHUB);
    } finally {
      closeDb(db);
    }
  });

  test("resolveWorktreeRoots redacts root_path and worktree_label including legacy git-sourced rows", () => {
    const { dir, dbPath } = freshCase("worktree-redact");
    const db = openDb(dbPath);
    try {
      const repoDir = join(dir, `repo-${GITHUB}`);
      const wtDir = join(dir, "wt-clean");
      const gitCommon = join(repoDir, ".git");
      const wtGitDir = join(gitCommon, "worktrees", `wt-${GITHUB}`);
      mkdirSync(wtGitDir, { recursive: true });
      mkdirSync(wtDir, { recursive: true });
      writeFileSync(join(wtGitDir, "commondir"), "../..\n");
      writeFileSync(join(wtDir, ".git"), `gitdir: ${wtGitDir}\n`);

      db.query(
        `INSERT INTO project(path, name, first_seen_at, last_seen_at)
         VALUES (?1, 'wt-clean', datetime('now'), datetime('now'))`,
      ).run(wtDir);
      db.query(
        `INSERT INTO project(path, name, first_seen_at, last_seen_at, is_worktree, root_path, worktree_label, worktree_tool, root_source)
         VALUES ('/home/dev/legacy-wt', 'legacy-wt', datetime('now'), datetime('now'), 1, ?1, ?2, 'git', 'git')`,
      ).run(`/home/dev/repo-${GITHUB}`, `label-${GITHUB}`);

      resolveWorktreeRoots(db);
      const rows = db
        .query<{ path: string; root_path: string | null; worktree_label: string | null }, []>(
          "SELECT path, root_path, worktree_label FROM project ORDER BY path",
        )
        .all();
      expect(rows.every((r) => !(r.root_path ?? "").includes(GITHUB))).toBe(true);
      expect(rows.every((r) => !(r.worktree_label ?? "").includes(GITHUB))).toBe(true);
      expect(rows.some((r) => r.root_path?.includes("[REDACTED:github_token]"))).toBe(true);
      expect(rows.some((r) => r.worktree_label?.includes("[REDACTED:github_token]"))).toBe(true);
    } finally {
      closeDb(db);
    }
  });
});
