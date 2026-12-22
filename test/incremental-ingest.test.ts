import { Database } from "bun:sqlite";
import { afterAll, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import {
  appendFileSync,
  closeSync,
  fstatSync,
  futimesSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../src/config.ts";
import { contextWindowForSession } from "../src/context-window.ts";
import { closeDb, LATEST_SCHEMA_VERSION, openDb, withImmediateTransaction } from "../src/db.ts";
import { EconomicsCache } from "../src/economics-cache.ts";
import {
  ANCHOR_SAMPLE_BYTES,
  computePrefixHashFromBuffer,
  extendPrefixSamples,
  MAX_CHECKPOINT_ORPHAN_RESULT_IDS,
  MAX_CHECKPOINT_UNMATCHED_CALLS,
  parseFullForCheckpoint,
  parseFullForCheckpointFromFd,
  readSourceBuffer,
  scanLinesFromBuffer,
  scanLinesFromFd,
  sourceFileStats,
  tryIncrementalIngest,
} from "../src/incremental-ingest.ts";
import {
  INGEST_PIPELINE_REVISION,
  type IngestConfig,
  resolveSubagentParents,
  type SyncReport,
  sync,
} from "../src/ingest.ts";
import { MAX_JSON_DEPTH } from "../src/json.ts";
import type { Issue } from "../src/model.ts";
import { MODEL_USAGE_FORMAT_VERSION } from "../src/model-usage.ts";
import { getSession, search } from "../src/query.ts";
import { ReadConnection } from "../src/read-connection.ts";
import { regenerate as regenerateRecommendations } from "../src/recommendations.ts";
import { ReaderStatistics } from "../src/server/reader-statistics.ts";
import {
  applyWatchEvent,
  createSyncCoordinator,
  syncNow,
  syncStatus,
  workerSyncRunner,
} from "../src/server/sync.ts";
import { setSessionUserState } from "../src/session-user-state.ts";
import {
  claudeUnknownTypeIssues,
  createClaudeStepper,
  stepClaudeLine,
} from "../src/sources/claude.ts";
import { codexUnknownTypeIssues, createCodexStepper, stepCodexLine } from "../src/sources/codex.ts";
import {
  createPiStepper,
  piSessionFromState,
  piUnknownTypeIssues,
  stepPiLine,
} from "../src/sources/pi.ts";
import { MAX_RECORD_BYTES, printableType, RECORD_LIMIT_MESSAGE } from "../src/sources/shared.ts";
import * as stats from "../src/stats.ts";
import {
  bumpSyncStateGeneration,
  committedEconomicsWrites,
  markSyncStateCleared,
  readEconomicsSeq,
  readSyncStateGeneration,
  SYNC_STATE_DERIVED_CLEARED,
  SYNC_STATE_DERIVED_PENDING,
  SYNC_STATE_RECOMMENDATIONS_CLEARED,
  SYNC_STATE_RECOMMENDATIONS_PENDING,
  SYNC_STATE_RECOMMENDATIONS_REFRESH_SEQ,
} from "../src/sync-state.ts";
import {
  computeSessionEconomicsVectors,
  tokenEconomics,
  tokenEconomicsForSession,
} from "../src/token-economics.ts";
import { SyncStatusStore } from "../src/watch.ts";
import { assertDatabaseIntegrity, captureCanonicalSnapshot } from "./helpers/ingest-oracle.ts";

const rootDir = mkdtempSync(join(tmpdir(), "decant-incremental-unit-"));
afterAll(() => rmSync(rootDir, { recursive: true, force: true }));

let caseId = 0;
function freshCase(): { dir: string; dbPath: string; config: IngestConfig } {
  const dir = join(rootDir, `case-${++caseId}`);
  const claudeDir = join(dir, "claude");
  const codexDir = join(dir, "codex");
  const copilotDir = join(dir, "copilot");
  const piDir = join(dir, "pi");
  mkdirSync(join(claudeDir, "proj"), { recursive: true });
  mkdirSync(join(codexDir, "sessions", "2026", "11", "01"), { recursive: true });
  mkdirSync(copilotDir, { recursive: true });
  mkdirSync(join(piDir, "--work--"), { recursive: true });
  return {
    dir,
    dbPath: join(dir, "decant.db"),
    config: { claudeDir, codexDir, copilotDir, piDir },
  };
}

function claudeTurn(
  sessionId: string,
  turn: number,
  reqId: string,
  outputTokens = 40,
  extra = "",
): string {
  const sec = String(turn % 60).padStart(2, "0");
  const min = String(Math.floor(turn / 60) % 60).padStart(2, "0");
  const user = JSON.stringify({
    type: "user",
    uuid: `u-${turn}`,
    sessionId,
    cwd: "/home/dev/work/app",
    timestamp: `2026-11-01T10:${min}:${sec}.000Z`,
    message: { role: "user", content: `Prompt ${turn} ${extra}` },
  });
  const asst = JSON.stringify({
    type: "assistant",
    uuid: `a-${turn}`,
    requestId: reqId,
    sessionId,
    cwd: "/home/dev/work/app",
    timestamp: `2026-11-01T10:${min}:${sec}.500Z`,
    message: {
      id: `msg_${reqId}`,
      role: "assistant",
      model: "claude-sonnet-4-6",
      stop_reason: "end_turn",
      usage: {
        input_tokens: 100 + turn,
        output_tokens: outputTokens,
        cache_read_input_tokens: 500,
        cache_creation_input_tokens: 0,
      },
      content: [
        { type: "thinking", thinking: `Thinking on turn ${turn}` },
        { type: "text", text: `Answer ${turn} ${extra}` },
      ],
    },
  });
  return `${user}\n${asst}\n`;
}

describe("incremental ingest fast path", () => {
  test("preserves existing message and block row IDs on append for Claude, Codex, and Pi", () => {
    const { dbPath, config } = freshCase();
    const claudeFile = join(config.claudeDir, "proj", "c-inc.jsonl");
    const codexFile = join(
      config.codexDir,
      "sessions",
      "2026",
      "11",
      "01",
      "rollout-2026-11-01T10-00-00-cx-inc.jsonl",
    );
    const piFile = join(config.piDir ?? "", "--work--", "2026-11-01T10-00-00-000Z_pi-inc.jsonl");

    writeFileSync(claudeFile, claudeTurn("c-inc", 1, "req-1"));
    writeFileSync(
      codexFile,
      `${JSON.stringify({
        timestamp: "2026-11-01T10:00:00.000Z",
        type: "session_meta",
        payload: { id: "cx-inc", cwd: "/home/dev/work/app", cli_version: "0.2.0" },
      })}\n${JSON.stringify({
        timestamp: "2026-11-01T10:00:01.000Z",
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "Hello Codex" }],
        },
      })}\n${JSON.stringify({
        timestamp: "2026-11-01T10:00:02.000Z",
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "Hi there" }],
        },
      })}\n`,
    );
    writeFileSync(
      piFile,
      `${JSON.stringify({
        type: "session",
        version: 3,
        id: "pi-inc",
        timestamp: "2026-11-01T10:00:00.000Z",
        cwd: "/home/dev/work/app",
      })}\n${JSON.stringify({
        type: "message",
        id: "p1",
        timestamp: "2026-11-01T10:00:01.000Z",
        message: { role: "user", content: [{ type: "text", text: "Hello Pi" }] },
      })}\n`,
    );

    const db = openDb(dbPath);
    try {
      const first = sync(db, config);
      expect(first.ingested).toBe(3);

      const beforeMsgs = db.query("SELECT id, session_id, seq FROM message ORDER BY id").all() as {
        id: number;
        session_id: number;
        seq: number;
      }[];
      const beforeBlocks = db
        .query("SELECT id, message_id, ordinal FROM block ORDER BY id")
        .all() as { id: number; message_id: number; ordinal: number }[];

      appendFileSync(claudeFile, claudeTurn("c-inc", 2, "req-2"));
      appendFileSync(
        codexFile,
        `${JSON.stringify({
          timestamp: "2026-11-01T10:00:05.000Z",
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "Second Codex turn" }],
          },
        })}\n`,
      );
      appendFileSync(
        piFile,
        `${JSON.stringify({
          type: "message",
          id: "p2",
          parentId: "p1",
          timestamp: "2026-11-01T10:00:05.000Z",
          message: {
            role: "assistant",
            model: "claude-sonnet-4-6",
            stopReason: "stop",
            usage: { input: 50, output: 20, cacheRead: 0, cacheWrite: 0 },
            content: [{ type: "text", text: "Hi from Pi" }],
          },
        })}\n`,
      );

      const second = sync(db, config);
      expect(second.ingested).toBe(3);

      const afterMsgs = db.query("SELECT id, session_id, seq FROM message ORDER BY id").all() as {
        id: number;
        session_id: number;
        seq: number;
      }[];
      const afterBlocks = db
        .query("SELECT id, message_id, ordinal FROM block ORDER BY id")
        .all() as { id: number; message_id: number; ordinal: number }[];

      expect(afterMsgs.slice(0, beforeMsgs.length)).toEqual(beforeMsgs);
      expect(afterBlocks.slice(0, beforeBlocks.length)).toEqual(beforeBlocks);
      assertDatabaseIntegrity(db);
    } finally {
      closeDb(db);
    }
  });

  test("falls back cleanly when a Claude requestId evicted from the recent window reappears", () => {
    const { dir, dbPath, config } = freshCase();
    const claudeFile = join(config.claudeDir, "proj", "c-bloom.jsonl");
    let content = "";
    for (let i = 1; i <= 75; i += 1) {
      content += claudeTurn("c-bloom", i, `req-${i}`, 50);
    }
    writeFileSync(claudeFile, content);

    const db = openDb(dbPath);
    const freshDb = openDb(join(dir, "fresh.db"));
    try {
      expect(sync(db, config).ingested).toBe(1);

      appendFileSync(
        claudeFile,
        `${JSON.stringify({
          type: "assistant",
          uuid: "a-1-late",
          requestId: "req-1",
          sessionId: "c-bloom",
          cwd: "/home/dev/work/app",
          timestamp: "2026-11-01T10:05:00.000Z",
          message: {
            id: "msg_req-1",
            role: "assistant",
            model: "claude-sonnet-4-6",
            stop_reason: "end_turn",
            usage: {
              input_tokens: 101,
              output_tokens: 120,
              cache_read_input_tokens: 500,
              cache_creation_input_tokens: 0,
            },
            content: [{ type: "text", text: "Late streaming completion for req-1" }],
          },
        })}\n`,
      );

      expect(sync(db, config).ingested).toBe(1);
      expect(sync(freshDb, config).ingested).toBe(1);
      assertDatabaseIntegrity(db);
      expect(captureCanonicalSnapshot(db)).toEqual(captureCanonicalSnapshot(freshDb));
    } finally {
      closeDb(db);
      closeDb(freshDb);
    }
  });
});

describe("in-place diff/upsert on full rebuilds", () => {
  test("preserves unchanged message and block row IDs on Copilot appends and handles truncation", () => {
    const { dir, dbPath, config } = freshCase();
    const sessionDir = join(config.copilotDir ?? "", "cop-diff");
    mkdirSync(sessionDir, { recursive: true });
    const eventsPath = join(sessionDir, "events.jsonl");
    const sample = readFileSync(
      join(import.meta.dir, "..", "fixtures", "copilot", "sample", "events.jsonl"),
      "utf8",
    )
      .trimEnd()
      .split("\n");

    writeFileSync(eventsPath, `${sample.slice(0, 6).join("\n")}\n`);
    const db = openDb(dbPath);
    const freshDb = openDb(join(dir, "fresh.db"));
    try {
      expect(sync(db, config).ingested).toBe(1);
      const beforeMsgIds = (
        db.query("SELECT id FROM message ORDER BY seq").all() as { id: number }[]
      ).map((r) => r.id);
      const beforeBlockIds = (
        db.query("SELECT id FROM block ORDER BY message_id, ordinal").all() as { id: number }[]
      ).map((r) => r.id);
      expect(beforeMsgIds.length).toBeGreaterThan(0);

      writeFileSync(eventsPath, `${sample.join("\n")}\n`);
      expect(sync(db, config).ingested).toBe(1);
      const afterMsgIds = (
        db.query("SELECT id FROM message ORDER BY seq").all() as { id: number }[]
      ).map((r) => r.id);
      const afterBlockIds = (
        db.query("SELECT id FROM block ORDER BY message_id, ordinal").all() as { id: number }[]
      ).map((r) => r.id);
      expect(afterMsgIds.slice(0, beforeMsgIds.length)).toEqual(beforeMsgIds);
      expect(afterBlockIds.slice(0, beforeBlockIds.length)).toEqual(beforeBlockIds);
      assertDatabaseIntegrity(db);

      writeFileSync(eventsPath, `${sample.slice(0, 6).join("\n")}\n`);
      expect(sync(db, config).ingested).toBe(1);
      expect(sync(freshDb, config).ingested).toBe(1);
      assertDatabaseIntegrity(db);
      expect(captureCanonicalSnapshot(db)).toEqual(captureCanonicalSnapshot(freshDb));
    } finally {
      closeDb(db);
      closeDb(freshDb);
    }
  });
});

describe("serve watch & cache incremental helpers", () => {
  test("ReaderStatistics.onCompleted reloads only when sqlite_stat1 changed", () => {
    let stored = "initial-stat";
    let reloads = 0;
    const stats = new ReaderStatistics({
      stored: () => stored,
      reload: () => {
        reloads += 1;
      },
    });
    stats.onCompleted();
    expect(reloads).toBe(0);
    stored = "updated-stat";
    stats.onCompleted();
    expect(reloads).toBe(1);
    stats.onCompleted();
    expect(reloads).toBe(1);
  });

  test("EconomicsCache.refreshSessions updates in place without spawning a full rebuild", async () => {
    const { dbPath, config } = freshCase();
    const claudeFile = join(config.claudeDir, "proj", "c-econ.jsonl");
    writeFileSync(claudeFile, claudeTurn("c-econ", 1, "req-1", 40));

    const db = openDb(dbPath);
    try {
      expect(sync(db, config).ingested).toBe(1);
      const sessionId = (db.query("SELECT id FROM session LIMIT 1").get() as { id: number }).id;
      let rebuilds = 0;
      const cache = new EconomicsCache({ dbPath, db, onRebuilt: () => rebuilds++ });
      try {
        const before = await cache.get();
        expect(before).toEqual(tokenEconomics(db));

        const versionBefore = cache.dataVersion();
        const writesBefore = committedEconomicsWrites(db);
        appendFileSync(claudeFile, claudeTurn("c-econ", 2, "req-2", 120));
        expect(sync(db, config).ingested).toBe(1);
        const ownWrites = committedEconomicsWrites(db) - writesBefore;
        expect(ownWrites).toBeGreaterThan(0);

        cache.refreshSessions([sessionId], versionBefore, ownWrites);
        await cache.settled();
        const after = await cache.get();
        await cache.settled();
        expect(rebuilds).toBe(0);
        expect(after).toEqual(tokenEconomics(db));
        expect(after.totals.generation_tokens).toBeGreaterThan(before.totals.generation_tokens);
      } finally {
        cache.dispose();
        await cache.settled();
      }
    } finally {
      closeDb(db);
    }
  });

  test("targeted watch candidatePaths ingests only the named file and defers recommendations until sweep", () => {
    const { dbPath, config } = freshCase();
    const fileA = join(config.claudeDir, "proj", "c-a.jsonl");
    const fileB = join(config.claudeDir, "proj", "c-b.jsonl");
    writeFileSync(fileA, claudeTurn("c-a", 1, "req-a1"));
    writeFileSync(fileB, claudeTurn("c-b", 1, "req-b1"));

    const db = openDb(dbPath);
    try {
      expect(sync(db, config).ingested).toBe(2);

      appendFileSync(fileA, claudeTurn("c-a", 2, "req-a2"));
      appendFileSync(fileB, claudeTurn("c-b", 2, "req-b2"));

      const changed: number[] = [];
      const targeted = sync(db, config, undefined, undefined, {
        candidatePaths: [fileA],
        deferDerivedRefresh: true,
        onSessionChanged: (id) => changed.push(id),
      });
      expect(targeted.scanned).toBe(1);
      expect(targeted.ingested).toBe(1);
      expect(changed.length).toBe(1);

      const sweep = sync(db, config);
      expect(sweep.scanned).toBe(2);
      expect(sweep.ingested).toBe(1);
      expect(sweep.skipped).toBe(1);
    } finally {
      closeDb(db);
    }
  });

  describe("Claude metadata beside an unchanged transcript", () => {
    function seedSubagent() {
      const { dir, dbPath, config } = freshCase();
      const subagents = join(config.claudeDir, "proj", "root", "subagents");
      mkdirSync(subagents, { recursive: true });
      const transcript = join(subagents, "agent-a.jsonl");
      const sidecar = join(subagents, "agent-a.meta.json");
      writeFileSync(transcript, claudeTurn("root", 1, "req-1"));
      writeFileSync(sidecar, JSON.stringify({ agentType: "explorer" }));
      const longAgo = new Date("2026-01-01T00:00:00Z");
      utimesSync(sidecar, longAgo, longAgo);
      const db = openDb(dbPath);
      expect(sync(db, config).ingested).toBe(1);
      const session = () =>
        db.query("SELECT id, agent_type FROM session").get() as { id: number; agent_type: string };
      return { dir, config, db, transcript, sidecar, session, longAgo };
    }

    test("a targeted sync naming the metadata file re-reads its transcript's session", () => {
      const { config, db, sidecar, session, longAgo } = seedSubagent();
      try {
        const { id } = session();
        writeFileSync(sidecar, JSON.stringify({ agentType: "reviewer" }));
        utimesSync(sidecar, longAgo, longAgo);
        const options = { candidatePaths: [sidecar], deferDerivedRefresh: true };
        expect(sync(db, config, undefined, undefined, options)).toMatchObject({
          scanned: 1,
          ingested: 1,
        });
        expect(session()).toEqual({ id, agent_type: "reviewer" });
        expect(sync(db, config, undefined, undefined, options)).toMatchObject({
          scanned: 1,
          ingested: 0,
          skipped: 1,
        });
      } finally {
        closeDb(db);
      }
    });

    test("naming a transcript and its metadata file scans the transcript once", () => {
      const { config, db, transcript, sidecar, session } = seedSubagent();
      try {
        appendFileSync(transcript, claudeTurn("root", 2, "req-2"));
        writeFileSync(sidecar, JSON.stringify({ agentType: "reviewer" }));
        expect(
          sync(db, config, undefined, undefined, {
            candidatePaths: [transcript, sidecar],
            deferDerivedRefresh: true,
          }),
        ).toMatchObject({ scanned: 1, ingested: 1 });
        expect(session().agent_type).toBe("reviewer");
      } finally {
        closeDb(db);
      }
    });

    test("a full scan picks up metadata changed since the last ingest, once", () => {
      const { config, db, sidecar, session } = seedSubagent();
      try {
        expect(sync(db, config)).toMatchObject({ ingested: 0, skipped: 1 });
        writeFileSync(sidecar, JSON.stringify({ agentType: "reviewer" }));
        expect(sync(db, config)).toMatchObject({ ingested: 1, skipped: 0 });
        expect(session().agent_type).toBe("reviewer");
        expect(sync(db, config)).toMatchObject({ ingested: 0, skipped: 1 });
      } finally {
        closeDb(db);
      }
    });

    test("removed or half-written metadata keeps what the archive has", () => {
      const { config, db, sidecar, session } = seedSubagent();
      try {
        const options = { candidatePaths: [sidecar], deferDerivedRefresh: true };
        writeFileSync(sidecar, '{"agentType":');
        expect(sync(db, config, undefined, undefined, options)).toMatchObject({ skipped: 1 });
        expect(sync(db, config)).toMatchObject({ skipped: 1 });
        rmSync(sidecar);
        expect(sync(db, config, undefined, undefined, options)).toMatchObject({ skipped: 1 });
        expect(sync(db, config)).toMatchObject({ skipped: 1 });
        expect(session().agent_type).toBe("explorer");
      } finally {
        closeDb(db);
      }
    });

    test.each([
      ["cannot be read", null],
      ["is half-written", '{"agentType":'],
    ])("a changed transcript keeps its archived metadata when the file %s", (_name, torn) => {
      const { config, db, transcript, sidecar, session } = seedSubagent();
      const read = fs.readFileSync;
      let failures = 0;
      const spy = spyOn(fs, "readFileSync").mockImplementation(((...args: [string]) => {
        if (args[0] !== sidecar) {
          return read(...args);
        }
        failures += 1;
        if (torn == null) {
          throw Object.assign(new Error("busy"), { code: "EBUSY" });
        }
        return torn;
      }) as typeof fs.readFileSync);
      try {
        appendFileSync(transcript, claudeTurn("root", 2, "req-2"));
        expect(sync(db, config)).toMatchObject({ ingested: 1 });
        expect(failures).toBeGreaterThan(0);
        expect(session().agent_type).toBe("explorer");
      } finally {
        spy.mockRestore();
      }
      try {
        expect(sync(db, config)).toMatchObject({ ingested: 0, skipped: 1 });
        appendFileSync(transcript, claudeTurn("root", 3, "req-3"));
        expect(sync(db, config)).toMatchObject({ ingested: 1 });
        expect(session().agent_type).toBe("explorer");
      } finally {
        closeDb(db);
      }
    });

    test("a full scan recovers metadata written while its transcript was being ingested", () => {
      const { config, db, transcript, sidecar, session } = seedSubagent();
      const read = fs.readFileSync;
      let raced = false;
      let racedAt = 0;
      const spy = spyOn(fs, "readFileSync").mockImplementation(((...args: [string]) => {
        const data = read(...args);
        if (args[0] === sidecar && !raced) {
          raced = true;
          writeFileSync(sidecar, JSON.stringify({ agentType: "reviewer" }));
          racedAt = Math.trunc(Date.now() / 1000);
          Bun.sleepSync(1_100);
        }
        return data;
      }) as typeof fs.readFileSync);
      try {
        appendFileSync(transcript, claudeTurn("root", 2, "req-2"));
        expect(sync(db, config)).toMatchObject({ ingested: 1 });
        expect(raced).toBe(true);
        const { startedAt } = db
          .query(
            "SELECT unixepoch(last_ingested_at) AS startedAt FROM ingest_source WHERE path = ?1",
          )
          .get(transcript) as { startedAt: number };
        expect(startedAt).toBeLessThanOrEqual(racedAt);
        expect(session().agent_type).toBe("explorer");
        expect(sync(db, config)).toMatchObject({ ingested: 1 });
        expect(session().agent_type).toBe("reviewer");
      } finally {
        spy.mockRestore();
        closeDb(db);
      }
    });

    test("a full scan recovers metadata that a slow retry could not read", () => {
      const { config, db, transcript, sidecar, session } = seedSubagent();
      writeFileSync(sidecar, JSON.stringify({ agentType: "reviewer" }));
      const now = Date.now;
      let clockOffset = 0;
      const clock = spyOn(Date, "now").mockImplementation(() => now() + clockOffset);
      const read = fs.readFileSync;
      let reads = 0;
      const spy = spyOn(fs, "readFileSync").mockImplementation(((...args: [string]) => {
        if (args[0] !== sidecar) {
          return read(...args);
        }
        reads += 1;
        if (reads === 2) {
          throw Object.assign(new Error("busy"), { code: "EBUSY" });
        }
        const data = read(...args);
        if (reads === 1) {
          writeFileSync(sidecar, JSON.stringify({ agentType: "planner" }));
          appendFileSync(transcript, claudeTurn("root", 2, "req-2"));
          clockOffset = 10_000;
        }
        return data;
      }) as typeof fs.readFileSync);
      try {
        expect(sync(db, config)).toMatchObject({ ingested: 1 });
        expect(reads).toBe(2);
        expect(session().agent_type).toBe("reviewer");
        expect(sync(db, config)).toMatchObject({ ingested: 1 });
        expect(session().agent_type).toBe("planner");
      } finally {
        spy.mockRestore();
        clock.mockRestore();
        closeDb(db);
      }
    });

    test("metadata truncated after it was validated is not lost", () => {
      const { config, db, sidecar, session } = seedSubagent();
      writeFileSync(sidecar, JSON.stringify({ agentType: "reviewer" }));
      const read = fs.readFileSync;
      const spy = spyOn(fs, "readFileSync").mockImplementation(((...args: [string]) => {
        const data = read(...args);
        if (args[0] === sidecar) {
          writeFileSync(sidecar, '{"agentType":');
        }
        return data;
      }) as typeof fs.readFileSync);
      try {
        expect(
          sync(db, config, undefined, undefined, {
            candidatePaths: [sidecar],
            deferDerivedRefresh: true,
          }),
        ).toMatchObject({ ingested: 1 });
        expect(session().agent_type).toBe("reviewer");
      } finally {
        spy.mockRestore();
        closeDb(db);
      }
    });

    for (const replacement of ["an array", "a symlink"]) {
      test(`metadata replaced by ${replacement} after it was validated is not read again`, () => {
        const { dir, config, db, sidecar, session } = seedSubagent();
        const outside = join(dir, "outside.meta.json");
        writeFileSync(outside, JSON.stringify({ agentType: "outside" }));
        writeFileSync(sidecar, JSON.stringify({ agentType: "reviewer" }));
        const read = fs.readFileSync;
        let replaced = false;
        const spy = spyOn(fs, "readFileSync").mockImplementation(((...args: [string]) => {
          const data = read(...args);
          if (args[0] === sidecar && !replaced) {
            replaced = true;
            rmSync(sidecar);
            if (replacement === "a symlink") {
              symlinkSync(outside, sidecar);
            } else {
              writeFileSync(sidecar, "[]");
            }
          }
          return data;
        }) as typeof fs.readFileSync);
        try {
          expect(sync(db, config)).toMatchObject({ ingested: 1 });
          expect(replaced).toBe(true);
          expect(session().agent_type).toBe("reviewer");
          expect(sync(db, config)).toMatchObject({ ingested: 0 });
          expect(session().agent_type).toBe("reviewer");
        } finally {
          spy.mockRestore();
          closeDb(db);
        }
      });
    }

    test("metadata nested too deeply does not stop other transcripts from syncing", () => {
      const { config, db, transcript, sidecar, session } = seedSubagent();
      const nested = (depth: number) =>
        `{"agentType":"reviewer","unused":${"[".repeat(depth)}0${"]".repeat(depth)}}`;
      try {
        for (const depth of [MAX_JSON_DEPTH, MAX_JSON_DEPTH + 1, 200_000]) {
          writeFileSync(sidecar, nested(depth));
          expect(
            sync(db, config, undefined, undefined, {
              candidatePaths: [sidecar],
              deferDerivedRefresh: true,
            }),
          ).toMatchObject({ ingested: 0, failed: 0 });
          const other = join(config.claudeDir, "proj", `other-${depth}.jsonl`);
          writeFileSync(other, claudeTurn(`other-${depth}`, 1, `req-${depth}`));
          expect(sync(db, config)).toMatchObject({ ingested: 1, failed: 0 });
          expect(session().agent_type).toBe("explorer");
        }
        for (const depth of [MAX_JSON_DEPTH - 1, MAX_JSON_DEPTH - 2, MAX_JSON_DEPTH - 3]) {
          writeFileSync(sidecar, nested(depth));
          appendFileSync(transcript, claudeTurn("root", depth, `req-near-${depth}`));
          expect(sync(db, config)).toMatchObject({ ingested: 1, failed: 0 });
          expect(session().agent_type).toBe("reviewer");
        }
      } finally {
        closeDb(db);
      }
    });

    test("a full scan recovers metadata stamped just before the read started", () => {
      const { config, db, transcript, sidecar, session } = seedSubagent();
      try {
        const { startedAt } = db
          .query(
            "SELECT unixepoch(last_ingested_at) AS startedAt FROM ingest_source WHERE path = ?1",
          )
          .get(transcript) as { startedAt: number };
        writeFileSync(sidecar, JSON.stringify({ agentType: "reviewer" }));
        utimesSync(sidecar, startedAt - 0.01, startedAt - 0.01);
        expect(sync(db, config)).toMatchObject({ ingested: 1 });
        expect(session().agent_type).toBe("reviewer");
      } finally {
        closeDb(db);
      }
    });

    test("a transcript too large to checkpoint is re-read once per metadata change", () => {
      const { config, db, transcript, sidecar, session } = seedSubagent();
      try {
        appendFileSync(
          transcript,
          `${JSON.stringify({
            type: "assistant",
            uuid: "a-many",
            requestId: "req-many",
            sessionId: "root",
            timestamp: "2026-11-01T10:05:00.000Z",
            message: {
              role: "assistant",
              content: Array.from({ length: MAX_CHECKPOINT_UNMATCHED_CALLS + 1 }, (_, i) => ({
                type: "tool_use",
                id: `call-${i}`,
                name: "Read",
                input: {},
              })),
            },
          })}\n`,
        );
        expect(sync(db, config).ingested).toBe(1);
        expect(db.query("SELECT COUNT(*) AS n FROM ingest_checkpoint").get()).toEqual({ n: 0 });
        writeFileSync(sidecar, JSON.stringify({ agentType: "reviewer" }));
        const tomorrow = new Date(Date.now() + 86_400_000);
        utimesSync(sidecar, tomorrow, tomorrow);
        expect([1, 2, 3].map(() => sync(db, config).ingested)).toEqual([1, 0, 0]);
        expect(session().agent_type).toBe("reviewer");
      } finally {
        closeDb(db);
      }
    });

    test("changed metadata leaves a deleted session alone", () => {
      const { config, db, sidecar, session } = seedSubagent();
      try {
        expect(setSessionUserState(db, session().id, "deleted")).toBe(true);
        writeFileSync(sidecar, JSON.stringify({ agentType: "reviewer" }));
        let tombstoned = 0;
        const report = sync(db, config, undefined, undefined, {
          onTombstoned: () => {
            tombstoned += 1;
          },
        });
        expect(report).toMatchObject({ ingested: 0, skipped: 1 });
        expect(tombstoned).toBe(0);
        expect(session()).toBeNull();
      } finally {
        closeDb(db);
      }
    });

    test("a metadata symlink does not re-ingest an unchanged transcript", () => {
      const { dir, config, db, sidecar, session } = seedSubagent();
      try {
        const outside = join(dir, "outside.meta.json");
        writeFileSync(outside, JSON.stringify({ agentType: "outside" }));
        rmSync(sidecar);
        symlinkSync(outside, sidecar);
        const options = { candidatePaths: [sidecar], deferDerivedRefresh: true };
        expect(sync(db, config, undefined, undefined, options)).toMatchObject({ skipped: 1 });
        expect(sync(db, config)).toMatchObject({ skipped: 1 });
        expect(session().agent_type).toBe("explorer");
      } finally {
        closeDb(db);
      }
    });

    test("an ATIF document named like metadata syncs from a root inside the Claude root", () => {
      const { config, db } = seedSubagent();
      try {
        const atifDir = join(config.claudeDir, "atif");
        mkdirSync(atifDir);
        const document = join(atifDir, "run.meta.json");
        writeFileSync(
          document,
          readFileSync(join(import.meta.dir, "..", "fixtures", "atif", "embedded.atif.json")),
        );
        expect(
          sync(db, { ...config, atifDir }, undefined, undefined, { candidatePaths: [document] }),
        ).toMatchObject({ scanned: 1, ingested: 1 });
      } finally {
        closeDb(db);
      }
    });

    test("an ATIF document that shares a transcript's name syncs with it", () => {
      const { config, db, transcript, sidecar } = seedSubagent();
      try {
        writeFileSync(
          sidecar,
          readFileSync(join(import.meta.dir, "..", "fixtures", "atif", "embedded.atif.json")),
        );
        const atifDir = join(transcript, "..");
        expect(
          sync(db, { ...config, atifDir }, undefined, undefined, { candidatePaths: [sidecar] })
            .scanned,
        ).toBe(2);
        expect(
          db.query("SELECT COUNT(*) AS n FROM ingest_source WHERE path = ?1").get(sidecar),
        ).toEqual({ n: 1 });
      } finally {
        closeDb(db);
      }
    });

    test("metadata without a transcript scans nothing", () => {
      const { config, db, sidecar } = seedSubagent();
      try {
        const lone = sidecar.replace("agent-a", "agent-b");
        writeFileSync(lone, JSON.stringify({ agentType: "reviewer" }));
        expect(sync(db, config, undefined, undefined, { candidatePaths: [lone] })).toMatchObject({
          scanned: 0,
          failed: 0,
        });
      } finally {
        closeDb(db);
      }
    });
  });

  test("materialized session reply_count, tool_call_count, and search_count match SQL fallback across appends", () => {
    const { dbPath, config } = freshCase();
    const claudeFile = join(config.claudeDir, "proj", "c-counts.jsonl");
    writeFileSync(
      claudeFile,
      `${claudeTurn("c-counts", 1, "req-1")}${JSON.stringify({
        type: "assistant",
        uuid: "a-grep",
        requestId: "req-2",
        sessionId: "c-counts",
        cwd: "/home/dev/work/app",
        timestamp: "2026-11-01T10:00:05.000Z",
        message: {
          id: "msg_req-2",
          role: "assistant",
          model: "claude-sonnet-4-6",
          stop_reason: "tool_use",
          usage: { input_tokens: 100, output_tokens: 20 },
          content: [{ type: "tool_use", id: "tu-grep-1", name: "Grep", input: { pattern: "foo" } }],
        },
      })}\n`,
    );

    const db = openDb(dbPath);
    try {
      expect(sync(db, config).ingested).toBe(1);
      const id = (db.query("SELECT id FROM session LIMIT 1").get() as { id: number }).id;
      const before = db
        .query("SELECT reply_count, tool_call_count, search_count FROM session WHERE id = ?1")
        .get(id) as { reply_count: number; tool_call_count: number; search_count: number };
      expect(before).toEqual({ reply_count: 2, tool_call_count: 1, search_count: 1 });
      expect(getSession(db, id)?.totals).toEqual({ reply_count: 2, tool_call_count: 1 });

      appendFileSync(
        claudeFile,
        `${JSON.stringify({
          type: "assistant",
          uuid: "a-bash",
          requestId: "req-3",
          sessionId: "c-counts",
          cwd: "/home/dev/work/app",
          timestamp: "2026-11-01T10:00:10.000Z",
          message: {
            id: "msg_req-3",
            role: "assistant",
            model: "claude-sonnet-4-6",
            stop_reason: "tool_use",
            usage: { input_tokens: 100, output_tokens: 20 },
            content: [
              {
                type: "tool_use",
                id: "tu-bash-1",
                name: "Bash",
                input: { command: "rg needle src/ && git grep other" },
              },
            ],
          },
        })}\n`,
      );
      expect(sync(db, config).ingested).toBe(1);
      const after = db
        .query("SELECT reply_count, tool_call_count, search_count FROM session WHERE id = ?1")
        .get(id) as { reply_count: number; tool_call_count: number; search_count: number };
      expect(after).toEqual({ reply_count: 3, tool_call_count: 2, search_count: 3 });
      expect(getSession(db, id)?.totals).toEqual({ reply_count: 3, tool_call_count: 2 });

      db.run("UPDATE session SET reply_count = NULL, tool_call_count = NULL WHERE id = ?1", [id]);
      expect(getSession(db, id)?.totals).toEqual({ reply_count: 3, tool_call_count: 2 });
    } finally {
      closeDb(db);
    }
  });

  test("ReadConnection skips reopening when sqlite_stat1 did not change", async () => {
    const { dbPath, config } = freshCase();
    const claudeFile = join(config.claudeDir, "proj", "c-rc.jsonl");
    writeFileSync(claudeFile, claudeTurn("c-rc", 1, "req-1"));
    const writer = openDb(dbPath);
    const reader = new ReadConnection(dbPath);
    try {
      expect(sync(writer, config).ingested).toBe(1);
      const firstHandle = await reader.use((db) => db);
      reader.reloadStatistics();
      const secondHandle = await reader.use((db) => db);
      expect(secondHandle).toBe(firstHandle);

      writer.exec("ANALYZE");
      reader.reloadStatistics();
      const thirdHandle = await reader.use((db) => db);
      expect(thirdHandle).not.toBe(firstHandle);
    } finally {
      reader.close();
      closeDb(writer);
    }
  });
});

describe("Sol review regression coverage (F1-F13)", () => {
  test("F1: concurrent writer advancing checkpoint does not duplicate appended messages", () => {
    const { dir, dbPath, config } = freshCase();
    const file = join(config.claudeDir, "proj", "c-f1.jsonl");
    writeFileSync(file, claudeTurn("c-f1", 1, "req-1"));

    const dbA = openDb(dbPath);
    const dbB = openDb(dbPath);
    const freshDb = openDb(join(dir, "fresh.db"));
    try {
      expect(sync(dbA, config).ingested).toBe(1);
      const prior = dbA
        .query("SELECT size, mtime, session_id FROM ingest_source WHERE path = ?1")
        .get(file) as { size: number; mtime: number; session_id: number };

      appendFileSync(file, claudeTurn("c-f1", 2, "req-2"));
      const fd = openSync(file, "r");
      try {
        const stats = fstatSync(fd);
        expect(sync(dbB, config).ingested).toBe(1);

        const res = tryIncrementalIngest({
          db: dbA,
          fd,
          stats,
          sourcePath: file,
          tool: "claude_code",
          archived: false,
          priorSize: prior.size,
          priorMtime: prior.mtime,
          priorSessionId: prior.session_id,
          ingestRevision: INGEST_PIPELINE_REVISION,
          expectedRevision: INGEST_PIPELINE_REVISION,
          sidecarMeta: null,
          codexTitles: new Map(),
        });
        expect(res.kind).toBe("skipped");
      } finally {
        closeSync(fd);
      }

      expect(sync(freshDb, config).ingested).toBe(1);
      assertDatabaseIntegrity(dbA);
      expect(captureCanonicalSnapshot(dbA)).toEqual(captureCanonicalSnapshot(freshDb));
    } finally {
      closeDb(dbA);
      closeDb(dbB);
      closeDb(freshDb);
    }
  });

  test("F2: same-size rewrite outside sampled prefix regions with newer mtime re-parses and updates FTS", () => {
    const { dir, dbPath, config } = freshCase();
    const file = join(config.claudeDir, "proj", "c-f2.jsonl");
    const padA = "A".repeat(45_000);
    const padB = "B".repeat(45_000);
    const makeLine = (seq: number, body: string) =>
      `${JSON.stringify({
        type: "user",
        uuid: `u-${seq}`,
        sessionId: "c-f2",
        cwd: "/home/dev/work/app",
        timestamp: `2026-11-01T10:00:${String(seq).padStart(2, "0")}.000Z`,
        message: { role: "user", content: body },
      })}\n`;
    const middleBefore = "OLD_TOKEN_UNIQ_0001";
    const middleAfter = "NEW_TOKEN_UNIQ_9999";
    const before =
      makeLine(1, padA) +
      makeLine(2, `middle ${middleBefore} ${"C".repeat(10_000)}`) +
      makeLine(3, padB) +
      makeLine(4, padA) +
      makeLine(5, padB);
    const after = before.replace(middleBefore, middleAfter);
    expect(Buffer.byteLength(before)).toBe(Buffer.byteLength(after));
    expect(Buffer.byteLength(before)).toBeGreaterThan(180_000);

    writeFileSync(file, before);
    const db = openDb(dbPath);
    const freshDb = openDb(join(dir, "fresh.db"));
    try {
      expect(sync(db, config).ingested).toBe(1);
      expect(search(db, middleBefore).length).toBeGreaterThan(0);

      writeFileSync(file, after);
      const bumped = new Date(Date.now() + 5_000);
      utimesSync(file, bumped, bumped);

      expect(sync(db, config).ingested).toBe(1);
      expect(search(db, middleAfter).length).toBeGreaterThan(0);
      expect(search(db, middleBefore).length).toBe(0);

      expect(sync(freshDb, config).ingested).toBe(1);
      assertDatabaseIntegrity(db);
      expect(captureCanonicalSnapshot(db)).toEqual(captureCanonicalSnapshot(freshDb));
    } finally {
      closeDb(db);
      closeDb(freshDb);
    }
  });

  test("F3: targeted watch candidatePaths enforces source root rules and skips symlinks", () => {
    const { dir, dbPath, config } = freshCase();
    const nonTranscript = join(config.codexDir, "sessions", "non-transcript.jsonl");
    writeFileSync(nonTranscript, claudeTurn("should-not-ingest", 1, "req-1"));

    const outside = join(dir, "outside.jsonl");
    writeFileSync(outside, claudeTurn("outside-symlink", 1, "req-2"));
    const linked = join(config.claudeDir, "proj", "linked.jsonl");
    symlinkSync(outside, linked);

    const db = openDb(dbPath);
    try {
      const report = sync(db, config, undefined, undefined, {
        candidatePaths: [nonTranscript, linked],
        deferDerivedRefresh: true,
      });
      expect(report.scanned).toBe(0);
      expect(report.ingested).toBe(0);
      expect((db.query("SELECT COUNT(*) AS n FROM session").get() as { n: number }).n).toBe(0);
    } finally {
      closeDb(db);
    }
  });

  test("F4: cross-session billed_request transfer updates both sessions in EconomicsCache and rejects stale dataVersion", async () => {
    const { dbPath, config } = freshCase();
    const original = join(config.claudeDir, "proj", "c-orig.jsonl");
    const branch = join(config.claudeDir, "proj", "c-branch.jsonl");
    const sharedAssistant = (sessionId: string, forkedFrom?: string) =>
      `${JSON.stringify({
        type: "user",
        uuid: `u-${sessionId}`,
        sessionId,
        cwd: "/home/dev/work/app",
        timestamp: forkedFrom != null ? "2026-11-01T10:05:00.000Z" : "2026-11-01T10:00:00.000Z",
        ...(forkedFrom != null ? { forkedFrom: { sessionId: forkedFrom } } : {}),
        message: { role: "user", content: "Shared turn" },
      })}\n${JSON.stringify({
        type: "assistant",
        uuid: `a-${sessionId}`,
        requestId: "req-shared-1",
        sessionId,
        cwd: "/home/dev/work/app",
        timestamp: "2026-11-01T10:00:02.000Z",
        ...(forkedFrom != null ? { forkedFrom: { sessionId: forkedFrom } } : {}),
        message: {
          id: "msg_shared_f4",
          role: "assistant",
          model: "claude-sonnet-4-6",
          stop_reason: "end_turn",
          usage: {
            input_tokens: 100,
            output_tokens: 20,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
          },
          content: [{ type: "text", text: "Answer" }],
        },
      })}\n`;

    writeFileSync(branch, sharedAssistant("c-branch", "c-orig"));
    const db = openDb(dbPath);
    try {
      expect(sync(db, config).ingested).toBe(1);
      let rebuilds = 0;
      const cache = new EconomicsCache({ dbPath, db, onRebuilt: () => rebuilds++ });
      try {
        const before = await cache.get();
        expect(before).toEqual(tokenEconomics(db));

        writeFileSync(original, sharedAssistant("c-orig"));
        const changed: number[] = [];
        const versionBefore = cache.dataVersion();
        const writesBefore = committedEconomicsWrites(db);
        const report = sync(db, config, undefined, undefined, {
          onSessionChanged: (id) => changed.push(id),
        });
        expect(report.ingested).toBe(1);
        expect(new Set(changed).size).toBe(2);
        const ownWrites = committedEconomicsWrites(db) - writesBefore;

        cache.refreshSessions(changed, versionBefore, ownWrites);
        await cache.settled();
        expect(rebuilds).toBe(0);
        expect(await cache.get()).toEqual(tokenEconomics(db));

        cache.refreshSessions(changed, (versionBefore ?? 0) - 999, 0);
        await cache.settled();
        expect(rebuilds).toBe(1);
        expect(await cache.get()).toEqual(tokenEconomics(db));
      } finally {
        cache.dispose();
        await cache.settled();
      }
    } finally {
      closeDb(db);
    }
  });

  test("F5 & F8: Codex model switch and usage restamp keep checkpoint model_usage and context_window in sync", () => {
    const { dir, dbPath, config } = freshCase();
    const codexFile = join(
      config.codexDir,
      "sessions",
      "2026",
      "11",
      "01",
      "rollout-2026-11-01T10-00-00-cx-f5f8.jsonl",
    );
    writeFileSync(
      codexFile,
      `${JSON.stringify({
        timestamp: "2026-11-01T10:00:00.000Z",
        type: "session_meta",
        payload: { id: "cx-f5f8", cwd: "/home/dev/work/app", cli_version: "0.2.0" },
      })}\n${JSON.stringify({
        timestamp: "2026-11-01T10:00:01.000Z",
        type: "turn_context",
        payload: { model: "gpt-5.4" },
      })}\n${JSON.stringify({
        timestamp: "2026-11-01T10:00:02.000Z",
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "One" }],
        },
      })}\n${JSON.stringify({
        timestamp: "2026-11-01T10:00:03.000Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            total_token_usage: {
              input_tokens: 1000,
              output_tokens: 50,
              cached_input_tokens: 0,
              reasoning_output_tokens: 0,
            },
            last_token_usage: {
              input_tokens: 1000,
              output_tokens: 50,
              cached_input_tokens: 0,
              reasoning_output_tokens: 0,
            },
          },
        },
      })}\n`,
    );

    const db = openDb(dbPath);
    const freshDb = openDb(join(dir, "fresh.db"));
    try {
      expect(sync(db, config).ingested).toBe(1);

      appendFileSync(
        codexFile,
        `${JSON.stringify({
          timestamp: "2026-11-01T10:00:04.000Z",
          type: "turn_context",
          payload: { model: "gpt-5.4-mini" },
        })}\n${JSON.stringify({
          timestamp: "2026-11-01T10:00:05.000Z",
          type: "event_msg",
          payload: {
            type: "token_count",
            info: {
              total_token_usage: {
                input_tokens: 10,
                output_tokens: 50,
                cached_input_tokens: 0,
                reasoning_output_tokens: 0,
              },
              last_token_usage: {
                input_tokens: 10,
                output_tokens: 50,
                cached_input_tokens: 0,
                reasoning_output_tokens: 0,
              },
            },
          },
        })}\n`,
      );
      expect(sync(db, config).ingested).toBe(1);

      appendFileSync(
        codexFile,
        `${JSON.stringify({
          timestamp: "2026-11-01T10:00:06.000Z",
          type: "event_msg",
          payload: { type: "context_compacted" },
        })}\n${JSON.stringify({
          timestamp: "2026-11-01T10:00:07.000Z",
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "Follow up" }],
          },
        })}\n`,
      );
      expect(sync(db, config).ingested).toBe(1);
      expect(sync(freshDb, config).ingested).toBe(1);
      assertDatabaseIntegrity(db);
      expect(captureCanonicalSnapshot(db)).toEqual(captureCanonicalSnapshot(freshDb));
    } finally {
      closeDb(db);
      closeDb(freshDb);
    }
  });

  test("F6: deferred derived work persists across connection close and final-file cancel is honored", () => {
    const { dbPath, config } = freshCase();
    const file = join(config.claudeDir, "proj", "c-f6.jsonl");
    writeFileSync(file, claudeTurn("c-f6", 1, "req-1"));

    const db1 = openDb(dbPath);
    const cancel = { aborted: false };
    try {
      const report = sync(db1, config, cancel, (p) => {
        if (p.scanned >= p.total && p.total > 0) {
          cancel.aborted = true;
        }
      });
      expect(report.ingested).toBe(1);
      expect(report.cancelled).toBe(true);
      expect((db1.query("SELECT COUNT(*) AS n FROM recommendation").get() as { n: number }).n).toBe(
        0,
      );
    } finally {
      closeDb(db1);
    }

    const db2 = openDb(dbPath);
    try {
      const report = sync(db2, config);
      expect(report.ingested).toBe(0);
      expect(report.skipped).toBe(1);
      expect(
        (db2.query("SELECT COUNT(*) AS n FROM recommendation").get() as { n: number }).n,
      ).toBeGreaterThan(0);
    } finally {
      closeDb(db2);
    }
  });

  test("F7: SyncCoordinator queues manual or disjoint runs instead of coalescing onto a narrower watch run", async () => {
    const { dbPath, config } = freshCase();
    const fullConfig = { ...config, dbPath } as Config;
    const gate = Promise.withResolvers<void>();
    const calls: (readonly string[] | undefined)[] = [];
    const coordinator = createSyncCoordinator(async (_cfg, _cancel, _onProgress, syncOpts) => {
      calls.push(syncOpts?.candidatePaths);
      if (calls.length === 1) {
        await gate.promise;
      }
      return {
        scanned: syncOpts?.candidatePaths?.length ?? 99,
        ingested: 1,
        skipped: 0,
        issues: 0,
        issuesByCode: {},
        failed: 0,
        cancelled: false,
      } satisfies SyncReport;
    });

    try {
      const watchHandle = coordinator.runWithOwnership(fullConfig, undefined, undefined, {
        candidatePaths: ["/a.jsonl"],
        deferDerivedRefresh: true,
      });
      const manualHandle = coordinator.runWithOwnership(
        fullConfig,
        undefined,
        undefined,
        undefined,
      );
      expect(manualHandle.owned).toBe(true);
      gate.resolve();
      const [watchReport, manualReport] = await Promise.all([
        watchHandle.promise,
        manualHandle.promise,
      ]);
      expect(watchReport.scanned).toBe(1);
      expect(manualReport.scanned).toBe(99);
      expect(calls).toEqual([["/a.jsonl"], undefined]);
    } finally {
      await coordinator.close();
    }
  });

  test("F9: Claude streaming replacement changing message.id releases old billed_request claim", () => {
    const { dir, dbPath, config } = freshCase();
    const file = join(config.claudeDir, "proj", "c-f9.jsonl");
    writeFileSync(file, claudeTurn("c-f9", 1, "req-1", 40));

    const db = openDb(dbPath);
    const freshDb = openDb(join(dir, "fresh.db"));
    try {
      expect(sync(db, config).ingested).toBe(1);

      appendFileSync(
        file,
        `${JSON.stringify({
          type: "assistant",
          uuid: "a-1-replace",
          requestId: "req-1",
          sessionId: "c-f9",
          cwd: "/home/dev/work/app",
          timestamp: "2026-11-01T10:00:05.000Z",
          message: {
            id: "msg_req-1_DIFFERENT_ID",
            role: "assistant",
            model: "claude-sonnet-4-6",
            stop_reason: "end_turn",
            usage: {
              input_tokens: 101,
              output_tokens: 120,
              cache_read_input_tokens: 500,
              cache_creation_input_tokens: 0,
            },
            content: [{ type: "text", text: "Replaced with different message.id" }],
          },
        })}\n`,
      );
      expect(sync(db, config).ingested).toBe(1);
      expect(sync(freshDb, config).ingested).toBe(1);
      assertDatabaseIntegrity(db);
      expect(captureCanonicalSnapshot(db)).toEqual(captureCanonicalSnapshot(freshDb));
    } finally {
      closeDb(db);
      closeDb(freshDb);
    }
  });

  test("F10: late Claude thinking block for response outside 16-response window updates economics", () => {
    const { dir, dbPath, config } = freshCase();
    const file = join(config.claudeDir, "proj", "c-f10.jsonl");
    let content = "";
    for (let i = 1; i <= 20; i += 1) {
      content += claudeTurn("c-f10", i, `req-${i}`, 400);
    }
    writeFileSync(file, content);

    const db = openDb(dbPath);
    const freshDb = openDb(join(dir, "fresh.db"));
    try {
      expect(sync(db, config).ingested).toBe(1);

      appendFileSync(
        file,
        `${JSON.stringify({
          type: "assistant",
          uuid: "a-1-late-think",
          requestId: "req-1",
          sessionId: "c-f10",
          cwd: "/home/dev/work/app",
          timestamp: "2026-11-01T10:05:00.000Z",
          message: {
            id: "msg_req-1",
            role: "assistant",
            model: "claude-sonnet-4-6",
            stop_reason: null,
            usage: {
              input_tokens: 101,
              output_tokens: 400,
              cache_read_input_tokens: 500,
              cache_creation_input_tokens: 0,
            },
            content: [{ type: "thinking", thinking: "Deep thought about response 1" }],
          },
        })}\n`,
      );
      expect(sync(db, config).ingested).toBe(1);
      expect(sync(freshDb, config).ingested).toBe(1);
      assertDatabaseIntegrity(db);
      expect(captureCanonicalSnapshot(db)).toEqual(captureCanonicalSnapshot(freshDb));
    } finally {
      closeDb(db);
      closeDb(freshDb);
    }
  });

  test("F11: tool_result before tool_use in same delta matches fresh ingest and true orphans increment report.issues", () => {
    const { dir, dbPath, config } = freshCase();
    const file = join(config.claudeDir, "proj", "c-f11.jsonl");
    writeFileSync(file, claudeTurn("c-f11", 1, "req-1"));

    const db = openDb(dbPath);
    const freshDb = openDb(join(dir, "fresh.db"));
    try {
      expect(sync(db, config).ingested).toBe(1);

      appendFileSync(
        file,
        `${JSON.stringify({
          type: "user",
          uuid: "u-res-first",
          sessionId: "c-f11",
          cwd: "/home/dev/work/app",
          timestamp: "2026-11-01T10:00:05.000Z",
          message: {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: "tu-out-of-order", content: "ok" }],
          },
        })}\n${JSON.stringify({
          type: "assistant",
          uuid: "a-call-second",
          requestId: "req-2",
          sessionId: "c-f11",
          cwd: "/home/dev/work/app",
          timestamp: "2026-11-01T10:00:06.000Z",
          message: {
            id: "msg_req-2",
            role: "assistant",
            model: "claude-sonnet-4-6",
            stop_reason: "tool_use",
            usage: { input_tokens: 100, output_tokens: 20 },
            content: [
              {
                type: "tool_use",
                id: "tu-out-of-order",
                name: "Read",
                input: { file_path: "/tmp/a" },
              },
            ],
          },
        })}\n`,
      );
      expect(sync(db, config).ingested).toBe(1);
      expect(sync(freshDb, config).ingested).toBe(1);
      expect(captureCanonicalSnapshot(db)).toEqual(captureCanonicalSnapshot(freshDb));
      expect(
        (
          db
            .query("SELECT COUNT(*) AS n FROM ingest_issue WHERE code = 'orphan_tool_result'")
            .get() as { n: number }
        ).n,
      ).toBe(0);

      appendFileSync(
        file,
        `${JSON.stringify({
          type: "user",
          uuid: "u-true-orphan",
          sessionId: "c-f11",
          cwd: "/home/dev/work/app",
          timestamp: "2026-11-01T10:00:07.000Z",
          message: {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: "tu-missing", content: "orphan" }],
          },
        })}\n`,
      );
      const rep = sync(db, config);
      expect(rep.ingested).toBe(1);
      expect(rep.issues).toBe(1);
      expect(rep.issuesByCode.orphan_tool_result).toBe(1);
    } finally {
      closeDb(db);
      closeDb(freshDb);
    }
  });

  test("F12: prototype-property IDs like constructor and toString do not crash incremental ingest", () => {
    const { dir, dbPath, config } = freshCase();
    const file = join(config.claudeDir, "proj", "c-f12.jsonl");
    writeFileSync(file, claudeTurn("c-f12", 1, "req-1"));

    const db = openDb(dbPath);
    const freshDb = openDb(join(dir, "fresh.db"));
    try {
      expect(sync(db, config).ingested).toBe(1);
      appendFileSync(
        file,
        `${JSON.stringify({
          type: "assistant",
          uuid: "a-proto",
          requestId: "toString",
          sessionId: "c-f12",
          cwd: "/home/dev/work/app",
          timestamp: "2026-11-01T10:00:05.000Z",
          message: {
            id: "msg_toString",
            role: "assistant",
            model: "claude-sonnet-4-6",
            stop_reason: "tool_use",
            usage: { input_tokens: 100, output_tokens: 20 },
            content: [
              { type: "tool_use", id: "constructor", name: "Read", input: { file_path: "/tmp/x" } },
            ],
          },
        })}\n${JSON.stringify({
          type: "user",
          uuid: "u-proto",
          sessionId: "c-f12",
          cwd: "/home/dev/work/app",
          timestamp: "2026-11-01T10:00:06.000Z",
          message: {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: "constructor", content: "ok" }],
          },
        })}\n`,
      );
      expect(sync(db, config).ingested).toBe(1);
      expect(sync(freshDb, config).ingested).toBe(1);
      assertDatabaseIntegrity(db);
      expect(captureCanonicalSnapshot(db)).toEqual(captureCanonicalSnapshot(freshDb));
    } finally {
      closeDb(db);
      closeDb(freshDb);
    }
  });

  test("F13: Pi checkpoint bounds piToolUses and resolves older anchors from SQLite", () => {
    const { dir, dbPath, config } = freshCase();
    const piFile = join(config.piDir ?? "", "--work--", "2026-11-01T10-00-00-000Z_pi-f13.jsonl");
    let lines = `${JSON.stringify({
      type: "session",
      version: 3,
      id: "pi-f13",
      timestamp: "2026-11-01T10:00:00.000Z",
      cwd: "/home/dev/work/app",
    })}\n`;
    for (let i = 1; i <= 70; i += 1) {
      lines += `${JSON.stringify({
        type: "message",
        id: `m-${i}`,
        timestamp: `2026-11-01T10:01:${String(i % 60).padStart(2, "0")}.000Z`,
        message: {
          role: "assistant",
          model: "claude-sonnet-4-6",
          stopReason: "toolUse",
          usage: { input: 20, output: 10, cacheRead: 0, cacheWrite: 0 },
          content: [
            {
              type: "toolCall",
              id: `pi-call-${i}`,
              name: "execute",
              arguments: { code: `run(${i})` },
            },
          ],
        },
      })}\n`;
    }
    writeFileSync(piFile, lines);

    const db = openDb(dbPath);
    const freshDb = openDb(join(dir, "fresh.db"));
    try {
      expect(sync(db, config).ingested).toBe(1);

      appendFileSync(
        piFile,
        `${JSON.stringify({
          type: "message",
          id: "m-res-1",
          timestamp: "2026-11-01T10:03:00.000Z",
          message: {
            role: "toolResult",
            toolCallId: "pi-call-1",
            toolName: "execute",
            content: [{ type: "text", text: "done" }],
            nestedCalls: {
              calls: [
                {
                  id: "inner-1",
                  name: "Read",
                  arguments: { path: "src/index.ts" },
                  status: "ok",
                },
              ],
            },
          },
        })}\n`,
      );
      expect(sync(db, config).ingested).toBe(1);
      expect(sync(freshDb, config).ingested).toBe(1);
      expect(
        (
          db
            .query("SELECT COUNT(*) AS n FROM tool_call WHERE tool_use_id = 'pi-call-1#inner-1'")
            .get() as { n: number }
        ).n,
      ).toBe(1);
      assertDatabaseIntegrity(db);
      expect(captureCanonicalSnapshot(db)).toEqual(captureCanonicalSnapshot(freshDb));
    } finally {
      closeDb(db);
      closeDb(freshDb);
    }
  });

  test("F13 (round 2): evicted Pi anchor lookup orders by message seq and block ordinal after in-place rewrite", () => {
    const { dir, dbPath, config } = freshCase();
    const piFile = join(
      config.piDir ?? "",
      "--work--",
      "2026-11-01T10-00-00-000Z_pi-f13-order.jsonl",
    );
    const header = `${JSON.stringify({
      type: "session",
      version: 3,
      id: "pi-f13-order",
      timestamp: "2026-11-01T10:00:00.000Z",
      cwd: "/home/dev/work/app",
    })}\n`;
    const makeCall = (id: string, callId: string, sec: number, arg: string) =>
      `${JSON.stringify({
        type: "message",
        id,
        timestamp: `2026-11-01T10:${String(Math.floor(sec / 60)).padStart(2, "0")}:${String(sec % 60).padStart(2, "0")}.000Z`,
        message: {
          role: "assistant",
          model: "claude-sonnet-4-6",
          stopReason: "toolUse",
          usage: { input: 20, output: 10, cacheRead: 0, cacheWrite: 0 },
          content: [{ type: "toolCall", id: callId, name: "execute", arguments: { code: arg } }],
        },
      })}\n`;
    let tail = makeCall("m-dup-1", "dup-call", 2, "second");
    for (let i = 1; i <= 70; i += 1) {
      tail += makeCall(`m-evict-${i}`, `evict-${i}`, 10 + i, `run(${i})`);
    }
    writeFileSync(piFile, header + makeCall("m-dup-0", "dup-call", 1, "first-v1") + tail);

    const db = openDb(dbPath);
    const freshDb = openDb(join(dir, "fresh.db"));
    try {
      expect(sync(db, config).ingested).toBe(1);

      const rewrittenSeq0 = `${JSON.stringify({
        type: "message",
        id: "m-dup-0",
        timestamp: "2026-11-01T10:00:01.000Z",
        message: {
          role: "assistant",
          model: "claude-sonnet-4-6",
          stopReason: "toolUse",
          usage: { input: 20, output: 10, cacheRead: 0, cacheWrite: 0 },
          content: [
            { type: "text", text: "Extra prefix text" },
            { type: "toolCall", id: "dup-call", name: "execute", arguments: { code: "first-v2" } },
          ],
        },
      })}\n`;
      writeFileSync(piFile, header + rewrittenSeq0 + tail);
      const bumped = new Date(Date.now() + 5_000);
      utimesSync(piFile, bumped, bumped);
      expect(sync(db, config).ingested).toBe(1);

      const orderRows = db
        .query(
          `SELECT m.seq, b.id AS block_id
             FROM block b JOIN message m ON m.id = b.message_id
            WHERE b.tool_use_id = 'dup-call' AND b.type = 'tool_use'
            ORDER BY m.seq`,
        )
        .all() as { seq: number; block_id: number }[];
      expect(orderRows).toHaveLength(2);
      expect(orderRows[0]?.block_id).toBeGreaterThan(orderRows[1]?.block_id ?? 0);

      appendFileSync(
        piFile,
        `${JSON.stringify({
          type: "message",
          id: "m-res-dup",
          timestamp: "2026-11-01T10:05:00.000Z",
          message: {
            role: "toolResult",
            toolCallId: "dup-call",
            toolName: "execute",
            content: [{ type: "text", text: "done" }],
            nestedCalls: {
              calls: [
                {
                  id: "inner-dup",
                  name: "Read",
                  arguments: { path: "src/app.ts" },
                  status: "ok",
                },
              ],
            },
          },
        })}\n`,
      );
      expect(sync(db, config).ingested).toBe(1);
      expect(sync(freshDb, config).ingested).toBe(1);
      const attached = db
        .query(
          `SELECT m.seq
             FROM tool_call tc JOIN message m ON m.id = tc.message_id
            WHERE tc.tool_use_id = 'dup-call#inner-dup'`,
        )
        .get() as { seq: number } | null;
      expect(attached?.seq).toBe(1);
      assertDatabaseIntegrity(db);
      expect(captureCanonicalSnapshot(db)).toEqual(captureCanonicalSnapshot(freshDb));
    } finally {
      closeDb(db);
      closeDb(freshDb);
    }
  });

  test("F1 (round 2): atomic file replacement conflict forces reopen instead of writing stale fd", () => {
    const { dir, dbPath, config } = freshCase();
    const file = join(config.claudeDir, "proj", "c-f1-atomic.jsonl");
    const tmpFile = join(config.claudeDir, "proj", "c-f1-atomic.tmp");
    writeFileSync(file, claudeTurn("c-f1-atomic", 1, "req-1"));

    const dbA = openDb(dbPath);
    const dbB = openDb(dbPath);
    const freshDb = openDb(join(dir, "fresh.db"));
    try {
      expect(sync(dbA, config).ingested).toBe(1);
      const prior = dbA
        .query("SELECT size, mtime, session_id FROM ingest_source WHERE path = ?1")
        .get(file) as { size: number; mtime: number; session_id: number };

      appendFileSync(file, claudeTurn("c-f1-atomic", 2, "req-2"));
      const staleFd = openSync(file, "r");
      const staleStats = statSync(file);

      try {
        writeFileSync(
          tmpFile,
          claudeTurn("c-f1-atomic", 1, "req-1") +
            claudeTurn("c-f1-atomic", 2, "req-2") +
            claudeTurn("c-f1-atomic", 3, "req-3"),
        );
        renameSync(tmpFile, file);
        expect(sync(dbB, config).ingested).toBe(1);

        const res = tryIncrementalIngest({
          db: dbA,
          fd: staleFd,
          stats: staleStats,
          sourcePath: file,
          tool: "claude_code",
          archived: false,
          priorSize: prior.size,
          priorMtime: prior.mtime,
          priorSessionId: prior.session_id,
          ingestRevision: INGEST_PIPELINE_REVISION,
          expectedRevision: INGEST_PIPELINE_REVISION,
          sidecarMeta: null,
          codexTitles: new Map(),
        });
        expect(res.kind).toBe("conflict");
      } finally {
        closeSync(staleFd);
      }

      expect(sync(dbA, config).skipped).toBe(1);
      expect(sync(freshDb, config).ingested).toBe(1);
      expect(
        (dbA.query("SELECT message_count FROM session LIMIT 1").get() as { message_count: number })
          .message_count,
      ).toBe(6);
      assertDatabaseIntegrity(dbA);
      expect(captureCanonicalSnapshot(dbA)).toEqual(captureCanonicalSnapshot(freshDb));
    } finally {
      closeDb(dbA);
      closeDb(dbB);
      closeDb(freshDb);
    }
  });

  test("F3 (round 2): targeted watch accepts valid POSIX filenames containing backslashes", () => {
    if (process.platform === "win32") {
      return;
    }
    const { dbPath, config } = freshCase();
    const bsDir = join(config.claudeDir, "proj\\with\\backslash");
    mkdirSync(bsDir, { recursive: true });
    const file = join(bsDir, "c-bs.jsonl");
    writeFileSync(file, claudeTurn("c-bs", 1, "req-1"));

    const db = openDb(dbPath);
    try {
      const report = sync(db, config, undefined, undefined, {
        candidatePaths: [file],
        deferDerivedRefresh: true,
      });
      expect(report.scanned).toBe(1);
      expect(report.ingested).toBe(1);
    } finally {
      closeDb(db);
    }
  });

  test("F4 (round 2): EconomicsCache detects external writer committing after priorDataVersion capture", async () => {
    const { dbPath, config } = freshCase();
    const fileA = join(config.claudeDir, "proj", "c-f4a.jsonl");
    const fileB = join(config.claudeDir, "proj", "c-f4b.jsonl");
    writeFileSync(fileA, claudeTurn("c-f4a", 1, "req-a1", 100));
    writeFileSync(fileB, claudeTurn("c-f4b", 1, "req-b1", 100));

    const readerDb = openDb(dbPath);
    const workerDb = openDb(dbPath);
    const externalDb = openDb(dbPath);
    try {
      expect(sync(workerDb, config).ingested).toBe(2);
      const cache = new EconomicsCache({ dbPath, db: readerDb });
      try {
        const initial = await cache.get();
        expect(initial).toEqual(tokenEconomics(readerDb));

        const versionBefore = cache.dataVersion();
        const writesBefore = committedEconomicsWrites(workerDb);
        const changed: number[] = [];

        appendFileSync(fileA, claudeTurn("c-f4a", 2, "req-a2", 80));
        expect(
          sync(workerDb, config, undefined, undefined, {
            candidatePaths: [fileA],
            deferDerivedRefresh: true,
            onSessionChanged: (id) => changed.push(id),
          }).ingested,
        ).toBe(1);
        const ownWrites = committedEconomicsWrites(workerDb) - writesBefore;

        appendFileSync(fileB, claudeTurn("c-f4b", 2, "req-b2", 120));
        expect(
          sync(externalDb, config, undefined, undefined, {
            candidatePaths: [fileB],
            deferDerivedRefresh: true,
          }).ingested,
        ).toBe(1);

        cache.refreshSessions(changed, versionBefore, ownWrites);
        await cache.settled();
        const after = await cache.get();
        expect(after).toEqual(tokenEconomics(readerDb));
        expect(after.totals.generation_tokens).toBe(400);
      } finally {
        cache.dispose();
        await cache.settled();
      }
    } finally {
      closeDb(readerDb);
      closeDb(workerDb);
      closeDb(externalDb);
    }
  });

  test("F6 (round 2): overlapping writer during recommendation refresh preserves pending generation", () => {
    const { dir, dbPath, config } = freshCase();
    const fileA = join(config.claudeDir, "proj", "c-f6a.jsonl");
    const fileB = join(config.claudeDir, "proj", "c-f6b.jsonl");
    writeFileSync(fileA, claudeTurn("c-f6a", 1, "req-1"));

    const dbA = openDb(dbPath);
    const dbB = openDb(dbPath);
    const dbC = openDb(dbPath);
    const freshDb = openDb(join(dir, "fresh.db"));
    try {
      expect(sync(dbA, config, undefined, undefined, { deferDerivedRefresh: true }).ingested).toBe(
        1,
      );
      const genBefore = readSyncStateGeneration(dbA, SYNC_STATE_RECOMMENDATIONS_PENDING);
      expect(genBefore).toBeGreaterThan(0);

      regenerateRecommendations(dbA);

      writeFileSync(
        fileB,
        `${claudeTurn("c-f6b", 1, "req-2")}{not valid json\n{also broken\n{still broken\n`,
      );
      expect(
        sync(dbB, config, undefined, undefined, {
          candidatePaths: [fileB],
          deferDerivedRefresh: true,
        }).ingested,
      ).toBe(1);

      markSyncStateCleared(dbA, SYNC_STATE_RECOMMENDATIONS_CLEARED, genBefore);

      const zeroSync = sync(dbC, config);
      expect(zeroSync.ingested).toBe(0);

      expect(sync(freshDb, config).ingested).toBe(2);
      const actual = dbC.query("SELECT key, detail, score FROM recommendation ORDER BY key").all();
      const expected = freshDb
        .query("SELECT key, detail, score FROM recommendation ORDER BY key")
        .all();
      expect(actual).toEqual(expected);
    } finally {
      closeDb(dbA);
      closeDb(dbB);
      closeDb(dbC);
      closeDb(freshDb);
    }
  });

  test("F8 (round 2): uppercase <COMMAND-NAME> matches case-insensitive SQLite LIKE after Codex restamp", () => {
    const { dir, dbPath, config } = freshCase();
    const codexFile = join(
      config.codexDir,
      "sessions",
      "2026",
      "11",
      "01",
      "rollout-2026-11-01T10-00-00-cx-f8-case.jsonl",
    );
    writeFileSync(
      codexFile,
      `${JSON.stringify({
        timestamp: "2026-11-01T10:00:00.000Z",
        type: "session_meta",
        payload: { id: "cx-f8-case", cwd: "/home/dev/work/app", cli_version: "0.2.0" },
      })}\n${JSON.stringify({
        timestamp: "2026-11-01T10:00:01.000Z",
        type: "turn_context",
        payload: { model: "gpt-5.4" },
      })}\n${JSON.stringify({
        timestamp: "2026-11-01T10:00:02.000Z",
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "<COMMAND-NAME>/clear</COMMAND-NAME>" }],
        },
      })}\n${JSON.stringify({
        timestamp: "2026-11-01T10:00:03.000Z",
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "Real prompt 1" }],
        },
      })}\n${JSON.stringify({
        timestamp: "2026-11-01T10:00:04.000Z",
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "Reply 1" }],
        },
      })}\n${JSON.stringify({
        timestamp: "2026-11-01T10:00:05.000Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            total_token_usage: {
              input_tokens: 1000,
              output_tokens: 50,
              cached_input_tokens: 0,
              reasoning_output_tokens: 0,
            },
            last_token_usage: {
              input_tokens: 1000,
              output_tokens: 50,
              cached_input_tokens: 0,
              reasoning_output_tokens: 0,
            },
          },
        },
      })}\n`,
    );

    const db = openDb(dbPath);
    const freshDb = openDb(join(dir, "fresh.db"));
    try {
      expect(sync(db, config).ingested).toBe(1);

      appendFileSync(
        codexFile,
        `${JSON.stringify({
          timestamp: "2026-11-01T10:00:06.000Z",
          type: "event_msg",
          payload: {
            type: "token_count",
            info: {
              total_token_usage: {
                input_tokens: 500,
                output_tokens: 50,
                cached_input_tokens: 0,
                reasoning_output_tokens: 0,
              },
              last_token_usage: {
                input_tokens: 500,
                output_tokens: 50,
                cached_input_tokens: 0,
                reasoning_output_tokens: 0,
              },
            },
          },
        })}\n`,
      );
      expect(sync(db, config).ingested).toBe(1);

      appendFileSync(
        codexFile,
        `${JSON.stringify({
          timestamp: "2026-11-01T10:00:07.000Z",
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "Real prompt 2" }],
          },
        })}\n`,
      );
      expect(sync(db, config).ingested).toBe(1);
      expect(sync(freshDb, config).ingested).toBe(1);

      const turnCount = (
        db.query("SELECT turn_count FROM session LIMIT 1").get() as { turn_count: number }
      ).turn_count;
      expect(turnCount).toBe(2);
      assertDatabaseIntegrity(db);
      expect(captureCanonicalSnapshot(db)).toEqual(captureCanonicalSnapshot(freshDb));
    } finally {
      closeDb(db);
      closeDb(freshDb);
    }
  });

  test("F9 (round 2): single append replacing Claude requestId A -> A -> B releases stale claim A", () => {
    const { dir, dbPath, config } = freshCase();
    const file = join(config.claudeDir, "proj", "c-f9-aab.jsonl");
    writeFileSync(file, claudeTurn("c-f9-aab", 1, "req-1", 40));

    const db = openDb(dbPath);
    const freshDb = openDb(join(dir, "fresh.db"));
    try {
      expect(sync(db, config).ingested).toBe(1);

      appendFileSync(
        file,
        `${JSON.stringify({
          type: "assistant",
          uuid: "a-1-r1",
          requestId: "req-1",
          sessionId: "c-f9-aab",
          cwd: "/home/dev/work/app",
          timestamp: "2026-11-01T10:00:05.000Z",
          message: {
            id: "msg_req-1",
            role: "assistant",
            model: "claude-sonnet-4-6",
            stop_reason: null,
            usage: { input_tokens: 101, output_tokens: 80 },
            content: [{ type: "text", text: "Intermediate A" }],
          },
        })}\n${JSON.stringify({
          type: "assistant",
          uuid: "a-1-r2",
          requestId: "req-1",
          sessionId: "c-f9-aab",
          cwd: "/home/dev/work/app",
          timestamp: "2026-11-01T10:00:06.000Z",
          message: {
            id: "msg_req-1_B",
            role: "assistant",
            model: "claude-sonnet-4-6",
            stop_reason: "end_turn",
            usage: { input_tokens: 101, output_tokens: 120 },
            content: [{ type: "text", text: "Final B" }],
          },
        })}\n`,
      );
      expect(sync(db, config).ingested).toBe(1);
      expect(sync(freshDb, config).ingested).toBe(1);

      const claims = db
        .query("SELECT request_id FROM billed_request ORDER BY request_id")
        .all() as { request_id: string }[];
      expect(claims).toEqual([{ request_id: "msg_req-1_B" }]);
      assertDatabaseIntegrity(db);
      expect(captureCanonicalSnapshot(db)).toEqual(captureCanonicalSnapshot(freshDb));
    } finally {
      closeDb(db);
      closeDb(freshDb);
    }
  });

  test("F15: existing schema v32 archive without sync_state upgrades cleanly to v33", () => {
    const { dbPath, config } = freshCase();
    const file = join(config.claudeDir, "proj", "c-f15.jsonl");
    writeFileSync(file, claudeTurn("c-f15", 1, "req-1"));

    const initial = openDb(dbPath);
    closeDb(initial);
    const raw = new Database(dbPath);
    try {
      raw.exec("DROP TABLE sync_state;");
      raw.exec("ALTER TABLE block DROP COLUMN tool_result_bytes;");
      raw.exec("DELETE FROM schema_migrations WHERE version > 32;");
    } finally {
      raw.close();
    }

    const upgraded = openDb(dbPath);
    try {
      const latest = upgraded.query("SELECT MAX(version) AS v FROM schema_migrations").get() as {
        v: number;
      };
      expect(latest.v).toBe(LATEST_SCHEMA_VERSION);
      expect(
        upgraded
          .query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sync_state'")
          .get(),
      ).not.toBeNull();
      expect(sync(upgraded, config).ingested).toBe(1);
      assertDatabaseIntegrity(upgraded);
    } finally {
      closeDb(upgraded);
    }
  });

  test("F16: finishing watch run keeps syncStatus.in_progress true while queued manual run is active", async () => {
    const { dbPath, config } = freshCase();
    const fullConfig = { ...config, dbPath } as Config;
    const db = openDb(dbPath);
    const economics = new EconomicsCache({ dbPath, db });
    const watchGate = Promise.withResolvers<void>();
    const manualGate = Promise.withResolvers<void>();
    const manualStarted = Promise.withResolvers<void>();
    let runCount = 0;
    const coordinator = createSyncCoordinator(async () => {
      runCount += 1;
      if (runCount === 1) {
        await watchGate.promise;
      } else {
        manualStarted.resolve();
        await manualGate.promise;
      }
      return {
        scanned: 1,
        ingested: 0,
        skipped: 1,
        issues: 0,
        issuesByCode: {},
        failed: 0,
        cancelled: false,
      } satisfies SyncReport;
    });

    try {
      const store = new SyncStatusStore();
      const watchPromise = workerSyncRunner(
        fullConfig,
        store,
        { aborted: false },
        () => {},
        coordinator.runWithOwnership,
        { candidatePaths: ["/only-one.jsonl"], deferDerivedRefresh: true },
      );

      const manualPromise = syncNow(
        fullConfig,
        economics,
        coordinator.run,
        coordinator.runWithOwnership,
      );

      watchGate.resolve();
      const watchRes = await watchPromise;
      await manualStarted.promise;
      expect("report" in watchRes).toBe(true);
      if ("report" in watchRes) {
        applyWatchEvent(
          { type: "sync", reason: "watch", report: watchRes.report, status: store.snapshot() },
          economics,
          coordinator.isBusy,
        );
      }

      expect(coordinator.isBusy()).toBe(true);
      expect(syncStatus.in_progress).toBe(true);

      manualGate.resolve();
      await manualPromise;
      expect(coordinator.isBusy()).toBe(false);
      expect(syncStatus.in_progress).toBe(false);
    } finally {
      economics.dispose();
      await economics.settled();
      await coordinator.close();
      closeDb(db);
    }
  });

  test("F17: replacing a misfiled Codex session reports the deleted ID so EconomicsCache drops its stale vector", async () => {
    const { dbPath, config } = freshCase();
    const codexFile = join(
      config.codexDir,
      "sessions",
      "2026",
      "11",
      "01",
      "rollout-2026-11-01T10-00-00-cx-fork-f17.jsonl",
    );
    const makeCodex = (metaPayload: Record<string, unknown>, outputTokens: number) =>
      `${JSON.stringify({
        timestamp: "2026-11-01T10:00:00.000Z",
        type: "session_meta",
        payload: metaPayload,
      })}\n${JSON.stringify({
        timestamp: "2026-11-01T10:00:01.000Z",
        type: "turn_context",
        payload: { model: "gpt-5.4" },
      })}\n${JSON.stringify({
        timestamp: "2026-11-01T10:00:02.000Z",
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "Answer" }],
        },
      })}\n${JSON.stringify({
        timestamp: "2026-11-01T10:00:03.000Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            total_token_usage: {
              input_tokens: 100,
              output_tokens: outputTokens,
              cached_input_tokens: 0,
              reasoning_output_tokens: 0,
            },
            last_token_usage: {
              input_tokens: 100,
              output_tokens: outputTokens,
              cached_input_tokens: 0,
              reasoning_output_tokens: 0,
            },
          },
        },
      })}\n`;

    const otherCodexFile = join(
      config.codexDir,
      "sessions",
      "2026",
      "11",
      "01",
      "rollout-2026-11-01T10-00-01-cx-other-f17.jsonl",
    );
    writeFileSync(
      codexFile,
      makeCodex({ id: "cx-parent-f17", cwd: "/home/dev/work/app", cli_version: "0.2.0" }, 40),
    );
    writeFileSync(
      otherCodexFile,
      makeCodex({ id: "cx-other-f17", cwd: "/home/dev/work/app", cli_version: "0.2.0" }, 10),
    );

    const readerDb = openDb(dbPath);
    const workerDb = openDb(dbPath);
    try {
      expect(sync(workerDb, config).ingested).toBe(2);
      const oldSessionId = (
        readerDb
          .query("SELECT id FROM session WHERE source_session_id = 'cx-parent-f17'")
          .get() as { id: number }
      ).id;
      const cache = new EconomicsCache({ dbPath, db: readerDb });
      try {
        const before = await cache.get();
        expect(before).toEqual(tokenEconomics(readerDb));
        expect(before.totals.generation_tokens).toBe(50);

        writeFileSync(
          codexFile,
          makeCodex(
            {
              id: "cx-child-f17",
              parent_thread_id: "cx-parent-f17",
              cwd: "/home/dev/work/app",
              cli_version: "0.2.0",
            },
            200,
          ),
        );
        const bumped = new Date(Date.now() + 5_000);
        utimesSync(codexFile, bumped, bumped);

        const versionBefore = cache.dataVersion();
        const writesBefore = committedEconomicsWrites(workerDb);
        const changed: number[] = [];
        expect(
          sync(workerDb, config, undefined, undefined, {
            onSessionChanged: (id) => changed.push(id),
          }).ingested,
        ).toBe(1);
        const ownWrites = committedEconomicsWrites(workerDb) - writesBefore;
        const newSessionId = (
          readerDb
            .query("SELECT id FROM session WHERE source_session_id = 'cx-child-f17'")
            .get() as { id: number }
        ).id;
        expect(newSessionId).not.toBe(oldSessionId);
        expect(changed).toContain(oldSessionId);
        expect(changed).toContain(newSessionId);

        cache.refreshSessions(changed, versionBefore, ownWrites);
        await cache.settled();
        const after = await cache.get();
        expect(after).toEqual(tokenEconomics(readerDb));
        expect(after.totals.generation_tokens).toBe(210);
      } finally {
        cache.dispose();
        await cache.settled();
      }
    } finally {
      closeDb(readerDb);
      closeDb(workerDb);
    }
  });

  test("F1 (round 3): same-size atomic replacement with newer mtime rejects stale incremental append", () => {
    const { dir, dbPath, config } = freshCase();
    const file = join(config.claudeDir, "proj", "c-f1-r3.jsonl");
    const tmpFile = join(config.claudeDir, "proj", "c-f1-r3.tmp");
    const original = claudeTurn("c-f1-r3", 1, "req-1");
    writeFileSync(file, original);

    const dbA = openDb(dbPath);
    const dbB = openDb(dbPath);
    const freshDb = openDb(join(dir, "fresh.db"));
    try {
      expect(sync(dbA, config).ingested).toBe(1);
      const prior = dbA
        .query("SELECT size, mtime, session_id FROM ingest_source WHERE path = ?1")
        .get(file) as { size: number; mtime: number; session_id: number };

      appendFileSync(file, claudeTurn("c-f1-r3", 2, "req-2"));
      const staleFd = openSync(file, "r");
      const staleStats = statSync(file);

      try {
        writeFileSync(tmpFile, original);
        const newer = new Date(Date.now() + 5_000);
        utimesSync(tmpFile, newer, newer);
        renameSync(tmpFile, file);
        expect(sync(dbB, config).ingested).toBe(1);

        const res = tryIncrementalIngest({
          db: dbA,
          fd: staleFd,
          stats: staleStats,
          sourcePath: file,
          tool: "claude_code",
          archived: false,
          priorSize: prior.size,
          priorMtime: prior.mtime,
          priorSessionId: prior.session_id,
          ingestRevision: INGEST_PIPELINE_REVISION,
          expectedRevision: INGEST_PIPELINE_REVISION,
          sidecarMeta: null,
          codexTitles: new Map(),
        });
        expect(res.kind).toBe("conflict");
      } finally {
        closeSync(staleFd);
      }

      expect(
        (dbA.query("SELECT message_count FROM session LIMIT 1").get() as { message_count: number })
          .message_count,
      ).toBe(2);
      expect(sync(freshDb, config).ingested).toBe(1);
      assertDatabaseIntegrity(dbA);
      expect(captureCanonicalSnapshot(dbA)).toEqual(captureCanonicalSnapshot(freshDb));
    } finally {
      closeDb(dbA);
      closeDb(dbB);
      closeDb(freshDb);
    }
  });

  test("F6 (round 3): regenerateRecommendations bumps refresh seq and clears pending atomically", () => {
    const { dbPath, config } = freshCase();
    const file = join(config.claudeDir, "proj", "c-f6-r3.jsonl");
    writeFileSync(file, claudeTurn("c-f6-r3", 1, "req-1"));

    const db = openDb(dbPath);
    try {
      expect(sync(db, config, undefined, undefined, { deferDerivedRefresh: true }).ingested).toBe(
        1,
      );
      markSyncStateCleared(
        db,
        SYNC_STATE_DERIVED_CLEARED,
        readSyncStateGeneration(db, SYNC_STATE_DERIVED_PENDING),
      );
      const pendingBefore = readSyncStateGeneration(db, SYNC_STATE_RECOMMENDATIONS_PENDING);
      const refreshBefore = readSyncStateGeneration(db, SYNC_STATE_RECOMMENDATIONS_REFRESH_SEQ);
      expect(pendingBefore).toBeGreaterThan(0);

      regenerateRecommendations(db);
      expect(readSyncStateGeneration(db, SYNC_STATE_RECOMMENDATIONS_CLEARED)).toBe(pendingBefore);
      expect(readSyncStateGeneration(db, SYNC_STATE_RECOMMENDATIONS_REFRESH_SEQ)).toBe(
        refreshBefore + 1,
      );

      const commitNewerGeneration = (): void => {
        const other = openDb(dbPath);
        try {
          other.exec("BEGIN IMMEDIATE;");
          bumpSyncStateGeneration(other, SYNC_STATE_RECOMMENDATIONS_PENDING);
          const newerGen = readSyncStateGeneration(other, SYNC_STATE_RECOMMENDATIONS_PENDING);
          bumpSyncStateGeneration(other, SYNC_STATE_RECOMMENDATIONS_REFRESH_SEQ);
          markSyncStateCleared(other, SYNC_STATE_RECOMMENDATIONS_CLEARED, newerGen);
          other
            .query(
              `UPDATE recommendation
                  SET status = 'open', status_source = NULL, detail = 'newer-writer-result'
                WHERE kind = 'catalog' AND key = (SELECT key FROM recommendation WHERE kind = 'catalog' LIMIT 1)`,
            )
            .run();
          other.exec("COMMIT;");
        } finally {
          closeDb(other);
        }
      };
      const sentinelRows = () =>
        (
          db
            .query("SELECT COUNT(*) AS n FROM recommendation WHERE detail = 'newer-writer-result'")
            .get() as { n: number }
        ).n;

      bumpSyncStateGeneration(db, SYNC_STATE_RECOMMENDATIONS_PENDING);
      const staleGen = readSyncStateGeneration(db, SYNC_STATE_RECOMMENDATIONS_PENDING);
      const realToolUsage = stats.toolUsage;
      const paused: { at: number | null } = { at: null };
      const pause = spyOn(stats, "toolUsage").mockImplementation(((
        ...args: Parameters<typeof stats.toolUsage>
      ) => {
        if (paused.at === null) {
          paused.at = readSyncStateGeneration(db, SYNC_STATE_RECOMMENDATIONS_PENDING);
          commitNewerGeneration();
        }
        return realToolUsage(...args);
      }) as typeof stats.toolUsage);
      let committed: boolean;
      try {
        committed = regenerateRecommendations(db);
      } finally {
        pause.mockRestore();
      }
      expect(paused.at).toBe(staleGen);
      expect(committed).toBe(false);
      expect(readSyncStateGeneration(db, SYNC_STATE_RECOMMENDATIONS_PENDING)).toBe(staleGen + 1);
      expect(sentinelRows()).toBe(1);

      expect(sync(db, config).ingested).toBe(0);
      expect(sentinelRows()).toBe(1);
    } finally {
      closeDb(db);
    }
  });

  test("F8 (round 3): embedded NUL before <COMMAND-NAME> matches SQLite LIKE turn count", () => {
    const { dir, dbPath, config } = freshCase();
    const file = join(config.claudeDir, "proj", "c-f8-nul.jsonl");
    writeFileSync(file, claudeTurn("c-f8-nul", 1, "req-1"));

    const db = openDb(dbPath);
    const freshDb = openDb(join(dir, "fresh.db"));
    try {
      expect(sync(db, config).ingested).toBe(1);

      appendFileSync(
        file,
        `${JSON.stringify({
          type: "user",
          uuid: "u-nul-2",
          sessionId: "c-f8-nul",
          cwd: "/home/dev/work/app",
          timestamp: "2026-11-01T10:00:05.000Z",
          message: { role: "user", content: "visible\u0000<COMMAND-NAME>/clear" },
        })}\n${JSON.stringify({
          type: "assistant",
          uuid: "a-nul-2",
          requestId: "req-2",
          sessionId: "c-f8-nul",
          cwd: "/home/dev/work/app",
          timestamp: "2026-11-01T10:00:06.000Z",
          message: {
            id: "msg_req-2",
            role: "assistant",
            model: "claude-sonnet-4-6",
            stop_reason: "end_turn",
            usage: { input_tokens: 120, output_tokens: 40 },
            content: [{ type: "text", text: "Reply after NUL prompt" }],
          },
        })}\n`,
      );
      expect(sync(db, config).ingested).toBe(1);
      expect(sync(freshDb, config).ingested).toBe(1);

      const session = db.query("SELECT id, turn_count FROM session LIMIT 1").get() as {
        id: number;
        turn_count: number;
      };
      const timeline = contextWindowForSession(db, session.id);
      const lastPointTurn = timeline?.points.at(-1)?.turn;
      expect(session.turn_count).toBe(2);
      expect(lastPointTurn).toBe(2);
      assertDatabaseIntegrity(db);
      expect(captureCanonicalSnapshot(db)).toEqual(captureCanonicalSnapshot(freshDb));
    } finally {
      closeDb(db);
      closeDb(freshDb);
    }
  });

  test("F17 (round 3): tombstoned ATIF replacement removes child and refreshes EconomicsCache via syncNow", async () => {
    const { dir, dbPath, config } = freshCase();
    const atifDir = join(dir, "atif");
    mkdirSync(atifDir, { recursive: true });
    const fullConfig = { ...config, atifDir, dbPath } as Config;
    const deletedDoc = join(atifDir, "deleted.atif.json");
    const liveDoc = join(atifDir, "live.atif.json");

    writeFileSync(
      deletedDoc,
      JSON.stringify({
        schema_version: "ATIF-v1.7",
        trajectory_id: "atif-tomb-root",
        agent: { name: "example-agent", version: "1.0.0", model_name: "gpt-5.4" },
        steps: [
          { step_id: 1, source: "user", message: "Delete me" },
          {
            step_id: 2,
            source: "agent",
            message: "Gone",
            metrics: { prompt_tokens: 10, completion_tokens: 5 },
          },
        ],
      }),
    );
    writeFileSync(
      liveDoc,
      JSON.stringify({
        schema_version: "ATIF-v1.7",
        trajectory_id: "atif-live-root",
        agent: { name: "example-agent", version: "1.0.0", model_name: "gpt-5.4" },
        steps: [
          {
            step_id: 1,
            source: "agent",
            message: "",
            tool_calls: [{ tool_call_id: "call-1", function_name: "Agent", arguments: {} }],
            observation: {
              results: [
                {
                  source_call_id: "call-1",
                  subagent_trajectory_ref: [{ trajectory_id: "atif-child-f17" }],
                },
              ],
            },
          },
        ],
        subagent_trajectories: [
          {
            schema_version: "ATIF-v1.7",
            trajectory_id: "atif-child-f17",
            agent: { name: "example-agent", version: "1.0.0", model_name: "gpt-5.4" },
            steps: [
              { step_id: 1, source: "user", message: "Work" },
              {
                step_id: 2,
                source: "agent",
                message: "Done",
                metrics: { prompt_tokens: 100, completion_tokens: 50 },
              },
            ],
          },
        ],
      }),
    );

    const db = openDb(dbPath);
    const economics = new EconomicsCache({ dbPath, db });
    const coordinator = createSyncCoordinator(undefined, {
      readDataVersion: () => economics.dataVersion(),
    });
    try {
      await syncNow(fullConfig, economics, coordinator.run, coordinator.runWithOwnership);
      await economics.settled();
      const tombId = (
        db.query("SELECT id FROM session WHERE source_session_id = 'atif-tomb-root'").get() as {
          id: number;
        }
      ).id;
      expect(setSessionUserState(db, tombId, "deleted")).toBe(true);
      rmSync(deletedDoc);
      economics.invalidate();
      await economics.settled();
      expect((await economics.get()).totals.generation_tokens).toBe(50);

      writeFileSync(
        liveDoc,
        JSON.stringify({
          schema_version: "ATIF-v1.7",
          trajectory_id: "atif-tomb-root",
          agent: { name: "example-agent", version: "1.0.0", model_name: "gpt-5.4" },
          steps: [{ step_id: 1, source: "user", message: "Now tombstoned" }],
        }),
      );
      const bumped = new Date(Date.now() + 5_000);
      utimesSync(liveDoc, bumped, bumped);

      const res = await syncNow(
        fullConfig,
        economics,
        coordinator.run,
        coordinator.runWithOwnership,
      );
      const report = (await res.json()) as SyncReport;
      expect(report.ingested).toBe(0);
      await economics.settled();
      const after = await economics.get();
      expect(after).toEqual(tokenEconomics(db));
      expect(after.totals.generation_tokens).toBe(0);
    } finally {
      economics.dispose();
      await economics.settled();
      await coordinator.close();
      closeDb(db);
    }
  });

  test("F18: unlinking an ATIF child from an archived parent refreshes EconomicsCache via real sync worker", async () => {
    const { dir, dbPath, config } = freshCase();
    const atifDir = join(dir, "atif");
    mkdirSync(atifDir, { recursive: true });
    const fullConfig = { ...config, atifDir, dbPath } as Config;
    const parentDoc = join(atifDir, "parent.atif.json");
    const childDoc = join(atifDir, "child.atif.json");

    writeFileSync(
      parentDoc,
      JSON.stringify({
        schema_version: "ATIF-v1.7",
        trajectory_id: "atif-parent-f18",
        agent: { name: "example-agent", version: "1.0.0", model_name: "gpt-5.4" },
        steps: [
          {
            step_id: 1,
            source: "agent",
            message: "",
            tool_calls: [{ tool_call_id: "call-c", function_name: "Agent", arguments: {} }],
            observation: {
              results: [
                {
                  source_call_id: "call-c",
                  subagent_trajectory_ref: [
                    { trajectory_id: "atif-child-f18", trajectory_path: "child.atif.json" },
                  ],
                },
              ],
            },
          },
        ],
      }),
    );
    writeFileSync(
      childDoc,
      JSON.stringify({
        schema_version: "ATIF-v1.7",
        trajectory_id: "atif-child-f18",
        agent: { name: "example-agent", version: "1.0.0", model_name: "gpt-5.4" },
        steps: [
          { step_id: 1, source: "user", message: "Subtask" },
          {
            step_id: 2,
            source: "agent",
            message: "Subtask done",
            metrics: { prompt_tokens: 100, completion_tokens: 50 },
          },
        ],
      }),
    );

    const db = openDb(dbPath);
    const economics = new EconomicsCache({ dbPath, db });
    const coordinator = createSyncCoordinator(undefined, {
      readDataVersion: () => economics.dataVersion(),
    });
    try {
      await syncNow(fullConfig, economics, coordinator.run, coordinator.runWithOwnership);
      await economics.settled();
      const parentId = (
        db.query("SELECT id FROM session WHERE source_session_id = 'atif-parent-f18'").get() as {
          id: number;
        }
      ).id;
      expect(setSessionUserState(db, parentId, "archived")).toBe(true);
      economics.invalidate();
      await economics.settled();
      expect((await economics.get()).totals.generation_tokens).toBe(0);

      writeFileSync(
        parentDoc,
        JSON.stringify({
          schema_version: "ATIF-v1.7",
          trajectory_id: "atif-parent-f18",
          agent: { name: "example-agent", version: "1.0.0", model_name: "gpt-5.4" },
          steps: [{ step_id: 1, source: "user", message: "No longer spawns child" }],
        }),
      );
      const bumped = new Date(Date.now() + 5_000);
      utimesSync(parentDoc, bumped, bumped);

      await syncNow(fullConfig, economics, coordinator.run, coordinator.runWithOwnership);
      await economics.settled();
      const after = await economics.get();
      expect(after).toEqual(tokenEconomics(db));
      expect(after.totals.generation_tokens).toBe(50);
    } finally {
      economics.dispose();
      await economics.settled();
      await coordinator.close();
      closeDb(db);
    }
  });

  test("F19: bumping INGEST_PIPELINE_REVISION and CHECKPOINT_VERSION re-derives prior revision archives", () => {
    const { dbPath, config } = freshCase();
    const file = join(config.claudeDir, "proj", "c-f19.jsonl");
    writeFileSync(file, claudeTurn("c-f19", 1, "req-1"));

    const db = openDb(dbPath);
    try {
      expect(sync(db, config).ingested).toBe(1);
      db.query("UPDATE ingest_source SET ingest_revision = ?1").run(INGEST_PIPELINE_REVISION - 1);
      db.query("UPDATE session SET turn_count = 99").run();

      const rep = sync(db, config);
      expect(rep.ingested).toBe(1);
      expect(
        (db.query("SELECT turn_count FROM session LIMIT 1").get() as { turn_count: number })
          .turn_count,
      ).toBe(1);
    } finally {
      closeDb(db);
    }
  });

  test("F1 (final): same-inode same-size in-place rewrite advancing high-res mtime within the same second conflicts", () => {
    const { dir, dbPath, config } = freshCase();
    const file = join(config.claudeDir, "proj", "c-f1-inplace.jsonl");
    const turn1 = claudeTurn("c-f1-inplace", 1, "req-1");
    const turn2Old = claudeTurn("c-f1-inplace", 2, "req-2", 40, "OLDTOKEN");
    const turn2New = claudeTurn("c-f1-inplace", 2, "req-2", 40, "NEWTOKEN");
    expect(Buffer.byteLength(turn2Old)).toBe(Buffer.byteLength(turn2New));

    writeFileSync(file, turn1);
    const db = openDb(dbPath);
    const freshDb = openDb(join(dir, "fresh.db"));
    try {
      expect(sync(db, config).ingested).toBe(1);
      const prior = db
        .query("SELECT size, mtime, session_id FROM ingest_source WHERE path = ?1")
        .get(file) as { size: number; mtime: number; session_id: number };

      appendFileSync(file, turn2Old);
      const baseSec = Math.floor(Date.now() / 1000) + 2;
      const t1 = new Date(baseSec * 1000 + 100);
      const fd = openSync(file, "r+");
      try {
        futimesSync(fd, t1, t1);
        const stats = fstatSync(fd);
        const statsBig = fstatSync(fd, { bigint: true });

        const rewritten = Buffer.from(turn1 + turn2New);
        expect(rewritten.byteLength).toBe(stats.size);
        expect(writeSync(fd, rewritten, 0, rewritten.byteLength, 0)).toBe(rewritten.byteLength);
        const t2 = new Date(baseSec * 1000 + 500);
        futimesSync(fd, t2, t2);
        const rewrittenStats = fstatSync(fd, { bigint: true });
        expect(rewrittenStats.size).toBe(statsBig.size);
        expect(rewrittenStats.mtimeNs / 1_000_000_000n).toBe(statsBig.mtimeNs / 1_000_000_000n);
        expect(rewrittenStats.mtimeNs).not.toBe(statsBig.mtimeNs);

        const res = tryIncrementalIngest({
          db,
          fd,
          stats,
          mtimeNs: statsBig.mtimeNs,
          ctimeNs: statsBig.ctimeNs,
          sourcePath: file,
          tool: "claude_code",
          archived: false,
          priorSize: prior.size,
          priorMtime: prior.mtime,
          priorSessionId: prior.session_id,
          ingestRevision: INGEST_PIPELINE_REVISION,
          expectedRevision: INGEST_PIPELINE_REVISION,
          sidecarMeta: null,
          codexTitles: new Map(),
        });
        expect(res.kind).toBe("conflict");
      } finally {
        closeSync(fd);
      }

      expect(sync(db, config).ingested).toBe(1);
      expect(sync(freshDb, config).ingested).toBe(1);
      expect(search(db, "NEWTOKEN").length).toBeGreaterThan(0);
      expect(search(db, "OLDTOKEN").length).toBe(0);
      assertDatabaseIntegrity(db);
      expect(captureCanonicalSnapshot(db)).toEqual(captureCanonicalSnapshot(freshDb));
    } finally {
      closeDb(db);
      closeDb(freshDb);
    }
  });

  test("F1 (concurrent rewrite): concurrent writer committing OLD before in-place rewrite to NEW within same second still returns conflict with liveChanged", async () => {
    const { dir, dbPath, config } = freshCase();
    const file = join(config.claudeDir, "proj", "c-f1-concurrent-rewrite.jsonl");
    const turn1 = claudeTurn("c-f1-concurrent-rewrite", 1, "req-1");
    const turn2Old = claudeTurn("c-f1-concurrent-rewrite", 2, "req-2", 40, "OLDTEXT1");
    const turn2New = claudeTurn("c-f1-concurrent-rewrite", 2, "req-2", 40, "NEWTEXT2");
    expect(Buffer.byteLength(turn2Old)).toBe(Buffer.byteLength(turn2New));

    writeFileSync(file, turn1);
    const dbA = openDb(dbPath);
    const dbB = openDb(dbPath);
    const freshDb = openDb(join(dir, "fresh.db"));
    try {
      expect(sync(dbA, config).ingested).toBe(1);
      const prior = dbA
        .query("SELECT size, mtime, session_id FROM ingest_source WHERE path = ?1")
        .get(file) as { size: number; mtime: number; session_id: number };

      appendFileSync(file, turn2Old);
      const baseSec = Math.floor(Date.now() / 1000) + 2;
      const t1 = new Date(baseSec * 1000 + 100);
      utimesSync(file, t1, t1);

      const fdA = openSync(file, "r+");
      try {
        const statsA = fstatSync(fdA);
        const statsABig = fstatSync(fdA, { bigint: true });
        expect(sync(dbB, config).ingested).toBe(1);

        const rewritten = Buffer.from(turn1 + turn2New);
        expect(rewritten.byteLength).toBe(statsA.size);
        expect(writeSync(fdA, rewritten, 0, rewritten.byteLength, 0)).toBe(rewritten.byteLength);
        const t2 = new Date(baseSec * 1000 + 500);
        futimesSync(fdA, t2, t2);
        const rewrittenStats = fstatSync(fdA, { bigint: true });
        expect(rewrittenStats.size).toBe(statsABig.size);
        expect(rewrittenStats.mtimeNs / 1_000_000_000n).toBe(statsABig.mtimeNs / 1_000_000_000n);
        expect(rewrittenStats.mtimeNs).not.toBe(statsABig.mtimeNs);

        const res = tryIncrementalIngest({
          db: dbA,
          fd: fdA,
          stats: statsA,
          mtimeNs: statsABig.mtimeNs,
          ctimeNs: statsABig.ctimeNs,
          sourcePath: file,
          tool: "claude_code",
          archived: false,
          priorSize: prior.size,
          priorMtime: prior.mtime,
          priorSessionId: prior.session_id,
          ingestRevision: INGEST_PIPELINE_REVISION,
          expectedRevision: INGEST_PIPELINE_REVISION,
          sidecarMeta: null,
          codexTitles: new Map(),
        });
        expect(res).toEqual({ kind: "conflict", liveChanged: true });
      } finally {
        closeSync(fdA);
      }

      const blocker = openDb(dbPath);
      try {
        const file2 = join(config.claudeDir, "proj", "c-f1-retry-bypass.jsonl");
        const r1 = claudeTurn("c-f1-retry-bypass", 1, "req-1");
        const r2Old = claudeTurn("c-f1-retry-bypass", 2, "req-2", 40, "OLDVAL99");
        const r2New = claudeTurn("c-f1-retry-bypass", 2, "req-2", 40, "NEWVAL99");
        writeFileSync(file2, r1);
        expect(sync(dbB, config).ingested).toBe(1);
        appendFileSync(file2, r2Old);
        const sec2 = Math.floor(Date.now() / 1000) + 4;
        const s1 = new Date(sec2 * 1000 + 100);
        utimesSync(file2, s1, s1);

        const workerScript = `
          import { Database } from "bun:sqlite";
          import { writeFileSync, utimesSync } from "node:fs";
          self.onmessage = ({ data }) => {
            const wdb = new Database(data.dbPath);
            wdb.exec("PRAGMA busy_timeout = 5000;");
            wdb.exec("BEGIN IMMEDIATE;");
            self.postMessage("locked");
            if (Atomics.wait(new Int32Array(data.gate), 0, 0, 10000) === "timed-out") {
              wdb.exec("ROLLBACK;");
              wdb.close();
              throw new Error("the first ingest attempt never read the file");
            }
            wdb.query("UPDATE ingest_source SET size = ?1, mtime = ?2 WHERE path = ?3").run(data.size, data.mtimeSec, data.file);
            writeFileSync(data.file, data.newContent);
            const t2 = new Date(data.mtimeSec * 1000 + 500);
            utimesSync(data.file, t2, t2);
            wdb.exec("COMMIT;");
            wdb.close();
            self.postMessage("done");
          };
        `;
        const blobUrl = URL.createObjectURL(
          new Blob([workerScript], { type: "application/javascript" }),
        );
        const w = new Worker(blobUrl);
        try {
          const locked = Promise.withResolvers<void>();
          const done = Promise.withResolvers<void>();
          w.onmessage = (ev) => {
            if (ev.data === "locked") locked.resolve();
            if (ev.data === "done") done.resolve();
          };
          w.onerror = (ev) => {
            const error = new Error(`rewrite worker failed: ${ev.message}`);
            locked.reject(error);
            done.reject(error);
          };
          const gate = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
          const stOld = statSync(file2);
          w.postMessage({
            dbPath,
            file: file2,
            size: stOld.size,
            mtimeSec: sec2,
            newContent: r1 + r2New,
            gate: gate.buffer,
          });
          done.promise.catch(() => {});
          await locked.promise;

          const realOpenSync = fs.openSync;
          const realReadSync = fs.readSync;
          const attempts: string[] = [];
          const attemptByFd = new Map<number, number>();
          const openSpy = spyOn(fs, "openSync").mockImplementation(((...args: unknown[]) => {
            const fd = (realOpenSync as (...a: unknown[]) => number)(...args);
            if (String(args[0]).endsWith("c-f1-retry-bypass.jsonl")) {
              attemptByFd.set(fd, attempts.length);
              attempts.push("");
            }
            return fd;
          }) as typeof fs.openSync);
          const readSpy = spyOn(fs, "readSync").mockImplementation(((...args: unknown[]) => {
            const count = (realReadSync as (...a: unknown[]) => number)(...args);
            const attempt = attemptByFd.get(args[0] as number);
            if (attempt !== undefined && count > 0) {
              const buffer = args[1] as Uint8Array;
              const offset = typeof args[2] === "number" ? args[2] : 0;
              attempts[attempt] += Buffer.from(
                buffer.buffer,
                buffer.byteOffset + offset,
                count,
              ).toString();
              if (
                attempt === 0 &&
                Atomics.load(gate, 0) === 0 &&
                attempts[0]?.includes("OLDVAL99")
              ) {
                Atomics.store(gate, 0, 1);
                Atomics.notify(gate, 0);
              }
            }
            return count;
          }) as typeof fs.readSync);
          let rep: SyncReport;
          try {
            rep = sync(dbA, config, undefined, undefined, { candidatePaths: [file2] });
          } finally {
            readSpy.mockRestore();
            openSpy.mockRestore();
          }
          await done.promise;

          expect(attempts.length).toBeGreaterThanOrEqual(2);
          expect(attempts[0]).toContain("OLDVAL99");
          expect(attempts.slice(1).some((text) => text.includes("NEWVAL99"))).toBe(true);
          expect(rep.ingested).toBe(1);
        } finally {
          w.terminate();
          URL.revokeObjectURL(blobUrl);
        }
        expect(search(dbA, "NEWVAL99").length).toBeGreaterThan(0);
        expect(search(dbA, "OLDVAL99").length).toBe(0);
      } finally {
        closeDb(blocker);
      }

      expect(sync(freshDb, config).ingested).toBeGreaterThan(0);
      assertDatabaseIntegrity(dbA);
    } finally {
      closeDb(dbA);
      closeDb(dbB);
      closeDb(freshDb);
    }
  });

  test("seenResponseKeys Bloom filter scales with full response count and still catches late response repeats", () => {
    const { dir, dbPath, config } = freshCase();
    const file = join(config.claudeDir, "proj", "c-bloom-scale.jsonl");
    let content = "";
    for (let i = 1; i <= 3_000; i += 1) {
      content += claudeTurn("c-bloom-scale", i, `req-${i}`, 40);
    }
    writeFileSync(file, content);

    const db = openDb(dbPath);
    const freshDb = openDb(join(dir, "fresh.db"));
    try {
      expect(sync(db, config).ingested).toBe(1);

      const initialCpRow = db
        .query("SELECT state_blob FROM ingest_checkpoint WHERE path = ?1")
        .get(file) as { state_blob: Uint8Array } | null;
      if (initialCpRow == null) {
        throw new Error("expected checkpoint row");
      }
      const initialCp = JSON.parse(
        new TextDecoder().decode(Bun.zstdDecompressSync(initialCpRow.state_blob)),
      ) as { economics: { valid: boolean; seenResponseKeys?: { bloom?: string } } };
      expect(initialCp.economics.valid).toBe(true);
      expect(initialCp.economics.seenResponseKeys?.bloom).toBeDefined();
      expect(Buffer.from(initialCp.economics.seenResponseKeys?.bloom ?? "", "base64").length).toBe(
        32_768,
      );

      for (let i = 3_001; i <= 3_025; i += 1) {
        appendFileSync(file, claudeTurn("c-bloom-scale", i, `req-${i}`, 40));
        expect(sync(db, config).ingested).toBe(1);
      }
      const cpRow = db
        .query("SELECT state_blob FROM ingest_checkpoint WHERE path = ?1")
        .get(file) as { state_blob: Uint8Array } | null;
      if (cpRow == null) {
        throw new Error("expected checkpoint row");
      }
      const parsedCp = JSON.parse(
        new TextDecoder().decode(Bun.zstdDecompressSync(cpRow.state_blob)),
      ) as { economics: { valid: boolean } };
      expect(parsedCp.economics.valid).toBe(true);

      appendFileSync(
        file,
        `${JSON.stringify({
          type: "assistant",
          uuid: "a-1-late-bloom",
          sessionId: "c-bloom-scale",
          cwd: "/home/dev/work/app",
          timestamp: "2026-11-01T11:30:00.000Z",
          message: {
            id: "msg_req-1",
            role: "assistant",
            model: "claude-sonnet-4-6",
            stop_reason: null,
            usage: {
              input_tokens: 101,
              output_tokens: 40,
              cache_read_input_tokens: 500,
              cache_creation_input_tokens: 0,
            },
            content: [{ type: "thinking", thinking: "Late thinking after 3025 turns" }],
          },
        })}\n`,
      );
      expect(sync(db, config).ingested).toBe(1);
      const afterRepeatRow = db
        .query("SELECT state_blob FROM ingest_checkpoint WHERE path = ?1")
        .get(file) as { state_blob: Uint8Array } | null;
      if (afterRepeatRow == null) {
        throw new Error("expected checkpoint row after repeat");
      }
      const afterRepeatCp = JSON.parse(
        new TextDecoder().decode(Bun.zstdDecompressSync(afterRepeatRow.state_blob)),
      ) as { economics: { valid: boolean } };
      expect(afterRepeatCp.economics.valid).toBe(true);
      expect(sync(freshDb, config).ingested).toBe(1);
      assertDatabaseIntegrity(db);
      expect(captureCanonicalSnapshot(db)).toEqual(captureCanonicalSnapshot(freshDb));
    } finally {
      closeDb(db);
      closeDb(freshDb);
    }
  });
});

describe("price tiers across an upgrade and an append", () => {
  function fastTurn(model: string, turn: number): string {
    return claudeTurn("c-tier", turn, `req-${turn}`)
      .replaceAll('"claude-sonnet-4-6"', JSON.stringify(model))
      .replaceAll('"usage":{', '"usage":{"speed":"fast",');
  }

  function usageRows(db: Database): unknown {
    return {
      usage: db
        .query(
          `SELECT model, tier, requests, input_tokens, output_tokens, format_version
             FROM session_model_usage ORDER BY model, tier`,
        )
        .all(),
      cost: db.query("SELECT estimated_cost_usd FROM session").get(),
    };
  }

  for (const [format, stored, version] of [
    ["usage format 3", 3, undefined],
    ["usage format 5", 5, undefined],
    ["no usage format, as v0.19.0 wrote it", undefined, 8],
    // A version 9 writer keeps a usage format it does not know about, so the
    // format alone cannot show that its tiers are current.
    ["the current usage format from a version 9 writer", MODEL_USAGE_FORMAT_VERSION, 9],
  ] as const) {
    for (const model of ["claude-opus-5.6", "anthropic/claude-opus-5.6:nitro"]) {
      test(`${model} stays fast after an append to a checkpoint with ${format}`, () => {
        const { dir, dbPath, config } = freshCase();
        const file = join(config.claudeDir, "proj", "c-tier.jsonl");
        writeFileSync(file, fastTurn(model, 1));
        const db = openDb(dbPath);
        const freshDb = openDb(join(dir, "fresh.db"));
        try {
          expect(sync(db, config).ingested).toBe(1);

          // Rewrite the archive as the older release left it: the request was
          // recorded at the standard tier in the rows and in the checkpoint.
          db.query("UPDATE session_model_usage SET tier = 'standard', format_version = ?1").run(
            stored === 5 ? 5 : 3,
          );
          const row = db.query("SELECT state_blob FROM ingest_checkpoint").get() as {
            state_blob: Uint8Array;
          };
          const json = new TextDecoder().decode(Bun.zstdDecompressSync(row.state_blob));
          expect(json).toContain('"tier":"fast"');
          const state = JSON.parse(
            json
              .replaceAll('"tier":"fast"', '"tier":"standard"')
              .replaceAll("\\u0000fast", "\\u0000standard"),
          );
          state.modelUsageFormat = stored;
          state.version = version ?? state.version;
          db.query("UPDATE ingest_checkpoint SET state_blob = ?1").run(
            Bun.zstdCompressSync(JSON.stringify(state)),
          );

          appendFileSync(file, fastTurn(model, 2));
          expect(sync(db, config).ingested).toBe(1);
          expect(sync(freshDb, config).ingested).toBe(1);
          expect(usageRows(db)).toEqual(usageRows(freshDb));
          expect(usageRows(db)).toMatchObject({ usage: [{ tier: "fast", requests: 2 }] });

          // The replacement checkpoint supports appends again.
          appendFileSync(file, fastTurn(model, 3));
          expect(sync(db, config).ingested).toBe(1);
          expect(usageRows(db)).toMatchObject({ usage: [{ tier: "fast", requests: 3 }] });
        } finally {
          closeDb(db);
          closeDb(freshDb);
        }
      });
    }
  }
});

describe("model rates across an upgrade and an append", () => {
  function piSession(model: string): string {
    const start = { type: "session", version: 3, id: "pi-rate", cwd: "/home/dev/work/app" };
    return `${JSON.stringify({ ...start, timestamp: "2026-11-01T10:00:00.000Z" })}\n${piTurn(model, 1)}`;
  }

  function piTurn(model: string, turn: number): string {
    const timestamp = `2026-11-01T10:0${turn}:00.000Z`;
    const user = { role: "user", content: [{ type: "text", text: `Prompt ${turn}` }] };
    const assistant = {
      role: "assistant",
      model,
      stopReason: "stop",
      usage: {
        input: 1_000_000,
        output: 1_000_000,
        cacheRead: 0,
        cacheWrite: 0,
        cost: { total: 2.5 },
      },
      content: [{ type: "text", text: `Reply ${turn}` }],
    };
    return [
      { type: "message", id: `u${turn}`, parentId: `a${turn - 1}`, timestamp, message: user },
      { type: "message", id: `a${turn}`, parentId: `u${turn}`, timestamp, message: assistant },
    ]
      .map((line) => `${JSON.stringify(line)}\n`)
      .join("");
  }

  function costs(db: Database): unknown {
    return {
      session: db.query("SELECT estimated_cost_usd FROM session").get(),
      usage: db
        .query(
          `SELECT model, tier, requests, input_tokens, reported_cost_usd, format_version
             FROM session_model_usage`,
        )
        .all(),
      totals: tokenEconomicsForSession(db, 1)?.totals,
    };
  }

  function leaveAsUsageFormat(
    format: number,
    db: Database,
    old: { cost: number; reported: number | null },
    ingestRevision: number,
  ): void {
    db.query(
      "UPDATE session_model_usage SET reported_cost_usd = ?1, format_version = ?2 WHERE session_id = 1",
    ).run(old.reported, format);
    db.query("UPDATE session SET estimated_cost_usd = ?1").run(old.cost);
    db.query("UPDATE ingest_source SET ingest_revision = ?1").run(ingestRevision);
    const row = db.query("SELECT state_blob FROM ingest_checkpoint").get() as {
      state_blob: Uint8Array;
    };
    const state = JSON.parse(new TextDecoder().decode(Bun.zstdDecompressSync(row.state_blob)));
    expect(state.modelUsage.unpricedReportedTotal).toBeNumber();
    state.modelUsageFormat = format;
    state.modelUsage.unpricedReportedTotal = old.reported ?? 0;
    db.query("UPDATE ingest_checkpoint SET state_blob = ?1").run(
      Bun.zstdCompressSync(JSON.stringify(state)),
    );
  }

  for (const { model, old, costPerTurn } of [
    // Formats 4 and 5 billed this ID at GPT-5's rate and dropped the cost Pi recorded.
    { model: "gpt-5.6-latest", old: { cost: 11.25, reported: null }, costPerTurn: 2.5 },
    // Formats 4 and 5 had no rate for this route and showed the cost Pi recorded.
    {
      model: "openrouter/openai/gpt-5.6-sol",
      old: { cost: 2.5, reported: 2.5 },
      costPerTurn: 35,
    },
  ]) {
    for (const [format, revision] of [
      [4, INGEST_PIPELINE_REVISION - 1],
      [5, INGEST_PIPELINE_REVISION - 1],
      [5, INGEST_PIPELINE_REVISION],
    ] as const) {
      test(`${model} is repriced on upgrade from usage format ${format} at ingest revision ${revision} and after appends`, () => {
        const { dir, dbPath, config } = freshCase();
        const file = join(config.piDir ?? "", "--work--", "2026-11-01T10-00-00-000Z_pi-rate.jsonl");
        writeFileSync(file, piSession(model));
        const db = openDb(dbPath);
        const freshDb = openDb(join(dir, "fresh.db"));
        try {
          expect(sync(db, config).ingested).toBe(1);
          leaveAsUsageFormat(format, db, old, revision);

          sync(db, config);
          expect(costs(db)).toMatchObject({ session: { estimated_cost_usd: costPerTurn } });

          leaveAsUsageFormat(format, db, old, revision);
          appendFileSync(file, piTurn(model, 2));
          expect(sync(db, config).ingested).toBe(1);
          expect(sync(freshDb, config).ingested).toBe(1);
          expect(costs(db)).toEqual(costs(freshDb));
          expect(costs(db)).toMatchObject({
            session: { estimated_cost_usd: costPerTurn * 2 },
            usage: [{ model, requests: 2 }],
          });

          appendFileSync(file, piTurn(model, 3));
          expect(sync(db, config).ingested).toBe(1);
          expect(costs(db)).toMatchObject({ session: { estimated_cost_usd: costPerTurn * 3 } });
        } finally {
          closeDb(db);
          closeDb(freshDb);
        }
      });
    }

    for (const format of [4, 5]) {
      test(`${model} is repriced on upgrade from usage format ${format} when its source file is gone`, () => {
        const { dbPath, config } = freshCase();
        const file = join(config.piDir ?? "", "--work--", "2026-11-01T10-00-00-000Z_pi-rate.jsonl");
        writeFileSync(file, piSession(model));
        const db = openDb(dbPath);
        try {
          expect(sync(db, config).ingested).toBe(1);
          leaveAsUsageFormat(format, db, old, INGEST_PIPELINE_REVISION - 1);
          rmSync(file);
          sync(db, config);
          expect(costs(db)).toMatchObject({
            session: { estimated_cost_usd: costPerTurn },
            usage: [{ model, requests: 1, format_version: MODEL_USAGE_FORMAT_VERSION }],
          });
        } finally {
          closeDb(db);
        }
      });
    }
  }
});

describe("Claude session model across an upgrade and an append", () => {
  function request(turn: number, ...models: (string | null)[]): string {
    return models.map((model, part) => record(turn, part, model, { id: `msg-${turn}` })).join("");
  }

  function requestWithoutMessageId(turn: number, ...models: (string | null)[]): string {
    return models.map((model, part) => record(turn, part, model, {})).join("");
  }

  function record(
    turn: number,
    part: number,
    model: string | null,
    messageId: { id?: string },
  ): string {
    return `${JSON.stringify({
      type: "assistant",
      uuid: `a-${turn}-${part}`,
      requestId: `req-${turn}`,
      sessionId: "c-model",
      cwd: "/home/dev/work/app",
      timestamp: `2026-11-01T10:0${turn}:0${part}.000Z`,
      message: {
        ...messageId,
        role: "assistant",
        ...(model == null ? {} : { model }),
        usage: { input_tokens: 1_000_000, output_tokens: 0 },
        content: [{ type: "text", text: `Reply ${turn} part ${part}` }],
      },
    })}\n`;
  }

  const cases = [
    {
      name: "a request split over records without a message ID counts every record",
      requests: [
        request(1, "claude-sonnet-4-6"),
        requestWithoutMessageId(2, "private-model", "private-model", "private-model"),
        request(3, null),
        request(4, "claude-sonnet-4-6"),
      ],
      expected: { model: "private-model", estimated_cost_usd: 6 },
    },
    {
      name: "a model named only on a later record of a request counts",
      requests: [
        request(1, "private-model"),
        request(2, null, "claude-sonnet-4-6", "claude-sonnet-4-6"),
        request(3, null),
      ],
      expected: { model: "claude-sonnet-4-6", estimated_cost_usd: 6 },
    },
    {
      name: "the spellings of one model count together",
      requests: [
        request(1, "claude-opus-5-6"),
        request(2, "private-model"),
        request(3, "private-model"),
        request(4, null),
        request(5, "claude-opus-5-6[1m]"),
        request(6, "anthropic/claude-opus-5.6"),
      ],
      expected: { model: "anthropic/claude-opus-5.6", estimated_cost_usd: 16 },
    },
    {
      name: "a model without a rate can be the most used one",
      requests: [
        request(1, "claude-sonnet-4-6"),
        request(2, "private-model"),
        request(3, "private-model"),
        request(4, null),
      ],
      expected: { model: "private-model", estimated_cost_usd: 3 },
    },
  ];

  function session(db: Database): unknown {
    return db.query("SELECT model, estimated_cost_usd FROM session").get();
  }

  for (const { name, requests, expected } of cases) {
    test(`${name}, on a full import and after appends`, () => {
      const { dbPath, config } = freshCase();
      const file = join(config.claudeDir, "proj", "c-model.jsonl");
      writeFileSync(file, requests[0] ?? "");
      const db = openDb(dbPath);
      const freshDb = openDb(join(config.claudeDir, "..", "fresh.db"));
      try {
        sync(db, config);
        for (const next of requests.slice(1)) {
          appendFileSync(file, next);
          sync(db, config);
        }
        sync(freshDb, config);
        expect(session(freshDb)).toEqual(expected);
        expect(session(db)).toEqual(expected);
      } finally {
        closeDb(db);
        closeDb(freshDb);
      }
    });

    test(`${name}, on an upgrade when the source file is gone`, () => {
      const { dbPath, config } = freshCase();
      const file = join(config.claudeDir, "proj", "c-model.jsonl");
      writeFileSync(file, requests.join(""));
      const db = openDb(dbPath);
      try {
        sync(db, config);
        db.exec("UPDATE session SET model = 'claude-haiku-4-5', estimated_cost_usd = 1");
        db.exec("UPDATE session_model_usage SET format_version = 4");
        rmSync(file);
        sync(db, config);
        expect(session(db)).toEqual(expected);
        expect(db.query("SELECT peak_context_tokens FROM session").get()).toEqual({
          peak_context_tokens: 1_000_000,
        });
      } finally {
        closeDb(db);
      }
    });
  }

  test("an upgrade corrects a stored window whose model keeps its name", () => {
    const { dbPath, config } = freshCase();
    const file = join(config.claudeDir, "proj", "c-model.jsonl");
    writeFileSync(file, request(1, "claude-4.6-opus-high-thinking").replace("1000000", "50000"));
    const db = openDb(dbPath);
    const window = () =>
      db
        .query("SELECT context_window_tokens AS size, peak_context_tokens AS peak FROM session")
        .get();
    try {
      sync(db, config);
      expect(window()).toEqual({ size: 1_000_000, peak: 50_000 });
      rmSync(file);
      db.exec("UPDATE session SET context_window_tokens = 200000");
      db.exec("UPDATE session_model_usage SET format_version = 4");
      sync(db, config);
      expect(window()).toEqual({ size: 1_000_000, peak: 50_000 });
    } finally {
      closeDb(db);
    }
  });

  test("an upgrade refreshes recommendations even when no cost changes", () => {
    const { dbPath, config } = freshCase();
    const file = join(config.claudeDir, "proj", "c-model.jsonl");
    writeFileSync(file, request(1, "claude-sonnet-4-6"));
    const db = openDb(dbPath);
    try {
      sync(db, config);
      rmSync(file);
      sync(db, config);
      db.exec("UPDATE session_model_usage SET format_version = 4");
      const pending = readSyncStateGeneration(db, SYNC_STATE_RECOMMENDATIONS_PENDING);
      sync(db, config);
      expect(readSyncStateGeneration(db, SYNC_STATE_RECOMMENDATIONS_PENDING)).toBe(pending + 1);
      sync(db, config);
      expect(readSyncStateGeneration(db, SYNC_STATE_RECOMMENDATIONS_PENDING)).toBe(pending + 1);
    } finally {
      closeDb(db);
    }
  });
});

describe("economics totals across appends", () => {
  const SENTINEL_MS = 1_000_000_000;

  function readCheckpoint(db: Database, file: string): Record<string, unknown> {
    const row = db.query("SELECT state_blob FROM ingest_checkpoint WHERE path = ?1").get(file) as {
      state_blob: Uint8Array;
    };
    return JSON.parse(new TextDecoder().decode(Bun.zstdDecompressSync(row.state_blob)));
  }

  function writeCheckpoint(db: Database, file: string, state: Record<string, unknown>): void {
    db.query("UPDATE ingest_checkpoint SET state_blob = ?2 WHERE path = ?1").run(
      file,
      Bun.zstdCompressSync(JSON.stringify(state)),
    );
  }

  function waitingOnUserMs(db: Database): number {
    const row = db.query("SELECT vector_json FROM session_economics").get() as {
      vector_json: string;
    };
    return (JSON.parse(row.vector_json) as { waiting_on_user_ms: number }).waiting_on_user_ms;
  }

  function claudeChunk(second: number, output: number, content: unknown): string {
    return `${JSON.stringify({
      type: "assistant",
      uuid: `chunk-${second}`,
      requestId: "req-split",
      sessionId: "c-split",
      cwd: "/home/dev/work/app",
      timestamp: `2026-11-01T11:00:0${second}.000Z`,
      message: {
        id: "msg-split",
        role: "assistant",
        model: "claude-sonnet-4-6",
        usage: { input_tokens: 5_000, output_tokens: output },
        content: [content],
      },
    })}\n`;
  }

  for (const [name, laterOutput] of [
    ["the same usage", 90],
    ["a larger usage", 240],
  ] as const) {
    test(`a response continued with ${name} updates the totals without rebuilding them`, () => {
      const { dbPath, config } = freshCase();
      const file = join(config.claudeDir, "proj", "c-split.jsonl");
      writeFileSync(
        file,
        claudeTurn("c-split", 1, "req-1") +
          claudeChunk(1, 90, { type: "thinking", thinking: "Plan the answer." }),
      );
      const db = openDb(dbPath);
      try {
        expect(sync(db, config).ingested).toBe(1);
        const state = readCheckpoint(db, file);
        (state.economics as { waitingOnUserMs: number }).waitingOnUserMs += SENTINEL_MS;
        (state.contextWindow as { compactionCount: number }).compactionCount = 77;
        writeCheckpoint(db, file, state);

        appendFileSync(file, claudeChunk(2, laterOutput, { type: "text", text: "The answer." }));
        expect(sync(db, config).ingested).toBe(1);

        expect(waitingOnUserMs(db)).toBeGreaterThanOrEqual(SENTINEL_MS);
        expect(db.query("SELECT compaction_count FROM session").get()).toEqual({
          compaction_count: 77,
        });
      } finally {
        closeDb(db);
      }
    });
  }

  test("a response with thousands of chunks keeps its checkpoint state small", () => {
    const { dir, dbPath, config } = freshCase();
    const claudeFile = join(config.claudeDir, "proj", "c-split.jsonl");
    const piFile = join(config.piDir ?? "", "--work--", "p-split.jsonl");
    const chunks = 2_000;
    const text = { type: "text", text: "More of the same answer." };
    const claudeChunks = (count: number): string =>
      Array.from({ length: count }, () => claudeChunk(3, 90, text)).join("");
    const piChunks = (count: number): string =>
      Array.from(
        { length: count },
        (_, i) =>
          `${JSON.stringify({
            type: "message",
            timestamp: "2026-11-01T11:00:03.000Z",
            message: {
              id: "msg-split",
              role: "assistant",
              model: "claude-sonnet-4-6",
              usage: { input: 100, output: 90 + (i % 50) },
              content: [text],
            },
          })}\n`,
      ).join("");
    writeFileSync(claudeFile, claudeChunk(1, 90, { type: "thinking", thinking: "Plan." }));
    writeFileSync(
      piFile,
      `${JSON.stringify({ type: "session", version: 3, id: "p-split", timestamp: "2026-11-01T11:00:00.000Z", cwd: "/home/dev/work/app" })}\n${piChunks(1)}`,
    );
    const db = openDb(dbPath);
    const freshDb = openDb(join(dir, "fresh.db"));
    try {
      expect(sync(db, config).ingested).toBe(2);
      for (const count of [chunks, 1]) {
        appendFileSync(claudeFile, claudeChunks(count));
        appendFileSync(piFile, piChunks(count));
        expect(sync(db, config).ingested).toBe(2);
      }
      for (const file of [claudeFile, piFile]) {
        const { economics } = readCheckpoint(db, file);
        expect((economics as { openResponses: unknown[] }).openResponses).toHaveLength(1);
        expect(JSON.stringify(economics).length).toBeLessThan(4_096);
      }
      expect(sync(freshDb, config).ingested).toBe(2);
      expect(captureCanonicalSnapshot(db)).toEqual(captureCanonicalSnapshot(freshDb));
    } finally {
      closeDb(db);
      closeDb(freshDb);
    }
  });

  test("replacing one of many outputs billed to one response matches a clean read", () => {
    const { dir, dbPath, config } = freshCase();
    const file = join(config.claudeDir, "proj", "c-split.jsonl");
    const text = { type: "text", text: "Part of the answer." };
    const billedBy = (request: number, output: number): string =>
      claudeChunk(1, output, text).replace("req-split", `req-${request}`);
    const lines = [
      billedBy(0, 900),
      ...Array.from({ length: 11 }, (_, i) => billedBy(i + 1, 50 + i)),
      billedBy(0, 901),
      billedBy(1, 70),
    ];
    const economics = (db: Database): unknown => captureCanonicalSnapshot(db).session_economics;
    const db = openDb(dbPath);
    try {
      for (const [i, line] of lines.entries()) {
        appendFileSync(file, line);
        expect(sync(db, config).ingested).toBe(1);
        const freshDb = openDb(join(dir, `fresh-${i}.db`));
        try {
          expect(sync(freshDb, config).ingested).toBe(1);
          expect(economics(db)).toEqual(economics(freshDb));
        } finally {
          closeDb(freshDb);
        }
      }
    } finally {
      closeDb(db);
    }
  });

  test("a message id object matches however its keys are ordered", () => {
    const { dir, dbPath, config } = freshCase();
    const file = join(config.claudeDir, "proj", "c-split.jsonl");
    const withId = (line: string, id: string): string => line.replace('"msg-split"', id);
    const thinking = { type: "thinking", thinking: "Hm." };
    const text = { type: "text", text: "8 bytes." };
    writeFileSync(file, withId(claudeChunk(1, 12, thinking), '{"z":1,"a":0}'));
    const db = openDb(dbPath);
    const freshDb = openDb(join(dir, "fresh.db"));
    try {
      expect(sync(db, config).ingested).toBe(1);
      appendFileSync(file, withId(claudeChunk(2, 50, text), '{"a":0,"z":1}'));
      expect(sync(db, config).ingested).toBe(1);
      expect(sync(freshDb, config).ingested).toBe(1);
      expect(captureCanonicalSnapshot(db).session_economics).toEqual(
        captureCanonicalSnapshot(freshDb).session_economics,
      );
    } finally {
      closeDb(db);
      closeDb(freshDb);
    }
  });

  test("a numeric message id that overflows does not join two chunks", () => {
    const { dir, dbPath, config } = freshCase();
    const file = join(config.claudeDir, "proj", "c-split.jsonl");
    const withId = (line: string): string => line.replace('"msg-split"', "1e400");
    writeFileSync(file, withId(claudeChunk(1, 10, { type: "thinking", thinking: "Hm." })));
    const db = openDb(dbPath);
    const freshDb = openDb(join(dir, "fresh.db"));
    try {
      expect(sync(db, config).ingested).toBe(1);
      appendFileSync(file, withId(claudeChunk(2, 50, { type: "text", text: "8 bytes." })));
      expect(sync(db, config).ingested).toBe(1);
      expect(sync(freshDb, config).ingested).toBe(1);
      expect(captureCanonicalSnapshot(db).session_economics).toEqual(
        captureCanonicalSnapshot(freshDb).session_economics,
      );
    } finally {
      closeDb(db);
      closeDb(freshDb);
    }
  });

  for (const id of ["a\\udfff", "\\ud83d\\ud83dx", "\\ud83d\\ude00", "a\\u0000b"]) {
    test(`the message id ${id} still matches after the totals are rebuilt`, () => {
      const { dir, dbPath, config } = freshCase();
      const file = join(config.claudeDir, "proj", "c-split.jsonl");
      const withId = (line: string): string => line.replace('"msg-split"', `"${id}"`);
      writeFileSync(file, withId(claudeChunk(1, 10, { type: "thinking", thinking: "Hm." })));
      const db = openDb(dbPath);
      const freshDb = openDb(join(dir, "fresh.db"));
      try {
        expect(sync(db, config).ingested).toBe(1);
        const state = readCheckpoint(db, file);
        (state.economics as { valid: boolean }).valid = false;
        writeCheckpoint(db, file, state);
        appendFileSync(file, claudeTurn("c-split", 2, "req-2"));
        expect(sync(db, config).ingested).toBe(1);
        expect((readCheckpoint(db, file).economics as { valid: boolean }).valid).toBe(true);
        appendFileSync(file, withId(claudeChunk(3, 50, { type: "text", text: "8 bytes." })));
        expect(sync(db, config).ingested).toBe(1);
        expect(sync(freshDb, config).ingested).toBe(1);
        expect(captureCanonicalSnapshot(db).session_economics).toEqual(
          captureCanonicalSnapshot(freshDb).session_economics,
        );
      } finally {
        closeDb(db);
        closeDb(freshDb);
      }
    });
  }

  test("replacing a chunk without content does not rebuild the totals", () => {
    const { dir, dbPath, config } = freshCase();
    const file = join(config.claudeDir, "proj", "c-split.jsonl");
    const empty = (second: number, output: number): string =>
      claudeChunk(second, output, null).replace('"content":[null]', '"content":[]');
    writeFileSync(file, claudeTurn("c-split", 1, "req-1") + empty(1, 10));
    const db = openDb(dbPath);
    const freshDb = openDb(join(dir, "fresh.db"));
    try {
      expect(sync(db, config).ingested).toBe(1);
      const original = waitingOnUserMs(db);
      for (const line of [
        empty(2, 11),
        empty(3, 12),
        claudeChunk(4, 13, { type: "text", text: "The answer." }),
      ]) {
        const state = readCheckpoint(db, file);
        const economics = state.economics as { waitingOnUserMs: number };
        economics.waitingOnUserMs = original + SENTINEL_MS;
        writeCheckpoint(db, file, state);
        appendFileSync(file, line);
        expect(sync(db, config).ingested).toBe(1);
        expect(waitingOnUserMs(db)).toBe(original + SENTINEL_MS);
      }
      const state = readCheckpoint(db, file);
      (state.economics as { waitingOnUserMs: number }).waitingOnUserMs = original;
      writeCheckpoint(db, file, state);
      appendFileSync(file, claudeTurn("c-split", 2, "req-2"));
      expect(sync(db, config).ingested).toBe(1);
      expect(sync(freshDb, config).ingested).toBe(1);
      expect(captureCanonicalSnapshot(db)).toEqual(captureCanonicalSnapshot(freshDb));
    } finally {
      closeDb(db);
      closeDb(freshDb);
    }
  });

  for (const bloom of ["AA==", "!", "A".repeat(2_730)]) {
    test(`a checkpoint with the damaged response filter ${bloom.slice(0, 4)} is rebuilt`, () => {
      const { dir, dbPath, config } = freshCase();
      const file = join(config.piDir ?? "", "--work--", "p-filter.jsonl");
      const reply = (id: number, output: number, content: unknown): string =>
        `${JSON.stringify({
          type: "message",
          timestamp: "2026-11-01T11:00:03.000Z",
          message: {
            id: `msg-${id}`,
            role: "assistant",
            model: "claude-sonnet-4-6",
            usage: { input: 100, output },
            content: [content],
          },
        })}\n`;
      const header = {
        type: "session",
        version: 3,
        id: "p-filter",
        timestamp: "2026-11-01T11:00:00.000Z",
        cwd: "/home/dev/work/app",
      };
      writeFileSync(
        file,
        `${JSON.stringify(header)}\n${reply(0, 100, { type: "thinking", thinking: "Plan." })}${Array.from(
          { length: 130 },
          (_, i) => reply(i + 1, 2, { type: "text", text: "Ok." }),
        ).join("")}`,
      );
      const db = openDb(dbPath);
      const freshDb = openDb(join(dir, "fresh.db"));
      try {
        expect(sync(db, config).ingested).toBe(1);
        const state = readCheckpoint(db, file);
        const economics = state.economics as { seenResponseKeys: unknown };
        expect(economics.seenResponseKeys).toHaveProperty("bloom");
        economics.seenResponseKeys = { bloom };
        writeCheckpoint(db, file, state);
        appendFileSync(file, reply(0, 60, { type: "text", text: "8 bytes." }));
        expect(sync(db, config)).toMatchObject({ ingested: 1, failed: 0 });
        expect(sync(freshDb, config).ingested).toBe(1);
        expect(captureCanonicalSnapshot(db)).toEqual(captureCanonicalSnapshot(freshDb));
      } finally {
        closeDb(db);
        closeDb(freshDb);
      }
    });
  }

  for (const field of ["openResponses", "weights", "seenResponseKeys", "buckets"]) {
    test(`a checkpoint whose economics lost ${field} is rebuilt instead of failing the sync`, () => {
      const { dir, dbPath, config } = freshCase();
      const file = join(config.claudeDir, "proj", "c-damaged.jsonl");
      writeFileSync(file, claudeTurn("c-damaged", 1, "req-1"));
      const db = openDb(dbPath);
      const freshDb = openDb(join(dir, "fresh.db"));
      try {
        expect(sync(db, config).ingested).toBe(1);
        const state = readCheckpoint(db, file);
        delete (state.economics as Record<string, unknown>)[field];
        writeCheckpoint(db, file, state);

        appendFileSync(file, claudeTurn("c-damaged", 2, "req-2"));
        expect(sync(db, config)).toMatchObject({ ingested: 1, failed: 0 });
        expect(readCheckpoint(db, file).economics).toHaveProperty(field);
        expect(sync(freshDb, config).ingested).toBe(1);
        expect(captureCanonicalSnapshot(db)).toEqual(captureCanonicalSnapshot(freshDb));
      } finally {
        closeDb(db);
        closeDb(freshDb);
      }
    });
  }
});

describe("holistic audit regressions", () => {
  test("a Codex spawn_agent result appended after its child was ingested links the child on a targeted watch sync", () => {
    const { dbPath, config } = freshCase();
    const parentId = "33333333-3333-4333-8333-333333333333";
    const childId = "44444444-4444-4444-8444-444444444444";
    const day = join(config.codexDir as string, "sessions", "2026", "11", "01");
    const parentFile = join(day, `rollout-2026-11-01T10-00-00-${parentId}.jsonl`);
    const childFile = join(day, `rollout-2026-11-01T10-00-04-${childId}.jsonl`);
    const line = (timestamp: string, type: string, payload: unknown) =>
      `${JSON.stringify({ timestamp, type, payload })}\n`;
    writeFileSync(
      parentFile,
      line("2026-11-01T10:00:00.000Z", "session_meta", { id: parentId, cwd: "/home/dev/app" }) +
        line("2026-11-01T10:00:01.000Z", "response_item", {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "Spawn a helper agent" }],
        }) +
        line("2026-11-01T10:00:02.000Z", "response_item", {
          type: "function_call",
          name: "spawn_agent",
          arguments: JSON.stringify({ prompt: "inspect tests" }),
          call_id: "call_spawn_late",
        }),
    );
    writeFileSync(
      childFile,
      line("2026-11-01T10:00:04.000Z", "session_meta", {
        id: childId,
        cwd: "/home/dev/app",
        source: { subagent: { thread_spawn: { parent_thread_id: parentId, depth: 1 } } },
      }) +
        line("2026-11-01T10:00:05.000Z", "response_item", {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "inspect tests" }],
        }),
    );

    const db = openDb(dbPath);
    try {
      expect(sync(db, config)).toMatchObject({ ingested: 2, failed: 0 });
      const childLink = () =>
        db
          .query("SELECT is_subagent, spawn_tool_use_id FROM session WHERE source_session_id = ?1")
          .get(childId) as { is_subagent: number; spawn_tool_use_id: string | null };
      expect(childLink()).toEqual({ is_subagent: 1, spawn_tool_use_id: null });

      appendFileSync(
        parentFile,
        line("2026-11-01T10:00:03.000Z", "response_item", {
          type: "function_call_output",
          call_id: "call_spawn_late",
          output: JSON.stringify({
            agent_id: childId,
            status: "spawned",
            notes: "verbose startup context ".repeat(150),
          }),
        }),
      );
      const derivedBefore = readSyncStateGeneration(db, SYNC_STATE_DERIVED_PENDING);
      expect(
        sync(db, config, undefined, undefined, {
          candidatePaths: [parentFile],
          deferDerivedRefresh: true,
        }),
      ).toMatchObject({ ingested: 1, failed: 0 });
      expect(
        db
          .query(
            "SELECT typeof(tool_result) AS kind FROM block WHERE tool_use_id = 'call_spawn_late' AND type = 'tool_result'",
          )
          .get(),
      ).toEqual({ kind: "blob" });
      expect(readSyncStateGeneration(db, SYNC_STATE_DERIVED_PENDING)).toBeGreaterThan(
        derivedBefore,
      );
      expect(childLink()).toEqual({ is_subagent: 1, spawn_tool_use_id: "call_spawn_late" });
    } finally {
      closeDb(db);
    }
  });

  test.each([
    {
      source: "claude",
      run: (lines: string[]) => {
        const state = createClaudeStepper("unknown-claude");
        const table = state.unknownTypes;
        lines.forEach((line, index) => {
          stepClaudeLine(state, line, index + 1, []);
        });
        return { sameTable: state.unknownTypes === table, issues: claudeUnknownTypeIssues(state) };
      },
    },
    {
      source: "codex",
      run: (lines: string[]) => {
        const state = createCodexStepper("unknown-codex");
        const table = state.unknownTypes;
        lines.forEach((line, index) => {
          stepCodexLine(state, line, index + 1, []);
        });
        return { sameTable: state.unknownTypes === table, issues: codexUnknownTypeIssues(state) };
      },
    },
    {
      source: "pi",
      run: (lines: string[]) => {
        const state = createPiStepper("unknown-pi");
        const table = state.unknownTypes;
        lines.forEach((line, index) => {
          stepPiLine(state, line, index + 1, []);
        });
        return { sameTable: state.unknownTypes === table, issues: piUnknownTypeIssues(state) };
      },
    },
  ])("the $source stepper counts many distinct unknown record types in place", ({ run }) => {
    const distinct = 4_000;
    const types = [
      ...Array.from({ length: distinct }, (_, index) => `mystery_${index}`),
      "not printable!",
    ];
    const record = (type: string) =>
      JSON.stringify({ type, timestamp: "2026-11-01T10:00:00.000Z", payload: {} });
    const lines = [...types, ...types, ...types.slice(0, 10)].map(record);

    const { sameTable, issues } = run(lines);

    expect(sameTable).toBe(true);
    const unknown = issues.filter((issue) => issue.code === "unknown_record_type");
    expect(unknown).toHaveLength(types.length);
    const byLabel = new Map(
      unknown.map((issue) => [/unknown record type "(.*)" on/.exec(issue.error)?.[1], issue]),
    );
    types.forEach((type, index) => {
      const issue = byLabel.get(printableType(type));
      expect(issue?.lineNo).toBe(index + 1);
      expect(issue?.error).toContain(`on ${index < 10 ? 3 : 2} line(s)`);
    });
  });

  test.each([
    {
      shape: "unresolved calls",
      calls: MAX_CHECKPOINT_UNMATCHED_CALLS + 1,
      orphans: 0,
      checkpointsAfterResult: 1,
    },
    {
      shape: "orphan results",
      calls: 1,
      orphans: MAX_CHECKPOINT_ORPHAN_RESULT_IDS + 1,
      checkpointsAfterResult: 0,
    },
  ])(
    "a session with too many $shape keeps no checkpoint and still matches a fresh ingest after a late result",
    ({ calls, orphans, checkpointsAfterResult }) => {
      const { dir, dbPath, config } = freshCase();
      const sessionId = `c-budget-${calls}-${orphans}`;
      const file = join(config.claudeDir as string, "proj", `${sessionId}.jsonl`);
      const record = (fields: Record<string, unknown>) =>
        `${JSON.stringify({ sessionId, cwd: "/home/dev/work/app", ...fields })}\n`;
      const callBlocks = Array.from({ length: calls }, (_, index) => ({
        type: "tool_use",
        id: `tu-pending-${index}`,
        name: "Read",
        input: { file_path: `/home/dev/work/app/src/file-${index}.ts` },
      }));
      const orphanBlocks = Array.from({ length: orphans }, (_, index) => ({
        type: "tool_result",
        tool_use_id: `tu-missing-${index}`,
        content: "no call",
      }));
      writeFileSync(
        file,
        record({
          type: "user",
          uuid: "u-1",
          timestamp: "2026-11-01T10:00:00.000Z",
          message: { role: "user", content: "Read every file" },
        }) +
          record({
            type: "assistant",
            uuid: "a-1",
            requestId: "req-1",
            timestamp: "2026-11-01T10:00:01.000Z",
            message: {
              id: "msg_req-1",
              role: "assistant",
              model: "claude-sonnet-4-6",
              stop_reason: "tool_use",
              usage: { input_tokens: 100, output_tokens: 20 },
              content: callBlocks,
            },
          }) +
          (orphans > 0
            ? record({
                type: "user",
                uuid: "u-orphans",
                timestamp: "2026-11-01T10:00:02.000Z",
                message: { role: "user", content: orphanBlocks },
              })
            : ""),
      );

      const db = openDb(dbPath);
      const freshDb = openDb(join(dir, "fresh.db"));
      const checkpoints = () =>
        (
          db.query("SELECT COUNT(*) AS n FROM ingest_checkpoint WHERE path = ?1").get(file) as {
            n: number;
          }
        ).n;
      try {
        expect(sync(db, config).ingested).toBe(1);
        expect(checkpoints()).toBe(0);

        appendFileSync(
          file,
          record({
            type: "user",
            uuid: "u-late",
            timestamp: "2026-11-01T10:00:05.000Z",
            message: {
              role: "user",
              content: [
                { type: "tool_result", tool_use_id: "tu-pending-0", content: "late output" },
              ],
            },
          }),
        );
        expect(sync(db, config).ingested).toBe(1);
        expect(checkpoints()).toBe(checkpointsAfterResult);
        expect(sync(freshDb, config).ingested).toBe(1);
        assertDatabaseIntegrity(db);
        expect(captureCanonicalSnapshot(db)).toEqual(captureCanonicalSnapshot(freshDb));
        expect(
          db
            .query(
              "SELECT output_bytes FROM tool_call WHERE tool_use_id = 'tu-pending-0' AND result_block_id IS NOT NULL",
            )
            .get(),
        ).toEqual({ output_bytes: "late output".length });
      } finally {
        closeDb(db);
        closeDb(freshDb);
      }
    },
  );

  test("a zero-ingest sweep that regenerates deferred recommendations reports the refresh", async () => {
    const { dbPath, config } = freshCase();
    const fileA = join(config.claudeDir as string, "proj", "c-rec-a.jsonl");
    const fileB = join(config.claudeDir as string, "proj", "c-rec-b.jsonl");
    writeFileSync(fileA, claudeTurn("c-rec-a", 1, "req-1"));
    const db = openDb(dbPath);
    try {
      let refreshed = 0;
      const onRecommendationsRefreshed = () => {
        refreshed += 1;
      };
      expect(sync(db, config, undefined, undefined, { onRecommendationsRefreshed }).ingested).toBe(
        1,
      );
      expect(refreshed).toBe(1);

      writeFileSync(fileB, `${claudeTurn("c-rec-b", 1, "req-2")}{not valid json\n`);
      expect(
        sync(db, config, undefined, undefined, {
          candidatePaths: [fileB],
          deferDerivedRefresh: true,
          onRecommendationsRefreshed,
        }).ingested,
      ).toBe(1);
      expect(refreshed).toBe(1);

      await Bun.sleep(5);
      const sweep = sync(db, config, undefined, undefined, {
        recommendationMinIntervalMs: 1,
        onRecommendationsRefreshed,
      });
      expect(sweep.ingested).toBe(0);
      expect(refreshed).toBe(2);

      await Bun.sleep(5);
      sync(db, config, undefined, undefined, {
        recommendationMinIntervalMs: 1,
        onRecommendationsRefreshed,
      });
      expect(refreshed).toBe(2);
    } finally {
      closeDb(db);
    }
  });

  test("a head rewrite racing an append cannot leak into the next checkpoint prefix hash", () => {
    const { dir, dbPath, config } = freshCase();
    const file = join(config.claudeDir as string, "proj", "c-prefix-race.jsonl");
    writeFileSync(file, claudeTurn("c-prefix-race", 1, "req-1"));
    const db = openDb(dbPath);
    const freshDb = openDb(join(dir, "fresh.db"));
    try {
      expect(sync(db, config).ingested).toBe(1);
      const prior = db
        .query("SELECT size, mtime, session_id FROM ingest_source WHERE path = ?1")
        .get(file) as { size: number; mtime: number; session_id: number };
      appendFileSync(file, claudeTurn("c-prefix-race", 2, "req-2"));

      const original = readFileSync(file);
      const marker = original.indexOf("Prompt 1 ");
      expect(marker).toBeGreaterThan(-1);
      const realReadSync = fs.readSync;
      let mutated = false;
      const fd = openSync(file, "r");
      const readSpy = spyOn(fs, "readSync").mockImplementation(((...args: unknown[]) => {
        const count = (realReadSync as (...a: unknown[]) => number)(...args);
        const position = args[4];
        if (!mutated && typeof position === "number" && position >= prior.size) {
          mutated = true;
          const writer = openSync(file, "r+");
          try {
            writeSync(writer, Buffer.from("Prompt 9 "), 0, 9, marker);
            const appended = Buffer.from(claudeTurn("c-prefix-race", 3, "req-3"));
            writeSync(writer, appended, 0, appended.length, original.length);
          } finally {
            closeSync(writer);
          }
        }
        return count;
      }) as typeof fs.readSync);
      try {
        const res = tryIncrementalIngest({
          db,
          fd,
          stats: fstatSync(fd),
          sourcePath: file,
          tool: "claude_code",
          archived: false,
          priorSize: prior.size,
          priorMtime: prior.mtime,
          priorSessionId: prior.session_id,
          ingestRevision: INGEST_PIPELINE_REVISION,
          expectedRevision: INGEST_PIPELINE_REVISION,
          sidecarMeta: null,
          codexTitles: new Map(),
        });
        expect(mutated).toBe(true);
        expect(res.kind).toBe("ingested");
      } finally {
        readSpy.mockRestore();
        closeSync(fd);
      }

      sync(db, config);
      expect(sync(freshDb, config).ingested).toBe(1);
      expect(search(db, "Prompt 9").length).toBeGreaterThan(0);
      assertDatabaseIntegrity(db);
      expect(captureCanonicalSnapshot(db)).toEqual(captureCanonicalSnapshot(freshDb));
    } finally {
      closeDb(db);
      closeDb(freshDb);
    }
  });

  test("full reads stop at the stat snapshot even when a line lands after it", () => {
    const { dir } = freshCase();
    const file = join(dir, "snapshot.jsonl");
    writeFileSync(file, '{"a":1}\n');
    const fd = openSync(file, "r+");
    try {
      const stats = sourceFileStats(fstatSync(fd, { bigint: true }));
      const extra = Buffer.from('{"b":2}\n');
      writeSync(fd, extra, 0, extra.length, stats.size);
      expect(fstatSync(fd).size).toBe(stats.size + extra.length);
      const buf = readSourceBuffer(fd, stats.size);
      expect(buf?.toString("utf8")).toBe('{"a":1}\n');
    } finally {
      closeSync(fd);
    }
  });

  test("a checkpoint already past its recorded source size recovers with a full reparse", () => {
    const { dir, dbPath, config } = freshCase();
    const file = join(config.claudeDir as string, "proj", "c-ahead.jsonl");
    writeFileSync(file, claudeTurn("c-ahead", 1, "req-1") + claudeTurn("c-ahead", 2, "req-2"));
    const db = openDb(dbPath);
    const freshDb = openDb(join(dir, "fresh.db"));
    try {
      expect(sync(db, config).ingested).toBe(1);
      const { size } = db.query("SELECT size FROM ingest_source WHERE path = ?1").get(file) as {
        size: number;
      };
      db.run("UPDATE ingest_source SET size = ?2 WHERE path = ?1", [file, size - 10]);
      appendFileSync(file, claudeTurn("c-ahead", 3, "req-3"));

      const report = sync(db, config);
      expect(report.ingested).toBe(1);
      expect(report.skipped).toBe(0);
      const row = db
        .query(
          `SELECT s.size AS size, c.parsed_offset AS parsed_offset
             FROM ingest_source s JOIN ingest_checkpoint c ON c.path = s.path
            WHERE s.path = ?1`,
        )
        .get(file) as { size: number; parsed_offset: number };
      expect(row.parsed_offset).toBeLessThanOrEqual(row.size);
      expect(row.size).toBe(statSync(file).size);

      expect(sync(freshDb, config).ingested).toBe(1);
      assertDatabaseIntegrity(db);
      expect(captureCanonicalSnapshot(db)).toEqual(captureCanonicalSnapshot(freshDb));
    } finally {
      closeDb(db);
      closeDb(freshDb);
    }
  });

  test("a recommendation refresh racing unsettled lineage and worktree work leaves its generation pending", () => {
    const { dir, dbPath, config } = freshCase();
    const fileA = join(config.claudeDir as string, "proj", "c-rec-race-a.jsonl");
    const fileB = join(config.claudeDir as string, "proj", "c-rec-race-b.jsonl");
    writeFileSync(fileA, claudeTurn("c-rec-race-a", 1, "req-1"));
    const dbA = openDb(dbPath);
    const dbB = openDb(dbPath);
    const freshDb = openDb(join(dir, "fresh.db"));
    try {
      expect(sync(dbA, config).ingested).toBe(1);

      writeFileSync(fileB, claudeTurn("c-rec-race-b", 1, "req-2"));
      expect(
        sync(dbB, config, undefined, undefined, {
          candidatePaths: [fileB],
          deferDerivedRefresh: true,
        }).ingested,
      ).toBe(1);
      const pending = readSyncStateGeneration(dbA, SYNC_STATE_RECOMMENDATIONS_PENDING);
      expect(readSyncStateGeneration(dbA, SYNC_STATE_DERIVED_PENDING)).toBeGreaterThan(
        readSyncStateGeneration(dbA, SYNC_STATE_DERIVED_CLEARED),
      );

      expect(regenerateRecommendations(dbA)).toBe(true);
      expect(readSyncStateGeneration(dbA, SYNC_STATE_RECOMMENDATIONS_CLEARED)).toBeLessThan(
        pending,
      );

      let refreshed = 0;
      sync(dbB, config, undefined, undefined, {
        onRecommendationsRefreshed: () => {
          refreshed += 1;
        },
      });
      expect(refreshed).toBe(1);
      expect(readSyncStateGeneration(dbB, SYNC_STATE_RECOMMENDATIONS_CLEARED)).toBe(pending);

      expect(sync(freshDb, config).ingested).toBe(2);
      const recommendations = (db: typeof dbA) =>
        db.query("SELECT key, detail, score FROM recommendation ORDER BY key").all();
      expect(recommendations(dbB)).toEqual(recommendations(freshDb));
    } finally {
      closeDb(dbA);
      closeDb(dbB);
      closeDb(freshDb);
    }
  });
});

