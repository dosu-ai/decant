import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { zstdCompressSync, zstdDecompressSync } from "bun";
import * as fc from "fast-check";
import { contextWindowForSession } from "../src/context-window.ts";
import { closeDb, openDb, runDiskBackedVacuum } from "../src/db.ts";
import { exportTrajectory, toMarkdown } from "../src/export.ts";
import { exportAtif } from "../src/export-atif.ts";
import { sync, upsertSession } from "../src/ingest.ts";
import { canonicalJson } from "../src/json.ts";
import {
  compactBlockToolResultStorage,
  compactMessageStorage,
  compactPendingStorage,
  compactSessionRawChunks,
  decodeBlockToolResult,
  decodeMessageRaw,
  decodeStoredMessageRaw,
  encodeBlockToolResult,
  encodeMessageRaw,
  type FactorableBlock,
  isChunkedMessageRaw,
  isFactoredMessageRaw,
  readStoredMessageRaw,
  storageCompactionPending,
} from "../src/message-storage.ts";
import { deriveModelUsage } from "../src/model-usage.ts";
import { getSession, listSessions } from "../src/query.ts";
import { serve } from "../src/server.ts";
import { setSessionUserState } from "../src/session-user-state.ts";
import { parseClaudeSession } from "../src/sources/claude.ts";
import { parseCodexSession } from "../src/sources/codex.ts";
import {
  readSyncStateInteger,
  SYNC_STATE_STORAGE_COMPACT_BLOCK_CURSOR,
  SYNC_STATE_STORAGE_COMPACT_MESSAGE_CURSOR,
  SYNC_STATE_STORAGE_COMPACT_VERSION,
} from "../src/sync-state.ts";
import { tokenEconomicsForSession } from "../src/token-economics.ts";
import { decodeGoldenRows } from "./golden-rows.ts";
import { columnsHolding } from "./helpers/archive-scan.ts";
import { isolatedConfig, runDifferentialScenario, SOURCE_ROOTS } from "./helpers/ingest-oracle.ts";

const workDir = mkdtempSync(join(tmpdir(), "decant-message-storage-"));
afterAll(() => rmSync(workDir, { recursive: true, force: true }));

