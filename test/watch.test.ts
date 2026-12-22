import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Config } from "../src/config.ts";
import { openDb } from "../src/db.ts";
import type { SyncOptions } from "../src/ingest.ts";
import { listSessions } from "../src/query.ts";
import {
  runSyncOnce,
  type SyncEvent,
  SyncStatusStore,
  startWatch,
  type WatchEvent,
  watchDirs,
  watchRoots,
} from "../src/watch.ts";
import { buildHermesFixtureDb } from "./hermes-fixture.ts";
import { buildOpenCodeFixtureDb } from "./opencode-fixture.ts";

const workDir = mkdtempSync(join(tmpdir(), "decant-watch-test-"));
afterAll(() => rmSync(workDir, { recursive: true, force: true }));

let caseCounter = 0;
function freshConfig(): Config {
  caseCounter += 1;
  const root = join(workDir, `case-${caseCounter}`);
  const claudeDir = join(root, "claude", "projects");
  const codexDir = join(root, "codex");
  const geminiDir = join(root, "gemini");
  const opencodeDir = join(root, "opencode");
  const cursorDir = join(root, "cursor", "chats");
  const copilotDir = join(root, "copilot", "session-state");
  const vscodeCopilotDir = join(root, "vscode", "User");
  mkdirSync(claudeDir, { recursive: true });
  mkdirSync(join(codexDir, "sessions"), { recursive: true });
  mkdirSync(geminiDir, { recursive: true });
  mkdirSync(opencodeDir, { recursive: true });
  mkdirSync(cursorDir, { recursive: true });
  mkdirSync(copilotDir, { recursive: true });
  mkdirSync(join(vscodeCopilotDir, "workspaceStorage"), { recursive: true });
  mkdirSync(join(vscodeCopilotDir, "globalStorage", "emptyWindowChatSessions"), {
    recursive: true,
  });
  return {
    dbPath: join(root, "archive.db"),
    claudeDir,
    codexDir,
    geminiDir,
    opencodeDir,
    cursorDir,
    copilotDir,
    vscodeCopilotDir,
  };
}

function seedClaude(config: Config, name = "sample.jsonl"): void {
  const content = readFileSync(join(import.meta.dir, "..", "fixtures", "claude", name), "utf8");
  const path = join(config.claudeDir, "Users-dev-proj", name);
  mkdirSync(join(config.claudeDir, "Users-dev-proj"), { recursive: true });
  writeFileSync(path, content);
}

function onceSync(events: WatchEvent[]): Promise<SyncEvent> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      reject(new Error(`timed out waiting for sync event; saw ${events.length} events`));
    }, 2_000);
    const check = (): void => {
      const event = events.find((candidate): candidate is SyncEvent => candidate.type === "sync");
      if (event != null) {
        clearTimeout(timeout);
        resolve(event);
      } else {
        setTimeout(check, 5);
      }
    };
    check();
  });
}