function paddedClaudeTranscript(sessionId: string, turns: number): string {
  let out = "";
  for (let turn = 1; turn <= turns; turn++) {
    out += claudeTurn(sessionId, turn, `req-${turn}`, 40, `TOKEN${turn}AAAA ${"x".repeat(6000)}`);
  }
  return out;
}

function priorSource(
  db: Database,
  file: string,
): { size: number; mtime: number; session_id: number } {
  return db
    .query("SELECT size, mtime, session_id FROM ingest_source WHERE path = ?1")
    .get(file) as { size: number; mtime: number; session_id: number };
}

function incrementalInput(
  db: Database,
  fd: number,
  file: string,
  prior: { size: number; mtime: number; session_id: number },
): Parameters<typeof tryIncrementalIngest>[0] {
  return {
    db,
    fd,
    stats: fstatSync(fd),
    sourcePath: file,
    tool: "claude_code",
    archived: false,
    priorSize: prior.size,
    priorMtime: prior.mtime,
    priorSessionId: prior.session_id,
    ingestRevision: INGEST_PIPELINE_REVISION,
    expectedRevision: INGEST_PIPELINE_REVISION,
    sidecarMeta: null,
    codexTitles: new Map(),
  };
}

describe("checkpoint prefix hash samples only validated head and tail bytes", () => {
  test("extending prior samples with parsed delta bytes matches hashing the whole ingested prefix", () => {
    const sample = ANCHOR_SAMPLE_BYTES;
    const full = Buffer.alloc(sample * 4 + 123);
    for (let i = 0; i < full.length; i++) {
      full[i] = (i * 31 + 7) % 251;
    }
    for (const priorLen of [0, 1, 100, sample - 1, sample, sample + 5, sample * 2 + 9]) {
      for (const deltaLen of [0, 1, 50, sample - 1, sample, sample + 7, sample * 2]) {
        const nextLen = priorLen + deltaLen;
        const prior = {
          parsedOffset: priorLen,
          head: full.subarray(0, Math.min(sample, priorLen)),
          tail: full.subarray(Math.max(0, priorLen - sample), priorLen),
        };
        const next = extendPrefixSamples(prior, full.subarray(priorLen, nextLen));
        expect(next.parsedOffset).toBe(nextLen);
        expect(next.head.equals(full.subarray(0, Math.min(sample, nextLen)))).toBe(true);
        expect(next.tail.equals(full.subarray(Math.max(0, nextLen - sample), nextLen))).toBe(true);
      }
    }
  });

  test("a rewrite in the unsampled middle racing an append never enters the next checkpoint hash", () => {
    const { dbPath, config } = freshCase();
    const file = join(config.claudeDir as string, "proj", "c-mid-race.jsonl");
    writeFileSync(file, paddedClaudeTranscript("c-mid-race", 10));
    const db = openDb(dbPath);
    try {
      expect(sync(db, config).ingested).toBe(1);
      const prior = priorSource(db, file);
      expect(prior.size).toBeGreaterThan(ANCHOR_SAMPLE_BYTES * 3);
      appendFileSync(file, claudeTurn("c-mid-race", 11, "req-11"));
      const ingested = readFileSync(file);

      const target = Math.floor((ingested.length - 4096) / 2);
      const editAt = ingested.indexOf("xxxxxxxx", target);
      expect(editAt).toBeGreaterThan(ANCHOR_SAMPLE_BYTES);
      expect(editAt + 8).toBeLessThan(prior.size - ANCHOR_SAMPLE_BYTES);

      const realReadSync = fs.readSync;
      const reads: { start: number; end: number }[] = [];
      let mutated = false;
      const fd = openSync(file, "r+");
      let editedChunk = "";
      try {
        const readSpy = spyOn(fs, "readSync").mockImplementation(((...args: unknown[]) => {
          const count = (realReadSync as (...a: unknown[]) => number)(...args);
          const position = args[4];
          if (args[0] === fd && typeof position === "number") {
            reads.push({ start: position, end: position + count });
            if (!mutated && position >= prior.size) {
              mutated = true;
              writeSync(fd, Buffer.from("yyyyyyyy"), 0, 8, editAt);
              const appended = Buffer.from(claudeTurn("c-mid-race", 12, "req-12"));
              writeSync(fd, appended, 0, appended.length, ingested.length);
            }
          }
          return count;
        }) as typeof fs.readSync);
        try {
          expect(tryIncrementalIngest(incrementalInput(db, fd, file, prior)).kind).toBe("ingested");
          expect(mutated).toBe(true);
        } finally {
          readSpy.mockRestore();
        }
        const probe = Buffer.alloc(8);
        expect(fs.readSync(fd, probe, 0, 8, editAt)).toBe(8);
        editedChunk = probe.toString();
      } finally {
        closeSync(fd);
      }

      const unsampledStart = ANCHOR_SAMPLE_BYTES;
      const unsampledEnd = prior.size - ANCHOR_SAMPLE_BYTES;
      expect(reads.filter((r) => r.start < unsampledEnd && r.end > unsampledStart)).toEqual([]);

      const checkpoint = db
        .query("SELECT parsed_offset, prefix_hash FROM ingest_checkpoint WHERE path = ?1")
        .get(file) as { parsed_offset: number; prefix_hash: string };
      expect(checkpoint.parsed_offset).toBe(ingested.length);
      expect(checkpoint.prefix_hash).toBe(
        computePrefixHashFromBuffer(ingested, checkpoint.parsed_offset),
      );
      expect(editedChunk).toBe("yyyyyyyy");
    } finally {
      closeDb(db);
    }
  });

  for (const region of ["head", "tail"] as const) {
    test(`a rewrite touching the sampled ${region} during an append falls back to a full re-parse`, () => {
      const { dir, dbPath, config } = freshCase();
      const file = join(config.claudeDir as string, "proj", `c-${region}-edit.jsonl`);
      writeFileSync(file, paddedClaudeTranscript(`c-${region}-edit`, 10));
      const db = openDb(dbPath);
      const freshDb = openDb(join(dir, "fresh.db"));
      try {
        expect(sync(db, config).ingested).toBe(1);
        const prior = priorSource(db, file);
        const original = readFileSync(file);
        const token = region === "head" ? "TOKEN1AAAA" : "TOKEN10AAAA";
        const replacement = region === "head" ? "TOKEN1BBBB" : "TOKEN10BBBB";
        const at = original.indexOf(token);
        if (region === "head") {
          expect(at + token.length).toBeLessThan(ANCHOR_SAMPLE_BYTES);
        } else {
          expect(at).toBeGreaterThan(prior.size - ANCHOR_SAMPLE_BYTES);
        }
        const fd = openSync(file, "r+");
        try {
          writeSync(fd, Buffer.from(replacement), 0, replacement.length, at);
          const appended = Buffer.from(claudeTurn(`c-${region}-edit`, 11, "req-11"));
          writeSync(fd, appended, 0, appended.length, original.length);
          expect(tryIncrementalIngest(incrementalInput(db, fd, file, prior)).kind).toBe("fallback");
        } finally {
          closeSync(fd);
        }
        expect(sync(db, config).ingested).toBe(1);
        expect(search(db, replacement).length).toBeGreaterThan(0);
        expect(sync(freshDb, config).ingested).toBe(1);
        assertDatabaseIntegrity(db);
        expect(captureCanonicalSnapshot(db)).toEqual(captureCanonicalSnapshot(freshDb));
      } finally {
        closeDb(db);
        closeDb(freshDb);
      }
    });
  }
});