describe("message source storage", () => {
  test("round-trips the complete record and preserves every SQL metadata path", () => {
    const metadata = {
      isSidechain: true,
      subtype: "compact_boundary",
      type: "compaction",
      isCompactSummary: true,
      compactMetadata: { trigger: "auto", preTokens: 12345 },
      data: { preCompactionTokens: 23456 },
      payload: { role: "developer" },
      message: {
        id: "response-1",
        usage: { speed: "fast", cache_creation: { ephemeral_1h_input_tokens: 42 } },
      },
      reasoning_tokens: 71,
      callID: "call-1",
      id: "part-1",
      name: "subagent",
      tool: "task",
      state: { metadata: { sessionID: "child-2", sessionId: "child-1" } },
      sessionId: "root",
      agentId: "agent",
      cost: 0.123,
      model: { providerID: "provider-1" },
      providerID: "provider-2",
    };
    const raw = canonicalJson({
      ...metadata,
      future_unknown_field: { complete: "héllo → 🙂\u0000\n".repeat(1000), keep: [1, null, false] },
    });
    const encoded = encodeMessageRaw(raw);
    expect(encoded.raw).toBeInstanceOf(Uint8Array);
    if (typeof encoded.raw === "string") throw new Error("expected compressed source record");
    expect(encoded.rawBytes).toBe(Buffer.byteLength(raw));
    expect(JSON.parse(encoded.rawMeta ?? "null")).toEqual(metadata);
    expect(decodeMessageRaw(encoded.raw)).toBe(raw);
    expect(encoded.raw.byteLength + Buffer.byteLength(encoded.rawMeta ?? "")).toBeLessThan(
      Buffer.byteLength(raw) / 4,
    );
  });

  test("leaves small, non-JSON, and non-beneficial records as text", () => {
    for (const raw of ["{}", "not JSON".repeat(1000), canonicalJson({ id: "x".repeat(5000) })]) {
      expect(encodeMessageRaw(raw)).toEqual({ raw, rawMeta: null, rawBytes: null });
      expect(decodeMessageRaw(raw)).toBe(raw);
    }
    expect(() => decodeMessageRaw(new Uint8Array([0, 1, 2, 3]))).toThrow();
    expect(() => decodeMessageRaw(new Uint8Array(0))).toThrow();
  });

  test("resumes after a failed batch, preserves source text and search, and reclaims space", () => {
    const db = openDb(join(workDir, "resume.db"));
    const raw = canonicalJson({
      future_field: "lossless 🙂 source\n".repeat(500),
      payload: { role: "user" },
    });
    try {
      db.exec("INSERT INTO session(id, tool, source_session_id) VALUES (1, 'codex', 'retained')");
      const insert = db.prepare(
        "INSERT INTO message(id, session_id, seq, role, raw) VALUES (?1, 1, ?1, 'user', ?2)",
      );
      for (let id = 1; id <= 260; id += 1) insert.run(id, raw);
      insert.finalize();
      db.exec(`INSERT INTO block(id, message_id, session_id, ordinal, type, text)
        VALUES (1, 1, 1, 0, 'text', 'searchcanary retained content');
        CREATE TRIGGER fail_compaction BEFORE UPDATE OF raw ON message WHEN old.id = 129
        BEGIN SELECT RAISE(ABORT, 'synthetic interruption'); END;`);
      expect(setSessionUserState(db, 1, "archived")).toBe(true);
      const before = db.query("PRAGMA page_count").get() as { page_count: number };

      expect(() => compactMessageStorage(db)).toThrow("synthetic interruption");
      expect(
        db.query("SELECT COUNT(*) AS n FROM message WHERE typeof(raw) = 'blob'").get(),
      ).toEqual({ n: 128 });
      db.exec("DROP TRIGGER fail_compaction");
      const resumed = compactMessageStorage(db);
      expect(resumed.compressed).toBe(132);
      expect(resumed.saved_bytes).toBeGreaterThan(0);
      expect(compactMessageStorage(db)).toEqual({ scanned: 0, compressed: 0, saved_bytes: 0 });

      const rows = db.query("SELECT raw, raw_bytes FROM message ORDER BY id").all() as {
        raw: Uint8Array;
        raw_bytes: number;
      }[];
      expect(rows).toHaveLength(260);
      for (const row of rows) {
        expect(decodeMessageRaw(row.raw)).toBe(raw);
        expect(row.raw_bytes).toBe(Buffer.byteLength(raw));
      }
      expect(
        db.query("SELECT COUNT(*) AS n FROM block_fts WHERE block_fts MATCH 'searchcanary'").get(),
      ).toEqual({ n: 1 });
      expect(db.query("SELECT state FROM session_user_state").get()).toEqual({ state: "archived" });
      db.exec("VACUUM");
      const after = db.query("PRAGMA page_count").get() as { page_count: number };
      expect(after.page_count).toBeLessThan(before.page_count / 2);
      expect(db.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
      expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      closeDb(db);
    }
  });

  test("compressed metadata preserves transcript, title, context, exports, and uncached accounting", () => {
    const db = openDb(join(workDir, "metadata-reads.db"));
    try {
      for (const [source, parse] of [
        ["claude", parseClaudeSession],
        ["codex", parseCodexSession],
      ] as const) {
        const parsed = parse(
          `storage-${source}`,
          readFileSync(join(import.meta.dir, "..", "fixtures", source, "sample.jsonl"), "utf8"),
          new Map(),
        );
        if (parsed.session == null) throw new Error("expected synthetic fixture session");
        for (const message of parsed.session.messages) {
          if (
            message.raw != null &&
            typeof message.raw === "object" &&
            !Array.isArray(message.raw)
          ) {
            message.raw.future_retained = "unknown source data 🙂".repeat(500);
          }
        }
        upsertSession(db, parsed, `/synthetic/${source}.jsonl`, 1, 2);
      }
      for (const row of db.query("SELECT id, raw FROM message").all() as {
        id: number;
        raw: string | Uint8Array;
      }[]) {
        db.query(
          "UPDATE message SET raw = ?1, raw_meta = NULL, raw_bytes = NULL WHERE id = ?2",
        ).run(decodeMessageRaw(row.raw), row.id);
      }
      const ids = (db.query("SELECT id FROM session ORDER BY id").all() as { id: number }[]).map(
        (row) => row.id,
      );
      const readAll = () => {
        db.exec("DELETE FROM session_economics");
        return {
          sessions: listSessions(db),
          details: ids.map((id) => getSession(db, id)),
          context: ids.map((id) => contextWindowForSession(db, id)),
          trajectory: ids.map((id) => exportTrajectory(db, id)),
          usage: ids.map((id) => deriveModelUsage(db, id)),
          economics: ids.map((id) => tokenEconomicsForSession(db, id)),
        };
      };
      const plain = readAll();
      const result = compactMessageStorage(db);
      expect(result.compressed).toBeGreaterThan(4);
      expect(readAll()).toEqual(plain);
    } finally {
      closeDb(db);
    }
  });
});

describe("block tool_result storage", () => {
  test("round-trips large UTF-8 tool results and leaves null, small, or incompressible text uncompressed", () => {
    const large = "\uFEFFhéllo → 🙂\u0000 line output\n".repeat(400);
    const encoded = encodeBlockToolResult(large);
    expect(encoded.toolResult).toBeInstanceOf(Uint8Array);
    if (!(encoded.toolResult instanceof Uint8Array)) {
      throw new Error("expected compressed tool_result");
    }
    expect(encoded.toolResultBytes).toBe(Buffer.byteLength(large));
    expect(decodeBlockToolResult(encoded.toolResult)).toBe(large);
    expect(encoded.toolResult.byteLength).toBeLessThan(Buffer.byteLength(large) / 4);

    expect(encodeBlockToolResult(null)).toEqual({ toolResult: null, toolResultBytes: null });
    expect(decodeBlockToolResult(null)).toBeNull();

    const small = "ok\n".repeat(100);
    expect(encodeBlockToolResult(small)).toEqual({ toolResult: small, toolResultBytes: null });
    expect(decodeBlockToolResult(small)).toBe(small);

    let incompressible = "";
    let state = 7;
    while (Buffer.byteLength(incompressible) < 1024) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      const bucket = state >>> 24;
      if (bucket < 128) incompressible += String.fromCodePoint(bucket);
      else if (bucket < 180) incompressible += String.fromCodePoint(0x80 + (state % 0x780));
      else if (bucket < 230) incompressible += String.fromCodePoint(0x800 + (state % 0xc000));
      else incompressible += String.fromCodePoint(0x10000 + (state % 0x100000));
    }
    expect(encodeBlockToolResult(incompressible)).toEqual({
      toolResult: incompressible,
      toolResultBytes: null,
    });
    expect(decodeBlockToolResult(incompressible)).toBe(incompressible);

    expect(() => decodeBlockToolResult(new Uint8Array([0, 1, 2, 3]))).toThrow();
    expect(() => decodeBlockToolResult(new Uint8Array(0))).toThrow();
    expect(() =>
      decodeBlockToolResult(encoded.toolResult, (encoded.toolResultBytes ?? 0) - 1),
    ).toThrow();
  });

  test("compacts existing tool_result rows resumable across interruptions while keeping FTS intact", () => {
    const db = openDb(join(workDir, "tool-result-resume.db"));
    const payload = `\uFEFF${"tool output 🙂 line\n".repeat(400)}`;
    try {
      db.exec("INSERT INTO session(id, tool, source_session_id) VALUES (1, 'claude_code', 'tr')");
      db.exec("INSERT INTO message(id, session_id, seq, role, raw) VALUES (1, 1, 0, 'user', '{}')");
      const insert = db.prepare(
        `INSERT INTO block(id, message_id, session_id, ordinal, type, text, tool_result)
         VALUES (?1, 1, 1, ?1, 'tool_result', CASE WHEN ?1 = 1 THEN 'trcanarysearchable' ELSE NULL END, ?2)`,
      );
      for (let id = 1; id <= 260; id += 1) insert.run(id, payload);
      insert.finalize();
      db.exec(`CREATE TRIGGER fail_tr_compaction BEFORE UPDATE OF tool_result ON block WHEN old.id = 129
        BEGIN SELECT RAISE(ABORT, 'synthetic block interruption'); END;`);
      const before = db.query("PRAGMA page_count").get() as { page_count: number };

      expect(() => compactBlockToolResultStorage(db)).toThrow("synthetic block interruption");
      expect(
        db.query("SELECT COUNT(*) AS n FROM block WHERE typeof(tool_result) = 'blob'").get(),
      ).toEqual({ n: 128 });

      db.exec("DROP TRIGGER fail_tr_compaction");
      const resumed = compactBlockToolResultStorage(db);
      expect(resumed.compressed).toBe(132);
      expect(resumed.saved_bytes).toBeGreaterThan(0);
      expect(compactBlockToolResultStorage(db)).toEqual({
        scanned: 0,
        compressed: 0,
        saved_bytes: 0,
      });

      const rows = db
        .query("SELECT tool_result, tool_result_bytes FROM block ORDER BY id")
        .all() as {
        tool_result: Uint8Array;
        tool_result_bytes: number;
      }[];
      expect(rows).toHaveLength(260);
      for (const row of rows) {
        expect(decodeBlockToolResult(row.tool_result, row.tool_result_bytes)).toBe(payload);
        expect(row.tool_result_bytes).toBe(Buffer.byteLength(payload));
      }
      expect(getSession(db, 1)?.messages[0]?.blocks[0]?.tool_result).toBe(payload);
      expect(
        db
          .query("SELECT COUNT(*) AS n FROM block_fts WHERE block_fts MATCH 'trcanarysearchable'")
          .get(),
      ).toEqual({ n: 1 });
      expect(() =>
        db.run("INSERT INTO block_fts(block_fts, rank) VALUES ('integrity-check', 1)"),
      ).not.toThrow();

      db.exec("VACUUM");
      const after = db.query("PRAGMA page_count").get() as { page_count: number };
      expect(after.page_count).toBeLessThan(before.page_count / 2);
      expect(db.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
      expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      closeDb(db);
    }
  });

  test("compressed tool_result preserves transcript, exports, and uncached token economics", () => {
    const db = openDb(join(workDir, "tool-result-reads.db"));
    const largeOutput = "function greet(name: string) { return 'héllo ' + name + ' 🙂'; }\n".repeat(
      120,
    );
    try {
      const parsed = parseClaudeSession(
        "tr-parity",
        readFileSync(join(import.meta.dir, "..", "fixtures", "claude", "sample.jsonl"), "utf8"),
      );
      if (parsed.session == null) throw new Error("expected synthetic fixture session");
      for (const message of parsed.session.messages) {
        for (const block of message.blocks) {
          if (block.blockType === "tool_result") {
            block.toolResult = largeOutput;
          }
        }
      }
      const sessionId = upsertSession(db, parsed, "/synthetic/tr-parity.jsonl", 1, 2);
      if (sessionId == null) throw new Error("expected session id");

      const compressedCount = db
        .query(
          "SELECT COUNT(*) AS n FROM block WHERE session_id = ?1 AND typeof(tool_result) = 'blob'",
        )
        .get(sessionId) as { n: number };
      expect(compressedCount.n).toBeGreaterThan(0);

      db.query("UPDATE tool_call SET output_bytes = NULL WHERE session_id = ?1").run(sessionId);

      const readAll = () => {
        db.exec("DELETE FROM session_economics");
        const detail = getSession(db, sessionId);
        return {
          detail,
          markdown: detail == null ? null : toMarkdown(detail),
          trajectory: exportTrajectory(db, sessionId),
          atif: exportAtif(db, sessionId),
          economics: tokenEconomicsForSession(db, sessionId),
        };
      };

      const compressedView = readAll();
      const resultBlock = compressedView.detail?.messages
        .flatMap((m) => m.blocks)
        .find((b) => b.block_type === "tool_result");
      expect(resultBlock?.tool_result).toBe(largeOutput);

      for (const row of db
        .query(
          "SELECT id, tool_result FROM block WHERE session_id = ?1 AND tool_result IS NOT NULL",
        )
        .all(sessionId) as { id: number; tool_result: string | Uint8Array }[]) {
        db.query("UPDATE block SET tool_result = ?1, tool_result_bytes = NULL WHERE id = ?2").run(
          decodeBlockToolResult(row.tool_result),
          row.id,
        );
      }

      const plainView = readAll();
      expect(compressedView).toEqual(plainView);

      const compacted = compactBlockToolResultStorage(db);
      expect(compacted.compressed).toBe(compressedCount.n);
      expect(readAll()).toEqual(plainView);
    } finally {
      closeDb(db);
    }
  });

  test("resolves Codex subagent parent links when spawn_agent tool_result is compressed", () => {
    const rootDir = mkdtempSync(join(workDir, "codex-spawner-"));
    const config = isolatedConfig(rootDir);
    const parentId = "11111111-1111-1111-1111-111111111111";
    const childId = "22222222-2222-2222-2222-222222222222";
    const largeSpawnOutput = JSON.stringify({
      agent_id: childId.toUpperCase(),
      status: "spawned",
      notes: "verbose startup context ".repeat(150),
    });
    const codexDir = join(rootDir, SOURCE_ROOTS.codex, "sessions", "2026", "05", "01");
    mkdirSync(codexDir, { recursive: true });
    writeFileSync(
      join(codexDir, `rollout-2026-05-01T10-00-00-${parentId}.jsonl`),
      `${[
        JSON.stringify({
          timestamp: "2026-05-01T10:00:00.000Z",
          type: "session_meta",
          payload: { id: parentId, cwd: "/Users/dev/proj" },
        }),
        JSON.stringify({
          timestamp: "2026-05-01T10:00:01.000Z",
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "Spawn a helper agent" }],
          },
        }),
        JSON.stringify({
          timestamp: "2026-05-01T10:00:02.000Z",
          type: "response_item",
          payload: {
            type: "function_call",
            name: "spawn_agent",
            arguments: JSON.stringify({ prompt: "inspect tests" }),
            call_id: "call_spawn_large_1",
          },
        }),
        JSON.stringify({
          timestamp: "2026-05-01T10:00:03.000Z",
          type: "response_item",
          payload: {
            type: "function_call_output",
            call_id: "call_spawn_large_1",
            output: largeSpawnOutput,
          },
        }),
      ].join("\n")}\n`,
    );
    writeFileSync(
      join(codexDir, `rollout-2026-05-01T10-00-04-${childId}.jsonl`),
      `${[
        JSON.stringify({
          timestamp: "2026-05-01T10:00:04.000Z",
          type: "session_meta",
          payload: {
            id: childId,
            cwd: "/Users/dev/proj",
            source: {
              subagent: {
                thread_spawn: {
                  parent_thread_id: parentId,
                  depth: 1,
                },
              },
            },
          },
        }),
        JSON.stringify({
          timestamp: "2026-05-01T10:00:05.000Z",
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "inspect tests" }],
          },
        }),
      ].join("\n")}\n`,
    );

    const db = openDb(join(rootDir, "codex.db"));
    try {
      const report = sync(db, config);
      expect(report.failed).toBe(0);
      const spawnResult = db
        .query(
          "SELECT typeof(tool_result) AS kind FROM block WHERE tool_use_id = 'call_spawn_large_1' AND type = 'tool_result'",
        )
        .get() as { kind: string } | null;
      expect(spawnResult).toEqual({ kind: "blob" });

      const parent = db
        .query("SELECT id FROM session WHERE source_session_id = ?1")
        .get(parentId) as { id: number } | null;
      const child = db
        .query(
          "SELECT is_subagent, parent_session_id, spawn_tool_use_id FROM session WHERE source_session_id = ?1",
        )
        .get(childId) as {
        is_subagent: number;
        parent_session_id: number | null;
        spawn_tool_use_id: string | null;
      } | null;
      expect(parent).not.toBeNull();
      expect(child).toEqual({
        is_subagent: 1,
        parent_session_id: parent?.id ?? -1,
        spawn_tool_use_id: "call_spawn_large_1",
      });
    } finally {
      closeDb(db);
    }
  });

  test("incremental appends and in-place diff rewrites preserve compressed tool_result parity", () => {
    const bigResultA = "alpha result payload line 🙂\n".repeat(200);
    const bigResultB = "beta updated payload line →\n".repeat(220);
    const makeLines = (resultText: string, extra?: string) =>
      `${[
        JSON.stringify({
          type: "user",
          uuid: "u1",
          sessionId: "sess-tr-inc",
          timestamp: "2026-05-01T10:00:00.000Z",
          cwd: "/Users/dev/proj",
          message: { role: "user", content: "Read the files" },
        }),
        JSON.stringify({
          type: "assistant",
          uuid: "a1",
          parentUuid: "u1",
          sessionId: "sess-tr-inc",
          timestamp: "2026-05-01T10:00:01.000Z",
          cwd: "/Users/dev/proj",
          message: {
            id: "msg_tr_1",
            role: "assistant",
            model: "claude-sonnet-4-6",
            usage: { input_tokens: 100, output_tokens: 40 },
            content: [
              {
                type: "tool_use",
                id: "tu_1",
                name: "Read",
                input: { file_path: "/Users/dev/proj/a.ts" },
              },
            ],
          },
        }),
        JSON.stringify({
          type: "user",
          uuid: "u2",
          parentUuid: "a1",
          sessionId: "sess-tr-inc",
          timestamp: "2026-05-01T10:00:02.000Z",
          cwd: "/Users/dev/proj",
          message: {
            role: "user",
            content: [
              { type: "tool_result", tool_use_id: "tu_1", is_error: false, content: resultText },
            ],
          },
        }),
        ...(extra == null ? [] : [extra]),
      ].join("\n")}\n`;

    const path = `${SOURCE_ROOTS.claude}/projects/-Users-dev-proj/sess-tr-inc.jsonl`;
    const appendTurn = `${[
      JSON.stringify({
        type: "assistant",
        uuid: "a2",
        parentUuid: "u2",
        sessionId: "sess-tr-inc",
        timestamp: "2026-05-01T10:00:03.000Z",
        cwd: "/Users/dev/proj",
        message: {
          id: "msg_tr_2",
          role: "assistant",
          model: "claude-sonnet-4-6",
          usage: { input_tokens: 300, output_tokens: 50 },
          content: [
            {
              type: "tool_use",
              id: "tu_2",
              name: "Read",
              input: { file_path: "/Users/dev/proj/b.ts" },
            },
          ],
        },
      }),
      JSON.stringify({
        type: "user",
        uuid: "u3",
        parentUuid: "a2",
        sessionId: "sess-tr-inc",
        timestamp: "2026-05-01T10:00:04.000Z",
        cwd: "/Users/dev/proj",
        message: {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "tu_2", is_error: false, content: bigResultB },
          ],
        },
      }),
    ].join("\n")}\n`;

    const result = runDifferentialScenario({
      name: "compressed tool_result incremental and rewrite parity",
      queries: ["Read"],
      steps: [
        {
          label: "initial compressed tool_result",
          mutations: [{ op: "write", path, content: makeLines(bigResultA) }],
        },
        {
          label: "incremental append with second large tool_result",
          mutations: [{ op: "append", path, content: appendTurn }],
          afterSync: (db) => {
            const stored = db
              .query(
                `SELECT tool_use_id, typeof(tool_result) AS kind, tool_result, tool_result_bytes
                   FROM block WHERE type = 'tool_result' ORDER BY tool_use_id`,
              )
              .all() as {
              tool_use_id: string;
              kind: string;
              tool_result: Uint8Array;
              tool_result_bytes: number;
            }[];
            expect(
              stored.map((row) => ({
                tool_use_id: row.tool_use_id,
                kind: row.kind,
                bytes: row.tool_result_bytes,
                decoded: decodeBlockToolResult(row.tool_result, row.tool_result_bytes),
              })),
            ).toEqual([
              {
                tool_use_id: "tu_1",
                kind: "blob",
                bytes: Buffer.byteLength(bigResultA),
                decoded: bigResultA,
              },
              {
                tool_use_id: "tu_2",
                kind: "blob",
                bytes: Buffer.byteLength(bigResultB),
                decoded: bigResultB,
              },
            ]);
          },
        },
        {
          label: "in-place rewrite modifying first compressed tool_result",
          mutations: [{ op: "rewrite", path, content: makeLines(bigResultB) + appendTurn }],
        },
      ],
    });
    const toolResultBlocks = result.snapshot.block.filter((row) => row.type === "tool_result");
    expect(toolResultBlocks).toHaveLength(2);
    for (const row of toolResultBlocks) {
      expect(row.decoded_tool_result).toBe(bigResultB);
      expect(row.tool_result_bytes).toBe(Buffer.byteLength(bigResultB));
    }
  });

  test("in-place diff keeps unchanged compressed rows and transitions cleanly between compressed BLOB and small TEXT", () => {
    const rootDir = mkdtempSync(join(workDir, "tool-result-diff-"));
    const config = isolatedConfig(rootDir);
    const projectDir = join(rootDir, SOURCE_ROOTS.claude, "projects", "-Users-dev-proj");
    mkdirSync(projectDir, { recursive: true });
    const filePath = join(projectDir, "tr-diff.jsonl");
    const largeA = "first large tool output\n".repeat(200);
    const largeB = "second large tool output\n".repeat(200);
    const small = "tiny";
    const makeJsonl = (promptText: string, resultText: string) =>
      `${[
        JSON.stringify({
          type: "user",
          uuid: "u1",
          sessionId: "tr-diff",
          timestamp: "2026-05-01T10:00:00.000Z",
          cwd: "/Users/dev/proj",
          message: { role: "user", content: promptText },
        }),
        JSON.stringify({
          type: "assistant",
          uuid: "a1",
          parentUuid: "u1",
          sessionId: "tr-diff",
          timestamp: "2026-05-01T10:00:01.000Z",
          cwd: "/Users/dev/proj",
          message: {
            id: "m1",
            role: "assistant",
            model: "claude-sonnet-4-6",
            usage: { input_tokens: 100, output_tokens: 20 },
            content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "ls" } }],
          },
        }),
        JSON.stringify({
          type: "user",
          uuid: "u2",
          parentUuid: "a1",
          sessionId: "tr-diff",
          timestamp: "2026-05-01T10:00:02.000Z",
          cwd: "/Users/dev/proj",
          message: {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: "t1", content: resultText }],
          },
        }),
      ].join("\n")}\n`;

    const db = openDb(join(rootDir, "tool-result-diff.db"));
    try {
      const writeAndSync = (promptText: string, resultText: string, mtimeSec: number) => {
        writeFileSync(filePath, makeJsonl(promptText, resultText));
        utimesSync(filePath, mtimeSec, mtimeSec);
        expect(sync(db, config).failed).toBe(0);
      };

      writeAndSync("run 1", largeA, 1_780_000_000);
      const session = db
        .query("SELECT id FROM session WHERE source_session_id = 'tr-diff'")
        .get() as { id: number } | null;
      if (session == null) throw new Error("expected session id");
      const firstRow = db
        .query(
          "SELECT id, typeof(tool_result) AS kind, tool_result_bytes FROM block WHERE session_id = ?1 AND type = 'tool_result'",
        )
        .get(session.id) as { id: number; kind: string; tool_result_bytes: number | null };
      expect(firstRow.kind).toBe("blob");
      expect(firstRow.tool_result_bytes).toBe(Buffer.byteLength(largeA));

      writeAndSync("run 2", largeA, 1_780_000_010);
      const sameRow = db
        .query(
          "SELECT id, typeof(tool_result) AS kind, tool_result_bytes FROM block WHERE session_id = ?1 AND type = 'tool_result'",
        )
        .get(session.id) as { id: number; kind: string; tool_result_bytes: number | null };
      expect(sameRow).toEqual(firstRow);
      expect(getSession(db, session.id)?.messages.at(-1)?.blocks[0]?.tool_result).toBe(largeA);

      writeAndSync("run 2", largeB, 1_780_000_020);
      const secondRow = db
        .query(
          "SELECT id, typeof(tool_result) AS kind, tool_result_bytes FROM block WHERE session_id = ?1 AND type = 'tool_result'",
        )
        .get(session.id) as { id: number; kind: string; tool_result_bytes: number | null };
      expect(secondRow).toEqual({
        id: firstRow.id,
        kind: "blob",
        tool_result_bytes: Buffer.byteLength(largeB),
      });
      expect(getSession(db, session.id)?.messages.at(-1)?.blocks[0]?.tool_result).toBe(largeB);

      writeAndSync("run 2", small, 1_780_000_030);
      const thirdRow = db
        .query(
          "SELECT id, typeof(tool_result) AS kind, tool_result_bytes FROM block WHERE session_id = ?1 AND type = 'tool_result'",
        )
        .get(session.id) as { id: number; kind: string; tool_result_bytes: number | null };
      expect(thirdRow).toEqual({ id: firstRow.id, kind: "text", tool_result_bytes: null });
      expect(getSession(db, session.id)?.messages.at(-1)?.blocks[0]?.tool_result).toBe(small);
    } finally {
      closeDb(db);
    }
  });

  test("repairs a corrupt compressed tool_result during in-place sync even when byte length matches", () => {
    const rootDir = mkdtempSync(join(workDir, "tool-result-repair-"));
    const config = isolatedConfig(rootDir);
    const projectDir = join(rootDir, SOURCE_ROOTS.claude, "projects", "-Users-dev-proj");
    mkdirSync(projectDir, { recursive: true });
    const filePath = join(projectDir, "tr-repair.jsonl");
    const payloadA = "A".repeat(2048);
    const payloadB = "B".repeat(2048);
    const makeJsonl = (promptText: string, resultText: string) =>
      `${[
        JSON.stringify({
          type: "user",
          uuid: "u1",
          sessionId: "tr-repair",
          timestamp: "2026-05-01T10:00:00.000Z",
          cwd: "/Users/dev/proj",
          message: { role: "user", content: promptText },
        }),
        JSON.stringify({
          type: "assistant",
          uuid: "a1",
          parentUuid: "u1",
          sessionId: "tr-repair",
          timestamp: "2026-05-01T10:00:01.000Z",
          cwd: "/Users/dev/proj",
          message: {
            id: "m1",
            role: "assistant",
            model: "claude-sonnet-4-6",
            usage: { input_tokens: 100, output_tokens: 20 },
            content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "ls" } }],
          },
        }),
        JSON.stringify({
          type: "user",
          uuid: "u2",
          parentUuid: "a1",
          sessionId: "tr-repair",
          timestamp: "2026-05-01T10:00:02.000Z",
          cwd: "/Users/dev/proj",
          message: {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: "t1", content: resultText }],
          },
        }),
      ].join("\n")}\n`;

    const db = openDb(join(rootDir, "repair.db"));
    try {
      writeFileSync(filePath, makeJsonl("run 1", payloadA));
      utimesSync(filePath, 1_780_000_000, 1_780_000_000);
      expect(sync(db, config).failed).toBe(0);
      const session = db
        .query("SELECT id FROM session WHERE source_session_id = 'tr-repair'")
        .get() as { id: number };

      db.query(
        "UPDATE block SET tool_result = X'01020304' WHERE session_id = ?1 AND type = 'tool_result'",
      ).run(session.id);

      writeFileSync(filePath, makeJsonl("run 2", payloadA));
      utimesSync(filePath, 1_780_000_010, 1_780_000_010);
      expect(sync(db, config).failed).toBe(0);
      expect(getSession(db, session.id)?.messages.at(-1)?.blocks[0]?.tool_result).toBe(payloadA);

      db.query(
        "UPDATE block SET tool_result = X'' WHERE session_id = ?1 AND type = 'tool_result'",
      ).run(session.id);
      expect(() => getSession(db, session.id)).toThrow();
      writeFileSync(filePath, makeJsonl("run 3", payloadB));
      utimesSync(filePath, 1_780_000_020, 1_780_000_020);
      expect(sync(db, config).failed).toBe(0);
      expect(getSession(db, session.id)?.messages.at(-1)?.blocks[0]?.tool_result).toBe(payloadB);

      const replacementPayload = `\uFFFD${"C".repeat(2045)}`;
      writeFileSync(filePath, makeJsonl("run 4", replacementPayload));
      utimesSync(filePath, 1_780_000_030, 1_780_000_030);
      expect(sync(db, config).failed).toBe(0);

      const replaceUtf8Fffd = (blob: Uint8Array): Uint8Array => {
        const bytes = Buffer.from(zstdDecompressSync(blob));
        const idx = bytes.indexOf(Buffer.from([0xef, 0xbf, 0xbd]));
        expect(idx).toBeGreaterThanOrEqual(0);
        bytes[idx] = 0xf0;
        bytes[idx + 1] = 0x9f;
        bytes[idx + 2] = 0x92;
        return zstdCompressSync(bytes, { level: 3 });
      };
      const storedBlk = db
        .query(
          "SELECT id, tool_result, tool_result_bytes FROM block WHERE session_id = ?1 AND type = 'tool_result'",
        )
        .get(session.id) as { id: number; tool_result: Uint8Array; tool_result_bytes: number };
      const storedMsg = db
        .query(
          "SELECT id, raw, raw_bytes FROM message WHERE session_id = ?1 ORDER BY seq DESC LIMIT 1",
        )
        .get(session.id) as { id: number; raw: Uint8Array; raw_bytes: number };
      expect(isFactoredMessageRaw(storedMsg.raw)).toBe(true);
      const originalRawJson = decodeStoredMessageRaw(db, storedMsg.id, storedMsg.raw);
      const corruptBlkBlob = replaceUtf8Fffd(storedBlk.tool_result);
      const corruptV1MsgBlob = replaceUtf8Fffd(zstdCompressSync(originalRawJson, { level: 3 }));
      db.query("UPDATE block SET tool_result = ?1 WHERE id = ?2").run(corruptBlkBlob, storedBlk.id);
      db.query("UPDATE message SET raw = ?1 WHERE id = ?2").run(corruptV1MsgBlob, storedMsg.id);

      expect(() => decodeBlockToolResult(corruptBlkBlob, storedBlk.tool_result_bytes)).toThrow();
      expect(() => decodeMessageRaw(corruptV1MsgBlob)).toThrow();
      expect(() => getSession(db, session.id)).toThrow();

      writeFileSync(filePath, makeJsonl("run 5", replacementPayload));
      utimesSync(filePath, 1_780_000_040, 1_780_000_040);
      expect(sync(db, config).failed).toBe(0);
      const repairedBlk = db
        .query("SELECT tool_result, tool_result_bytes FROM block WHERE id = ?1")
        .get(storedBlk.id) as { tool_result: Uint8Array; tool_result_bytes: number };
      const repairedMsg = db.query("SELECT raw FROM message WHERE id = ?1").get(storedMsg.id) as {
        raw: Uint8Array;
      };
      expect(Buffer.compare(repairedBlk.tool_result, corruptBlkBlob)).not.toBe(0);
      expect(Buffer.compare(repairedMsg.raw, corruptV1MsgBlob)).not.toBe(0);
      expect(decodeBlockToolResult(repairedBlk.tool_result, repairedBlk.tool_result_bytes)).toBe(
        replacementPayload,
      );
      expect(decodeStoredMessageRaw(db, storedMsg.id, repairedMsg.raw)).toContain("\uFFFD");
      expect(getSession(db, session.id)?.messages.at(-1)?.blocks[0]?.tool_result).toBe(
        replacementPayload,
      );

      // Also verify corrupt factored (DCF1) message blobs with matching raw_bytes are repaired.
      const corruptFactoredBlob = Buffer.from([0x44, 0x43, 0x46, 0x31, 0x01, 0x00, 0x01, 0x02]);
      db.query("UPDATE message SET raw = ?1 WHERE id = ?2").run(corruptFactoredBlob, storedMsg.id);
      expect(() => decodeStoredMessageRaw(db, storedMsg.id, corruptFactoredBlob)).toThrow();
      writeFileSync(filePath, makeJsonl("run 6", replacementPayload));
      utimesSync(filePath, 1_780_000_050, 1_780_000_050);
      expect(sync(db, config).failed).toBe(0);
      const repairedFactored = db
        .query("SELECT raw FROM message WHERE id = ?1")
        .get(storedMsg.id) as { raw: Uint8Array };
      expect(decodeStoredMessageRaw(db, storedMsg.id, repairedFactored.raw)).toBe(originalRawJson);
    } finally {
      closeDb(db);
    }
  });

  test("skips a corrupt unrelated Codex spawn_agent result while still linking valid children", () => {
    const rootDir = mkdtempSync(join(workDir, "codex-spawner-corrupt-"));
    const config = isolatedConfig(rootDir);
    const parentId = "33333333-3333-3333-3333-333333333333";
    const childId = "44444444-4444-4444-4444-444444444444";
    const codexDir = join(rootDir, SOURCE_ROOTS.codex, "sessions", "2026", "05", "01");
    mkdirSync(codexDir, { recursive: true });
    writeFileSync(
      join(codexDir, `rollout-2026-05-01T10-00-00-${parentId}.jsonl`),
      `${[
        JSON.stringify({
          timestamp: "2026-05-01T10:00:00.000Z",
          type: "session_meta",
          payload: { id: parentId, cwd: "/Users/dev/proj" },
        }),
        JSON.stringify({
          timestamp: "2026-05-01T10:00:01.000Z",
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "Spawn helpers" }],
          },
        }),
        JSON.stringify({
          timestamp: "2026-05-01T10:00:02.000Z",
          type: "response_item",
          payload: {
            type: "function_call",
            name: "spawn_agent",
            arguments: JSON.stringify({ prompt: "older task" }),
            call_id: "call_spawn_old",
          },
        }),
        JSON.stringify({
          timestamp: "2026-05-01T10:00:03.000Z",
          type: "response_item",
          payload: {
            type: "function_call_output",
            call_id: "call_spawn_old",
            output: JSON.stringify({ agent_id: "other-agent", pad: "x".repeat(2048) }),
          },
        }),
        JSON.stringify({
          timestamp: "2026-05-01T10:00:04.000Z",
          type: "response_item",
          payload: {
            type: "function_call",
            name: "spawn_agent",
            arguments: JSON.stringify({ prompt: "newer task" }),
            call_id: "call_spawn_new",
          },
        }),
        JSON.stringify({
          timestamp: "2026-05-01T10:00:05.000Z",
          type: "response_item",
          payload: {
            type: "function_call_output",
            call_id: "call_spawn_new",
            output: JSON.stringify({ agent_id: childId, pad: "y".repeat(2048) }),
          },
        }),
        JSON.stringify({
          timestamp: "2026-05-01T10:00:05.500Z",
          type: "response_item",
          payload: {
            type: "function_call",
            name: "spawn_agent",
            arguments: JSON.stringify({ prompt: "latest corrupt task" }),
            call_id: "call_spawn_latest_corrupt",
          },
        }),
        JSON.stringify({
          timestamp: "2026-05-01T10:00:05.600Z",
          type: "response_item",
          payload: {
            type: "function_call_output",
            call_id: "call_spawn_latest_corrupt",
            output: JSON.stringify({ agent_id: "third-agent", pad: "z".repeat(2048) }),
          },
        }),
      ].join("\n")}\n`,
    );

    const db = openDb(join(rootDir, "codex-corrupt.db"));
    try {
      expect(sync(db, config).failed).toBe(0);
      db.exec(
        "UPDATE block SET tool_result = X'01020304' WHERE tool_use_id IN ('call_spawn_old', 'call_spawn_latest_corrupt') AND type = 'tool_result'",
      );
      writeFileSync(
        join(codexDir, `rollout-2026-05-01T10-00-06-${childId}.jsonl`),
        `${[
          JSON.stringify({
            timestamp: "2026-05-01T10:00:06.000Z",
            type: "session_meta",
            payload: {
              id: childId,
              cwd: "/Users/dev/proj",
              source: {
                subagent: {
                  thread_spawn: { parent_thread_id: parentId, depth: 1 },
                },
              },
            },
          }),
          JSON.stringify({
            timestamp: "2026-05-01T10:00:07.000Z",
            type: "response_item",
            payload: {
              type: "message",
              role: "user",
              content: [{ type: "input_text", text: "newer task" }],
            },
          }),
        ].join("\n")}\n`,
      );

      expect(sync(db, config).failed).toBe(0);
      const parent = db
        .query("SELECT id FROM session WHERE source_session_id = ?1")
        .get(parentId) as { id: number };
      const child = db
        .query(
          "SELECT is_subagent, parent_session_id, spawn_tool_use_id FROM session WHERE source_session_id = ?1",
        )
        .get(childId) as {
        is_subagent: number;
        parent_session_id: number | null;
        spawn_tool_use_id: string | null;
      };
      expect(child).toEqual({
        is_subagent: 1,
        parent_session_id: parent.id,
        spawn_tool_use_id: "call_spawn_new",
      });
    } finally {
      closeDb(db);
    }
  });

  test("leaves legacy TEXT rows with invalid UTF-8 bytes untouched during compaction", () => {
    const db = openDb(join(workDir, "malformed-utf8-compact.db"));
    try {
      db.exec(`
        INSERT INTO session(id, tool, source_session_id) VALUES (1, 'claude_code', 'bad-utf8');
        INSERT INTO message(id, session_id, seq, role, raw)
          VALUES (1, 1, 0, 'user', CAST(X'7B226B223A2241FF' AS TEXT) || printf('%02048d', 0) || '"}');
        INSERT INTO block(id, message_id, session_id, ordinal, type, tool_result)
          VALUES (1, 1, 1, 0, 'tool_result', CAST(X'41FF' AS TEXT) || printf('%02048d', 0));
      `);
      const beforeMsg = db
        .query(
          "SELECT typeof(raw) AS kind, CAST(raw AS BLOB) AS raw_blob FROM message WHERE id = 1",
        )
        .get() as { kind: string; raw_blob: Uint8Array };
      const beforeBlk = db
        .query(
          "SELECT typeof(tool_result) AS kind, CAST(tool_result AS BLOB) AS raw_blob FROM block WHERE id = 1",
        )
        .get() as { kind: string; raw_blob: Uint8Array };

      expect(compactMessageStorage(db)).toEqual({ scanned: 1, compressed: 0, saved_bytes: 0 });
      expect(compactBlockToolResultStorage(db)).toEqual({
        scanned: 1,
        compressed: 0,
        saved_bytes: 0,
      });

      const afterMsg = db
        .query(
          "SELECT typeof(raw) AS kind, CAST(raw AS BLOB) AS raw_blob, raw_bytes FROM message WHERE id = 1",
        )
        .get() as { kind: string; raw_blob: Uint8Array; raw_bytes: number | null };
      const afterBlk = db
        .query(
          "SELECT typeof(tool_result) AS kind, CAST(tool_result AS BLOB) AS raw_blob, tool_result_bytes FROM block WHERE id = 1",
        )
        .get() as { kind: string; raw_blob: Uint8Array; tool_result_bytes: number | null };
      expect(afterMsg.kind).toBe("text");
      expect(afterMsg.raw_bytes).toBeNull();
      expect(Buffer.compare(afterMsg.raw_blob, beforeMsg.raw_blob)).toBe(0);
      expect(afterBlk.kind).toBe("text");
      expect(afterBlk.tool_result_bytes).toBeNull();
      expect(Buffer.compare(afterBlk.raw_blob, beforeBlk.raw_blob)).toBe(0);
    } finally {
      closeDb(db);
    }
  });

  test("automatic legacy compaction resumes across cancellation, spans sparse IDs, and marks done once", () => {
    const db = openDb(join(workDir, "auto-compact-resume.db"));
    const raw = canonicalJson({ future: "auto legacy raw 🙂\n".repeat(400) });
    const toolResult = "auto legacy tool output 🙂\n".repeat(400);
    try {
      expect(storageCompactionPending(db)).toBe(false);
      db.exec("INSERT INTO session(id, tool, source_session_id) VALUES (1, 'claude_code', 'auto')");
      const insertMsg = db.prepare(
        "INSERT INTO message(id, session_id, seq, role, raw) VALUES (?1, 1, ?1, 'user', ?2)",
      );
      const insertBlk = db.prepare(
        "INSERT INTO block(id, message_id, session_id, ordinal, type, tool_result) VALUES (?1, 1, 1, ?1, 'tool_result', ?2)",
      );
      for (let i = 1; i <= 140; i += 1) {
        const id = i === 140 ? 50_000 : i;
        insertMsg.run(id, raw);
        insertBlk.run(id, toolResult);
      }
      insertMsg.finalize();
      insertBlk.finalize();
      db.query("DELETE FROM sync_state WHERE key = ?1").run(SYNC_STATE_STORAGE_COMPACT_VERSION);
      expect(storageCompactionPending(db)).toBe(true);

      let progressEvents = 0;
      const cancel = { aborted: false };
      const first = compactPendingStorage(db, cancel, () => {
        progressEvents += 1;
        if (progressEvents === 1) {
          cancel.aborted = true;
        }
      });
      expect(first.completed).toBe(false);
      expect(first.messages.compressed).toBe(128);
      expect(first.toolResults.compressed).toBe(0);
      expect(storageCompactionPending(db)).toBe(true);
      expect(readSyncStateInteger(db, SYNC_STATE_STORAGE_COMPACT_MESSAGE_CURSOR)).toBe(128);

      const second = compactPendingStorage(db);
      expect(second.completed).toBe(true);
      expect(second.messages.compressed).toBe(12);
      expect(second.toolResults.compressed).toBe(140);
      expect(second.chunks.compressed).toBe(140);
      expect(storageCompactionPending(db)).toBe(false);
      expect(readSyncStateInteger(db, SYNC_STATE_STORAGE_COMPACT_MESSAGE_CURSOR)).toBe(0);
      expect(readSyncStateInteger(db, SYNC_STATE_STORAGE_COMPACT_BLOCK_CURSOR)).toBe(0);

      expect(compactPendingStorage(db)).toEqual({
        completed: true,
        messages: { scanned: 0, compressed: 0, saved_bytes: 0 },
        toolResults: { scanned: 0, compressed: 0, saved_bytes: 0 },
        chunks: { scanned: 0, compressed: 0, saved_bytes: 0 },
      });

      const lastMsg = db.query("SELECT raw, raw_bytes FROM message WHERE id = 50000").get() as {
        raw: Uint8Array;
        raw_bytes: number;
      };
      const lastBlk = db
        .query("SELECT tool_result, tool_result_bytes FROM block WHERE id = 50000")
        .get() as { tool_result: Uint8Array; tool_result_bytes: number };
      expect(isChunkedMessageRaw(lastMsg.raw)).toBe(true);
      expect(decodeStoredMessageRaw(db, 50_000, lastMsg.raw)).toBe(raw);
      expect(lastMsg.raw_bytes).toBe(Buffer.byteLength(raw));
      expect(decodeBlockToolResult(lastBlk.tool_result, lastBlk.tool_result_bytes)).toBe(
        toolResult,
      );
    } finally {
      closeDb(db);
    }
  });

  test("runDiskBackedVacuum uses temp_store=FILE during VACUUM and restores MEMORY", () => {
    const db = openDb(join(workDir, "disk-vacuum.db"));
    try {
      expect((db.query("PRAGMA temp_store").get() as { temp_store: number }).temp_store).toBe(2);
      const originalExec = db.exec.bind(db);
      const tempStoreDuringVacuum: number[] = [];
      const execSpy = spyOn(db, "exec").mockImplementation((sql: string) => {
        if (sql.trim().toUpperCase() === "VACUUM;") {
          tempStoreDuringVacuum.push(
            (db.query("PRAGMA temp_store").get() as { temp_store: number }).temp_store,
          );
        }
        return originalExec(sql);
      });
      try {
        runDiskBackedVacuum(db);
      } finally {
        execSpy.mockRestore();
      }
      expect(tempStoreDuringVacuum).toEqual([1]);
      expect((db.query("PRAGMA temp_store").get() as { temp_store: number }).temp_store).toBe(2);
    } finally {
      closeDb(db);
    }
  });

  test("serve compacts legacy uncompressed records in the background without blocking startup", async () => {
    const rootDir = mkdtempSync(join(workDir, "serve-auto-compact-"));
    const config = isolatedConfig(rootDir);
    const raw = canonicalJson({ legacy: "serve background compact 🙂\n".repeat(400) });
    const toolResult = "serve background tool result 🙂\n".repeat(400);
    mkdirSync(dirname(config.dbPath), { recursive: true });
    const seedDb = openDb(config.dbPath);
    try {
      seedDb.exec(
        "INSERT INTO session(id, tool, source_session_id) VALUES (1, 'claude_code', 'serve-legacy')",
      );
      seedDb
        .query("INSERT INTO message(id, session_id, seq, role, raw) VALUES (1, 1, 0, 'user', ?1)")
        .run(raw);
      seedDb
        .query(
          "INSERT INTO block(id, message_id, session_id, ordinal, type, tool_result) VALUES (1, 1, 1, 0, 'tool_result', ?1)",
        )
        .run(toolResult);
      seedDb.query("DELETE FROM sync_state WHERE key = ?1").run(SYNC_STATE_STORAGE_COMPACT_VERSION);
    } finally {
      closeDb(seedDb);
    }

    const server = serve({ config, port: 0 });
    try {
      const deadline = Date.now() + 10_000;
      let done = false;
      while (Date.now() < deadline) {
        const check = openDb(config.dbPath);
        try {
          if (!storageCompactionPending(check)) {
            const msg = check
              .query("SELECT typeof(raw) AS kind, raw FROM message WHERE id = 1")
              .get() as { kind: string; raw: Uint8Array };
            const blk = check
              .query(
                "SELECT typeof(tool_result) AS kind, tool_result, tool_result_bytes FROM block WHERE id = 1",
              )
              .get() as { kind: string; tool_result: Uint8Array; tool_result_bytes: number };
            expect(msg.kind).toBe("blob");
            expect(decodeMessageRaw(msg.raw)).toBe(raw);
            expect(blk.kind).toBe("blob");
            expect(decodeBlockToolResult(blk.tool_result, blk.tool_result_bytes)).toBe(toolResult);
            done = true;
            break;
          }
        } finally {
          closeDb(check);
        }
        await Bun.sleep(50);
      }
      expect(done).toBe(true);
    } finally {
      await server.stop(true);
    }
  });

  test("structural factoring is a byte-for-byte bijection even with adversarial $dr, $de, and __proto__ keys", () => {
    const bigToolOutput = "function run() { return 'héllo 🙂 \\u0000'; }\n".repeat(120);
    const bigText = "Investigating schema factoring bijection with special keys.\n".repeat(40);
    const bigInputObj = {
      file_path: "/repo/src/index.ts",
      old_string: "const a = 1;\n".repeat(25),
      new_string: "const a = 2;\n".repeat(25),
    };
    const blocks: FactorableBlock[] = [
      { ordinal: 0, type: "text", text: bigText, toolInput: null, toolResult: null },
      {
        ordinal: 1,
        type: "tool_use",
        text: null,
        toolInput: canonicalJson(bigInputObj),
        toolResult: null,
      },
      { ordinal: 2, type: "tool_result", text: null, toolInput: null, toolResult: bigToolOutput },
    ];

    const adversarialKey = fc.oneof(
      fc.constant("$dr"),
      fc.constant("$de"),
      fc.constant("__proto__"),
      fc.constant("content"),
      fc.string({ maxLength: 12 }),
    );
    const adversarialValue: fc.Arbitrary<unknown> = fc.letrec((tie) => ({
      val: fc.oneof(
        { depthSize: "small" },
        fc.constant(bigToolOutput),
        fc.constant(bigText),
        fc.constant(bigInputObj),
        fc.constant(canonicalJson(bigInputObj)),
        fc.constant([0, "tr"]),
        fc.string({ maxLength: 32 }),
        fc.integer(),
        fc.boolean(),
        fc.constant(null),
        fc.array(tie("val"), { maxLength: 4 }),
        fc.array(fc.tuple(adversarialKey, tie("val")), { maxLength: 5 }).map((entries) => {
          const obj = Object.create(null) as Record<string, unknown>;
          for (const [k, v] of entries) obj[k] = v;
          return obj;
        }),
      ),
    })).val;

    fc.assert(
      fc.property(adversarialValue, (extra) => {
        const record = Object.create(null) as Record<string, unknown>;
        record.type = "user";
        record.payload = extra;
        record.tool_output = bigToolOutput;
        record.text = bigText;
        record.tool_input = bigInputObj;
        const raw = canonicalJson(record as never);
        const encoded = encodeMessageRaw(raw, record as never, blocks);
        expect(isFactoredMessageRaw(encoded.raw)).toBe(true);
        expect(encoded.rawBytes).toBe(Buffer.byteLength(raw));
        expect(() => decodeMessageRaw(encoded.raw)).toThrow(/requires its blocks/);
        expect(decodeMessageRaw(encoded.raw, blocks)).toBe(raw);
      }),
      { numRuns: 100 },
    );
  });

  test("upgrades legacy v1 Zstd message.raw BLOBs to factored DCF1 BLOBs during v2 compaction", () => {
    const db = openDb(join(workDir, "v1-to-v2-factor-upgrade.db"));
    const payload = Array.from(
      { length: 200 },
      (_, i) => `line ${i}: const value_${i} = ${i * 31}; // non-trivial code content`,
    ).join("\n");
    const rawObj = {
      type: "user",
      uuid: "u-v1-upgrade",
      sessionId: "s-v1-upgrade",
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "tu_v1", content: payload }],
      },
    };
    const rawJson = canonicalJson(rawObj);
    try {
      db.exec("INSERT INTO session(id, tool, source_session_id) VALUES (1, 'claude_code', 'v1')");
      const v1 = encodeMessageRaw(rawJson, rawObj);
      expect(v1.raw).toBeInstanceOf(Uint8Array);
      expect(isFactoredMessageRaw(v1.raw)).toBe(false);
      const v1Bytes = (v1.raw as Uint8Array).byteLength;
      const tr = encodeBlockToolResult(payload);
      db.query(
        "INSERT INTO message(id, session_id, seq, role, raw, raw_meta, raw_bytes) VALUES (1, 1, 0, 'tool', ?1, ?2, ?3)",
      ).run(v1.raw, v1.rawMeta, v1.rawBytes);
      db.query(
        "INSERT INTO block(id, message_id, session_id, ordinal, type, tool_use_id, tool_result, tool_result_bytes) VALUES (1, 1, 1, 0, 'tool_result', 'tu_v1', ?1, ?2)",
      ).run(tr.toolResult, tr.toolResultBytes);
      db.query("INSERT OR REPLACE INTO sync_state(key, value) VALUES (?1, '1')").run(
        SYNC_STATE_STORAGE_COMPACT_VERSION,
      );
      // Simulate an interrupted v1 cursor past row 1: v2 must reset cursors instead of skipping row 1.
      db.query(
        "INSERT OR REPLACE INTO sync_state(key, value) VALUES ('storage_compact_cursor_version', '1'), ('storage_compact_message_cursor', '99')",
      ).run();
      expect(storageCompactionPending(db)).toBe(true);

      const upgraded = compactPendingStorage(db);
      expect(upgraded.completed).toBe(true);
      expect(upgraded.messages.compressed).toBe(1);
      expect(upgraded.messages.saved_bytes).toBeGreaterThan(v1Bytes / 2);
      expect(storageCompactionPending(db)).toBe(false);

      const row = db.query("SELECT raw, raw_bytes FROM message WHERE id = 1").get() as {
        raw: Uint8Array;
        raw_bytes: number;
      };
      expect(isFactoredMessageRaw(row.raw)).toBe(true);
      expect(row.raw.byteLength).toBeLessThan(v1Bytes / 4);
      expect(row.raw_bytes).toBe(Buffer.byteLength(rawJson));
      expect(decodeStoredMessageRaw(db, 1, row.raw)).toBe(rawJson);

      expect(compactMessageStorage(db)).toEqual({ scanned: 0, compressed: 0, saved_bytes: 0 });
    } finally {
      closeDb(db);
    }
  });

  test("packs multi-message sessions into message_raw_chunk losslessly, unpacks on partial edit/delete, and cascades on rm", () => {
    const root = join(workDir, "session-raw-chunks");
    const config = isolatedConfig(root);
    const projectDir = join(config.claudeDir, "chunked-project");
    mkdirSync(projectDir, { recursive: true });
    const file = join(projectDir, "chunked-session.jsonl");

    const buildLines = (count: number, editedTurn2: boolean) => {
      const lines: string[] = [];
      for (let i = 0; i < count; i += 1) {
        const ts = `2026-11-02T10:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.000Z`;
        const marker =
          i === 2
            ? editedTurn2
              ? "CHUNK_EDITED_NEW_SENTINEL"
              : "CHUNK_EDITED_OLD_SENTINEL"
            : i >= count - 2 && !editedTurn2
              ? "CHUNK_DELETED_MSG_SENTINEL"
              : `turn_${i}_steady`;
        const longText = `${marker}: ${"Detailed assistant reasoning and structured context. ".repeat(12)} [step ${i}]`;
        lines.push(
          JSON.stringify({
            type: i % 2 === 0 ? "user" : "assistant",
            uuid: `chunk-msg-${i}`,
            parentUuid: i === 0 ? null : `chunk-msg-${i - 1}`,
            sessionId: "chunked-session-1",
            cwd: "/workspace/chunked-demo-project",
            gitBranch: "feature/chunked-raw",
            version: "2.1.76",
            timestamp: ts,
            message: {
              id: i % 2 === 1 ? `api_msg_${i}` : undefined,
              role: i % 2 === 0 ? "user" : "assistant",
              model: i % 2 === 1 ? "claude-sonnet-4-6" : undefined,
              content: [{ type: "text", text: longText }],
              usage:
                i % 2 === 1
                  ? { input_tokens: 100 + i, output_tokens: 40 + i, cache_read_input_tokens: 500 }
                  : undefined,
            },
          }),
        );
      }
      return `${lines.join("\n")}\n`;
    };

    writeFileSync(file, buildLines(12, false));
    mkdirSync(dirname(config.dbPath), { recursive: true });
    const db = openDb(config.dbPath);
    try {
      sync(db, config);
      const beforeRows = db
        .query("SELECT id, seq, raw, raw_meta, raw_bytes FROM message ORDER BY seq")
        .all() as {
        id: number;
        seq: number;
        raw: string | Uint8Array;
        raw_meta: string | null;
        raw_bytes: number | null;
      }[];
      expect(beforeRows).toHaveLength(12);
      const beforeDecoded = beforeRows.map((row) => decodeStoredMessageRaw(db, row.id, row.raw));
      const beforeStoredBytes = beforeRows.reduce(
        (sum, row) =>
          sum +
          (typeof row.raw === "string" ? Buffer.byteLength(row.raw) : row.raw.byteLength) +
          Buffer.byteLength(row.raw_meta ?? ""),
        0,
      );

      const packed = compactSessionRawChunks(db);
      expect(packed.compressed).toBe(12);
      expect(packed.saved_bytes).toBeGreaterThan(0);
      expect(compactSessionRawChunks(db)).toEqual({ scanned: 0, compressed: 0, saved_bytes: 0 });

      const chunkCount = (
        db.query("SELECT COUNT(*) AS n FROM message_raw_chunk").get() as { n: number }
      ).n;
      expect(chunkCount).toBe(1);

      const afterRows = db
        .query("SELECT id, seq, raw, raw_meta, raw_bytes FROM message ORDER BY seq")
        .all() as {
        id: number;
        seq: number;
        raw: string | Uint8Array;
        raw_meta: string | null;
        raw_bytes: number | null;
      }[];
      const chunkPayloadBytes = (
        db
          .query("SELECT COALESCE(SUM(OCTET_LENGTH(payload)), 0) AS n FROM message_raw_chunk")
          .get() as {
          n: number;
        }
      ).n;
      const afterStoredBytes =
        chunkPayloadBytes +
        afterRows.reduce(
          (sum, row) =>
            sum +
            (typeof row.raw === "string" ? Buffer.byteLength(row.raw) : row.raw.byteLength) +
            Buffer.byteLength(row.raw_meta ?? ""),
          0,
        );
      expect(afterStoredBytes).toBeLessThan(beforeStoredBytes);

      for (let i = 0; i < afterRows.length; i += 1) {
        const row = afterRows[i];
        expect(row).toBeDefined();
        if (row == null) continue;
        expect(isChunkedMessageRaw(row.raw)).toBe(true);
        expect(() => decodeMessageRaw(row.raw)).toThrow(/requires database lookup/);
        expect(decodeStoredMessageRaw(db, row.id, row.raw)).toBe(beforeDecoded[i] ?? "");
      }

      // Rewrite the source file: edit turn 2 and drop the final 2 messages.
      writeFileSync(file, buildLines(10, true));
      const future = new Date(Date.now() + 5_000);
      utimesSync(file, future, future);
      sync(db, config);

      const editedRows = db.query("SELECT id, seq, raw FROM message ORDER BY seq").all() as {
        id: number;
        seq: number;
        raw: string | Uint8Array;
      }[];
      expect(editedRows).toHaveLength(10);
      expect(
        (db.query("SELECT COUNT(*) AS n FROM message_raw_chunk").get() as { n: number }).n,
      ).toBe(0);
      expect(columnsHolding(db, "CHUNK_EDITED_OLD_SENTINEL")).toEqual([]);
      expect(columnsHolding(db, "CHUNK_DELETED_MSG_SENTINEL")).toEqual([]);
      expect(columnsHolding(db, "CHUNK_EDITED_NEW_SENTINEL").length).toBeGreaterThan(0);

      const reparsed = parseClaudeSession("chunked-session-1", readFileSync(file, "utf8"));
      for (let i = 0; i < editedRows.length; i += 1) {
        const row = editedRows[i];
        const expectedMsg = reparsed.session.messages[i];
        expect(row).toBeDefined();
        expect(expectedMsg).toBeDefined();
        if (row == null || expectedMsg == null) continue;
        expect(decodeStoredMessageRaw(db, row.id, row.raw)).toBe(canonicalJson(expectedMsg.raw));
      }

      // Re-pack and confirm session deletion cascades cleanly to message_raw_chunk.
      const repacked = compactSessionRawChunks(db);
      expect(repacked.compressed).toBe(10);
      expect(
        (db.query("SELECT COUNT(*) AS n FROM message_raw_chunk").get() as { n: number }).n,
      ).toBe(1);
      const sessionId = (db.query("SELECT id FROM session LIMIT 1").get() as { id: number }).id;
      setSessionUserState(db, sessionId, "deleted");
      expect(
        (db.query("SELECT COUNT(*) AS n FROM message_raw_chunk").get() as { n: number }).n,
      ).toBe(0);
      expect(columnsHolding(db, "CHUNK_EDITED_NEW_SENTINEL")).toEqual([]);
    } finally {
      closeDb(db);
    }
  });

  test("resumes session chunk packing across cancellation", () => {
    const db = openDb(join(workDir, "chunk-resume.db"));
    try {
      for (let s = 1; s <= 3; s += 1) {
        db.query(
          "INSERT INTO session(id, tool, source_session_id) VALUES (?1, 'claude_code', ?2)",
        ).run(s, `chunk-resume-${s}`);
        for (let m = 0; m < 6; m += 1) {
          const raw = canonicalJson({
            type: "assistant",
            uuid: `s${s}-m${m}`,
            sessionId: `chunk-resume-${s}`,
            cwd: "/workspace/resume-test-project",
            gitBranch: "main",
            version: "2.1.76",
            message: {
              id: `msg_${s}_${m}`,
              role: "assistant",
              model: "claude-sonnet-4-6",
              content: [
                { type: "text", text: `Session ${s} message ${m} ${"repeated ".repeat(15)}` },
              ],
            },
          });
          db.query(
            "INSERT INTO message(session_id, seq, role, raw) VALUES (?1, ?2, 'assistant', ?3)",
          ).run(s, m, raw);
        }
      }

      const cancel = { aborted: false };
      let cursor = 0;
      const first = compactSessionRawChunks(
        db,
        () => {
          cancel.aborted = true;
        },
        {
          cancel,
          onCursor: (id) => {
            cursor = id;
          },
        },
      );
      expect(first.compressed).toBe(6);
      expect(cursor).toBe(1);

      const second = compactSessionRawChunks(db, undefined, {
        startAfterId: cursor,
        onCursor: (id) => {
          cursor = id;
        },
      });
      expect(second.compressed).toBe(12);
      expect(cursor).toBe(3);
      expect(
        (db.query("SELECT COUNT(*) AS n FROM message_raw_chunk").get() as { n: number }).n,
      ).toBe(3);
    } finally {
      closeDb(db);
    }
  });

  test("chunk packing reads inside BEGIN IMMEDIATE so a concurrent writer edit is never overwritten", () => {
    const dbPath = join(workDir, "chunk-concurrent-write.db");
    const compactor = openDb(dbPath);
    const writer = openDb(dbPath);
    try {
      compactor.exec(
        "INSERT INTO session(id, tool, source_session_id) VALUES (1, 'claude_code', 'concurrent-1')",
      );
      for (let m = 0; m < 6; m += 1) {
        const text = `Original turn ${m} ${"shared context line ".repeat(12)}`;
        const raw = canonicalJson({
          type: "assistant",
          uuid: `conc-${m}`,
          sessionId: "concurrent-1",
          cwd: "/workspace/concurrent-test",
          message: {
            id: `msg_${m}`,
            role: "assistant",
            content: [{ type: "text", text }],
          },
        });
        const msgId = Number(
          compactor
            .query(
              "INSERT INTO message(session_id, seq, role, raw) VALUES (1, ?1, 'assistant', ?2)",
            )
            .run(m, raw).lastInsertRowid,
        );
        compactor
          .query(
            "INSERT INTO block(message_id, session_id, ordinal, type, text) VALUES (?1, 1, 0, 'text', ?2)",
          )
          .run(msgId, text);
      }

      const updatedText = `CONCURRENT_EDIT_WINNER ${"fresh concurrent payload ".repeat(12)}`;
      const updatedRaw = canonicalJson({
        type: "assistant",
        uuid: "conc-2",
        sessionId: "concurrent-1",
        cwd: "/workspace/concurrent-test",
        message: {
          id: "msg_2",
          role: "assistant",
          content: [{ type: "text", text: updatedText }],
        },
      });

      const originalExec = compactor.exec.bind(compactor);
      let injected = false;
      const execSpy = spyOn(compactor, "exec").mockImplementation((sql: string) => {
        if (!injected && sql.trim().toUpperCase().startsWith("BEGIN IMMEDIATE")) {
          injected = true;
          // Commit a concurrent update from a second connection right after IDs were scanned
          // and immediately before the compactor acquires its write transaction.
          writer.exec("BEGIN IMMEDIATE");
          writer
            .query("UPDATE message SET raw = ?1, raw_meta = NULL, raw_bytes = NULL WHERE seq = 2")
            .run(updatedRaw);
          writer
            .query(
              "UPDATE block SET text = ?1 WHERE message_id = (SELECT id FROM message WHERE seq = 2)",
            )
            .run(updatedText);
          writer.exec("COMMIT");
        }
        return originalExec(sql);
      });
      try {
        const packed = compactSessionRawChunks(compactor);
        expect(packed.compressed).toBe(6);
      } finally {
        execSpy.mockRestore();
      }
      expect(injected).toBe(true);

      const editedRow = compactor.query("SELECT id, raw FROM message WHERE seq = 2").get() as {
        id: number;
        raw: string | Uint8Array;
      };
      expect(isChunkedMessageRaw(editedRow.raw)).toBe(true);
      expect(decodeStoredMessageRaw(compactor, editedRow.id, editedRow.raw)).toBe(updatedRaw);
    } finally {
      closeDb(writer);
      closeDb(compactor);
    }
  });

  test("pages large sessions in bounded chunks, resumes mid-session on cancel, and leaves giant outliers inline", () => {
    const db = openDb(join(workDir, "chunk-large-paged.db"));
    try {
      db.exec("INSERT INTO session(id, tool, source_session_id) VALUES (1, 'claude_code', 'big')");
      const expected = new Map<number, string>();
      const outlierPayload = "X".repeat(300_000);
      for (let m = 0; m < 135; m += 1) {
        const raw = canonicalJson({
          type: "assistant",
          uuid: `big-${m}`,
          sessionId: "big",
          cwd: "/workspace/large-session",
          gitBranch: "main",
          message: {
            id: `msg_${m}`,
            role: "assistant",
            content: [
              {
                type: "text",
                text: m === 70 ? outlierPayload : `Paged message ${m} ${"repeated ".repeat(15)}`,
              },
            ],
          },
        });
        const id = Number(
          db
            .query(
              "INSERT INTO message(session_id, seq, role, raw) VALUES (1, ?1, 'assistant', ?2)",
            )
            .run(m, raw).lastInsertRowid,
        );
        expected.set(id, raw);
      }

      const cancel = { aborted: false };
      let cursor = 0;
      const first = compactSessionRawChunks(
        db,
        () => {
          cancel.aborted = true;
        },
        {
          cancel,
          onCursor: (id) => {
            cursor = id;
          },
        },
      );
      expect(first.compressed).toBe(64);
      expect(cursor).toBe(0);
      expect(
        (db.query("SELECT COUNT(*) AS n FROM message_raw_chunk").get() as { n: number }).n,
      ).toBe(1);

      const second = compactSessionRawChunks(db, undefined, {
        startAfterId: cursor,
        onCursor: (id) => {
          cursor = id;
        },
      });
      // 135 total - 64 already chunked - 1 oversized outlier (> 256 KiB) = 70 newly chunked.
      expect(second.compressed).toBe(70);
      expect(cursor).toBe(1);
      expect(
        (db.query("SELECT COUNT(*) AS n FROM message_raw_chunk").get() as { n: number }).n,
      ).toBe(3);

      const rows = db.query("SELECT id, seq, raw FROM message ORDER BY seq").all() as {
        id: number;
        seq: number;
        raw: string | Uint8Array;
      }[];
      expect(rows).toHaveLength(135);
      for (const row of rows) {
        if (row.seq === 70) {
          expect(isChunkedMessageRaw(row.raw)).toBe(false);
        } else {
          expect(isChunkedMessageRaw(row.raw)).toBe(true);
        }
        expect(decodeStoredMessageRaw(db, row.id, row.raw)).toBe(expected.get(row.id) ?? "");
      }
    } finally {
      closeDb(db);
    }
  });

  test("excludes block payloads with unpaired UTF-16 surrogates from factoring so persisted message.raw stays byte-exact", () => {
    const db = openDb(join(workDir, "surrogate-factoring.db"));
    try {
      const loneHighText = `${"a".repeat(400)}\ud800`;
      const loneLowResult = `${"b".repeat(1_500)}\udc00`;
      const jsonl = [
        JSON.stringify({
          type: "assistant",
          uuid: "surr-1",
          sessionId: "surr-sess",
          cwd: "/workspace/surrogate",
          timestamp: "2026-11-02T10:00:00.000Z",
          message: {
            id: "msg_surr_1",
            role: "assistant",
            model: "claude-sonnet-4-6",
            content: [
              { type: "text", text: loneHighText },
              { type: "tool_use", id: "tu_surr", name: "Bash", input: { command: "echo ok" } },
            ],
          },
        }),
        JSON.stringify({
          type: "user",
          uuid: "surr-2",
          sessionId: "surr-sess",
          cwd: "/workspace/surrogate",
          timestamp: "2026-11-02T10:00:01.000Z",
          message: {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: "tu_surr", content: loneLowResult }],
          },
        }),
      ].join("\n");

      const parsed = parseClaudeSession("surr-sess", jsonl);
      upsertSession(db, parsed, "/tmp/surr-sess.jsonl", 1, Buffer.byteLength(jsonl), "h1");

      const rows = db.query("SELECT id, seq, raw FROM message ORDER BY seq").all() as {
        id: number;
        seq: number;
        raw: string | Uint8Array;
      }[];
      expect(rows).toHaveLength(2);
      for (let i = 0; i < rows.length; i += 1) {
        const row = rows[i];
        const expectedMsg = parsed.session.messages[i];
        expect(row).toBeDefined();
        expect(expectedMsg).toBeDefined();
        if (row == null || expectedMsg == null) continue;
        expect(isFactoredMessageRaw(row.raw)).toBe(false);
        expect(decodeStoredMessageRaw(db, row.id, row.raw)).toBe(canonicalJson(expectedMsg.raw));
      }
    } finally {
      closeDb(db);
    }
  });

  test("falls back cleanly when escaping nested $de keys would exceed MAX_JSON_DEPTH", () => {
    const db = openDb(join(workDir, "deep-de-escape.db"));
    try {
      let nested: Record<string, unknown> = { leaf: "ok" };
      for (let i = 0; i < 300; i += 1) {
        nested = { $de: nested };
      }
      const bigText = "Deep nested escape fallback test payload. ".repeat(20);
      const record = {
        type: "assistant",
        uuid: "deep-de-1",
        sessionId: "deep-de-sess",
        cwd: "/workspace/deep",
        timestamp: "2026-11-02T10:00:00.000Z",
        extra: nested,
        message: {
          id: "msg_deep_de",
          role: "assistant",
          model: "claude-sonnet-4-6",
          content: [{ type: "text", text: bigText }],
        },
      };
      const jsonl = JSON.stringify(record);
      const parsed = parseClaudeSession("deep-de-sess", jsonl);
      upsertSession(db, parsed, "/tmp/deep-de.jsonl", 1, Buffer.byteLength(jsonl), "h1");

      const first = db.query("SELECT id, raw FROM message").get() as {
        id: number;
        raw: string | Uint8Array;
      };
      const expectedRaw = canonicalJson(parsed.session.messages[0]?.raw as never);
      expect(isFactoredMessageRaw(first.raw)).toBe(false);
      expect(decodeStoredMessageRaw(db, first.id, first.raw)).toBe(expectedRaw);

      // Legacy plaintext + multi-message session chunking must also succeed without throwing JsonDepthError.
      db.query("UPDATE message SET raw = ?1, raw_meta = NULL, raw_bytes = NULL WHERE id = ?2").run(
        expectedRaw,
        first.id,
      );
      for (let seq = 1; seq < 5; seq += 1) {
        const msgId = Number(
          db
            .query(
              "INSERT INTO message(session_id, seq, role, raw) VALUES (1, ?1, 'assistant', ?2)",
            )
            .run(seq, expectedRaw).lastInsertRowid,
        );
        db.query(
          "INSERT INTO block(message_id, session_id, ordinal, type, text) VALUES (?1, 1, 0, 'text', ?2)",
        ).run(msgId, bigText);
      }
      db.query("DELETE FROM sync_state WHERE key = ?1").run(SYNC_STATE_STORAGE_COMPACT_VERSION);

      const compacted = compactPendingStorage(db);
      expect(compacted.completed).toBe(true);
      expect(storageCompactionPending(db)).toBe(false);
      for (const row of db.query("SELECT id, raw FROM message ORDER BY seq").all() as {
        id: number;
        raw: string | Uint8Array;
      }[]) {
        expect(decodeStoredMessageRaw(db, row.id, row.raw)).toBe(expectedRaw);
      }
    } finally {
      closeDb(db);
    }
  });

  test("avoids quadratic subtree serialization when factoring deeply nested objects alongside a tool input", () => {
    let deep: Record<string, unknown> = { payload: "x".repeat(400_000) };
    for (let i = 0; i < 256; i += 1) {
      deep = { level: i, child: deep };
    }
    const toolInput = { command: "echo hello world with enough bytes to exceed sixty four bytes" };
    const record = {
      type: "assistant",
      uuid: "deep-perf-1",
      extra: deep,
      message: {
        role: "assistant",
        content: [{ type: "tool_use", id: "tu_perf", name: "Bash", input: toolInput }],
      },
    };
    const raw = canonicalJson(record as never);
    const blocks: FactorableBlock[] = [
      {
        ordinal: 0,
        type: "tool_use",
        text: null,
        toolInput: canonicalJson(toolInput),
        toolResult: null,
      },
    ];
    const t0 = performance.now();
    const encoded = encodeMessageRaw(raw, record as never, blocks);
    const elapsedMs = performance.now() - t0;
    expect(isFactoredMessageRaw(encoded.raw)).toBe(true);
    expect(decodeMessageRaw(encoded.raw, blocks)).toBe(raw);
    expect(elapsedMs).toBeLessThan(200);
  });

  test("readStoredMessageRaw decodes inline, factored, and chunked rows inside one snapshot and respects active transactions", () => {
    const db = openDb(join(workDir, "read-stored-snapshot.db"));
    try {
      db.exec("INSERT INTO session(id, tool, source_session_id) VALUES (1, 'claude_code', 'snap')");
      const expected: string[] = [];
      for (let i = 0; i < 6; i += 1) {
        const text = `Snapshot test message ${i} ${"shared phrasing ".repeat(15)}`;
        const raw = canonicalJson({
          type: "assistant",
          uuid: `snap-${i}`,
          sessionId: "snap",
          message: { role: "assistant", content: [{ type: "text", text }] },
        });
        expected.push(raw);
        const blocks: FactorableBlock[] = [
          { ordinal: 0, type: "text", text, toolInput: null, toolResult: null },
        ];
        const encoded = encodeMessageRaw(raw, undefined, blocks);
        const msgId = Number(
          db
            .query(
              "INSERT INTO message(session_id, seq, role, raw, raw_meta, raw_bytes) VALUES (1, ?1, 'assistant', ?2, ?3, ?4)",
            )
            .run(i, encoded.raw, encoded.rawMeta, encoded.rawBytes).lastInsertRowid,
        );
        db.query(
          "INSERT INTO block(message_id, session_id, ordinal, type, text) VALUES (?1, 1, 0, 'text', ?2)",
        ).run(msgId, text);
      }

      // Factored rows outside and inside an explicit transaction.
      expect(readStoredMessageRaw(db, 1)).toBe(expected[0] ?? "");
      expect(readStoredMessageRaw(db, 9999)).toBeNull();
      db.exec("BEGIN DEFERRED;");
      try {
        expect(readStoredMessageRaw(db, 2)).toBe(expected[1] ?? "");
        expect(db.inTransaction).toBe(true);
      } finally {
        db.exec("COMMIT;");
      }

      // Chunked rows after packing.
      expect(compactSessionRawChunks(db).compressed).toBe(6);
      for (let i = 0; i < expected.length; i += 1) {
        expect(readStoredMessageRaw(db, i + 1)).toBe(expected[i] ?? "");
      }
    } finally {
      closeDb(db);
    }
  });

  test("splits large tool_result compaction batches by byte budget with atomic cursor updates", () => {
    const db = openDb(join(workDir, "byte-budget-compact.db"));
    try {
      db.exec("INSERT INTO session(id, tool, source_session_id) VALUES (1, 'claude_code', 'bb')");
      db.exec("INSERT INTO message(id, session_id, seq, role, raw) VALUES (1, 1, 0, 'tool', '{}')");
      const twoMiB = "A".repeat(2 * 1024 * 1024);
      const ins = db.prepare(
        "INSERT INTO block(id, message_id, session_id, ordinal, type, tool_result) VALUES (?1, 1, 1, ?1, 'tool_result', ?2)",
      );
      for (let i = 1; i <= 6; i += 1) {
        ins.run(i, `${twoMiB}-${i}`);
      }
      ins.finalize();

      const cursors: number[] = [];
      const res = compactBlockToolResultStorage(db, undefined, {
        onCursor: (id) => cursors.push(id),
      });
      expect(res.compressed).toBe(6);
      // 6 * 2 MiB = 12 MiB under a 4 MiB per-tx budget must split into multiple committed batches.
      expect(cursors.length).toBeGreaterThanOrEqual(3);
      expect(cursors.at(-1)).toBe(6);
      for (let i = 1; i <= 6; i += 1) {
        const row = db
          .query("SELECT tool_result, tool_result_bytes FROM block WHERE id = ?1")
          .get(i) as { tool_result: Uint8Array; tool_result_bytes: number };
        expect(decodeBlockToolResult(row.tool_result, row.tool_result_bytes)).toBe(
          `${twoMiB}-${i}`,
        );
      }
    } finally {
      closeDb(db);
    }
  });
});

