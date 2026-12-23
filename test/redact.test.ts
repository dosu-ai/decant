import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeDb, openDb } from "../src/db.ts";
import { INGEST_PIPELINE_REVISION, type IngestConfig, sync } from "../src/ingest.ts";
import { search } from "../src/query.ts";
import { redactJson, redactSecrets } from "../src/redact.ts";
import { parseCursorSession, readCursorSource } from "../src/sources/cursor.ts";
import { parseSourceJson } from "../src/sources/shared.ts";
import { writeCursorStore } from "./cursor-fixture.ts";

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
            if (bytes.length >= 4 && bytes.readUInt32LE(0) === 0xfd2fb528) {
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

function claudeRecords(turn: number, prompt: string, result: string): string {
  const base = { sessionId: "s1", cwd: "/home/dev/app", timestamp: "2026-11-01T10:00:00.000Z" };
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

function freshCase(name: string): { dbPath: string; config: IngestConfig; claudeLog: string } {
  const dir = join(rootDir, name);
  const claudeDir = join(dir, "claude");
  const codexDir = join(dir, "codex");
  mkdirSync(join(claudeDir, "proj"), { recursive: true });
  mkdirSync(codexDir, { recursive: true });
  return {
    dbPath: join(dir, "decant.db"),
    config: { claudeDir, codexDir },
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
    expect(parseSourceJson(nested)).toEqual({
      a: `x ${PEM_BEGIN}`,
      b: { c: `y ${PEM_END}` },
      d: 1,
    });
    expect(parseSourceJson(siblings)).toEqual({ a: `x ${PEM_BEGIN}`, b: `y ${PEM_END}`, d: 1 });
    expect(redactSecrets(nested)).toBe(nested);
    expect(redactSecrets(siblings)).toBe(siblings);
  });

  test("a complete key block inside one JSON string is redacted", () => {
    const [, key] = SAMPLES.find(([kind]) => kind === "private_key") as [string, string];
    expect(parseSourceJson(JSON.stringify({ a: `x ${key} y`, d: 1 }))).toEqual({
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
});