const V34_INGEST_REVISION = 23;

function downgradeToV34Revision23(dbPath: string, staleSql: string): void {
  const raw = new Database(dbPath);
  try {
    raw.exec(`
      DROP TRIGGER IF EXISTS block_au;
      CREATE TRIGGER block_au AFTER UPDATE ON block BEGIN
        INSERT INTO block_fts(block_fts, rowid, text, tool_name, tool_input)
        VALUES ('delete', old.id, old.text, old.tool_name, old.tool_input);
        INSERT INTO block_fts(rowid, text, tool_name, tool_input)
        VALUES (new.id, new.text, new.tool_name, new.tool_input);
      END;
      DELETE FROM schema_migrations WHERE version > 34;
    `);
    raw.query("UPDATE ingest_source SET ingest_revision = ?1").run(V34_INGEST_REVISION);
    raw.exec(staleSql);
  } finally {
    raw.close();
  }
}

describe("upgrading a v34 archive at ingest revision 23", () => {
  test("re-derives search_count for run_shell_command, powershell, and run_in_terminal calls", () => {
    expect(INGEST_PIPELINE_REVISION).toBeGreaterThan(V34_INGEST_REVISION);
    const { dir, dbPath, config } = freshCase();
    const sessionId = "c-shell-search";
    const file = join(config.claudeDir as string, "proj", `${sessionId}.jsonl`);
    const toolLine = (turn: number, name: string) =>
      `${JSON.stringify({
        type: "assistant",
        uuid: `tool-${turn}`,
        requestId: `req-tool-${turn}`,
        sessionId,
        cwd: "/home/dev/work/app",
        timestamp: `2026-11-01T10:00:0${turn}.700Z`,
        message: {
          id: `msg_tool_${turn}`,
          role: "assistant",
          model: "claude-sonnet-4-6",
          stop_reason: "tool_use",
          usage: { input_tokens: 10, output_tokens: 5 },
          content: [
            {
              type: "tool_use",
              id: `toolu_${name}`,
              name,
              input: { command: "rg needle src" },
            },
          ],
        },
      })}\n`;
    writeFileSync(
      file,
      claudeTurn(sessionId, 1, "req-1") +
        toolLine(2, "run_shell_command") +
        toolLine(3, "powershell") +
        toolLine(4, "run_in_terminal"),
    );
    const db0 = openDb(dbPath);
    try {
      expect(sync(db0, config).ingested).toBe(1);
    } finally {
      closeDb(db0);
    }
    downgradeToV34Revision23(dbPath, "UPDATE session SET search_count = 0");

    const db = openDb(dbPath);
    const freshDb = openDb(join(dir, "fresh.db"));
    try {
      expect(sync(db, config).ingested).toBe(1);
      expect(sync(freshDb, config).ingested).toBe(1);
      const searchCount = (target: Database) =>
        (target.query("SELECT search_count FROM session").get() as { search_count: number })
          .search_count;
      expect(searchCount(freshDb)).toBe(3);
      expect(searchCount(db)).toBe(3);
      assertDatabaseIntegrity(db);
      expect(captureCanonicalSnapshot(db)).toEqual(captureCanonicalSnapshot(freshDb));
    } finally {
      closeDb(db);
      closeDb(freshDb);
    }
  });

  test("links a Codex child whose spawn result was already ingested without a spawn_tool_use_id", () => {
    expect(INGEST_PIPELINE_REVISION).toBeGreaterThan(V34_INGEST_REVISION);
    const { dir, dbPath, config } = freshCase();
    const parentId = "55555555-5555-4555-8555-555555555555";
    const childId = "66666666-6666-4666-8666-666666666666";
    const day = join(config.codexDir as string, "sessions", "2026", "11", "01");
    const line = (timestamp: string, type: string, payload: unknown) =>
      `${JSON.stringify({ timestamp, type, payload })}\n`;
    writeFileSync(
      join(day, `rollout-2026-11-01T10-00-00-${parentId}.jsonl`),
      line("2026-11-01T10:00:00.000Z", "session_meta", { id: parentId, cwd: "/home/dev/app" }) +
        line("2026-11-01T10:00:01.000Z", "response_item", {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "Spawn a helper agent" }],
        }) +
        line("2026-11-01T10:00:02.000Z", "response_item", {
          type: "function_call",
          name: "spawn_agent",
          arguments: JSON.stringify({ prompt: "inspect tests" }),
          call_id: "call_spawn_r23",
        }) +
        line("2026-11-01T10:00:03.000Z", "response_item", {
          type: "function_call_output",
          call_id: "call_spawn_r23",
          output: JSON.stringify({ agent_id: childId, status: "spawned" }),
        }),
    );
    writeFileSync(
      join(day, `rollout-2026-11-01T10-00-04-${childId}.jsonl`),
      line("2026-11-01T10:00:04.000Z", "session_meta", {
        id: childId,
        cwd: "/home/dev/app",
        source: { subagent: { thread_spawn: { parent_thread_id: parentId, depth: 1 } } },
      }) +
        line("2026-11-01T10:00:05.000Z", "response_item", {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "inspect tests" }],
        }),
    );
    const childLink = (target: Database) =>
      target
        .query("SELECT is_subagent, spawn_tool_use_id FROM session WHERE source_session_id = ?1")
        .get(childId) as { is_subagent: number; spawn_tool_use_id: string | null };

    const db0 = openDb(dbPath);
    try {
      expect(sync(db0, config).ingested).toBe(2);
    } finally {
      closeDb(db0);
    }
    downgradeToV34Revision23(
      dbPath,
      `UPDATE session SET spawn_tool_use_id = NULL WHERE source_session_id = '${childId}'`,
    );

    const db = openDb(dbPath);
    const freshDb = openDb(join(dir, "fresh.db"));
    try {
      expect(childLink(db)).toEqual({ is_subagent: 1, spawn_tool_use_id: null });
      expect(sync(db, config).ingested).toBe(2);
      expect(sync(freshDb, config).ingested).toBe(2);
      expect(childLink(freshDb)).toEqual({ is_subagent: 1, spawn_tool_use_id: "call_spawn_r23" });
      expect(childLink(db)).toEqual(childLink(freshDb));
      assertDatabaseIntegrity(db);
      expect(captureCanonicalSnapshot(db)).toEqual(captureCanonicalSnapshot(freshDb));
    } finally {
      closeDb(db);
      closeDb(freshDb);
    }
  });
});