describe("SQL readers of message source records", () => {
  test("read metadata through MESSAGE_METADATA_SQL instead of the raw column", async () => {
    const root = join(import.meta.dir, "..");
    const offenders: string[] = [];
    for (const pattern of ["src/**/*.ts", "src/**/*.tsx", "scripts/**/*.ts"]) {
      for await (const file of new Bun.Glob(pattern).scan(root)) {
        const source = readFileSync(join(root, file), "utf8");
        for (const match of source.matchAll(/json_\w+\(\s*(?:\w+\.)?raw\s*[,)]/g)) {
          offenders.push(`${file}: ${match[0]}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  const toolResultLength = /\blength\(\s*(?:CAST\(\s*)?(?:(\w+)\.)?tool_result\b/gi;
  const COALESCE_OPEN = "COALESCE(";

  function bytesFallbackAlias(prefix: string): string | null {
    const open = prefix.toUpperCase().lastIndexOf(COALESCE_OPEN);
    if (open === -1 || /\w/.test(prefix[open - 1] ?? "")) return null;
    const args = prefix.slice(open + COALESCE_OPEN.length);
    if (args.includes("(") || args.includes(")")) return null;
    const parts = args.split(",");
    if (parts.length < 2 || parts.at(-1)?.trim() !== "") return null;
    const column = /^(?:(\w+)\.)?tool_result_bytes$/i.exec(parts.at(-2)?.trim() ?? "");
    return column == null ? null : (column[1] ?? "");
  }

  function unguardedToolResultLengths(source: string): string[] {
    const offenders: string[] = [];
    for (const match of source.matchAll(toolResultLength)) {
      if (bytesFallbackAlias(source.slice(0, match.index)) !== (match[1] ?? "")) {
        offenders.push(match[0]);
      }
    }
    return offenders;
  }

  test("golden rows check the recorded tool_result byte count and leave it out of the row", () => {
    const payload = "golden tool output\n".repeat(400);
    const { toolResult, toolResultBytes } = encodeBlockToolResult(payload);
    expect(toolResult).toBeInstanceOf(Uint8Array);
    expect(
      decodeGoldenRows([
        { ordinal: 0, tool_result: toolResult, tool_result_bytes: toolResultBytes },
        { ordinal: 1, tool_result: "small", tool_result_bytes: null },
      ]),
    ).toEqual([
      { ordinal: 0, tool_result: payload },
      { ordinal: 1, tool_result: "small" },
    ]);
    expect(() =>
      decodeGoldenRows([
        { tool_result: toolResult, tool_result_bytes: (toolResultBytes ?? 0) + 1 },
      ]),
    ).toThrow(/does not match recorded/);
  });

  test("the tool_result length guard only exempts a same-row tool_result_bytes fallback", () => {
    expect(
      unguardedToolResultLengths(
        "COALESCE(b.tool_result_bytes, length(CAST(b.tool_result AS BLOB)), 0)" +
          " COALESCE(t.output_bytes, rb.tool_result_bytes, length(CAST(rb.tool_result AS BLOB)), 0)" +
          " COALESCE(tool_result_bytes, length(CAST(tool_result AS BLOB)))",
      ),
    ).toEqual([]);
    expect(
      unguardedToolResultLengths(
        "SELECT tool_result_bytes, length(CAST(tool_result AS BLOB)) FROM block" +
          " COALESCE(a.tool_result_bytes, length(CAST(b.tool_result AS BLOB)))" +
          " SUM(length(tool_result))" +
          " COALESCE(f(x), tool_result_bytes, length(CAST(tool_result AS BLOB)))" +
          " XCOALESCE(tool_result_bytes, length(CAST(tool_result AS BLOB)))",
      ),
    ).toEqual([
      "length(CAST(tool_result",
      "length(CAST(b.tool_result",
      "length(tool_result",
      "length(CAST(tool_result",
      "length(CAST(tool_result",
    ]);
  });

  test("never apply SQL LIKE, GLOB, JSON, or unguarded length() directly to block.tool_result", async () => {
    const root = join(import.meta.dir, "..");
    const offenders: string[] = [];
    const forbidden = [
      /\b(?:\w+\.)?tool_result\s+(?:LIKE|GLOB)\b/gi,
      /\bjson_\w+\(\s*(?:\w+\.)?tool_result\s*[,)]/gi,
    ];
    for (const pattern of ["src/**/*.ts", "src/**/*.tsx", "scripts/**/*.ts"]) {
      for await (const file of new Bun.Glob(pattern).scan(root)) {
        const source = readFileSync(join(root, file), "utf8");
        for (const regex of forbidden) {
          for (const match of source.matchAll(regex)) {
            offenders.push(`${file}: ${match[0]}`);
          }
        }
        for (const match of unguardedToolResultLengths(source)) {
          offenders.push(`${file}: ${match}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});