describe("watch mode", () => {
  test("watchDirs returns existing source directories only", () => {
    const config = freshConfig();
    expect(watchDirs(config)).toEqual([
      config.claudeDir,
      join(config.codexDir, "sessions"),
      config.geminiDir,
      config.opencodeDir,
      config.cursorDir,
      config.copilotDir,
      join(config.vscodeCopilotDir, "workspaceStorage"),
      join(config.vscodeCopilotDir, "globalStorage", "emptyWindowChatSessions"),
    ]);
  });

  test("OpenCode roots react only to a changed database or -wal", () => {
    const base = freshConfig();
    const explicit = join(dirname(base.dbPath), "elsewhere", "custom.db");
    mkdirSync(dirname(explicit), { recursive: true });
    const config: Config = { ...base, opencodeDb: explicit };
    const main = join(config.opencodeDir, "opencode.db");
    buildOpenCodeFixtureDb(main, ["sample.sql"]);
    buildOpenCodeFixtureDb(explicit, ["sample.sql"]);
    const roots = watchRoots(config);
    expect(roots.map((root) => [root.dir, root.recursive])).toEqual([
      [config.claudeDir, true],
      [join(config.codexDir, "sessions"), true],
      [config.geminiDir, true],
      [config.opencodeDir, false],
      [realpathSync(dirname(explicit)), false],
      [config.cursorDir, true],
      [config.copilotDir, true],
      [join(config.vscodeCopilotDir, "workspaceStorage"), true],
      [join(config.vscodeCopilotDir, "globalStorage", "emptyWindowChatSessions"), false],
    ]);
    const [claude, , , data, other] = roots;
    expect(roots.map((root) => root.poll != null)).toEqual([
      false,
      false,
      false,
      true,
      true,
      false,
      false,
      false,
      false,
    ]);
    expect(claude?.accepts(null)).toBe(true);
    expect(claude?.accepts("Users-dev-proj/sample.jsonl")).toBe(true);

    for (const name of [null, "opencode.db", "opencode.db-wal", "opencode.db-shm"]) {
      expect(data?.accepts(name)).toBe(false);
    }
    const write = (path: string): void => {
      const writer = new Database(path, { strict: true });
      writer.exec("UPDATE session_v2 SET title = title || '.' WHERE id = 'ses_sample'");
      writer.close();
    };
    write(main);
    for (const name of ["log/opencode.log", "opencode.db-journal", "notes.db", "custom.db-shm"]) {
      expect(data?.accepts(name)).toBe(false);
    }
    expect(data?.accepts("opencode.db-shm")).toBe(true);
    expect(data?.accepts("opencode.db-wal")).toBe(false);
    expect(data?.accepts(null)).toBe(false);
    write(main);
    expect(data?.accepts(null)).toBe(true);

    expect(other?.accepts("custom.db-wal")).toBe(false);
    write(explicit);
    expect(other?.accepts("opencode.db")).toBe(false);
    expect(other?.accepts("custom.db-wal")).toBe(true);
    expect(other?.accepts("custom.db")).toBe(false);

    write(main);
    expect(data?.poll?.()).toBe(true);
    expect(data?.accepts("opencode.db-wal")).toBe(false);
    expect(data?.poll?.()).toBe(false);
    write(explicit);
    expect(other?.accepts("custom.db-shm")).toBe(true);
    expect(other?.poll?.()).toBe(false);
  });

  test("the Claude root ignores tool-results files that are not transcripts", () => {
    const config = freshConfig();
    const root = watchRoots(config).find(({ dir }) => dir === config.claudeDir);
    expect(root?.accepts("proj/session/tool-results")).toBe(false);
    expect(root?.accepts("proj/session/tool-results/output.txt")).toBe(false);
    expect(root?.accepts("proj/session/tool-results/output.json")).toBe(false);
    expect(root?.accepts("proj\\session\\tool-results\\output.txt")).toBe(false);
    expect(root?.accepts("proj/session/tool-results/copy.jsonl")).toBe(true);
    expect(root?.accepts("proj/session/subagents/agent-a.meta.json")).toBe(true);
    expect(root?.accepts("proj/my-tool-results/notes.txt")).toBe(true);
    expect(root?.accepts("proj")).toBe(true);
    expect(root?.accepts(null)).toBe(true);
  });

  test("Cursor roots ignore the -shm index a read rewrites", () => {
    const config = freshConfig();
    const root = watchRoots(config).find((candidate) => candidate.dir === config.cursorDir);
    expect(root?.poll).toBeUndefined();
    expect(root?.accepts("workspace/chat/store.db-shm")).toBe(false);
    expect(root?.accepts("workspace/chat/store.db-wal")).toBe(true);
    expect(root?.accepts("workspace/chat/store.db")).toBe(true);
    expect(root?.accepts("workspace/chat/meta.json")).toBe(true);
    expect(root?.accepts(null)).toBe(true);
  });

  test("Copilot roots react only to a session's event journal", () => {
    const config = freshConfig();
    const root = watchRoots(config).find((candidate) => candidate.dir === config.copilotDir);
    expect(root?.poll).toBeUndefined();
    expect(root?.accepts("0a1b/events.jsonl")).toBe(true);
    expect(root?.accepts("0a1b/plan.md")).toBe(false);
    expect(root?.accepts("0a1b/checkpoints/index.md")).toBe(false);
    expect(root?.accepts("0a1b/events.1.jsonl")).toBe(false);
    expect(root?.accepts(null)).toBe(true);
  });

  test("VS Code roots react only to chat session files", () => {
    const config = freshConfig();
    const roots = watchRoots(config);
    const workspace = roots.find(
      (candidate) => candidate.dir === join(config.vscodeCopilotDir, "workspaceStorage"),
    );
    expect(workspace?.poll).toBeUndefined();
    expect(workspace?.accepts("5f3e/chatSessions/abc.jsonl")).toBe(true);
    expect(workspace?.accepts("5f3e/chatSessions/abc.json")).toBe(true);
    expect(workspace?.accepts("5f3e/state.vscdb")).toBe(false);
    expect(workspace?.accepts("5f3e/state.vscdb-journal")).toBe(false);
    expect(workspace?.accepts("5f3e/workspace.json")).toBe(false);
    expect(workspace?.accepts("5f3e/GitHub.copilot-chat/notes.json")).toBe(false);
    expect(workspace?.accepts("5f3e/chatEditingSessions/abc/state.json")).toBe(false);
    expect(workspace?.accepts(null)).toBe(true);
    const empty = roots.find(
      (candidate) =>
        candidate.dir === join(config.vscodeCopilotDir, "globalStorage", "emptyWindowChatSessions"),
    );
    expect(empty?.recursive).toBe(false);
    expect(empty?.accepts("abc.jsonl")).toBe(true);
    expect(empty?.accepts("abc.tmp")).toBe(false);
    const insiders = join(dirname(config.dbPath), "insiders", "User");
    mkdirSync(join(insiders, "workspaceStorage"), { recursive: true });
    expect(
      watchDirs({ ...config, vscodeCopilotInsidersDir: insiders }).includes(
        join(insiders, "workspaceStorage"),
      ),
    ).toBe(true);
  });

  test("the Pi root watches session files in every project directory", () => {
    const base = freshConfig();
    const piDir = join(dirname(base.dbPath), "pi", "sessions");
    mkdirSync(piDir, { recursive: true });
    const root = watchRoots({ ...base, piDir }).find((candidate) => candidate.dir === piDir);
    expect(root?.recursive).toBe(true);
    expect(root?.accepts("--tmp-example--/2026-11-01T10-00-00-000Z_abc.jsonl")).toBe(true);
    expect(root?.accepts("--tmp-example--/notes.txt")).toBe(false);
    expect(root?.accepts(null)).toBe(true);
  });

  test("Hermes roots are each profile's directory, polled for state.db and its -wal", () => {
    const base = freshConfig();
    const hermesDir = join(dirname(base.dbPath), "hermes");
    const profileDir = join(hermesDir, "profiles", "work");
    mkdirSync(profileDir, { recursive: true });
    buildHermesFixtureDb(join(hermesDir, "state.db"), ["sample.sql"]);
    buildHermesFixtureDb(join(profileDir, "state.db"), ["sample.sql"]);
    const config: Config = { ...base, hermesDir };
    const roots = watchRoots(config);
    const home = roots.find((root) => root.dir === hermesDir);
    const profile = roots.find((root) => root.dir === profileDir);
    expect([home?.recursive, profile?.recursive]).toEqual([false, false]);
    expect(home?.poll?.()).toBe(false);
    expect(home?.accepts("config.yaml")).toBe(false);
    expect(home?.accepts("state.db-shm")).toBe(false);
    const writer = new Database(join(profileDir, "state.db"), { strict: true });
    writer.exec("UPDATE sessions SET title = 'Renamed'");
    writer.close();
    expect(home?.poll?.()).toBe(false);
    expect(profile?.poll?.()).toBe(true);
    expect(profile?.poll?.()).toBe(false);
  });

  test("a symlinked OPENCODE_DB is watched in its real directory", () => {
    const base = freshConfig();
    const realDir = join(dirname(base.dbPath), "real");
    const linkDir = join(dirname(base.dbPath), "links");
    mkdirSync(realDir, { recursive: true });
    mkdirSync(linkDir, { recursive: true });
    const real = join(realDir, "store.db");
    const link = join(linkDir, "linked.db");
    buildOpenCodeFixtureDb(real, ["sample.sql"]);
    symlinkSync(real, link);
    const config: Config = { ...base, opencodeDb: link };

    const roots = watchRoots(config);
    expect(roots.map((root) => root.dir)).not.toContain(linkDir);
    const other = roots.find((root) => root.dir === realpathSync(realDir));
    expect(other?.recursive).toBe(false);

    const writer = new Database(real, { strict: true });
    writer.exec("UPDATE session_v2 SET title = title || '.' WHERE id = 'ses_sample'");
    writer.close();
    expect(other?.accepts("linked.db-wal")).toBe(false);
    expect(other?.accepts("store.db-wal")).toBe(true);
  });

  test("OPENCODE_DB that does not exist yet is watched by its configured path", () => {
    const base = freshConfig();
    const config: Config = { ...base, opencodeDb: join(base.opencodeDir, "later.db") };
    const root = watchRoots(config).find((candidate) => candidate.dir === base.opencodeDir);
    expect(root?.poll?.()).toBe(false);
    buildOpenCodeFixtureDb(join(base.opencodeDir, "later.db"), ["sample.sql"]);
    expect(root?.poll?.()).toBe(true);
  });

  test("no OpenCode root means nothing to poll", () => {
    const base = freshConfig();
    const config: Config = { ...base, opencodeDir: join(base.opencodeDir, "missing") };
    expect(watchRoots(config).some((root) => root.poll != null)).toBe(false);
  });

  test("runSyncOnce updates status around a real ingest", () => {
    const config = freshConfig();
    seedClaude(config);
    const status = new SyncStatusStore();

    const report = runSyncOnce(config, status);
    expect(report).toMatchObject({ scanned: 1, ingested: 1, cancelled: false });
    expect(status.snapshot()).toMatchObject({
      in_progress: false,
      ingested_count: 1,
      last_error: null,
      runs: 1,
    });

    const db = openDb(config.dbPath);
    expect(listSessions(db)).toHaveLength(1);
    db.close();
  });

  test("runSyncOnce creates the archive directory owner-only", () => {
    const base = freshConfig();
    const config = { ...base, dbPath: join(dirname(base.dbPath), "archive", "decant.db") };

    runSyncOnce(config);

    expect(statSync(dirname(config.dbPath)).mode & 0o7777).toBe(0o700);
    expect(statSync(config.dbPath).mode & 0o7777).toBe(0o600);
  });

  test("runSyncOnce records open failures", () => {
    const config = freshConfig();
    const status = new SyncStatusStore();
    const open = (): Database => {
      throw new Error("cannot open");
    };

    expect(() => runSyncOnce(config, status, { aborted: false }, open)).toThrow("cannot open");
    expect(status.snapshot()).toMatchObject({
      in_progress: false,
      last_error: "cannot open",
      runs: 1,
    });
  });

  test("manual trigger ingests without overlapping the long-running watcher", async () => {
    const config = freshConfig();
    seedClaude(config);
    const events: WatchEvent[] = [];
    const handle = startWatch({
      config,
      enableWatch: false,
      intervalMs: 0,
      syncOnStart: false,
      onEvent: (event) => events.push(event),
    });

    handle.trigger("manual");
    const event = await onceSync(events);
    expect(event.reason).toBe("manual");
    expect(event.report.ingested).toBe(1);
    await handle.stop();
    expect(events.at(-1)?.type).toBe("stopped");
  });

  test("startWatch delegates syncs to an injected runner", async () => {
    const config = freshConfig();
    const events: WatchEvent[] = [];
    const runnerCalls: string[] = [];
    const handle = startWatch({
      config,
      enableWatch: false,
      intervalMs: 0,
      syncOnStart: false,
      onEvent: (event) => events.push(event),
      runner: (runnerConfig, status, _cancel, onProgress) => {
        runnerCalls.push(runnerConfig.dbPath);
        status.start();
        onProgress({ scanned: 1, ingested: 1, skipped: 0, failed: 0, total: 3 });
        const report = {
          scanned: 3,
          ingested: 2,
          skipped: 1,
          issues: 0,
          issuesByCode: {},
          failed: 0,
          cancelled: false,
        };
        status.finishOk(report);
        return Promise.resolve(report);
      },
    });

    handle.trigger("manual");
    const event = await onceSync(events);
    expect(runnerCalls).toEqual([config.dbPath]);
    expect(event.report.ingested).toBe(2);
    expect(event.status.last_report).toContain("ingested 2");
    expect(events).toContainEqual({
      type: "sync_progress",
      reason: "manual",
      progress: { scanned: 1, ingested: 1, skipped: 0, failed: 0, total: 3 },
      status: expect.objectContaining({ in_progress: true }),
    });
    await handle.stop();
  });

  test("a watcher that joins another owner does not emit duplicate terminal events", async () => {
    const config = freshConfig();
    const events: WatchEvent[] = [];
    const handle = startWatch({
      config,
      enableWatch: false,
      intervalMs: 0,
      syncOnStart: false,
      onEvent: (event) => events.push(event),
      runner: async (_runnerConfig, status) => {
        status.start();
        const report = {
          scanned: 1,
          ingested: 1,
          skipped: 0,
          issues: 0,
          issuesByCode: {},
          failed: 0,
          cancelled: false,
        };
        status.finishOk(report);
        return { report, emitTerminal: false };
      },
    });

    handle.trigger("watch");
    for (let attempt = 0; attempt < 100 && handle.status.snapshot().runs === 0; attempt += 1) {
      await Bun.sleep(2);
    }
    expect(handle.status.snapshot().runs).toBe(1);
    expect(events.some((event) => event.type === "sync")).toBe(false);
    await handle.stop();
  });

  test("a watcher that joins another owner does not emit duplicate terminal errors", async () => {
    const config = freshConfig();
    const events: WatchEvent[] = [];
    const handle = startWatch({
      config,
      enableWatch: false,
      intervalMs: 0,
      syncOnStart: false,
      onEvent: (event) => events.push(event),
      runner: async (_runnerConfig, status) => {
        status.start();
        const error = new Error("owned elsewhere");
        status.finishErr(error.message);
        return { error, emitTerminal: false };
      },
    });

    handle.trigger("watch");
    for (let attempt = 0; attempt < 100 && handle.status.snapshot().runs === 0; attempt += 1) {
      await Bun.sleep(2);
    }
    expect(handle.status.snapshot().runs).toBe(1);
    expect(events.some((event) => event.type === "error")).toBe(false);
    await handle.stop();
  });

  test("periodic sweep is enough to ingest when native watch is disabled", async () => {
    const config = freshConfig();
    seedClaude(config);
    const events: WatchEvent[] = [];
    const handle = startWatch({
      config,
      enableWatch: false,
      intervalMs: 20,
      syncOnStart: false,
      onEvent: (event) => events.push(event),
    });

    const event = await onceSync(events);
    expect(event.reason).toBe("sweep");
    expect(event.report.ingested).toBe(1);
    await handle.stop();
  });
  test("a log written faster than the debounce still syncs while it is being written", async () => {
    const config = freshConfig();
    seedClaude(config);
    const path = join(config.claudeDir, "Users-dev-proj", "sample.jsonl");
    const content = readFileSync(path, "utf8");
    const events: WatchEvent[] = [];
    const handle = startWatch({
      config,
      intervalMs: 0,
      debounceMs: 300,
      debounceMaxWaitMs: 400,
      syncOnStart: false,
      onEvent: (event) => events.push(event),
    });
    const watchSyncs = (): number =>
      events.filter((event) => event.type === "sync" && event.reason === "watch").length;
    try {
      await Bun.sleep(600);
      const baseline = watchSyncs();
      const writesEnd = Date.now() + 1_600;
      let syncedWhileWriting = false;
      while (Date.now() < writesEnd && !syncedWhileWriting) {
        writeFileSync(path, content);
        await Bun.sleep(25);
        syncedWhileWriting = watchSyncs() > baseline;
      }
      expect(syncedWhileWriting).toBe(true);
    } finally {
      await handle.stop();
    }
  });

  describe("Claude files beside a transcript", () => {
    const child = join("proj", "root", "subagents", "agent-a.jsonl");
    const sidecar = join("proj", "root", "subagents", "agent-a.meta.json");
    const toolResult = join("proj", "root", "tool-results", "output.txt");

    function seedSubagent(config: Config): void {
      mkdirSync(join(config.claudeDir, dirname(child)), { recursive: true });
      mkdirSync(join(config.claudeDir, dirname(toolResult)), { recursive: true });
      for (const [path, record] of [
        [join("proj", "root.jsonl"), {}],
        [child, { isSidechain: true, agentId: "a" }],
      ] as const) {
        writeFileSync(
          join(config.claudeDir, path),
          `${JSON.stringify({
            type: "user",
            uuid: path,
            sessionId: "root",
            timestamp: "2026-11-01T10:00:00.000Z",
            cwd: "/repo",
            message: { role: "user", content: "inspect auth" },
            ...record,
          })}\n`,
        );
      }
      writeFileSync(
        join(config.claudeDir, sidecar),
        JSON.stringify({ agentType: "explorer", toolUseId: "toolu_a", spawnDepth: 1 }),
      );
    }

    async function recordWatchSyncs(
      change: (config: Config) => void,
      settled: (scans: (readonly string[] | "full")[]) => boolean,
    ): Promise<(readonly string[] | "full")[]> {
      const config = freshConfig();
      seedSubagent(config);
      const scans: (readonly string[] | "full")[] = [];
      const handle = startWatch({
        config,
        intervalMs: 0,
        debounceMs: 100,
        syncOnStart: false,
        runner: async (_config, status, _cancel, _onProgress, options?: SyncOptions) => {
          scans.push(
            options?.candidatePaths?.map((path) => path.slice(config.claudeDir.length + 1)) ??
              "full",
          );
          const report = {
            scanned: 0,
            ingested: 0,
            skipped: 0,
            issues: 0,
            issuesByCode: {},
            failed: 0,
            cancelled: false,
          };
          status.finishOk(report);
          return report;
        },
      });
      try {
        await Bun.sleep(600);
        scans.length = 0;
        change(config);
        const deadline = Date.now() + 3_000;
        while (!settled(scans) && Date.now() < deadline) {
          await Bun.sleep(20);
        }
        await Bun.sleep(300);
        return scans;
      } finally {
        await handle.stop();
      }
    }

    test("a tool-results write adds nothing to the sync its transcript append starts", async () => {
      const scans = await recordWatchSyncs(
        (config) => {
          writeFileSync(join(config.claudeDir, toolResult), "output");
          appendFileSync(join(config.claudeDir, child), "\n");
        },
        (seen) => seen.length > 0,
      );
      expect(scans.length).toBeGreaterThan(0);
      expect(new Set(scans.flat())).toEqual(new Set([child]));
    });

    test("a metadata write starts a sync of that metadata file only", async () => {
      const scans = await recordWatchSyncs(
        (config) =>
          writeFileSync(
            join(config.claudeDir, sidecar),
            JSON.stringify({ agentType: "reviewer", toolUseId: "toolu_a", spawnDepth: 1 }),
          ),
        (seen) => seen.length > 0,
      );
      expect(scans.length).toBeGreaterThan(0);
      expect(new Set(scans.flat())).toEqual(new Set([sidecar]));
    });

    test.each([
      [
        "an unknown file",
        (config: Config) => writeFileSync(join(config.claudeDir, "proj", "notes.txt"), "x"),
      ],
      ["a new directory", (config: Config) => mkdirSync(join(config.claudeDir, "proj-new"))],
      [
        "a renamed directory",
        (config: Config) =>
          renameSync(join(config.claudeDir, "proj"), join(config.claudeDir, "proj-moved")),
      ],
    ])("%s still starts a full scan", async (_label, change) => {
      const scans = await recordWatchSyncs(change, (seen) => seen.includes("full"));
      expect(scans).toContain("full");
    });

    test("changed metadata reaches the archive while its transcript stays the same", async () => {
      const config = freshConfig();
      seedSubagent(config);
      expect(runSyncOnce(config).ingested).toBe(2);
      const agentType = (): string | undefined => {
        const db = openDb(config.dbPath);
        try {
          return db
            .query<{ agent_type: string }, []>("SELECT agent_type FROM session WHERE is_subagent")
            .get()?.agent_type;
        } finally {
          db.close();
        }
      };
      expect(agentType()).toBe("explorer");
      const events: WatchEvent[] = [];
      const handle = startWatch({
        config,
        intervalMs: 0,
        debounceMs: 100,
        syncOnStart: false,
        onEvent: (event) => events.push(event),
      });
      try {
        await Bun.sleep(600);
        events.length = 0;
        writeFileSync(
          join(config.claudeDir, sidecar),
          JSON.stringify({ agentType: "reviewer", toolUseId: "toolu_a", spawnDepth: 1 }),
        );
        const { report } = await onceSync(events);
        expect(report).toMatchObject({ scanned: 1, ingested: 1, failed: 0 });
        expect(agentType()).toBe("reviewer");
      } finally {
        await handle.stop();
      }
    });
  });

  test("an OpenCode database read does not retrigger the watcher", async () => {
    const config = freshConfig();
    const main = join(config.opencodeDir, "opencode.db");
    buildOpenCodeFixtureDb(main, ["sample.sql"]);
    const setup = new Database(main, { strict: true });
    setup.exec("PRAGMA journal_mode = WAL;");
    setup.close();
    writeFileSync(`${main}-wal`, "");
    writeFileSync(`${main}-shm`, "");
    mkdirSync(join(config.opencodeDir, "log"), { recursive: true });

    const events: WatchEvent[] = [];
    const handle = startWatch({
      config,
      intervalMs: 0,
      debounceMs: 50,
      syncOnStart: false,
      onEvent: (event) => events.push(event),
    });
    const syncs = (): SyncEvent[] =>
      events.filter((event): event is SyncEvent => event.type === "sync");
    try {
      await Bun.sleep(300);
      const baseline = syncs().length;
      handle.trigger("manual");
      for (
        let attempt = 0;
        attempt < 200 && !syncs().some((event) => event.reason === "manual");
        attempt += 1
      ) {
        await Bun.sleep(10);
      }
      expect(syncs().find((event) => event.reason === "manual")?.report.scanned).toBe(1);
      writeFileSync(join(config.opencodeDir, "log", "opencode.log"), "synthetic log line\n");
      writeFileSync(join(config.opencodeDir, "opencode.db-journal"), "");
      await Bun.sleep(1_000);
      expect(syncs().length - baseline).toBeLessThanOrEqual(2);

      const before = syncs().length;
      const writer = new Database(main, { strict: true });
      writer.exec(
        `INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data)
         VALUES ('msg_sample_5', 'ses_sample', 'user', 5, 1791786070000, 1791786070000,
                 '{"text":"And again.","time":{"created":1791786070000}}')`,
      );
      for (let attempt = 0; attempt < 200 && syncs().length === before; attempt += 1) {
        await Bun.sleep(10);
      }
      writer.close();
      expect(syncs().length).toBeGreaterThan(before);
      expect(syncs().at(-1)?.reason).toBe("watch");
      expect(syncs().some((event) => event.report.ingested === 1 && event.reason === "watch")).toBe(
        true,
      );
    } finally {
      await handle.stop();
    }
  });

  test("the OpenCode poll ingests commits from a writer that keeps its connection open", async () => {
    const config = freshConfig();
    const main = join(config.opencodeDir, "opencode.db");
    buildOpenCodeFixtureDb(main, ["sample.sql"]);
    const writer = new Database(main, { strict: true });
    writer.exec("PRAGMA journal_mode = WAL;");
    writer.query("SELECT COUNT(*) FROM session_v2").get();
    const events: WatchEvent[] = [];
    const handle = startWatch({
      config,
      enableWatch: false,
      intervalMs: 0,
      debounceMs: 20,
      openCodePollMs: 50,
      onEvent: (event) => events.push(event),
    });
    const syncs = (): SyncEvent[] =>
      events.filter((event): event is SyncEvent => event.type === "sync");
    const waitForSyncs = async (count: number): Promise<number> => {
      const started = Date.now();
      while (syncs().length < count && Date.now() - started < 3_000) {
        await Bun.sleep(10);
      }
      return Date.now() - started;
    };
    const archivedMessages = (): number => {
      const archive = openDb(config.dbPath);
      try {
        return (
          archive.query("SELECT message_count FROM session WHERE tool = 'opencode'").get() as {
            message_count: number;
          }
        ).message_count;
      } finally {
        archive.close();
      }
    };
    const commit = (seq: number): void => {
      const at = 1791786070000 + seq * 1000;
      writer.exec(
        `INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data)
         VALUES ('msg_sample_${seq}', 'ses_sample', 'user', ${seq}, ${at}, ${at},
                 '{"text":"Synthetic follow-up ${seq}.","time":{"created":${at}}}')`,
      );
    };
    try {
      await waitForSyncs(1);
      expect(syncs().map((event) => [event.reason, event.report.ingested])).toEqual([
        ["startup", 1],
      ]);
      expect(archivedMessages()).toBe(4);

      commit(5);
      expect(await waitForSyncs(2)).toBeLessThan(3_000);
      expect(syncs()[1]).toMatchObject({ reason: "watch", report: { ingested: 1 } });
      expect(archivedMessages()).toBe(5);

      commit(6);
      expect(await waitForSyncs(3)).toBeLessThan(3_000);
      expect(syncs()[2]).toMatchObject({ reason: "watch", report: { ingested: 1 } });
      expect(archivedMessages()).toBe(6);
    } finally {
      await handle.stop();
    }
    const stoppedAt = syncs().length;
    commit(7);
    await Bun.sleep(300);
    expect(syncs()).toHaveLength(stoppedAt);
    writer.close();
  });

  test("an idle OpenCode database starts no syncs while polled", async () => {
    const config = freshConfig();
    const main = join(config.opencodeDir, "opencode.db");
    buildOpenCodeFixtureDb(main, ["sample.sql"]);
    const setup = new Database(main, { strict: true });
    setup.exec("PRAGMA journal_mode = WAL;");
    setup.close();
    writeFileSync(`${main}-wal`, "");
    writeFileSync(`${main}-shm`, "");
    const events: WatchEvent[] = [];
    const handle = startWatch({
      config,
      enableWatch: false,
      intervalMs: 0,
      debounceMs: 20,
      openCodePollMs: 50,
      onEvent: (event) => events.push(event),
    });
    const syncs = (): SyncEvent[] =>
      events.filter((event): event is SyncEvent => event.type === "sync");
    try {
      for (let attempt = 0; attempt < 200 && syncs().length === 0; attempt += 1) {
        await Bun.sleep(10);
      }
      await Bun.sleep(1_000);
      handle.trigger("manual");
      await Bun.sleep(1_000);
      expect(syncs().map((event) => event.reason)).toEqual(["startup", "manual"]);
      expect(syncs()[0]?.report.ingested).toBe(1);
    } finally {
      await handle.stop();
    }
  });
});