describe("EconomicsCache across a worker and a server connection", () => {
  test("a recommendation-only sweep moves data_version without a rebuild, and economics writes still rebuild", async () => {
    const { dbPath, config } = freshCase();
    const fileA = join(config.claudeDir as string, "proj", "c-econ-a.jsonl");
    const fileB = join(config.claudeDir as string, "proj", "c-econ-b.jsonl");
    writeFileSync(fileA, claudeTurn("c-econ-a", 1, "req-a1", 100));
    writeFileSync(fileB, claudeTurn("c-econ-b", 1, "req-b1", 60));

    const serverDb = openDb(dbPath);
    const workerDb = openDb(dbPath);
    let builds = 0;
    const cache = new EconomicsCache({
      dbPath,
      db: serverDb,
      computeVectors: (path) => {
        builds += 1;
        const reader = new Database(path, { readonly: true, strict: true });
        try {
          return Promise.resolve(computeSessionEconomicsVectors(reader));
        } finally {
          reader.close();
        }
      },
    });
    const sessionIdFor = (source: string) =>
      (
        workerDb.query("SELECT id FROM session WHERE source_session_id = ?1").get(source) as {
          id: number;
        }
      ).id;
    const expectRebuildAfter = async (write: () => void) => {
      const seqBefore = readEconomicsSeq(workerDb) ?? 0;
      const buildsBefore = builds;
      write();
      expect(readEconomicsSeq(serverDb) ?? 0).toBeGreaterThan(seqBefore);
      await cache.get();
      await cache.settled();
      expect(builds).toBe(buildsBefore + 1);
      expect(await cache.get()).toEqual(tokenEconomics(serverDb));
      expect(builds).toBe(buildsBefore + 1);
    };
    try {
      expect(sync(workerDb, config).ingested).toBe(2);
      const warmed = await cache.get();
      expect(warmed).toEqual(tokenEconomics(serverDb));
      expect(builds).toBe(1);

      const dataVersionBefore = cache.dataVersion();
      const seqBefore = readEconomicsSeq(serverDb);
      bumpSyncStateGeneration(workerDb, SYNC_STATE_RECOMMENDATIONS_PENDING);
      let refreshed = 0;
      const sweep = sync(workerDb, config, undefined, undefined, {
        onRecommendationsRefreshed: () => {
          refreshed += 1;
        },
      });
      expect(sweep.ingested).toBe(0);
      expect(refreshed).toBe(1);
      expect(cache.dataVersion()).not.toBe(dataVersionBefore);
      expect(readEconomicsSeq(serverDb)).toBe(seqBefore);
      expect(await cache.get()).toEqual(warmed);
      await cache.settled();
      expect(builds).toBe(1);
      expect(await cache.get()).toEqual(tokenEconomics(serverDb));
      expect(builds).toBe(1);

      await expectRebuildAfter(() => {
        appendFileSync(fileA, claudeTurn("c-econ-a", 2, "req-a2", 80));
        expect(sync(workerDb, config).ingested).toBe(1);
      });
      await expectRebuildAfter(() => {
        const row = workerDb
          .query("SELECT session_id, vector_json FROM session_economics WHERE session_id = ?1")
          .get(sessionIdFor("c-econ-b")) as { session_id: number; vector_json: string };
        const stale = { ...JSON.parse(row.vector_json), input_cost: 123.45 };
        workerDb
          .query("UPDATE session_economics SET vector_json = ?2 WHERE session_id = ?1")
          .run(row.session_id, JSON.stringify(stale));
        expect(sync(workerDb, config).repriced).toBe(1);
      });
      await expectRebuildAfter(() => {
        expect(setSessionUserState(workerDb, sessionIdFor("c-econ-a"), "archived")).toBe(true);
      });
      await expectRebuildAfter(() => {
        expect(setSessionUserState(workerDb, sessionIdFor("c-econ-a"), "visible")).toBe(true);
      });
      await expectRebuildAfter(() => {
        expect(setSessionUserState(workerDb, sessionIdFor("c-econ-b"), "deleted")).toBe(true);
      });
    } finally {
      cache.dispose();
      await cache.settled();
      closeDb(serverDb);
      closeDb(workerDb);
    }
  });

  test("incremental commit check preserves exact 64-bit bigint device and inode values", () => {
    const { dbPath, config } = freshCase();
    const file = join(config.claudeDir as string, "proj", "c-bigint-ino.jsonl");
    writeFileSync(file, claudeTurn("c-bigint-ino", 1, "req-1"));
    const db = openDb(dbPath);
    try {
      expect(sync(db, config).ingested).toBe(1);
      const prior = priorSource(db, file);
      appendFileSync(file, claudeTurn("c-bigint-ino", 2, "req-2"));

      const devBig = 9007199254740995n;
      const inoBig = 9007199254740993n;
      const roundedCollisionIno = 9007199254740992n;
      expect(Number(inoBig)).toBe(Number(roundedCollisionIno));

      const realStatSync = fs.statSync;
      const fd = openSync(file, "r");
      try {
        const realBig = fstatSync(fd, { bigint: true });
        const statsBig = Object.assign(Object.create(Object.getPrototypeOf(realBig)), realBig, {
          dev: devBig,
          ino: inoBig,
        });
        const projected = sourceFileStats(statsBig);
        expect(projected.dev).toBe(devBig);
        expect(projected.ino).toBe(inoBig);

        let liveIno = roundedCollisionIno;
        const statSpy = spyOn(fs, "statSync").mockImplementation(((...args: unknown[]) => {
          const result = (realStatSync as (...a: unknown[]) => unknown)(...args);
          if (args[0] === file && typeof (result as { ino?: unknown })?.ino === "bigint") {
            return Object.assign(Object.create(Object.getPrototypeOf(result)), result, {
              dev: devBig,
              ino: liveIno,
            });
          }
          return result;
        }) as typeof fs.statSync);
        try {
          const mismatch = tryIncrementalIngest({
            db,
            fd,
            stats: projected,
            mtimeNs: statsBig.mtimeNs,
            ctimeNs: statsBig.ctimeNs,
            sourcePath: file,
            tool: "claude_code",
            archived: false,
            priorSize: prior.size,
            priorMtime: prior.mtime,
            priorSessionId: prior.session_id,
            ingestRevision: INGEST_PIPELINE_REVISION,
            expectedRevision: INGEST_PIPELINE_REVISION,
            sidecarMeta: null,
            codexTitles: new Map(),
          });
          expect(mismatch.kind).toBe("conflict");

          liveIno = inoBig;
          const match = tryIncrementalIngest({
            db,
            fd,
            stats: projected,
            mtimeNs: statsBig.mtimeNs,
            ctimeNs: statsBig.ctimeNs,
            sourcePath: file,
            tool: "claude_code",
            archived: false,
            priorSize: prior.size,
            priorMtime: prior.mtime,
            priorSessionId: prior.session_id,
            ingestRevision: INGEST_PIPELINE_REVISION,
            expectedRevision: INGEST_PIPELINE_REVISION,
            sidecarMeta: null,
            codexTitles: new Map(),
          });
          expect(match.kind).toBe("ingested");
        } finally {
          statSpy.mockRestore();
        }
      } finally {
        closeSync(fd);
      }
    } finally {
      closeDb(db);
    }
  });
});

describe("torn invalid UTF-8 tails", () => {
  test("keep a small tail verbatim for diagnostics", () => {
    const tail = Buffer.concat([Buffer.from('{"type":"user","x":"'), Buffer.from([0xff])]);
    const scanned = scanLinesFromBuffer(Buffer.concat([Buffer.from("{}\n"), tail]), 0, 1);
    expect(scanned.tornIssue).toEqual({
      code: "unparsed_line",
      lineNo: 2,
      error: "record is not valid JSON",
      rawLine: tail.toString("utf8"),
    });
  });

  test("drop an oversized tail from the stored diagnostic", () => {
    const tail = Buffer.alloc(MAX_RECORD_BYTES + 1, 0x61);
    tail[0] = 0xff;
    const scanned = scanLinesFromBuffer(Buffer.concat([Buffer.from("{}\n"), tail]), 0, 1);
    expect(scanned.parsedOffset).toBe(3);
    expect(scanned.tornIssue).toEqual({
      code: "unparsed_line",
      lineNo: 2,
      error: RECORD_LIMIT_MESSAGE,
      rawLine: null,
    });
  });
});

describe("Codex agent metadata on append", () => {
  test("a later session_meta that renames the agent matches a fresh ingest", () => {
    const { dir, dbPath, config } = freshCase();
    const childId = "55555555-5555-4555-8555-555555555555";
    const day = join(config.codexDir as string, "sessions", "2026", "11", "01");
    const childFile = join(day, `rollout-2026-11-01T10-00-04-${childId}.jsonl`);
    const line = (timestamp: string, type: string, payload: unknown) =>
      `${JSON.stringify({ timestamp, type, payload })}\n`;
    const meta = (nickname: string, role: string, depth: number) => ({
      id: childId,
      cwd: "/home/dev/app",
      source: {
        subagent: {
          thread_spawn: {
            parent_thread_id: "66666666-6666-4666-8666-666666666666",
            depth,
            agent_nickname: nickname,
            agent_role: role,
          },
        },
      },
    });
    writeFileSync(
      childFile,
      line("2026-11-01T10:00:04.000Z", "session_meta", meta("scout", "explorer", 1)) +
        line("2026-11-01T10:00:05.000Z", "response_item", {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "inspect tests" }],
        }),
    );
    const db = openDb(dbPath);
    const freshDb = openDb(join(dir, "fresh.db"));
    try {
      expect(sync(db, config)).toMatchObject({ ingested: 1, failed: 0 });
      appendFileSync(
        childFile,
        line("2026-11-01T10:00:06.000Z", "session_meta", meta("ranger", "reviewer", 2)) +
          line("2026-11-01T10:00:07.000Z", "response_item", {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "done" }],
          }),
      );
      expect(sync(db, config)).toMatchObject({ ingested: 1, failed: 0 });
      expect(sync(freshDb, config)).toMatchObject({ ingested: 1, failed: 0 });
      const agentColumns = (target: Database) =>
        target.query("SELECT agent_id, agent_type, spawn_depth FROM session").all();
      expect(agentColumns(db)).toEqual([
        { agent_id: "ranger", agent_type: "reviewer", spawn_depth: 2 },
      ]);
      expect(agentColumns(db)).toEqual(agentColumns(freshDb));
      expect(captureCanonicalSnapshot(db)).toEqual(captureCanonicalSnapshot(freshDb));
    } finally {
      closeDb(db);
      closeDb(freshDb);
    }
  });
});

describe("EconomicsCache.refreshSessions without an own-write count", () => {
  test("rebuilds instead of adopting an economics sequence it cannot verify", async () => {
    const { dbPath, config } = freshCase();
    const claudeFile = join(config.claudeDir, "proj", "c-unverified.jsonl");
    writeFileSync(claudeFile, claudeTurn("c-unverified", 1, "req-1", 40));
    const db = openDb(dbPath);
    try {
      expect(sync(db, config).ingested).toBe(1);
      const sessionId = (db.query("SELECT id FROM session LIMIT 1").get() as { id: number }).id;
      let rebuilds = 0;
      const cache = new EconomicsCache({ dbPath, db, onRebuilt: () => rebuilds++ });
      try {
        await cache.get();
        const seqBefore = readEconomicsSeq(db);
        appendFileSync(claudeFile, claudeTurn("c-unverified", 2, "req-2", 120));
        expect(sync(db, config).ingested).toBe(1);
        expect(readEconomicsSeq(db)).not.toBe(seqBefore);

        cache.refreshSessions([sessionId]);
        await cache.settled();
        expect(rebuilds).toBe(1);
        expect(await cache.get()).toEqual(tokenEconomics(db));
      } finally {
        cache.dispose();
        await cache.settled();
      }
    } finally {
      closeDb(db);
    }
  });
});

describe("Codex spawn candidate order", () => {
  test("the latest spawn_agent call by transcript position wins even when its call and result block IDs are older", () => {
    const { dbPath, config } = freshCase();
    const parentId = "77777777-7777-4777-8777-777777777777";
    const childId = "88888888-8888-4888-8888-888888888888";
    const day = join(config.codexDir as string, "sessions", "2026", "11", "01");
    const line = (timestamp: string, type: string, payload: unknown) =>
      `${JSON.stringify({ timestamp, type, payload })}\n`;
    const call = (callId: string, timestamp: string) =>
      line(timestamp, "response_item", {
        type: "function_call",
        name: "spawn_agent",
        arguments: "{}",
        call_id: callId,
      });
    const output = (callId: string, timestamp: string) =>
      line(timestamp, "response_item", {
        type: "function_call_output",
        call_id: callId,
        output: JSON.stringify({ agent_id: childId, status: "spawned" }),
      });
    writeFileSync(
      join(day, `rollout-2026-11-01T10-00-00-${parentId}.jsonl`),
      line("2026-11-01T10:00:00.000Z", "session_meta", { id: parentId, cwd: "/home/dev/app" }) +
        call("call_early", "2026-11-01T10:00:02.000Z") +
        call("call_late", "2026-11-01T10:00:03.000Z") +
        output("call_late", "2026-11-01T10:00:04.000Z") +
        output("call_early", "2026-11-01T10:00:05.000Z"),
    );
    writeFileSync(
      join(day, `rollout-2026-11-01T10-00-09-${childId}.jsonl`),
      line("2026-11-01T10:00:09.000Z", "session_meta", {
        id: childId,
        cwd: "/home/dev/app",
        source: { subagent: { thread_spawn: { parent_thread_id: parentId, depth: 1 } } },
      }) +
        line("2026-11-01T10:00:10.000Z", "response_item", {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "go" }],
        }),
    );
    const db = openDb(dbPath);
    try {
      expect(sync(db, config)).toMatchObject({ ingested: 2, failed: 0 });
      const spawnToolUseId = () =>
        (
          db
            .query("SELECT spawn_tool_use_id FROM session WHERE source_session_id = ?1")
            .get(childId) as { spawn_tool_use_id: string | null }
        ).spawn_tool_use_id;
      expect(spawnToolUseId()).toBe("call_late");

      const blockId = (callId: string, type: string) =>
        (
          db
            .query("SELECT id FROM block WHERE tool_use_id = ?1 AND type = ?2")
            .get(callId, type) as {
            id: number;
          }
        ).id;
      const earlyCall = blockId("call_early", "tool_use");
      const earlyResult = blockId("call_early", "tool_result");
      const top = (db.query("SELECT MAX(id) AS id FROM block").get() as { id: number }).id;
      expect(earlyCall).toBeLessThan(blockId("call_late", "tool_use"));
      expect(earlyResult).toBeGreaterThan(blockId("call_late", "tool_result"));
      db.exec("PRAGMA foreign_keys = OFF;");
      try {
        withImmediateTransaction(db, () => {
          db.query("UPDATE tool_call SET call_block_id = ?2 WHERE call_block_id = ?1").run(
            earlyCall,
            top + 1000,
          );
          db.query("UPDATE block SET id = ?2 WHERE id = ?1").run(earlyCall, top + 1000);
          db.query(
            "UPDATE session SET spawn_tool_use_id = NULL, parent_session_id = NULL WHERE source_session_id = ?1",
          ).run(childId);
        });
      } finally {
        db.exec("PRAGMA foreign_keys = ON;");
      }
      expect(blockId("call_early", "tool_use")).toBeGreaterThan(blockId("call_late", "tool_use"));
      expect(blockId("call_early", "tool_result")).toBeGreaterThan(
        blockId("call_late", "tool_result"),
      );

      resolveSubagentParents(db);
      expect(spawnToolUseId()).toBe("call_late");
    } finally {
      closeDb(db);
    }
  });
});

describe("Pi session model on tied output", () => {
  test("keeps the first model seen, including after an integer-like model name", () => {
    const { dir, dbPath, config } = freshCase();
    const piFile = join(config.piDir ?? "", "--work--", "2026-11-01T10-00-00-000Z_pi-tie.jsonl");
    const assistant = (id: string, parentId: string, model: string, second: string) =>
      `${JSON.stringify({
        type: "message",
        id,
        parentId,
        timestamp: `2026-11-01T10:00:${second}.000Z`,
        message: {
          role: "assistant",
          model,
          stopReason: "stop",
          usage: { input: 10, output: 30, cacheRead: 0, cacheWrite: 0 },
          content: [{ type: "text", text: `reply from ${model}` }],
        },
      })}\n`;
    writeFileSync(
      piFile,
      `${JSON.stringify({
        type: "session",
        version: 3,
        id: "pi-tie",
        timestamp: "2026-11-01T10:00:00.000Z",
        cwd: "/home/dev/work/app",
      })}\n${JSON.stringify({
        type: "message",
        id: "p1",
        timestamp: "2026-11-01T10:00:01.000Z",
        message: { role: "user", content: [{ type: "text", text: "Hello Pi" }] },
      })}\n${assistant("p2", "p1", "example-model", "02")}`,
    );
    const db = openDb(dbPath);
    const freshDb = openDb(join(dir, "fresh.db"));
    try {
      expect(sync(db, config).ingested).toBe(1);
      appendFileSync(piFile, assistant("p3", "p2", "7", "03"));
      expect(sync(db, config).ingested).toBe(1);
      expect(sync(freshDb, config).ingested).toBe(1);
      const model = (target: Database) =>
        (target.query("SELECT model FROM session").get() as { model: string | null }).model;
      expect(model(db)).toBe("example-model");
      expect(model(freshDb)).toBe("example-model");
      expect(captureCanonicalSnapshot(db)).toEqual(captureCanonicalSnapshot(freshDb));

      const state = createPiStepper("pi-tie");
      const issues: Issue[] = [];
      stepPiLine(state, assistant("q1", "q0", "example-model", "01").trim(), 1, issues);
      stepPiLine(state, assistant("q2", "q1", "7", "02").trim(), 2, issues);
      const restored = JSON.parse(JSON.stringify(state)) as typeof state;
      expect(piSessionFromState(restored).model).toBe("example-model");
    } finally {
      closeDb(db);
      closeDb(freshDb);
    }
  });
});

describe("recommendation refresh retries", () => {
  test("a refresh that exhausts its retries stays due on the next sweep", () => {
    const { dbPath, config } = freshCase();
    writeFileSync(
      join(config.claudeDir, "proj", "c-retry.jsonl"),
      claudeTurn("c-retry", 1, "req-1"),
    );
    const db = openDb(dbPath);
    const other = openDb(dbPath);
    try {
      let attempts = 0;
      const realToolUsage = stats.toolUsage;
      const racing = spyOn(stats, "toolUsage").mockImplementation(((
        ...args: Parameters<typeof stats.toolUsage>
      ) => {
        attempts += 1;
        bumpSyncStateGeneration(other, SYNC_STATE_RECOMMENDATIONS_PENDING);
        return realToolUsage(...args);
      }) as typeof stats.toolUsage);
      try {
        expect(sync(db, config).ingested).toBe(1);
      } finally {
        racing.mockRestore();
      }
      expect(attempts).toBe(3);
      expect(readSyncStateGeneration(db, SYNC_STATE_RECOMMENDATIONS_PENDING)).toBeGreaterThan(
        readSyncStateGeneration(db, SYNC_STATE_RECOMMENDATIONS_CLEARED),
      );

      let refreshed = 0;
      expect(
        sync(db, config, undefined, undefined, {
          recommendationMinIntervalMs: 60_000,
          onRecommendationsRefreshed: () => {
            refreshed += 1;
          },
        }).ingested,
      ).toBe(0);
      expect(refreshed).toBe(1);
      expect(readSyncStateGeneration(db, SYNC_STATE_RECOMMENDATIONS_PENDING)).toBe(
        readSyncStateGeneration(db, SYNC_STATE_RECOMMENDATIONS_CLEARED),
      );
    } finally {
      closeDb(other);
      closeDb(db);
    }
  });
});

describe("repricing on a reused sync connection", () => {
  test("periodic sweeps still reconcile costs while targeted watch syncs skip it", async () => {
    const { dbPath, config } = freshCase();
    const file = join(config.claudeDir, "proj", "c-reprice.jsonl");
    writeFileSync(file, claudeTurn("c-reprice", 1, "req-1"));
    const db = openDb(dbPath);
    try {
      expect(sync(db, config).ingested).toBe(1);
      const cost = () =>
        (db.query("SELECT estimated_cost_usd AS cost FROM session").get() as { cost: number }).cost;
      const priced = cost();
      expect(priced).toBeGreaterThan(0);
      const tamper = () => db.query("UPDATE session SET estimated_cost_usd = 999").run();

      tamper();
      appendFileSync(file, claudeTurn("c-reprice", 2, "req-2"));
      const watch = sync(db, config, undefined, undefined, {
        candidatePaths: [file],
        deferDerivedRefresh: true,
      });
      expect(watch.ingested).toBe(1);
      expect(watch.repriced).toBeUndefined();
      const afterWatch = cost();
      tamper();

      const notDue = sync(db, config, undefined, undefined, {
        recommendationMinIntervalMs: 60_000,
      });
      expect(notDue.repriced).toBeUndefined();
      expect(cost()).toBe(999);

      await Bun.sleep(5);
      const sweep = sync(db, config, undefined, undefined, { recommendationMinIntervalMs: 1 });
      expect(sweep.repriced).toBe(1);
      expect(cost()).toBe(afterWatch);
      expect(afterWatch).toBeGreaterThan(priced);
    } finally {
      closeDb(db);
    }
  });
});

describe("Codex parent thread on append", () => {
  const attemptIncremental = (db: Database, file: string) => {
    const prior = db
      .query("SELECT size, mtime, session_id FROM ingest_source WHERE path = ?1")
      .get(file) as { size: number; mtime: number; session_id: number };
    const fd = openSync(file, "r");
    try {
      return tryIncrementalIngest({
        db,
        fd,
        stats: fstatSync(fd),
        sourcePath: file,
        tool: "codex",
        archived: false,
        priorSize: prior.size,
        priorMtime: prior.mtime,
        priorSessionId: prior.session_id,
        ingestRevision: INGEST_PIPELINE_REVISION,
        expectedRevision: INGEST_PIPELINE_REVISION,
        sidecarMeta: null,
        codexTitles: new Map(),
      }).kind;
    } finally {
      closeSync(fd);
    }
  };

  test("a later session_meta naming a different parent matches a fresh ingest", () => {
    const { dir, dbPath, config } = freshCase();
    const parentA = "99999999-9999-4999-8999-99999999999a";
    const parentB = "99999999-9999-4999-8999-99999999999b";
    const childId = "99999999-9999-4999-8999-99999999999c";
    const day = join(config.codexDir as string, "sessions", "2026", "11", "01");
    const line = (timestamp: string, type: string, payload: unknown) =>
      `${JSON.stringify({ timestamp, type, payload })}\n`;
    const parent = (id: string, callId: string, second: string) =>
      writeFileSync(
        join(day, `rollout-2026-11-01T10-00-0${second}-${id}.jsonl`),
        line(`2026-11-01T10:00:0${second}.000Z`, "session_meta", { id, cwd: "/home/dev/app" }) +
          line(`2026-11-01T10:00:0${second}.100Z`, "response_item", {
            type: "function_call",
            name: "spawn_agent",
            arguments: "{}",
            call_id: callId,
          }) +
          line(`2026-11-01T10:00:0${second}.200Z`, "response_item", {
            type: "function_call_output",
            call_id: callId,
            output: JSON.stringify({ agent_id: childId, status: "spawned" }),
          }),
      );
    parent(parentA, "call_from_a", "1");
    parent(parentB, "call_from_b", "2");
    const meta = (parentThreadId: string) => ({
      id: childId,
      cwd: "/home/dev/app",
      source: {
        subagent: {
          thread_spawn: {
            parent_thread_id: parentThreadId,
            depth: 1,
            agent_nickname: "scout",
            agent_role: "explorer",
          },
        },
      },
    });
    const childFile = join(day, `rollout-2026-11-01T10-00-05-${childId}.jsonl`);
    writeFileSync(
      childFile,
      line("2026-11-01T10:00:05.000Z", "session_meta", meta(parentA)) +
        line("2026-11-01T10:00:06.000Z", "response_item", {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "inspect tests" }],
        }),
    );
    const db = openDb(dbPath);
    const freshDb = openDb(join(dir, "fresh.db"));
    try {
      expect(sync(db, config)).toMatchObject({ ingested: 3, failed: 0 });
      const link = (target: Database) =>
        target
          .query(
            `SELECT c.spawn_tool_use_id, p.source_session_id AS parent
               FROM session c LEFT JOIN session p ON p.id = c.parent_session_id
              WHERE c.source_session_id = ?1`,
          )
          .get(childId);
      expect(link(db)).toEqual({ spawn_tool_use_id: "call_from_a", parent: parentA });

      appendFileSync(
        childFile,
        line("2026-11-01T10:00:07.000Z", "session_meta", meta(parentB)) +
          line("2026-11-01T10:00:08.000Z", "response_item", {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "done" }],
          }),
      );
      expect(attemptIncremental(db, childFile)).toBe("fallback");
      expect(sync(db, config)).toMatchObject({ ingested: 1, failed: 0 });
      expect(sync(freshDb, config)).toMatchObject({ ingested: 3, failed: 0 });
      expect(link(freshDb)).toEqual({ spawn_tool_use_id: "call_from_b", parent: parentB });
      expect(link(db)).toEqual(link(freshDb));
      expect(captureCanonicalSnapshot(db)).toEqual(captureCanonicalSnapshot(freshDb));
    } finally {
      closeDb(db);
      closeDb(freshDb);
    }
  });

  test("an append that keeps the same parent stays incremental", () => {
    const { dbPath, config } = freshCase();
    const childId = "99999999-9999-4999-8999-99999999999d";
    const day = join(config.codexDir as string, "sessions", "2026", "11", "01");
    const line = (timestamp: string, type: string, payload: unknown) =>
      `${JSON.stringify({ timestamp, type, payload })}\n`;
    const childFile = join(day, `rollout-2026-11-01T10-00-05-${childId}.jsonl`);
    writeFileSync(
      childFile,
      line("2026-11-01T10:00:05.000Z", "session_meta", {
        id: childId,
        cwd: "/home/dev/app",
        source: { subagent: { thread_spawn: { parent_thread_id: "p-same", depth: 1 } } },
      }) +
        line("2026-11-01T10:00:06.000Z", "response_item", {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "first" }],
        }),
    );
    const db = openDb(dbPath);
    try {
      expect(sync(db, config).ingested).toBe(1);
      appendFileSync(
        childFile,
        line("2026-11-01T10:00:07.000Z", "response_item", {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "second" }],
        }),
      );
      expect(attemptIncremental(db, childFile)).toBe("ingested");
      expect((db.query("SELECT COUNT(*) AS n FROM message").get() as { n: number }).n).toBe(2);
    } finally {
      closeDb(db);
    }
  });

  test("parentSessionId changes trigger fallback and a trailing parentless session_meta preserves the new parent", () => {
    const { dir, dbPath, config } = freshCase();
    const parentA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const parentB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const childId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const day = join(config.codexDir as string, "sessions", "2026", "11", "01");
    const line = (timestamp: string, type: string, payload: unknown) =>
      `${JSON.stringify({ timestamp, type, payload })}\n`;
    const parentRollout = (parentId: string, callId: string, startSec: string) =>
      line(`2026-11-01T10:00:${startSec}.000Z`, "session_meta", {
        id: parentId,
        cwd: "/home/dev/app",
      }) +
      line(`2026-11-01T10:00:${startSec}.100Z`, "response_item", {
        type: "function_call",
        name: "spawn_agent",
        arguments: "{}",
        call_id: callId,
      }) +
      line(`2026-11-01T10:00:${startSec}.200Z`, "response_item", {
        type: "function_call_output",
        call_id: callId,
        output: JSON.stringify({ agent_id: childId, status: "spawned" }),
      });
    writeFileSync(
      join(day, `rollout-2026-11-01T10-00-01-${parentA}.jsonl`),
      parentRollout(parentA, "call_a", "01"),
    );
    writeFileSync(
      join(day, `rollout-2026-11-01T10-00-02-${parentB}.jsonl`),
      parentRollout(parentB, "call_b", "02"),
    );
    const childFile = join(day, `rollout-2026-11-01T10-00-05-${childId}.jsonl`);
    writeFileSync(
      childFile,
      line("2026-11-01T10:00:05.000Z", "session_meta", {
        id: childId,
        cwd: "/home/dev/app",
        parentSessionId: parentA,
      }) +
        line("2026-11-01T10:00:06.000Z", "response_item", {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "go" }],
        }),
    );
    const db = openDb(dbPath);
    const freshDb = openDb(join(dir, "fresh.db"));
    try {
      expect(sync(db, config)).toMatchObject({ ingested: 3, failed: 0 });
      const link = (target: Database) =>
        target
          .query(
            `SELECT c.spawn_tool_use_id, p.source_session_id AS parent
               FROM session c LEFT JOIN session p ON p.id = c.parent_session_id
              WHERE c.source_session_id = ?1`,
          )
          .get(childId);
      expect(link(db)).toEqual({ spawn_tool_use_id: "call_a", parent: parentA });

      appendFileSync(
        childFile,
        line("2026-11-01T10:00:07.000Z", "session_meta", {
          id: childId,
          cwd: "/home/dev/app",
          parentSessionId: parentB,
        }) +
          line("2026-11-01T10:00:08.000Z", "session_meta", {
            id: childId,
            cwd: "/home/dev/app",
          }) +
          line("2026-11-01T10:00:09.000Z", "response_item", {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "done" }],
          }),
      );
      expect(attemptIncremental(db, childFile)).toBe("fallback");
      expect(sync(db, config)).toMatchObject({ ingested: 1, failed: 0 });
      expect(sync(freshDb, config)).toMatchObject({ ingested: 3, failed: 0 });
      expect(link(freshDb)).toEqual({ spawn_tool_use_id: "call_b", parent: parentB });
      expect(link(db)).toEqual(link(freshDb));
      expect(captureCanonicalSnapshot(db)).toEqual(captureCanonicalSnapshot(freshDb));
    } finally {
      closeDb(db);
      closeDb(freshDb);
    }
  });
});

describe("forked Claude sessions with unbilled_request stay incremental", () => {
  const attemptClaudeIncremental = (db: Database, file: string) => {
    const prior = db
      .query("SELECT size, mtime, session_id, ingest_revision FROM ingest_source WHERE path = ?1")
      .get(file) as {
      size: number;
      mtime: number;
      session_id: number;
      ingest_revision: number;
    };
    const fd = openSync(file, "r");
    try {
      const statsBig = fstatSync(fd, { bigint: true });
      return tryIncrementalIngest({
        db,
        fd,
        stats: sourceFileStats(statsBig),
        mtimeNs: statsBig.mtimeNs,
        ctimeNs: statsBig.ctimeNs,
        sourcePath: file,
        tool: "claude_code",
        archived: false,
        priorSize: prior.size,
        priorMtime: prior.mtime,
        priorSessionId: prior.session_id,
        ingestRevision: prior.ingest_revision,
        expectedRevision: INGEST_PIPELINE_REVISION,
        sidecarMeta: null,
        codexTitles: new Map(),
      });
    } finally {
      closeSync(fd);
    }
  };

  test("appends to a forked session with unbilled_request read only anchors plus delta and preserve row IDs", () => {
    const { dir, dbPath, config } = freshCase();
    const parentFile = join(config.claudeDir, "proj", "c-parent-inc.jsonl");
    const forkFile = join(config.claudeDir, "proj", "c-fork-inc.jsonl");
    const pad = "x".repeat(4_000);
    const makeRecord = (
      sessionId: string,
      turn: number,
      msgId: string,
      reqId: string,
      ts: string,
      forkedFrom?: string,
    ) =>
      `${JSON.stringify({
        type: "user",
        uuid: `u-${sessionId}-${turn}`,
        sessionId,
        cwd: "/home/dev/work/app",
        timestamp: ts,
        ...(forkedFrom != null ? { forkedFrom: { sessionId: forkedFrom } } : {}),
        message: { role: "user", content: `Prompt ${turn} ${pad}` },
      })}\n${JSON.stringify({
        type: "assistant",
        uuid: `a-${sessionId}-${turn}`,
        parentUuid: `u-${sessionId}-${turn}`,
        requestId: reqId,
        sessionId,
        cwd: "/home/dev/work/app",
        timestamp: ts,
        ...(forkedFrom != null ? { forkedFrom: { sessionId: forkedFrom } } : {}),
        message: {
          id: msgId,
          role: "assistant",
          model: "claude-sonnet-4-6",
          stop_reason: "end_turn",
          usage: {
            input_tokens: 1_000 + turn,
            output_tokens: 200,
            cache_read_input_tokens: 5_000,
            cache_creation_input_tokens: 100,
          },
          content: [
            { type: "thinking", thinking: `Reason ${turn}` },
            { type: "text", text: `Answer ${turn} ${pad}` },
          ],
        },
      })}\n`;

    writeFileSync(
      parentFile,
      makeRecord(
        "c-parent-inc",
        1,
        "msg_shared_inc_1",
        "req_shared_inc_1",
        "2026-11-01T10:00:00.000Z",
      ) +
        makeRecord(
          "c-parent-inc",
          2,
          "msg_shared_inc_2",
          "req_shared_inc_2",
          "2026-11-01T10:01:00.000Z",
        ),
    );

    let forkContent =
      makeRecord(
        "c-fork-inc",
        1,
        "msg_shared_inc_1",
        "req_shared_inc_1",
        "2026-11-01T10:00:00.000Z",
        "c-parent-inc",
      ) +
      makeRecord(
        "c-fork-inc",
        2,
        "msg_shared_inc_2",
        "req_shared_inc_2",
        "2026-11-01T10:01:00.000Z",
        "c-parent-inc",
      );
    for (let t = 3; t <= 35; t += 1) {
      const min = String(t).padStart(2, "0");
      forkContent += makeRecord(
        "c-fork-inc",
        t,
        `msg_fork_own_${t}`,
        `req_fork_own_${t}`,
        `2026-11-01T10:${min}:00.000Z`,
      );
    }
    writeFileSync(forkFile, forkContent);
    const initialForkBytes = Buffer.byteLength(forkContent);
    expect(initialForkBytes).toBeGreaterThan(250_000);

    const db = openDb(dbPath);
    const freshDb = openDb(join(dir, "fresh.db"));
    try {
      expect(sync(db, config).ingested).toBe(2);
      const forkSession = db
        .query("SELECT id FROM session WHERE source_session_id = 'c-fork-inc'")
        .get() as { id: number };
      expect(
        (
          db
            .query("SELECT COUNT(*) AS n FROM unbilled_request WHERE session_id = ?1")
            .get(forkSession.id) as { n: number }
        ).n,
      ).toBe(2);
      const msgIdsBefore = (
        db
          .query("SELECT id FROM message WHERE session_id = ?1 ORDER BY seq")
          .all(forkSession.id) as { id: number }[]
      ).map((r) => r.id);

      const appended = makeRecord(
        "c-fork-inc",
        36,
        "msg_fork_own_36",
        "req_fork_own_36",
        "2026-11-01T10:36:00.000Z",
      );
      appendFileSync(forkFile, appended);

      const incResult = attemptClaudeIncremental(db, forkFile);
      expect(incResult.kind).toBe("ingested");

      appendFileSync(
        forkFile,
        makeRecord(
          "c-fork-inc",
          37,
          "msg_fork_own_37",
          "req_fork_own_37",
          "2026-11-01T10:37:00.000Z",
        ),
      );
      const readSpy = spyOn(fs, "readSync");
      try {
        expect(
          sync(db, config, undefined, undefined, {
            candidatePaths: [forkFile],
            deferDerivedRefresh: true,
          }).ingested,
        ).toBe(1);
        const bytesRead = readSpy.mock.results.reduce(
          (sum, result) => sum + (typeof result.value === "number" ? result.value : 0),
          0,
        );
        expect(bytesRead).toBeGreaterThan(0);
        expect(bytesRead).toBeLessThan(initialForkBytes / 4);
      } finally {
        readSpy.mockRestore();
      }

      const msgIdsAfter = (
        db
          .query("SELECT id FROM message WHERE session_id = ?1 ORDER BY seq")
          .all(forkSession.id) as { id: number }[]
      ).map((r) => r.id);
      expect(msgIdsAfter.slice(0, msgIdsBefore.length)).toEqual(msgIdsBefore);

      const cpRow = db
        .query("SELECT state_blob FROM ingest_checkpoint WHERE path = ?1")
        .get(forkFile) as { state_blob: Uint8Array } | null;
      expect(cpRow).not.toBeNull();
      if (cpRow == null) throw new Error("expected checkpoint row");
      const cp = JSON.parse(new TextDecoder().decode(Bun.zstdDecompressSync(cpRow.state_blob))) as {
        economics: { valid: boolean };
        claudeUnbilledFingerprint?: string;
      };
      expect(cp.economics.valid).toBe(true);
      expect(cp.claudeUnbilledFingerprint).toBeDefined();

      expect(sync(freshDb, config).ingested).toBe(2);
      assertDatabaseIntegrity(db);
      expect(captureCanonicalSnapshot(db)).toEqual(captureCanonicalSnapshot(freshDb));
    } finally {
      closeDb(db);
      closeDb(freshDb);
    }
  });

  test("forked session stays incremental after a late parent arrives and claims copied requests", () => {
    const { dir, dbPath, config } = freshCase();
    const parentFile = join(config.claudeDir, "proj", "c-late-parent.jsonl");
    const forkFile = join(config.claudeDir, "proj", "c-late-fork.jsonl");
    const line = (
      sessionId: string,
      turn: number,
      msgId: string,
      reqId: string,
      ts: string,
      forkedFrom?: string,
    ) =>
      `${JSON.stringify({
        type: "user",
        uuid: `u-${sessionId}-${turn}`,
        sessionId,
        cwd: "/home/dev/work/app",
        timestamp: ts,
        ...(forkedFrom != null ? { forkedFrom: { sessionId: forkedFrom } } : {}),
        message: { role: "user", content: `Turn ${turn}` },
      })}\n${JSON.stringify({
        type: "assistant",
        uuid: `a-${sessionId}-${turn}`,
        parentUuid: `u-${sessionId}-${turn}`,
        requestId: reqId,
        sessionId,
        cwd: "/home/dev/work/app",
        timestamp: ts,
        ...(forkedFrom != null ? { forkedFrom: { sessionId: forkedFrom } } : {}),
        message: {
          id: msgId,
          role: "assistant",
          model: "claude-sonnet-4-6",
          stop_reason: "end_turn",
          usage: {
            input_tokens: 800,
            output_tokens: 150,
            cache_read_input_tokens: 2000,
            cache_creation_input_tokens: 0,
          },
          content: [
            { type: "thinking", thinking: `Plan ${turn}` },
            { type: "text", text: `Done ${turn}` },
          ],
        },
      })}\n`;

    writeFileSync(
      forkFile,
      line(
        "c-late-fork",
        1,
        "msg_late_1",
        "req_late_1",
        "2026-11-01T10:00:00.000Z",
        "c-late-parent",
      ) + line("c-late-fork", 2, "msg_late_own_2", "req_late_own_2", "2026-11-01T10:05:00.000Z"),
    );

    const db = openDb(dbPath);
    const freshDb = openDb(join(dir, "fresh.db"));
    try {
      expect(sync(db, config).ingested).toBe(1);

      writeFileSync(
        parentFile,
        line("c-late-parent", 1, "msg_late_1", "req_late_1", "2026-11-01T10:00:00.000Z"),
      );
      expect(sync(db, config).ingested).toBe(1);

      const forkSession = db
        .query("SELECT id FROM session WHERE source_session_id = 'c-late-fork'")
        .get() as { id: number };
      const msgIdsBefore = (
        db
          .query("SELECT id FROM message WHERE session_id = ?1 ORDER BY seq")
          .all(forkSession.id) as { id: number }[]
      ).map((r) => r.id);

      appendFileSync(
        forkFile,
        line("c-late-fork", 3, "msg_late_own_3", "req_late_own_3", "2026-11-01T10:10:00.000Z"),
      );
      expect(attemptClaudeIncremental(db, forkFile).kind).toBe("ingested");

      appendFileSync(
        forkFile,
        line("c-late-fork", 4, "msg_late_own_4", "req_late_own_4", "2026-11-01T10:15:00.000Z"),
      );
      expect(attemptClaudeIncremental(db, forkFile).kind).toBe("ingested");

      const msgIdsAfter = (
        db
          .query("SELECT id FROM message WHERE session_id = ?1 ORDER BY seq")
          .all(forkSession.id) as { id: number }[]
      ).map((r) => r.id);
      expect(msgIdsAfter.slice(0, msgIdsBefore.length)).toEqual(msgIdsBefore);

      expect(sync(freshDb, config).ingested).toBe(2);
      assertDatabaseIntegrity(db);
      expect(captureCanonicalSnapshot(db)).toEqual(captureCanonicalSnapshot(freshDb));
    } finally {
      closeDb(db);
      closeDb(freshDb);
    }
  });

  test("two request IDs for one message are appended without a full re-read in the parent and the fork", () => {
    const { dir, dbPath, config } = freshCase();
    const reply = (session: string, uuid: string, requestId: string, output: number): string =>
      `${JSON.stringify({
        type: "assistant",
        uuid,
        requestId,
        sessionId: session,
        cwd: "/home/dev/work/app",
        timestamp: "2026-11-01T10:00:00.000Z",
        ...(session === "c-fork-dup" ? { forkedFrom: { sessionId: "c-parent-dup" } } : {}),
        message: {
          id: "msg_shared",
          role: "assistant",
          model: "claude-sonnet-4-6",
          usage: { input_tokens: 1_000, output_tokens: output },
          content: [{ type: "text", text: `Answer ${uuid}` }],
        },
      })}\n`;
    const files = ["c-parent-dup", "c-fork-dup"].map((session) => {
      const file = join(config.claudeDir, "proj", `${session}.jsonl`);
      writeFileSync(file, reply(session, `${session}-1`, "req_shared", 10));
      return { session, file };
    });
    const db = openDb(dbPath);
    const freshDb = openDb(join(dir, "fresh.db"));
    try {
      expect(sync(db, config).ingested).toBe(2);
      for (const { session, file } of files) {
        appendFileSync(file, reply(session, `${session}-2`, "req_shared_again", 20));
        expect(attemptClaudeIncremental(db, file).kind).toBe("ingested");
        appendFileSync(file, reply(session, `${session}-3`, "req_shared", 30));
        expect(attemptClaudeIncremental(db, file).kind).toBe("ingested");
      }
      expect(sync(freshDb, config).ingested).toBe(2);
      expect(captureCanonicalSnapshot(db)).toEqual(captureCanonicalSnapshot(freshDb));
    } finally {
      closeDb(db);
      closeDb(freshDb);
    }
  });

  test("forked session with an SDK result record falls back cleanly and matches fresh ingest", () => {
    const { dir, dbPath, config } = freshCase();
    const parentFile = join(config.claudeDir, "proj", "c-sdk-parent.jsonl");
    const forkFile = join(config.claudeDir, "proj", "c-sdk-fork.jsonl");
    const turn = (
      sessionId: string,
      msgId: string,
      reqId: string,
      ts: string,
      forkedFrom?: string,
    ) =>
      `${JSON.stringify({
        type: "user",
        uuid: `u-${sessionId}-${msgId}`,
        sessionId,
        cwd: "/home/dev/work/app",
        timestamp: ts,
        ...(forkedFrom != null ? { forkedFrom: { sessionId: forkedFrom } } : {}),
        message: { role: "user", content: `Prompt ${msgId}` },
      })}\n${JSON.stringify({
        type: "assistant",
        uuid: `a-${sessionId}-${msgId}`,
        parentUuid: `u-${sessionId}-${msgId}`,
        requestId: reqId,
        sessionId,
        cwd: "/home/dev/work/app",
        timestamp: ts,
        ...(forkedFrom != null ? { forkedFrom: { sessionId: forkedFrom } } : {}),
        message: {
          id: msgId,
          role: "assistant",
          model: "claude-sonnet-4-6",
          stop_reason: "end_turn",
          usage: {
            input_tokens: 500,
            output_tokens: 100,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
          },
          content: [{ type: "text", text: `Reply ${msgId}` }],
        },
      })}\n`;

    writeFileSync(
      parentFile,
      turn("c-sdk-parent", "msg_sdk_shared", "req_sdk_shared", "2026-11-01T10:00:00.000Z"),
    );
    writeFileSync(
      forkFile,
      turn(
        "c-sdk-fork",
        "msg_sdk_shared",
        "req_sdk_shared",
        "2026-11-01T10:00:00.000Z",
        "c-sdk-parent",
      ) + turn("c-sdk-fork", "msg_sdk_own", "req_sdk_own", "2026-11-01T10:02:00.000Z"),
    );

    const db = openDb(dbPath);
    const freshDb = openDb(join(dir, "fresh.db"));
    try {
      expect(sync(db, config).ingested).toBe(2);
      appendFileSync(
        forkFile,
        `${JSON.stringify({
          type: "result",
          sessionId: "c-sdk-fork",
          timestamp: "2026-11-01T10:03:00.000Z",
          usage: {
            input_tokens: 500,
            output_tokens: 100,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
          },
        })}\n`,
      );
      expect(attemptClaudeIncremental(db, forkFile).kind).toBe("fallback");
      expect(sync(db, config).ingested).toBe(1);
      expect(sync(freshDb, config).ingested).toBe(2);
      assertDatabaseIntegrity(db);
      expect(captureCanonicalSnapshot(db)).toEqual(captureCanonicalSnapshot(freshDb));
    } finally {
      closeDb(db);
      closeDb(freshDb);
    }
  });
});

describe("bounded full-parse memory and per-row diff writes", () => {
  test("streaming full parse reads in bounded chunks without retaining scanned lines", () => {
    const { dbPath, config } = freshCase();
    const file = join(config.claudeDir, "proj", "c-stream-large.jsonl");
    const unicodePad = "αβγδεζηθ🚀".repeat(500);
    const lines: string[] = [];
    for (let i = 1; i <= 140; i += 1) {
      const min = String(Math.floor(i / 60)).padStart(2, "0");
      const sec = String(i % 60).padStart(2, "0");
      lines.push(
        JSON.stringify({
          type: "user",
          uuid: `u-stream-${i}`,
          sessionId: "c-stream-large",
          cwd: "/home/dev/work/app",
          timestamp: `2026-11-01T10:${min}:${sec}.000Z`,
          message: { role: "user", content: `Prompt ${i} ${unicodePad}` },
        }),
      );
      lines.push(
        JSON.stringify({
          type: "assistant",
          uuid: `a-stream-${i}`,
          parentUuid: `u-stream-${i}`,
          requestId: `req_stream_${i}`,
          sessionId: "c-stream-large",
          cwd: "/home/dev/work/app",
          timestamp: `2026-11-01T10:${min}:${sec}.500Z`,
          message: {
            id: `msg_stream_${i}`,
            role: "assistant",
            model: "claude-sonnet-4-6",
            stop_reason: "end_turn",
            usage: {
              input_tokens: 500 + i,
              output_tokens: 100,
              cache_read_input_tokens: 0,
              cache_creation_input_tokens: 0,
            },
            content: [{ type: "text", text: `Reply ${i} ${unicodePad}` }],
          },
        }),
      );
    }
    const content = Buffer.from(`${lines.join("\n")}\n`);
    writeFileSync(file, content);
    const fileSize = content.byteLength;
    expect(fileSize).toBeGreaterThan(2_500_000);

    const fd = openSync(file, "r");
    let streamed: ReturnType<typeof parseFullForCheckpointFromFd>;
    const readSpy = spyOn(fs, "readSync");
    try {
      streamed = parseFullForCheckpointFromFd({
        tool: "claude_code",
        fd,
        size: fileSize,
        sourcePath: file,
        stem: "c-stream-large",
        archived: false,
        sidecarMeta: null,
        codexTitles: new Map(),
      });
      const requestedLengths = readSpy.mock.calls.map((call) =>
        Number((call as readonly unknown[])[3] ?? 0),
      );
      expect(requestedLengths.length).toBeGreaterThanOrEqual(3);
      expect(Math.max(...requestedLengths)).toBeLessThanOrEqual(1024 * 1024);
    } finally {
      readSpy.mockRestore();
      closeSync(fd);
    }

    expect(streamed.kind).toBe("ok");
    if (streamed.kind !== "ok") throw new Error("expected ok result");
    expect("lines" in streamed.result.scanned).toBe(false);

    const inMemory = parseFullForCheckpoint({
      tool: "claude_code",
      sourcePath: file,
      stem: "c-stream-large",
      rawBuffer: content,
      archived: false,
      sidecarMeta: null,
      codexTitles: new Map(),
    });
    expect(streamed.result.prefixHash).toBe(inMemory.prefixHash);
    expect(streamed.result.scanned).toEqual(inMemory.scanned);
    expect(streamed.result.parsed).toEqual(inMemory.parsed);

    const db = openDb(dbPath);
    try {
      const syncReadSpy = spyOn(fs, "readSync");
      try {
        expect(sync(db, config).ingested).toBe(1);
        const maxReadDuringSync = Math.max(
          0,
          ...syncReadSpy.mock.calls.map((call) => Number((call as readonly unknown[])[3] ?? 0)),
        );
        expect(maxReadDuringSync).toBeGreaterThan(0);
        expect(maxReadDuringSync).toBeLessThanOrEqual(1024 * 1024);
      } finally {
        syncReadSpy.mockRestore();
      }
      assertDatabaseIntegrity(db);
    } finally {
      closeDb(db);
    }
  });

  test("scanLinesFromFd matches scanLinesFromBuffer across empty, no-newline, and torn-tail inputs", () => {
    const { dir } = freshCase();
    const cases: { name: string; bytes: Buffer }[] = [
      { name: "empty", bytes: Buffer.alloc(0) },
      { name: "single-lf", bytes: Buffer.from("\n") },
      { name: "two-lines-lf", bytes: Buffer.from('{"a":1}\n{"b":2}\n') },
      { name: "valid-tail-no-lf", bytes: Buffer.from('{"a":1}\n{"b":2}') },
      { name: "blank-tail", bytes: Buffer.from('{"a":1}\n   ') },
      { name: "torn-json-tail", bytes: Buffer.from('{"a":1}\n{"b":') },
      {
        name: "torn-utf8-tail",
        bytes: Buffer.concat([Buffer.from('{"a":1}\n'), Buffer.from([0xf0, 0x9f])]),
      },
      {
        name: "records-longer-than-a-chunk",
        bytes: Buffer.from(
          `{"a":1}\n{"b":"${"é🚀".repeat(500_000)}"}\n\n{"c":"${"z".repeat(2_500_000)}"}\n{"d":4}\n`,
        ),
      },
      {
        name: "long-valid-tail-no-lf",
        bytes: Buffer.from(`{"a":1}\n{"b":"${"é🚀".repeat(500_000)}"}`),
      },
      {
        name: "newline-is-first-byte-of-a-chunk",
        bytes: Buffer.from(`"${"x".repeat(1024 * 1024 - 2)}"\n{"b":2}\n`),
      },
    ];
    for (const c of cases) {
      const path = join(dir, `${c.name}.jsonl`);
      writeFileSync(path, c.bytes);
      const fd = openSync(path, "r");
      const gotLines: { line: string; lineNo: number }[] = [];
      let fdScan: ReturnType<typeof scanLinesFromFd>;
      try {
        fdScan = scanLinesFromFd(fd, c.bytes.length, (line, lineNo) => {
          gotLines.push({ line, lineNo });
        });
      } finally {
        closeSync(fd);
      }
      const bufScanned = scanLinesFromBuffer(c.bytes, 0, 1);
      const { lines: expectedLines, ...expectedMeta } = bufScanned;
      expect(fdScan).toEqual({
        kind: "ok",
        scanned: expectedMeta,
        prefixHash: computePrefixHashFromBuffer(c.bytes, expectedMeta.parsedOffset),
      });
      expect(gotLines).toEqual(expectedLines);
    }
  });

  test.each([
    ["finished", "\n"],
    ["unfinished", ""],
  ])("copies a long %s record once, however many chunks it spans", (name, ending) => {
    const { dir } = freshCase();
    const path = join(dir, `long-${name}.jsonl`);
    const content = Buffer.from(`"${"x".repeat(8 * 1024 * 1024)}"${ending}`);
    writeFileSync(path, content);
    const fd = openSync(path, "r");
    const concat = spyOn(Buffer, "concat");
    try {
      const lengths: number[] = [];
      scanLinesFromFd(fd, content.byteLength, (line) => {
        lengths.push(line.length);
      });
      expect(lengths).toEqual([content.byteLength - ending.length]);
      const joinedBytes = concat.mock.results.reduce(
        (total, result) => total + (result.value as Buffer).byteLength,
        0,
      );
      const checkpointSampleBytes = 2 * ANCHOR_SAMPLE_BYTES * (content.byteLength / 1024 ** 2 + 1);
      expect(joinedBytes).toBeLessThanOrEqual(content.byteLength + checkpointSampleBytes);
    } finally {
      concat.mockRestore();
      closeSync(fd);
    }
  });

  const racePrompt = (n: number) =>
    `${JSON.stringify({
      type: "user",
      uuid: `u-race-${n}`,
      sessionId: "c-race",
      cwd: "/home/dev/work/app",
      timestamp: `2026-11-01T10:00:0${n}.000Z`,
      message: { role: "user", content: `Prompt ${n}` },
    })}\n`;

  const positionOf = (args: readonly unknown[]) => args[4];

  test("a file rewritten while it is being read is read again by the next sync", () => {
    const { dir, dbPath, config } = freshCase();
    const file = join(config.claudeDir, "proj", "c-race.jsonl");
    let content = racePrompt(1);
    writeFileSync(file, content);

    const db = openDb(dbPath);
    const freshDb = openDb(join(dir, "fresh.db"));
    try {
      const readSync = fs.readSync;
      let wholeFileReads = 0;
      const readSpy = spyOn(fs, "readSync").mockImplementation(((
        ...args: Parameters<typeof readSync>
      ) => {
        const count = readSync(...args);
        const readWholeFile = positionOf(args) === 0 && count === Buffer.byteLength(content);
        if (readWholeFile && wholeFileReads < 4) {
          wholeFileReads += 1;
          if (wholeFileReads === 4) content = content.replace("Prompt 1", "Prompt 9");
          content += racePrompt(wholeFileReads + 1);
          const fd = openSync(file, "r+");
          writeSync(fd, content);
          closeSync(fd);
        }
        return count;
      }) as typeof readSync);
      try {
        expect(sync(db, config).ingested).toBe(1);
      } finally {
        readSpy.mockRestore();
      }
      expect(wholeFileReads).toBe(4);

      expect(sync(db, config).ingested).toBe(1);
      expect(sync(freshDb, config).ingested).toBe(1);
      assertDatabaseIntegrity(db);
      expect(captureCanonicalSnapshot(db)).toEqual(captureCanonicalSnapshot(freshDb));
    } finally {
      closeDb(db);
      closeDb(freshDb);
    }
  });

  test("a read that ends before the recorded file size is retried, not archived as complete", () => {
    const { dir, dbPath, config } = freshCase();
    const file = join(config.claudeDir, "proj", "c-race.jsonl");
    const firstRecord = racePrompt(1);
    writeFileSync(file, firstRecord + racePrompt(2));

    const db = openDb(dbPath);
    const freshDb = openDb(join(dir, "fresh.db"));
    try {
      const readSync = fs.readSync;
      let shortReads = 0;
      const readSpy = spyOn(fs, "readSync").mockImplementation(((
        ...args: Parameters<typeof readSync>
      ) => {
        if (shortReads === 2) return readSync(...args);
        shortReads += 1;
        if (positionOf(args) !== 0) return 0;
        return readSync(args[0], args[1] as Buffer, 0, Buffer.byteLength(firstRecord), 0);
      }) as typeof readSync);
      try {
        expect(sync(db, config).ingested).toBe(1);
      } finally {
        readSpy.mockRestore();
      }
      expect(shortReads).toBe(2);

      expect(sync(freshDb, config).ingested).toBe(1);
      assertDatabaseIntegrity(db);
      expect(captureCanonicalSnapshot(db)).toEqual(captureCanonicalSnapshot(freshDb));
    } finally {
      closeDb(db);
      closeDb(freshDb);
    }
  });

  test("an appended range that ends early is retried, not recorded at the full size", () => {
    const { dir, dbPath, config } = freshCase();
    const file = join(config.claudeDir, "proj", "c-race.jsonl");
    writeFileSync(file, racePrompt(1));

    const db = openDb(dbPath);
    const freshDb = openDb(join(dir, "fresh.db"));
    try {
      expect(sync(db, config).ingested).toBe(1);
      const appendedAt = Buffer.byteLength(racePrompt(1));
      appendFileSync(file, racePrompt(2) + racePrompt(3));

      const readSync = fs.readSync;
      let shortReads = 0;
      const readSpy = spyOn(fs, "readSync").mockImplementation(((
        ...args: Parameters<typeof readSync>
      ) => {
        if (shortReads === 2 || Number(positionOf(args)) < appendedAt) return readSync(...args);
        shortReads += 1;
        if (positionOf(args) !== appendedAt) return 0;
        return readSync(
          args[0],
          args[1] as Buffer,
          0,
          Buffer.byteLength(racePrompt(2)),
          appendedAt,
        );
      }) as typeof readSync);
      try {
        expect(sync(db, config).ingested).toBe(1);
      } finally {
        readSpy.mockRestore();
      }
      expect(shortReads).toBe(2);
      expect(sync(db, config)).toMatchObject({ ingested: 0, skipped: 1 });

      expect(sync(freshDb, config).ingested).toBe(1);
      assertDatabaseIntegrity(db);
      expect(captureCanonicalSnapshot(db)).toEqual(captureCanonicalSnapshot(freshDb));
    } finally {
      closeDb(db);
      closeDb(freshDb);
    }
  });

  test("a file rewritten to its archived size during an append is read again, not skipped", () => {
    const { dir, dbPath, config } = freshCase();
    const file = join(config.claudeDir, "proj", "c-race.jsonl");
    const second = 1_800_000_000;
    writeFileSync(file, racePrompt(1));
    utimesSync(file, second, second + 0.1);

    const db = openDb(dbPath);
    const freshDb = openDb(join(dir, "fresh.db"));
    try {
      expect(sync(db, config).ingested).toBe(1);
      const archivedSize = Buffer.byteLength(racePrompt(1));
      appendFileSync(file, racePrompt(2));
      utimesSync(file, second, second + 0.2);

      const readSync = fs.readSync;
      let rewritten = false;
      const readSpy = spyOn(fs, "readSync").mockImplementation(((
        ...args: Parameters<typeof readSync>
      ) => {
        if (!rewritten && positionOf(args) === archivedSize) {
          rewritten = true;
          writeFileSync(file, racePrompt(9));
          utimesSync(file, second, second + 0.3);
        }
        return readSync(...args);
      }) as typeof readSync);
      try {
        expect(sync(db, config).ingested).toBe(1);
      } finally {
        readSpy.mockRestore();
      }
      expect(rewritten).toBe(true);
      expect(sync(db, config)).toMatchObject({ ingested: 0, skipped: 1 });

      expect(sync(freshDb, config).ingested).toBe(1);
      assertDatabaseIntegrity(db);
      expect(captureCanonicalSnapshot(db)).toEqual(captureCanonicalSnapshot(freshDb));
    } finally {
      closeDb(db);
      closeDb(freshDb);
    }
  });

  const raceSecond = 1_800_000_000;
  const raceArchivedSize = Buffer.byteLength(racePrompt(1));

  const archiveRacePrompt = (db: Database, config: IngestConfig, file: string) => {
    writeFileSync(file, racePrompt(1));
    utimesSync(file, raceSecond, raceSecond + 0.1);
    expect(sync(db, config).ingested).toBe(1);
  };

  const changeFileDuringEveryAttempt = (db: Database, config: IngestConfig, file: string) => {
    const appended = [2, 3, 4, 5].map(racePrompt);
    appendFileSync(file, appended.join(""));
    const readSync = fs.readSync;
    let attempts = 0;
    const readSpy = spyOn(fs, "readSync").mockImplementation(((
      ...args: Parameters<typeof readSync>
    ) => {
      if (positionOf(args) === raceArchivedSize) {
        attempts += 1;
        appended.pop();
        writeFileSync(file, attempts < 4 ? racePrompt(1) + appended.join("") : racePrompt(9));
        utimesSync(file, raceSecond, raceSecond + 0.1 + attempts / 10);
      }
      return readSync(...args);
    }) as typeof readSync);
    try {
      expect(sync(db, config)).toMatchObject({ ingested: 0, skipped: 1, failed: 0 });
    } finally {
      readSpy.mockRestore();
    }
    expect(attempts).toBe(4);
    expect(statSync(file).size).toBe(raceArchivedSize);
    expect(Math.trunc(statSync(file).mtimeMs / 1000)).toBe(raceSecond);
  };

  test("a file that changed during every attempt is read once by the next sync, then skipped", () => {
    const { dir, dbPath, config } = freshCase();
    const file = join(config.claudeDir, "proj", "c-race.jsonl");
    const db = openDb(dbPath);
    const freshDb = openDb(join(dir, "fresh.db"));
    try {
      archiveRacePrompt(db, config, file);
      changeFileDuringEveryAttempt(db, config, file);

      expect(sync(db, config)).toMatchObject({ ingested: 1, skipped: 0 });
      expect(sync(db, config)).toMatchObject({ ingested: 0, skipped: 1 });

      expect(sync(freshDb, config).ingested).toBe(1);
      assertDatabaseIntegrity(db);
      expect(captureCanonicalSnapshot(db)).toEqual(captureCanonicalSnapshot(freshDb));
    } finally {
      closeDb(db);
      closeDb(freshDb);
    }
  });

  test("a file that grows after changing during every attempt is still read as an append", () => {
    const { dir, dbPath, config } = freshCase();
    const file = join(config.claudeDir, "proj", "c-race.jsonl");
    const db = openDb(dbPath);
    const freshDb = openDb(join(dir, "fresh.db"));
    try {
      archiveRacePrompt(db, config, file);
      changeFileDuringEveryAttempt(db, config, file);
      writeFileSync(file, racePrompt(1) + racePrompt(2));

      const readSpy = spyOn(fs, "readSync");
      try {
        expect(sync(db, config).ingested).toBe(1);
        const bytesReadFromStart = readSpy.mock.calls.flatMap((args, call) =>
          positionOf(args) === 0 ? [Number(readSpy.mock.results[call]?.value)] : [],
        );
        expect(Math.max(...bytesReadFromStart)).toBe(raceArchivedSize);
      } finally {
        readSpy.mockRestore();
      }
      expect(sync(db, config)).toMatchObject({ ingested: 0, skipped: 1 });

      expect(sync(freshDb, config).ingested).toBe(1);
      assertDatabaseIntegrity(db);
      expect(captureCanonicalSnapshot(db)).toEqual(captureCanonicalSnapshot(freshDb));
    } finally {
      closeDb(db);
      closeDb(freshDb);
    }
  });

  for (const { path, before, after, stale, readAt, syncsUntilCurrent } of [
    {
      path: "full read",
      before: racePrompt(1) + racePrompt(2),
      after: racePrompt(9),
      stale: racePrompt(2),
      readAt: 0,
      syncsUntilCurrent: 1,
    },
    {
      path: "append",
      before: racePrompt(1) + racePrompt(2) + racePrompt(3),
      after: racePrompt(1) + racePrompt(9),
      stale: racePrompt(2),
      readAt: raceArchivedSize,
      syncsUntilCurrent: 2,
    },
  ]) {
    test(`old text another process commits after a file changed is replaced (${path})`, () => {
      const { dir, dbPath, config } = freshCase();
      const file = join(config.claudeDir, "proj", "c-race.jsonl");
      const db = openDb(dbPath);
      const peerDb = openDb(dbPath);
      const freshDb = openDb(join(dir, "fresh.db"));
      try {
        archiveRacePrompt(db, config, file);
        writeFileSync(file, before);

        const readSync = fs.readSync;
        let phase: "changing" | "changed" | "peer" | "done" = "changing";
        const readSpy = spyOn(fs, "readSync").mockImplementation(((
          ...args: Parameters<typeof readSync>
        ) => {
          if (phase === "changing" && positionOf(args) === raceArchivedSize) {
            writeFileSync(file, after);
            utimesSync(file, raceSecond + 1, raceSecond + 1);
            phase = "changed";
          } else if (phase === "changed" && positionOf(args) === readAt) {
            phase = "peer";
            expect(sync(peerDb, config).ingested).toBe(1);
            phase = "done";
          } else if (phase === "peer" && positionOf(args) === readAt) {
            return (args[1] as Buffer).write(stale, Number(args[2]));
          }
          return readSync(...args);
        }) as typeof readSync);
        try {
          for (let run = 1; run <= syncsUntilCurrent; run += 1) {
            expect(sync(db, config).ingested).toBe(run === syncsUntilCurrent ? 1 : 0);
          }
        } finally {
          readSpy.mockRestore();
        }
        expect(phase as string).toBe("done");
        expect(sync(db, config)).toMatchObject({ ingested: 0, skipped: 1 });

        expect(sync(freshDb, config).ingested).toBe(1);
        assertDatabaseIntegrity(db);
        expect(captureCanonicalSnapshot(db)).toEqual(captureCanonicalSnapshot(freshDb));
      } finally {
        closeDb(db);
        closeDb(peerDb);
        closeDb(freshDb);
      }
    });
  }

  test("a file that disappears while it is being read is read by the next sync once it returns", () => {
    const { dir, dbPath, config } = freshCase();
    const file = join(config.claudeDir, "proj", "c-race.jsonl");
    const db = openDb(dbPath);
    const freshDb = openDb(join(dir, "fresh.db"));
    try {
      archiveRacePrompt(db, config, file);
      writeFileSync(file, racePrompt(2));
      utimesSync(file, raceSecond + 1, raceSecond + 1);

      const readSync = fs.readSync;
      let removed = false;
      const readSpy = spyOn(fs, "readSync").mockImplementation(((
        ...args: Parameters<typeof readSync>
      ) => {
        const count = readSync(...args);
        if (!removed && positionOf(args) === 0 && count === raceArchivedSize) {
          rmSync(file);
          removed = true;
        }
        return count;
      }) as typeof readSync);
      try {
        expect(sync(db, config).ingested).toBe(0);
      } finally {
        readSpy.mockRestore();
      }
      expect(removed).toBe(true);
      writeFileSync(file, racePrompt(9));
      utimesSync(file, raceSecond, raceSecond + 0.2);

      expect(sync(db, config)).toMatchObject({ ingested: 1, skipped: 0 });
      expect(sync(db, config)).toMatchObject({ ingested: 0, skipped: 1 });

      expect(sync(freshDb, config).ingested).toBe(1);
      assertDatabaseIntegrity(db);
      expect(captureCanonicalSnapshot(db)).toEqual(captureCanonicalSnapshot(freshDb));
    } finally {
      closeDb(db);
      closeDb(freshDb);
    }
  });

  test("a changed file whose retry cannot open it is read by the next sync", () => {
    const { dir, dbPath, config } = freshCase();
    const file = join(config.claudeDir, "proj", "c-race.jsonl");
    const db = openDb(dbPath);
    const freshDb = openDb(join(dir, "fresh.db"));
    try {
      archiveRacePrompt(db, config, file);
      appendFileSync(file, racePrompt(2));

      const { openSync: realOpenSync, readSync } = fs;
      let rewritten = false;
      const readSpy = spyOn(fs, "readSync").mockImplementation(((
        ...args: Parameters<typeof readSync>
      ) => {
        if (!rewritten && positionOf(args) === raceArchivedSize) {
          writeFileSync(file, racePrompt(9));
          utimesSync(file, raceSecond, raceSecond + 0.2);
          rewritten = true;
        }
        return readSync(...args);
      }) as typeof readSync);
      const openSpy = spyOn(fs, "openSync").mockImplementation(((
        ...args: Parameters<typeof realOpenSync>
      ) => {
        if (rewritten && args[0] === file) {
          throw Object.assign(new Error("too many open files"), { code: "EMFILE" });
        }
        return realOpenSync(...args);
      }) as typeof realOpenSync);
      try {
        expect(sync(db, config)).toMatchObject({ ingested: 0, failed: 1 });
      } finally {
        openSpy.mockRestore();
        readSpy.mockRestore();
      }

      expect(sync(db, config)).toMatchObject({ ingested: 1, skipped: 0 });
      expect(sync(db, config)).toMatchObject({ ingested: 0, skipped: 1 });

      expect(sync(freshDb, config).ingested).toBe(1);
      assertDatabaseIntegrity(db);
      expect(captureCanonicalSnapshot(db)).toEqual(captureCanonicalSnapshot(freshDb));
    } finally {
      closeDb(db);
      closeDb(freshDb);
    }
  });

  test("in-place diff write streams message, block, and tool_call payloads per row instead of loading whole sessions", () => {
    const { dir, dbPath, config } = freshCase();
    const file = join(config.claudeDir, "proj", "c-per-row-diff.jsonl");
    const bigResult = `tool-output-${"payload-line-".repeat(300)}`;
    const makeToolTurn = (idx: number, toolName: string, resultSuffix: string) =>
      `${JSON.stringify({
        type: "user",
        uuid: `u-diff-${idx}`,
        sessionId: "c-per-row-diff",
        cwd: "/home/dev/work/app",
        timestamp: `2026-11-01T10:0${idx}:00.000Z`,
        message: { role: "user", content: `Run tool ${idx} ${"q".repeat(1500)}` },
      })}\n${JSON.stringify({
        type: "assistant",
        uuid: `a-diff-${idx}`,
        parentUuid: `u-diff-${idx}`,
        requestId: `req_diff_${idx}`,
        sessionId: "c-per-row-diff",
        cwd: "/home/dev/work/app",
        timestamp: `2026-11-01T10:0${idx}:01.000Z`,
        message: {
          id: `msg_diff_${idx}`,
          role: "assistant",
          model: "claude-sonnet-4-6",
          stop_reason: "tool_use",
          usage: {
            input_tokens: 1000,
            output_tokens: 120,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
          },
          content: [
            {
              type: "tool_use",
              id: `tu_${idx}`,
              name: toolName,
              input: { file_path: `/home/dev/work/app/f${idx}.ts`, content: "z".repeat(1500) },
            },
          ],
        },
      })}\n${JSON.stringify({
        type: "user",
        uuid: `tr-diff-${idx}`,
        parentUuid: `a-diff-${idx}`,
        sessionId: "c-per-row-diff",
        cwd: "/home/dev/work/app",
        timestamp: `2026-11-01T10:0${idx}:02.000Z`,
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: `tu_${idx}`,
              content: `${bigResult}${resultSuffix}`,
            },
          ],
        },
      })}\n`;

    writeFileSync(
      file,
      makeToolTurn(1, "Read", "-v1") +
        makeToolTurn(2, "Edit", "-v1") +
        makeToolTurn(3, "Bash", "-v1"),
    );

    const db = openDb(dbPath);
    const freshDb = openDb(join(dir, "fresh.db"));
    try {
      expect(sync(db, config).ingested).toBe(1);
      const session = db
        .query("SELECT id FROM session WHERE source_session_id = 'c-per-row-diff'")
        .get() as { id: number };
      const turn1MsgIdsBefore = (
        db
          .query("SELECT id FROM message WHERE session_id = ?1 ORDER BY seq LIMIT 3")
          .all(session.id) as { id: number }[]
      ).map((r) => r.id);

      writeFileSync(file, makeToolTurn(1, "Read", "-v1") + makeToolTurn(2, "Edit", "-v2"));
      utimesSync(file, Date.now() / 1000 + 10, Date.now() / 1000 + 10);
      db.query("UPDATE ingest_source SET ingest_revision = 0 WHERE path = ?1").run(file);
      db.query("DELETE FROM ingest_checkpoint WHERE path = ?1").run(file);

      const preparedSql: string[] = [];
      const prepSpy = spyOn(db, "prepare");
      try {
        expect(
          sync(db, config, undefined, undefined, {
            candidatePaths: [file],
            deferDerivedRefresh: true,
          }).ingested,
        ).toBe(1);
        for (const call of prepSpy.mock.calls) {
          if (typeof call[0] === "string") {
            preparedSql.push(call[0].replace(/\s+/g, " ").trim());
          }
        }
      } finally {
        prepSpy.mockRestore();
      }

      expect(
        preparedSql.some((sql) =>
          /SELECT[^;]*\braw\b[^;]*FROM message WHERE session_id/i.test(sql),
        ),
      ).toBe(false);
      expect(
        preparedSql.some((sql) =>
          /SELECT[^;]*\btool_result\b[^;]*FROM block WHERE session_id/i.test(sql),
        ),
      ).toBe(false);
      expect(
        preparedSql.some((sql) =>
          /SELECT[^;]*\binput\b[^;]*FROM tool_call WHERE session_id/i.test(sql),
        ),
      ).toBe(false);

      const turn1MsgIdsAfter = (
        db
          .query("SELECT id FROM message WHERE session_id = ?1 ORDER BY seq LIMIT 3")
          .all(session.id) as { id: number }[]
      ).map((r) => r.id);
      expect(turn1MsgIdsAfter).toEqual(turn1MsgIdsBefore);

      expect(sync(freshDb, config).ingested).toBe(1);
      assertDatabaseIntegrity(db);
      expect(captureCanonicalSnapshot(db)).toEqual(captureCanonicalSnapshot(freshDb));
    } finally {
      closeDb(db);
      closeDb(freshDb);
    }
  });
});
