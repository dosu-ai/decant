import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { defaultArgv, runCli } from "../src/cli.ts";
import { closeDb, LATEST_SCHEMA_VERSION, openDb } from "../src/db.ts";
import { upsertSession } from "../src/ingest.ts";
import { setSessionUserState } from "../src/session-user-state.ts";
import { parseClaudeSession } from "../src/sources/claude.ts";
import { DECANT_VERSION } from "../src/version.ts";

const workDir = mkdtempSync(join(tmpdir(), "decant-cli-test-"));
afterAll(() => rmSync(workDir, { recursive: true, force: true }));

let caseCounter = 0;
function freshCase(): {
  dbPath: string;
  claudeDir: string;
  codexDir: string;
  geminiDir: string;
  opencodeDir: string;
  cursorDir: string;
  copilotDir: string;
  vscodeCopilotDir: string;
  hermesDir: string;
  piDir: string;
} {
  caseCounter += 1;
  const dir = join(workDir, `case-${caseCounter}`);
  const claudeDir = join(dir, "sources", "claude");
  const codexDir = join(dir, "sources", "codex");
  const geminiDir = join(dir, "sources", "gemini");
  const opencodeDir = join(dir, "sources", "opencode");
  const cursorDir = join(dir, "sources", "cursor");
  const copilotDir = join(dir, "sources", "copilot");
  const vscodeCopilotDir = join(dir, "sources", "vscode", "User");
  const hermesDir = join(dir, "sources", "hermes");
  const piDir = join(dir, "sources", "pi");
  mkdirSync(claudeDir, { recursive: true });
  mkdirSync(join(codexDir, "sessions"), { recursive: true });
  mkdirSync(geminiDir, { recursive: true });
  mkdirSync(opencodeDir, { recursive: true });
  mkdirSync(cursorDir, { recursive: true });
  mkdirSync(copilotDir, { recursive: true });
  mkdirSync(vscodeCopilotDir, { recursive: true });
  for (const name of ["distill.jsonl", "enriched.jsonl", "mcp.jsonl", "sample.jsonl"]) {
    copyFileSync(join(import.meta.dir, "..", "fixtures", "claude", name), join(claudeDir, name));
  }
  for (const name of ["distill.jsonl", "enriched.jsonl", "sample.jsonl"]) {
    copyFileSync(
      join(import.meta.dir, "..", "fixtures", "codex", name),
      join(codexDir, "sessions", `rollout-${name}`),
    );
  }
  return {
    dbPath: join(dir, "archive.db"),
    claudeDir,
    codexDir,
    geminiDir,
    opencodeDir,
    cursorDir,
    copilotDir,
    vscodeCopilotDir,
    hermesDir,
    piDir,
  };
}

const SYNCED_CASE_SESSIONS = 7;

async function claudeSampleSessionId(dbPath: string): Promise<number> {
  const list = await runCli(["--db", dbPath, "--json", "--no-sync", "ls"]);
  const sessions = JSON.parse(list.stdout) as { id: number; source_session_id: string }[];
  const sessionId = sessions.find((session) => session.source_session_id === "sample")?.id;
  if (sessionId == null) {
    throw new Error('expected the claude sample fixture session (source_session_id "sample")');
  }
  return sessionId;
}

async function syncedCase(): Promise<{ dbPath: string }> {
  const fixtureCase = freshCase();
  const result = await runCli([
    "--db",
    fixtureCase.dbPath,
    "--json",
    "sync",
    "--claude-dir",
    fixtureCase.claudeDir,
    "--codex-dir",
    fixtureCase.codexDir,
    "--gemini-dir",
    fixtureCase.geminiDir,
    "--opencode-dir",
    fixtureCase.opencodeDir,
    "--cursor-dir",
    fixtureCase.cursorDir,
    "--copilot-dir",
    fixtureCase.copilotDir,
    "--vscode-copilot-dir",
    fixtureCase.vscodeCopilotDir,
    "--hermes-dir",
    fixtureCase.hermesDir,
    "--pi-dir",
    fixtureCase.piDir,
  ]);
  expect(result).toMatchObject({ code: 0, stderr: "" });
  expect(JSON.parse(result.stdout)).toMatchObject({ scanned: 7, ingested: 7, issues: 0 });
  return { dbPath: fixtureCase.dbPath };
}

describe("defaultArgv", () => {
  test("an empty invocation becomes serve", () => {
    expect(defaultArgv([])).toEqual(["serve"]);
  });

  test("commands pass through untouched", () => {
    expect(defaultArgv(["ls"])).toEqual(["ls"]);
  });

  test("flag-only invocations pass through untouched", () => {
    expect(defaultArgv(["--db", "/tmp/x.db"])).toEqual(["--db", "/tmp/x.db"]);
    expect(defaultArgv(["--help"])).toEqual(["--help"]);
  });
});

describe("unknown commands still fail fast", () => {
  test("a typo does not silently start a server", async () => {
    const result = await runCli(["frobnicate"]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("frobnicate");
  });
});

describe("runCli", () => {
  test("sync then list, project, db, stats, search, files, tool, and export", async () => {
    const { dbPath } = await syncedCase();
    const base = ["--db", dbPath, "--json", "--no-sync"];

    const list = await runCli([...base, "ls"]);
    expect(list.code).toBe(0);
    const sessions = JSON.parse(list.stdout) as { id: number; source_session_id: string }[];
    expect(sessions).toHaveLength(7);
    expect(sessions[0]?.source_session_id).toBe("sess-codex-distill");
    const distillSession = sessions.find((session) =>
      session.source_session_id.includes("distill"),
    );
    if (distillSession == null) {
      throw new Error("expected a distill fixture session");
    }

    const quietList = await runCli(["--db", dbPath, "--no-sync", "--quiet", "ls"]);
    expect(quietList).toMatchObject({ code: 0, stderr: "" });
    expect(quietList.stdout.trim().split("\n")).toEqual(
      sessions.map((session) => String(session.id)),
    );

    const projects = await runCli([...base, "project", "ls"]);
    expect(projects.code).toBe(0);
    expect((JSON.parse(projects.stdout) as { path: string; sessions: number }[])[0]).toMatchObject({
      path: "/Users/dev/proj",
      sessions: 7,
    });

    const dbInfo = await runCli([...base, "db", "info"]);
    expect(dbInfo.code).toBe(0);
    expect(JSON.parse(dbInfo.stdout)).toMatchObject({
      path: dbPath,
      schema_version: LATEST_SCHEMA_VERSION,
      sessions: 7,
    });

    const migrated = await runCli(["--db", dbPath, "--no-sync", "db", "migrate"]);
    expect(migrated).toMatchObject({ code: 0, stdout: "" });
    expect(migrated.stderr).toContain(`schema up to date at ${dbPath}`);

    const vacuumed = await runCli(["--db", dbPath, "--no-sync", "db", "vacuum"]);
    expect(vacuumed).toMatchObject({ code: 0, stdout: "" });
    expect(vacuumed.stderr).toContain(`vacuumed ${dbPath}`);

    const stats = await runCli([...base, "stats", "--by", "model"]);
    expect(stats.code).toBe(0);
    expect(JSON.parse(stats.stdout)).toMatchObject([
      { key: "claude-opus-4-7", sessions: 4 },
      { key: "gpt-5.4", sessions: 3 },
    ]);

    const plainStats = await runCli(["--db", dbPath, "--no-sync", "stats", "--by", "model"]);
    expect(plainStats.code).toBe(0);
    expect(plainStats.stdout).toBe("Claude Opus 4.7\t4\nGPT-5.4\t3\n");

    const tokens = await runCli([...base, "tokens"]);
    expect(tokens.code).toBe(0);
    expect(JSON.parse(tokens.stdout)).toMatchObject({
      buckets: expect.arrayContaining([
        expect.objectContaining({ bucket: "context", active_ms: expect.any(Number) }),
      ]),
      totals: expect.objectContaining({
        active_ms: expect.any(Number),
        waiting_on_user_ms: expect.any(Number),
        attributed_ms: expect.any(Number),
      }),
    });
    const humanTokens = await runCli(["--db", dbPath, "--no-sync", "tokens"]);
    expect(humanTokens).toMatchObject({ code: 0, stderr: "" });
    expect(humanTokens.stdout).toContain("waiting_on_user\t-\t-\t-");

    const search = await runCli([...base, "search", "auth", "--limit", "5"]);
    expect(search.code).toBe(0);
    expect(JSON.parse(search.stdout).length).toBeGreaterThan(0);

    const files = await runCli([...base, "files", "--group", "ext"]);
    expect(files.code).toBe(0);
    expect((JSON.parse(files.stdout) as { key: string }[]).some((row) => row.key === "rs")).toBe(
      true,
    );

    const tools = await runCli([...base, "tool", "stats", "--limit", "3"]);
    expect(tools.code).toBe(0);
    expect((JSON.parse(tools.stdout) as { tool_name: string }[])[0]?.tool_name).toBe("Bash");

    const exported = await runCli(["--db", dbPath, "--no-sync", "export", String(sessions[0]?.id)]);
    expect(exported.code).toBe(0);
    expect(exported.stdout).toStartWith("# Build and patch");

    const script = await runCli([...base, "distill", "script", "--as", "just"]);
    expect(script.code).toBe(0);
    const scriptJson = JSON.parse(script.stdout) as { scope: string; artifact: string };
    expect(scriptJson.scope).toBe("all sessions");
    expect(scriptJson.artifact).toContain("cargo build --workspace");

    const replay = await runCli([
      ...base,
      "distill",
      "replay",
      String(distillSession.id),
      "--include-errors",
    ]);
    expect(replay.code).toBe(0);
    const replayJson = JSON.parse(replay.stdout) as { session_id: number; artifact: string };
    expect(replayJson.session_id).toBe(distillSession.id);
    expect(replayJson.artifact).toContain("#!/usr/bin/env bash");

    const skill = await runCli([...base, "distill", "skill", "--project", "/Users/dev/proj"]);
    expect(skill.code).toBe(0);
    const skillJson = JSON.parse(skill.stdout) as { project: string; artifact: string };
    expect(skillJson.project).toBe("/Users/dev/proj");
    expect(skillJson.artifact).toContain("# /Users/dev/proj workflow");

    const recommendations = await runCli([...base, "recommendations", "ls", "--status", "all"]);
    expect(recommendations.code).toBe(0);
    const recs = JSON.parse(recommendations.stdout) as { key: string; status: string }[];
    expect(recs.some((rec) => rec.key === "catalog:agents-md")).toBe(true);

    const db = openDb(dbPath);
    db.query("UPDATE recommendation SET score = 12345 WHERE key = 'catalog:agents-md'").run();
    const projectRoot = (
      db.query("SELECT COALESCE(root_path, path) AS root FROM project LIMIT 1").get() as {
        root: string;
      }
    ).root;
    const projectKey = `signal:churn:src/a.ts.p${createHash("sha256")
      .update(projectRoot, "utf16le")
      .digest("hex")
      .slice(0, 16)}`;
    db.query(
      `INSERT INTO recommendation(key, kind, title, score, status)
       VALUES (?1, 'signal', 'reworked', 1, 'open')`,
    ).run(projectKey);
    db.close();
    const rereadRecommendations = await runCli([
      ...base,
      "recommendations",
      "ls",
      "--status",
      "all",
    ]);
    expect(rereadRecommendations.code).toBe(0);
    const reread = JSON.parse(rereadRecommendations.stdout) as Record<string, unknown>[];
    expect(reread.find((rec) => rec.key === "catalog:agents-md")).toMatchObject({
      score: 12345,
      project_path: null,
      project_root: null,
      project_label: null,
      project_remote: null,
    });
    expect(reread.find((rec) => rec.key === projectKey)).toMatchObject({
      project_path: projectRoot,
      project_root: projectRoot,
      project_label: "proj",
    });

    const marked = await runCli([
      ...base,
      "recommendations",
      "mark",
      "catalog:agents-md",
      "--source",
      "agent",
      "--note",
      "done",
    ]);
    expect(marked.code).toBe(0);
    expect(JSON.parse(marked.stdout)).toMatchObject({
      ok: true,
      key: "catalog:agents-md",
      status: "implemented",
    });

    const implemented = await runCli([...base, "recommendations", "ls", "--status", "implemented"]);
    expect(implemented.code).toBe(0);
    expect((JSON.parse(implemented.stdout) as { key: string }[]).map((rec) => rec.key)).toContain(
      "catalog:agents-md",
    );

    const missing = await runCli([
      ...base.filter((arg) => arg !== "--json"),
      "--quiet",
      "recommendations",
      "mark",
      "catalog:no-such-row",
    ]);
    expect(missing).toMatchObject({
      code: 1,
      stdout: "",
      stderr: "error: recommendation not found: catalog:no-such-row\n",
    });
  });

  test("export --as trajectory writes a validating JSON array", async () => {
    const { dbPath } = await syncedCase();
    const sessionId = await claudeSampleSessionId(dbPath);

    const result = await runCli([
      "--db",
      dbPath,
      "--no-sync",
      "export",
      String(sessionId),
      "--as",
      "trajectory",
    ]);
    expect(result).toMatchObject({ code: 0, stderr: "" });
    const records = JSON.parse(result.stdout) as { role: string; source?: string }[];
    expect(records[0]).toMatchObject({ role: "meta", source: "claude-code" });
  });

  test("global flags after a subcommand's own arguments still parse (export <id> --as trajectory --db X --no-sync)", async () => {
    const { dbPath } = await syncedCase();
    const sessionId = await claudeSampleSessionId(dbPath);

    const result = await runCli([
      "export",
      String(sessionId),
      "--as",
      "trajectory",
      "--db",
      dbPath,
      "--no-sync",
    ]);
    expect(result).toMatchObject({ code: 0, stderr: "" });
    const records = JSON.parse(result.stdout) as { role: string; source?: string }[];
    expect(records[0]).toMatchObject({ role: "meta", source: "claude-code" });
  });

  test("global flags after the subcommand still parse (ls --db X --no-sync)", async () => {
    const { dbPath } = await syncedCase();
    const result = await runCli(["ls", "--json", "--db", dbPath, "--no-sync"]);
    expect(result).toMatchObject({ code: 0, stderr: "" });
    expect((JSON.parse(result.stdout) as unknown[]).length).toBeGreaterThan(0);
  });

  test("export --all --as trajectory names files <id>.trajectory.json and skips no fixture session", async () => {
    const { dbPath } = await syncedCase();
    const sessionId = await claudeSampleSessionId(dbPath);

    const outDir = join(workDir, `traj-out-${caseCounter}`);
    const result = await runCli([
      "--db",
      dbPath,
      "--no-sync",
      "export",
      "--all",
      "--as",
      "trajectory",
      "--out",
      outDir,
    ]);
    expect(result.code).toBe(0);
    expect(existsSync(join(outDir, `${sessionId}.trajectory.json`))).toBe(true);
    const tallyLineAmidRepairLines = `exported ${SYNCED_CASE_SESSIONS} sessions to ${outDir}\n`;
    expect(result.stderr).toContain(tallyLineAmidRepairLines);
    expect(result.stderr).not.toContain("skipped");
  });

  test("export --as atif prints one ATIF document, writes .atif.json files, and rejects empty sessions", async () => {
    const dir = mkdtempSync(join(workDir, "atif-"));
    const dbPath = join(dir, "archive.db");
    const db = openDb(dbPath);
    const goodId = upsertSession(
      db,
      parseClaudeSession(
        "atif-good",
        readFileSync(join(import.meta.dir, "..", "fixtures", "claude", "sample.jsonl"), "utf8"),
      ),
      "/good.jsonl",
      1,
      2,
      "hash-good",
    );
    db.exec(
      `INSERT INTO session(id, tool, source_session_id) VALUES (900, 'claude_code', 'empty')`,
    );
    db.close();

    const base = ["--db", dbPath, "--no-sync"];
    const single = await runCli([...base, "export", String(goodId), "--as", "atif"]);
    expect(single.code).toBe(0);
    const doc = JSON.parse(single.stdout) as { schema_version: string; agent: { name: string } };
    expect(doc.schema_version).toBe("ATIF-v1.7");
    expect(doc.agent.name).toBe("claude-code");

    const empty = await runCli([...base, "export", "900", "--as", "atif"]);
    expect(empty).toMatchObject({
      code: 1,
      stderr: "error: session 900 has no exportable steps\n",
    });

    const outDir = join(dir, "out");
    const all = await runCli([...base, "export", "--all", "--as", "atif", "--out", outDir]);
    expect(all.code).toBe(0);
    expect(existsSync(join(outDir, `${goodId}.atif.json`))).toBe(true);
    expect(existsSync(join(outDir, "900.atif.json"))).toBe(false);
    expect(all.stderr).toContain("(1 skipped)");
  });

  test("export --as trajectory reports exit 1 for non-exportable or missing sessions, and tallies skips under --all", async () => {
    const dir = mkdtempSync(join(workDir, "traj-exit1-"));
    const dbPath = join(dir, "archive.db");
    const db = openDb(dbPath);
    const goodId = upsertSession(
      db,
      parseClaudeSession(
        "traj-good",
        readFileSync(join(import.meta.dir, "..", "fixtures", "claude", "sample.jsonl"), "utf8"),
      ),
      "/good.jsonl",
      1,
      2,
      "hash-good",
    );
    const assistantOnlyId = upsertSession(
      db,
      parseClaudeSession(
        "traj-assistant-only",
        JSON.stringify({
          type: "assistant",
          timestamp: "2026-07-01T00:00:00.000Z",
          message: { role: "assistant", content: [{ type: "text", text: "hello" }] },
        }),
      ),
      "/assistant-only.jsonl",
      1,
      2,
      "hash-assistant-only",
    );
    const userOnlyId = upsertSession(
      db,
      parseClaudeSession(
        "traj-user-only",
        JSON.stringify({
          type: "user",
          timestamp: "2026-07-01T00:00:00.000Z",
          message: { role: "user", content: [{ type: "text", text: "hello" }] },
        }),
      ),
      "/user-only.jsonl",
      1,
      2,
      "hash-user-only",
    );
    db.close();

    const base = ["--db", dbPath, "--no-sync"];
    const missingAssistant = await runCli([
      ...base,
      "export",
      String(assistantOnlyId),
      "--as",
      "trajectory",
    ]);
    expect(missingAssistant).toMatchObject({
      code: 1,
      stderr: `error: session ${assistantOnlyId} has no user records; not exportable as a trajectory\n`,
    });

    const missingUser = await runCli([...base, "export", String(userOnlyId), "--as", "trajectory"]);
    expect(missingUser).toMatchObject({
      code: 1,
      stderr: `error: session ${userOnlyId} has no assistant records; not exportable as a trajectory\n`,
    });

    const notFound = await runCli([...base, "export", "999999", "--as", "trajectory"]);
    expect(notFound).toMatchObject({ code: 1, stderr: "error: no session with id 999999\n" });

    const outDir = join(dir, "out");
    const all = await runCli([...base, "export", "--all", "--as", "trajectory", "--out", outDir]);
    expect(all.code).toBe(0);
    expect(existsSync(join(outDir, `${goodId}.trajectory.json`))).toBe(true);
    expect(existsSync(join(outDir, `${assistantOnlyId}.trajectory.json`))).toBe(false);
    expect(existsSync(join(outDir, `${userOnlyId}.trajectory.json`))).toBe(false);
    expect(all.stderr).toContain("(2 skipped)");
  });

  test("export --all --as trajectory only visits subagents with --include-subagents, and --quiet suppresses the repairs line", async () => {
    const dir = mkdtempSync(join(workDir, "traj-subagents-"));
    const dbPath = join(dir, "archive.db");
    const db = openDb(dbPath);
    db.exec(`
      INSERT INTO session(id, tool, source_session_id, started_at, is_subagent, parent_session_id)
      VALUES
        (1, 'claude_code', 'root', '2026-07-01T00:00:00Z', 0, NULL),
        (2, 'claude_code', 'kid', '2026-07-01T00:01:00Z', 1, 1);
      INSERT INTO message(id, session_id, seq, role, raw) VALUES
        (1, 1, 0, 'user', '{}'),
        (2, 1, 1, 'assistant', '{}'),
        (3, 2, 0, 'user', '{}'),
        (4, 2, 1, 'assistant', '{}');
      INSERT INTO block(message_id, session_id, ordinal, type, text) VALUES
        (1, 1, 0, 'text', 'Root prompt'),
        (2, 1, 0, 'text', 'Root reply'),
        (3, 2, 0, 'text', 'Kid prompt'),
        (4, 2, 0, 'text', 'Kid reply');
    `);
    db.close();

    const base = ["--db", dbPath, "--no-sync"];

    const withoutDir = join(dir, "without");
    const without = await runCli([
      ...base,
      "export",
      "--all",
      "--as",
      "trajectory",
      "--out",
      withoutDir,
    ]);
    expect(without.code).toBe(0);
    expect(existsSync(join(withoutDir, "1.trajectory.json"))).toBe(true);
    expect(existsSync(join(withoutDir, "2.trajectory.json"))).toBe(false);
    expect(without.stderr).toContain("session 1: timestamps_filled=2");
    expect(without.stderr).not.toContain("session 2:");

    const withDir = join(dir, "with");
    const withSubagents = await runCli([
      ...base,
      "export",
      "--all",
      "--include-subagents",
      "--as",
      "trajectory",
      "--out",
      withDir,
    ]);
    expect(withSubagents.code).toBe(0);
    expect(existsSync(join(withDir, "1.trajectory.json"))).toBe(true);
    expect(existsSync(join(withDir, "2.trajectory.json"))).toBe(true);
    expect(withSubagents.stderr).toContain("session 1: timestamps_filled=2");
    expect(withSubagents.stderr).toContain("session 2: timestamps_filled=2");

    const quietDir = join(dir, "quiet");
    const quiet = await runCli([
      "--db",
      dbPath,
      "--no-sync",
      "--quiet",
      "export",
      "--all",
      "--include-subagents",
      "--as",
      "trajectory",
      "--out",
      quietDir,
    ]);
    expect(quiet.code).toBe(0);
    expect(existsSync(join(quietDir, "1.trajectory.json"))).toBe(true);
    expect(existsSync(join(quietDir, "2.trajectory.json"))).toBe(true);
    expect(quiet.stderr).not.toContain("timestamps_filled");
    expect(quiet.stderr).toBe(`exported 2 sessions to ${quietDir}\n`);
  });

  test("export rejects unknown --as values and follows --json for the default", async () => {
    const { dbPath } = await syncedCase();
    const list = await runCli(["--db", dbPath, "--json", "--no-sync", "ls"]);
    const sessions = JSON.parse(list.stdout) as { id: number }[];
    const sessionId = sessions[0]?.id;
    if (sessionId == null) {
      throw new Error("expected at least one synced session");
    }

    const badFormat = await runCli([
      "--db",
      dbPath,
      "--no-sync",
      "export",
      String(sessionId),
      "--as",
      "bogus",
    ]);
    expect(badFormat.code).toBe(2);
    expect(badFormat.stderr).toBe(
      "error: option '--as <format>' argument 'bogus' is invalid. " +
        "expected: md | json | trajectory | atif\n",
    );

    const jsonDefault = await runCli([
      "--db",
      dbPath,
      "--json",
      "--no-sync",
      "export",
      String(sessionId),
    ]);
    expect(jsonDefault.code).toBe(0);
    expect(() => JSON.parse(jsonDefault.stdout)).not.toThrow();
    expect(jsonDefault.stdout.startsWith("#")).toBe(false);
  });

  test("sync exits 3 only for data loss, reports every issue code, and shell-quotes the --db hint", async () => {
    const fixtureCase = freshCase();
    const targetDir = join(workDir, `case-${caseCounter}-codes`);
    mkdirSync(targetDir, { recursive: true });
    const sample = readFileSync(
      join(import.meta.dir, "..", "fixtures", "claude", "sample.jsonl"),
      "utf8",
    ).trimEnd();

    const informational = join(targetDir, "informational.jsonl");
    writeFileSync(
      informational,
      `${sample}\n{"type":"mystery","uuid":"m1","timestamp":"2026-05-01T10:01:00.000Z"}\n`,
    );
    const soft = await runCli(
      ["--db", fixtureCase.dbPath, "--json", "sync", "--path", informational],
      { homeDir: targetDir },
    );
    expect(soft.code).toBe(0);
    const softReport = JSON.parse(soft.stdout);
    expect(softReport).toMatchObject({
      issues: 1,
      issues_by_code: { unknown_record_type: 1 },
    });
    expect(softReport.issues_hint).toContain(`--db '${fixtureCase.dbPath}' ls --json`);
    expect(softReport.issues_hint).toContain("informational_ingest_issue_count");
    expect(softReport.issues_hint).toContain("/api/sessions/:id/issues");

    const flagged = JSON.parse(
      (await runCli(["--db", fixtureCase.dbPath, "--json", "--no-sync", "ls"])).stdout,
    ).filter(
      (row: { ingest_issue_count: number; informational_ingest_issue_count: number }) =>
        row.ingest_issue_count + row.informational_ingest_issue_count > 0,
    );
    expect(flagged).toHaveLength(1);

    const textCase = freshCase();
    const informationalText = join(targetDir, "informational-text.jsonl");
    writeFileSync(
      informationalText,
      `${sample}\n{"type":"mystery","uuid":"m2","timestamp":"2026-05-01T10:01:00.000Z"}\n`,
    );
    const softText = await runCli(["--db", textCase.dbPath, "sync", "--path", informationalText], {
      homeDir: targetDir,
    });
    expect(softText.code).toBe(0);
    expect(softText.stderr).toContain(`--db '${textCase.dbPath}' ls --json`);

    const lossy = join(targetDir, "lossy.jsonl");
    writeFileSync(lossy, `${sample}\n{not json\n`);
    const hard = await runCli(["--db", fixtureCase.dbPath, "--json", "sync", "--path", lossy], {
      homeDir: targetDir,
    });
    expect(hard.code).toBe(3);
    expect(JSON.parse(hard.stdout)).toMatchObject({
      issues: 1,
      issues_by_code: { unparsed_line: 1 },
    });
  });

  function claudeSampleWithUnknownRecord(dir: string, uuid: string): string {
    const sample = readFileSync(
      join(import.meta.dir, "..", "fixtures", "claude", "sample.jsonl"),
      "utf8",
    ).trimEnd();
    const path = join(dir, `informational-${uuid}.jsonl`);
    writeFileSync(
      path,
      `${sample}\n{"type":"mystery","uuid":"${uuid}","timestamp":"2026-05-01T10:01:00.000Z"}\n`,
    );
    return path;
  }

  test("sync issues hint names --db for an archive chosen by DECANT_DB", async () => {
    const envCase = freshCase();
    const targetDir = mkdtempSync(join(workDir, "issues-hint-env-"));
    const informationalEnv = claudeSampleWithUnknownRecord(targetDir, "m3");
    const softEnv = await runCli(["--json", "sync", "--path", informationalEnv], {
      env: { DECANT_DB: envCase.dbPath },
      homeDir: targetDir,
    });
    expect(softEnv.code).toBe(0);
    expect(JSON.parse(softEnv.stdout).issues_hint).toContain(`--db '${envCase.dbPath}' ls --json`);
  });

  test("sync issues hint is the bare decant command when no archive override is set", async () => {
    const targetDir = mkdtempSync(join(workDir, "issues-hint-default-"));
    const informationalDefault = claudeSampleWithUnknownRecord(targetDir, "m4");
    const softDefault = await runCli(["--json", "sync", "--path", informationalDefault], {
      env: {},
      homeDir: targetDir,
    });
    expect(softDefault.code).toBe(0);
    expect(JSON.parse(softDefault.stdout).issues_hint).toContain("decant ls --json");
  });

  test("sync --path ingests only the requested source files", async () => {
    const fixtureCase = freshCase();
    const targetDir = join(workDir, `case-${caseCounter}-targeted`);
    const claudePath = join(targetDir, "claude-one.jsonl");
    const codexPath = join(targetDir, "rollout-codex-one.jsonl");
    mkdirSync(targetDir, { recursive: true });
    copyFileSync(join(import.meta.dir, "..", "fixtures", "claude", "sample.jsonl"), claudePath);
    copyFileSync(join(import.meta.dir, "..", "fixtures", "codex", "sample.jsonl"), codexPath);

    const result = await runCli(
      ["--db", fixtureCase.dbPath, "--json", "sync", "--path", claudePath, "--path", codexPath],
      { homeDir: targetDir },
    );
    expect(result).toMatchObject({ code: 0, stderr: "" });
    const cleanReport = JSON.parse(result.stdout);
    expect(cleanReport).toMatchObject({ scanned: 2, ingested: 2, issues: 0 });
    expect(cleanReport.issues_hint).toBeUndefined();

    const list = await runCli(["--db", fixtureCase.dbPath, "--json", "--no-sync", "ls"]);
    expect(list.code).toBe(0);
    expect(
      (JSON.parse(list.stdout) as { source_session_id: string }[]).map(
        (session) => session.source_session_id,
      ),
    ).toEqual(["sess-codex-1", "claude-one"]);
  });

  test("creates a missing archive directory owner-only", async () => {
    const fixtureCase = freshCase();
    const dbPath = join(dirname(fixtureCase.dbPath), "archive", "decant.db");

    const list = await runCli(["--db", dbPath, "--json", "--no-sync", "ls"]);
    expect(list).toMatchObject({ code: 1, stdout: "" });
    expect(existsSync(dirname(dbPath))).toBe(false);

    const migrate = await runCli(["--db", dbPath, "--no-sync", "db", "migrate"]);
    expect(migrate.code).toBe(0);

    expect(statSync(dirname(dbPath)).mode & 0o7777).toBe(0o700);
    expect(statSync(dbPath).mode & 0o7777).toBe(0o600);
  });

  test("read-only list and search remain available while another connection holds the writer lock", async () => {
    const { dbPath } = await syncedCase();
    const writer = openDb(dbPath);
    writer.exec("BEGIN IMMEDIATE;");
    try {
      const list = await runCli(["--db", dbPath, "--json", "--no-sync", "ls"]);
      expect(list).toMatchObject({ code: 0, stderr: "" });
      expect(JSON.parse(list.stdout)).toBeArray();

      const search = await runCli(["--db", dbPath, "--json", "--no-sync", "search", "auth"]);
      expect(search).toMatchObject({ code: 0, stderr: "" });
      expect((JSON.parse(search.stdout) as unknown[]).length).toBeGreaterThan(0);
    } finally {
      writer.exec("ROLLBACK;");
      closeDb(writer);
    }
  }, 10_000);

  test("invalid options return code 2 with an error", async () => {
    const { dbPath } = await syncedCase();
    const unknownOption = await runCli(["--definitely-not-real"]);
    expect(unknownOption.code).toBe(2);
    expect(unknownOption.stderr).toContain("unknown option");

    const missingArg = await runCli(["show"]);
    expect(missingArg.code).toBe(2);
    expect(missingArg.stderr).toContain("missing required argument");

    const result = await runCli(["--db", dbPath, "--no-sync", "stats", "--by", "nope"]);
    expect(result.code).toBe(2);
    expect(result.stderr).toBe(
      "error: option '--by <dimension>' argument 'nope' is invalid. " +
        "expected: tool | model | project | repo | outcome | day\n",
    );

    const missingPath = await runCli(["--db", dbPath, "sync", "--path", "/tmp/definitely-missing"]);
    expect(missingPath.code).toBe(2);
    expect(missingPath.stderr).toContain("--path does not exist");

    const badFormat = await runCli(["--format", "bogus", "ls"]);
    expect(badFormat.code).toBe(2);
    expect(badFormat.stderr).toContain("expected: table | json | md");

    const distill = await runCli([
      "--db",
      dbPath,
      "--no-sync",
      "distill",
      "script",
      "--as",
      "nope",
    ]);
    expect(distill.code).toBe(2);
    expect(distill.stderr).toBe(
      "error: option '--as <format>' argument 'nope' is invalid. expected: sh | just | make\n",
    );

    const recommendations = await runCli([
      "--db",
      dbPath,
      "--no-sync",
      "recommendations",
      "ls",
      "--status",
      "maybe",
    ]);
    expect(recommendations.code).toBe(2);
    expect(recommendations.stderr).toBe(
      "error: option '--status <status>' argument 'maybe' is invalid. " +
        "expected: open | implemented | all\n",
    );
  });

  test("version and live output mode", async () => {
    const version = await runCli(["--version"]);
    expect(version).toMatchObject({ code: 0, stderr: "" });
    expect(version.stdout).toContain(DECANT_VERSION);

    let streamed = "";
    const live = await runCli(["--version"], {
      liveOutput: true,
      writeStdout: (value) => {
        streamed += value;
      },
      writeStderr: () => {},
    });
    expect(live).toMatchObject({ code: 0, stdout: "", stderr: "" });
    expect(streamed).toContain(DECANT_VERSION);
  });

  test("completion emits shell scripts and rejects unknown shells", async () => {
    const bash = await runCli(["completion", "bash"]);
    expect(bash).toMatchObject({ code: 0, stderr: "" });
    expect(bash.stdout).toContain("complete -F _decant_complete decant");
    expect(bash.stdout).toContain("watch");
    expect(bash.stdout).toContain("serve");
    expect(bash.stdout).toContain("tokens");
    expect(bash.stdout).toContain("distill");
    expect(bash.stdout).toContain("recommendations");

    const unknown = await runCli(["completion", "tcsh"]);
    expect(unknown.code).toBe(2);
    expect(unknown.stderr).toBe(
      "error: command-argument value 'tcsh' is invalid for argument 'shell'. " +
        "expected: bash | zsh | fish | powershell | elvish\n",
    );
  });

  test("watch and serve modes are discoverable", async () => {
    const watch = await runCli(["watch", "--help"]);
    expect(watch).toMatchObject({ code: 0, stderr: "" });
    expect(watch.stdout).toContain("keep the session log index current");
    expect(watch.stdout).toContain("--interval-ms");
    expect(watch.stdout).toContain("--no-fs-watch");
    expect(watch.stdout).not.toContain("--trusted-peer");

    const serve = await runCli(["serve", "--help"]);
    expect(serve).toMatchObject({ code: 0, stderr: "" });
    expect(serve.stdout.replace(/\s+/g, " ")).toContain("default when run with no arguments");
    expect(serve.stdout).toContain("--host");
    expect(serve.stdout).toContain("--port");
    expect(serve.stdout).toContain("--trusted-peer");
    expect(serve.stdout).toContain("(default: 3000)");
  });

  test("serve refuses to start with a trusted peer that could never match", async () => {
    const fixtureCase = freshCase();
    const result = await runCli(
      [
        "--db",
        fixtureCase.dbPath,
        "--no-sync",
        "serve",
        "--port",
        "0",
        "--no-open",
        "--trusted-peer",
        "10.0.0.0/33",
      ],
      { env: { DECANT_NO_SYNC: "1" } },
    );
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('invalid trusted peer "10.0.0.0/33"');
  });
});

describe("db info discloses what the archive stores", () => {
  interface InfoJson {
    size_bytes: number;
    sessions: number;
    messages: number;
    blocks: number;
    tool_calls: number;
    file_refs: number;
    freelist_bytes: number;
    fts_rows?: number;
    text_bytes?: number;
  }
  type FullInfoJson = InfoJson & { fts_rows: number; text_bytes: number };

  function seedBulkySession(dbPath: string): number {
    const db = openDb(dbPath);
    try {
      const sessionId = Number(
        db
          .query(
            `INSERT INTO session (tool, source_session_id, source_path)
             VALUES ('claude_code', 'bulky', '/home/u/.claude/projects/p/bulky.jsonl')`,
          )
          .run().lastInsertRowid,
      );
      db.exec("BEGIN IMMEDIATE;");
      const insertMessage = db.prepare(
        "INSERT INTO message (session_id, seq, role, raw) VALUES (?1, ?2, 'assistant', ?3)",
      );
      const insertBlock = db.prepare(
        `INSERT INTO block (message_id, session_id, ordinal, type, text, tool_name, tool_input)
         VALUES (?1, ?2, 0, 'tool_use', ?3, 'Read', ?4)`,
      );
      for (let seq = 0; seq < 200; seq += 1) {
        const messageId = Number(
          insertMessage.run(sessionId, seq, `{"canary":"${"r".repeat(2_000)}"}`).lastInsertRowid,
        );
        insertBlock.run(messageId, sessionId, "t".repeat(2_000), `{"file_path":"${seq}"}`);
      }
      insertMessage.finalize();
      insertBlock.finalize();
      db.exec("COMMIT;");
      return sessionId;
    } finally {
      closeDb(db);
    }
  }

  test("reports blocks and file refs, and runs the full-table scans for fts_rows and text_bytes only under --full", async () => {
    const { dbPath } = await syncedCase();
    const base = ["--db", dbPath, "--json", "--no-sync"];

    const info = await runCli([...base, "db", "info"]);
    expect(info.code).toBe(0);
    const row = JSON.parse(info.stdout) as InfoJson;
    expect(row.blocks).toBeGreaterThan(0);
    expect(row.file_refs).toBeGreaterThan(0);
    expect(row.freelist_bytes).toBe(0);
    expect(row.fts_rows).toBeUndefined();
    expect(row.text_bytes).toBeUndefined();

    const full = await runCli([...base, "db", "info", "--full"]);
    expect(full.code).toBe(0);
    const fullRow = JSON.parse(full.stdout) as FullInfoJson;
    expect(fullRow.fts_rows).toBe(row.blocks);
    expect(fullRow.text_bytes).toBeGreaterThan(0);
  });

  test("renders the new fields in the human table", async () => {
    const { dbPath } = await syncedCase();
    const info = await runCli(["--db", dbPath, "--no-sync", "db", "info", "--full"]);
    expect(info.code).toBe(0);
    expect(info.stdout).toContain("blocks:");
    expect(info.stdout).toContain("file_refs:");
    expect(info.stdout).toContain("freelist_bytes:");
    expect(info.stdout).toContain("fts_rows:");
    expect(info.stdout).toContain("text_bytes:");
  });

  test("an empty archive reports zeros rather than omitting the fields", async () => {
    const dbPath = join(workDir, "db-info-empty.db");
    closeDb(openDb(dbPath));
    const info = await runCli(["--db", dbPath, "--json", "--no-sync", "db", "info", "--full"]);
    expect(info.code).toBe(0);
    expect(JSON.parse(info.stdout)).toMatchObject({
      sessions: 0,
      messages: 0,
      blocks: 0,
      tool_calls: 0,
      file_refs: 0,
      fts_rows: 0,
      text_bytes: 0,
      freelist_bytes: 0,
    });
  });

  test("reports freed pages until the archive is vacuumed", async () => {
    const dbPath = join(workDir, "db-info-freelist.db");
    const sessionId = seedBulkySession(dbPath);
    const base = ["--db", dbPath, "--json", "--no-sync"];

    const before = JSON.parse(
      (await runCli([...base, "db", "info", "--full"])).stdout,
    ) as FullInfoJson;
    expect(before.freelist_bytes).toBe(0);

    const db = openDb(dbPath);
    expect(setSessionUserState(db, sessionId, "deleted")).toBe(true);
    closeDb(db);

    const afterDelete = JSON.parse(
      (await runCli([...base, "db", "info", "--full"])).stdout,
    ) as FullInfoJson;
    expect(afterDelete.text_bytes).toBeLessThan(before.text_bytes);
    expect(afterDelete.freelist_bytes).toBeGreaterThan(0);

    expect((await runCli(["--db", dbPath, "--no-sync", "db", "vacuum"])).code).toBe(0);

    const afterVacuum = JSON.parse(
      (await runCli([...base, "db", "info", "--full"])).stdout,
    ) as FullInfoJson;
    expect(afterVacuum.freelist_bytes).toBe(0);
    expect(afterVacuum.size_bytes).toBeLessThan(afterDelete.size_bytes);
  });

  const MULTIBYTE_SAMPLE = "h\u00e9llo\u2192\ud83d\ude42";
  const MULTIBYTE_SAMPLE_CODE_POINTS = 7;
  const MULTIBYTE_SAMPLE_UTF8_BYTES = 13;

  function seedMultibyteInEveryCountedColumn(dbPath: string): { copies: number } {
    const db = openDb(dbPath);
    try {
      const sessionId = Number(
        db
          .query("INSERT INTO session (tool, source_session_id) VALUES ('claude_code', 'utf8')")
          .run().lastInsertRowid,
      );
      const messageId = Number(
        db
          .query("INSERT INTO message (session_id, seq, role, raw) VALUES (?1, 0, 'user', ?2)")
          .run(sessionId, MULTIBYTE_SAMPLE).lastInsertRowid,
      );
      db.query(
        `INSERT INTO block (message_id, session_id, ordinal, type, text, tool_input, tool_result)
         VALUES (?1, ?2, 0, 'tool_use', ?3, ?3, ?3)`,
      ).run(messageId, sessionId, MULTIBYTE_SAMPLE);
      return { copies: 4 };
    } finally {
      closeDb(db);
    }
  }

  test("text_bytes counts UTF-8 bytes, not code points, in raw, text, tool_input, and tool_result", async () => {
    const dbPath = join(workDir, "db-info-utf8.db");
    expect([...MULTIBYTE_SAMPLE].length).toBe(MULTIBYTE_SAMPLE_CODE_POINTS);
    expect(Buffer.byteLength(MULTIBYTE_SAMPLE, "utf8")).toBe(MULTIBYTE_SAMPLE_UTF8_BYTES);

    const { copies } = seedMultibyteInEveryCountedColumn(dbPath);

    const info = JSON.parse(
      (await runCli(["--db", dbPath, "--json", "--no-sync", "db", "info", "--full"])).stdout,
    ) as FullInfoJson;
    expect(copies * MULTIBYTE_SAMPLE_UTF8_BYTES).toBe(52);
    expect(info.text_bytes).toBe(52);
  });

  test("db compact preserves logical bytes and reports smaller source and tool-result storage", async () => {
    const dbPath = join(workDir, "compact.db");
    const raw = JSON.stringify({ unknown: "retained 🙂 content\n".repeat(3000) });
    const toolResult = "retained tool 🙂 output\n".repeat(3000);
    const db = openDb(dbPath);
    db.exec("INSERT INTO session(id, tool, source_session_id) VALUES (1, 'codex', 'compact')");
    const messageId = Number(
      db.query("INSERT INTO message(session_id, seq, role, raw) VALUES (1, 0, 'user', ?1)").run(raw)
        .lastInsertRowid,
    );
    db.query(
      "INSERT INTO block(message_id, session_id, ordinal, type, tool_result) VALUES (?1, 1, 0, 'tool_result', ?2)",
    ).run(messageId, toolResult);
    closeDb(db);

    const result = await runCli(["--db", dbPath, "--json", "db", "compact"]);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      compressed: 1,
      tool_results_compressed: 1,
    });
    expect(result.stderr).toContain("compressing tool results");
    expect(result.stderr).toContain("vacuuming archive");
    const info = await runCli(["--db", dbPath, "--json", "--no-sync", "db", "info", "--full"]);
    expect(info.code).toBe(0);
    const row = JSON.parse(info.stdout) as {
      sessions: number;
      text_bytes: number;
      compressed_messages: number;
      raw_stored_bytes: number;
      compressed_tool_results: number;
      tool_result_stored_bytes: number;
    };
    const rawBytes = Buffer.byteLength(raw);
    const toolResultBytes = Buffer.byteLength(toolResult);
    expect(row.sessions).toBe(1);
    expect(row.text_bytes).toBe(rawBytes + toolResultBytes);
    expect(row.compressed_messages).toBe(1);
    expect(row.raw_stored_bytes).toBeLessThan(rawBytes / 4);
    expect(row.compressed_tool_results).toBe(1);
    expect(row.tool_result_stored_bytes).toBeLessThan(toolResultBytes / 4);

    const textInfo = await runCli(["--db", dbPath, "--no-sync", "db", "info", "--full"]);
    expect(textInfo.code).toBe(0);
    const lines = textInfo.stdout.trimEnd().split("\n");
    expect(lines.length).toBeGreaterThan(10);
    const valueColumns = new Set<number>();
    for (const line of lines) {
      const match = /^([a-z_]+:)( +)(.+)$/.exec(line);
      expect(match).not.toBeNull();
      valueColumns.add((match?.[1]?.length ?? 0) + (match?.[2]?.length ?? 0));
    }
    expect(valueColumns.size).toBe(1);
  });

  test("sync automatically compacts legacy uncompressed rows once while keeping --json clean", async () => {
    const dbPath = join(workDir, "sync-auto-compact.db");
    const emptyDir = join(workDir, "sync-auto-compact-empty");
    mkdirSync(emptyDir, { recursive: true });
    const raw = JSON.stringify({ legacy: "sync auto compact 🙂\n".repeat(2000) });
    const toolResult = "sync auto compact tool result 🙂\n".repeat(2000);
    const db = openDb(dbPath);
    db.exec("INSERT INTO session(id, tool, source_session_id) VALUES (1, 'claude_code', 'legacy')");
    const messageId = Number(
      db.query("INSERT INTO message(session_id, seq, role, raw) VALUES (1, 0, 'user', ?1)").run(raw)
        .lastInsertRowid,
    );
    db.query(
      "INSERT INTO block(message_id, session_id, ordinal, type, tool_result) VALUES (?1, 1, 0, 'tool_result', ?2)",
    ).run(messageId, toolResult);
    db.exec("DELETE FROM sync_state WHERE key = 'storage_compact_version'");
    closeDb(db);

    const syncArgs = [
      "--db",
      dbPath,
      "--json",
      "sync",
      "--claude-dir",
      emptyDir,
      "--codex-dir",
      emptyDir,
      "--gemini-dir",
      emptyDir,
      "--opencode-dir",
      emptyDir,
      "--cursor-dir",
      emptyDir,
      "--copilot-dir",
      emptyDir,
      "--vscode-copilot-dir",
      emptyDir,
      "--atif-dir",
      emptyDir,
      "--hermes-dir",
      emptyDir,
      "--pi-dir",
      emptyDir,
    ];
    const first = await runCli(syncArgs);
    expect(first.code).toBe(0);
    expect(JSON.parse(first.stdout)).toMatchObject({ scanned: 0, failed: 0 });
    expect(first.stderr).toContain("compacted legacy archive");

    const info = await runCli(["--db", dbPath, "--json", "--no-sync", "db", "info", "--full"]);
    expect(info.code).toBe(0);
    expect(JSON.parse(info.stdout)).toMatchObject({
      compressed_messages: 1,
      compressed_tool_results: 1,
    });

    const second = await runCli(syncArgs);
    expect(second.code).toBe(0);
    expect(second.stderr).not.toContain("compacted legacy archive");
  });
});

describe("session rm", () => {
  function seedTree(dbPath: string): { rootId: number; childId: number } {
    const db = openDb(dbPath);
    try {
      const insertSession = (sourceSessionId: string, parentId: number | null): number =>
        Number(
          db
            .query(
              `INSERT INTO session (tool, source_session_id, source_path, parent_session_id)
               VALUES ('claude_code', ?1, ?2, ?3)`,
            )
            .run(sourceSessionId, `/home/u/.claude/projects/p/${sourceSessionId}.jsonl`, parentId)
            .lastInsertRowid,
        );
      const addBlock = (sessionId: number, canary: string): void => {
        const messageId = Number(
          db
            .query("INSERT INTO message (session_id, seq, role, raw) VALUES (?1, 0, 'user', '{}')")
            .run(sessionId).lastInsertRowid,
        );
        db.query(
          `INSERT INTO block (message_id, session_id, ordinal, type, text)
           VALUES (?1, ?2, 0, 'text', ?3)`,
        ).run(messageId, sessionId, canary);
      };
      const rootId = insertSession("rm-root", null);
      addBlock(rootId, "ROOTCANARYTEXT");
      const childId = insertSession("rm-child", rootId);
      addBlock(childId, "CHILDCANARYTEXT");
      return { rootId, childId };
    } finally {
      closeDb(db);
    }
  }

  function ftsMatches(dbPath: string, needle: string): number {
    const db = openDb(dbPath);
    try {
      return (
        db.query("SELECT count(*) AS n FROM block_fts WHERE block_fts MATCH ?1").get(needle) as {
          n: number;
        }
      ).n;
    } finally {
      closeDb(db);
    }
  }

  test("deletes a session, its descendants, and their full-text entries", async () => {
    const dbPath = join(workDir, "session-rm.db");
    const { rootId } = seedTree(dbPath);
    expect(ftsMatches(dbPath, "ROOTCANARYTEXT")).toBe(1);
    expect(ftsMatches(dbPath, "CHILDCANARYTEXT")).toBe(1);

    const removed = await runCli([
      "--db",
      dbPath,
      "--no-sync",
      "session",
      "rm",
      String(rootId),
      "--yes",
    ]);
    expect(removed.code).toBe(0);
    expect(removed.stdout).toContain(`deleted session ${rootId} (1 descendant)`);
    expect(removed.stdout).toContain("decant db vacuum");

    expect(ftsMatches(dbPath, "ROOTCANARYTEXT")).toBe(0);
    expect(ftsMatches(dbPath, "CHILDCANARYTEXT")).toBe(0);
    const db = openDb(dbPath);
    expect(db.query("SELECT count(*) AS n FROM session").get()).toMatchObject({ n: 0 });
    closeDb(db);
  });

  test("refuses an unknown id with a non-zero exit", async () => {
    const dbPath = join(workDir, "session-rm-missing.db");
    seedTree(dbPath);
    const removed = await runCli(["--db", dbPath, "--no-sync", "session", "rm", "4242"]);
    expect(removed.code).toBe(1);
    expect(removed.stderr).toContain("no session with id 4242");
    expect(removed.stdout).toBe("");
    const db = openDb(dbPath);
    expect(db.query("SELECT count(*) AS n FROM session").get()).toMatchObject({ n: 2 });
    closeDb(db);
  });

  test("--json reports what it deleted", async () => {
    const dbPath = join(workDir, "session-rm-json.db");
    const { rootId } = seedTree(dbPath);
    const removed = await runCli([
      "--db",
      dbPath,
      "--json",
      "--no-sync",
      "session",
      "rm",
      String(rootId),
      "--yes",
    ]);
    expect(removed.code).toBe(0);
    expect(JSON.parse(removed.stdout)).toMatchObject({
      deleted: true,
      session_id: rootId,
      descendants: 1,
    });
  });

  test("--json reports a miss without deleting anything", async () => {
    const dbPath = join(workDir, "session-rm-json-missing.db");
    seedTree(dbPath);
    const removed = await runCli(["--db", dbPath, "--json", "--no-sync", "session", "rm", "4242"]);
    expect(removed.code).toBe(1);
    expect(JSON.parse(removed.stdout)).toMatchObject({ deleted: false, session_id: 4242 });
  });

  function seedLoneSession(dbPath: string): number {
    const db = openDb(dbPath);
    try {
      return Number(
        db
          .query("INSERT INTO session (tool, source_session_id) VALUES ('claude_code', 'lone')")
          .run().lastInsertRowid,
      );
    } finally {
      closeDb(db);
    }
  }

  function sessionCount(dbPath: string): number {
    const db = openDb(dbPath);
    try {
      return (db.query("SELECT count(*) AS n FROM session").get() as { n: number }).n;
    } finally {
      closeDb(db);
    }
  }

  test("refuses a tree delete without --yes and mutates nothing", async () => {
    const dbPath = join(workDir, "session-rm-guard.db");
    const { rootId } = seedTree(dbPath);

    const refused = await runCli(["--db", dbPath, "--no-sync", "session", "rm", String(rootId)]);
    expect(refused.code).toBe(2);
    expect(refused.stderr).toContain("1 descendant");
    expect(refused.stderr).toContain("--yes");
    expect(refused.stdout).toBe("");

    const json = await runCli([
      "--db",
      dbPath,
      "--json",
      "--quiet",
      "--no-sync",
      "session",
      "rm",
      String(rootId),
    ]);
    expect(json).toMatchObject({ code: 2, stderr: "" });
    expect(JSON.parse(json.stdout)).toMatchObject({
      deleted: false,
      session_id: rootId,
      descendants: 1,
      error: "refusing to delete a session tree without --yes",
    });

    expect(sessionCount(dbPath)).toBe(2);
    expect(ftsMatches(dbPath, "ROOTCANARYTEXT")).toBe(1);
    expect(ftsMatches(dbPath, "CHILDCANARYTEXT")).toBe(1);
  });

  test("a session with no descendants does not need --yes", async () => {
    const dbPath = join(workDir, "session-rm-lone.db");
    const id = seedLoneSession(dbPath);

    const removed = await runCli(["--db", dbPath, "--no-sync", "session", "rm", String(id)]);
    expect(removed.code).toBe(0);
    expect(removed.stdout).toContain(`deleted session ${id} (0 descendants)`);
    expect(sessionCount(dbPath)).toBe(0);
  });

  test("--dry-run reports the blast radius and mutates nothing", async () => {
    const dbPath = join(workDir, "session-rm-dry.db");
    const { rootId } = seedTree(dbPath);

    const dry = await runCli([
      "--db",
      dbPath,
      "--no-sync",
      "session",
      "rm",
      String(rootId),
      "--dry-run",
    ]);
    expect(dry.code).toBe(0);
    expect(dry.stdout).toContain(`would delete session ${rootId} (1 descendant)`);
    expect(sessionCount(dbPath)).toBe(2);
    expect(ftsMatches(dbPath, "CHILDCANARYTEXT")).toBe(1);
  });

  test("--dry-run wins over --yes", async () => {
    const dbPath = join(workDir, "session-rm-dry-yes.db");
    const { rootId } = seedTree(dbPath);

    const dry = await runCli([
      "--db",
      dbPath,
      "--no-sync",
      "session",
      "rm",
      String(rootId),
      "--yes",
      "--dry-run",
    ]);
    expect(dry.code).toBe(0);
    expect(sessionCount(dbPath)).toBe(2);
  });

  test("--json marks a dry run and still deletes nothing", async () => {
    const dbPath = join(workDir, "session-rm-dry-json.db");
    const { rootId } = seedTree(dbPath);

    const dry = await runCli([
      "--db",
      dbPath,
      "--json",
      "--no-sync",
      "session",
      "rm",
      String(rootId),
      "--dry-run",
    ]);
    expect(dry.code).toBe(0);
    expect(JSON.parse(dry.stdout)).toMatchObject({
      deleted: false,
      dry_run: true,
      session_id: rootId,
      descendants: 1,
    });
    expect(sessionCount(dbPath)).toBe(2);
  });

  test("--json reports a refused guard", async () => {
    const dbPath = join(workDir, "session-rm-guard-json.db");
    const { rootId } = seedTree(dbPath);

    const refused = await runCli([
      "--db",
      dbPath,
      "--json",
      "--no-sync",
      "session",
      "rm",
      String(rootId),
    ]);
    expect(refused.code).toBe(2);
    expect(JSON.parse(refused.stdout)).toMatchObject({
      deleted: false,
      session_id: rootId,
      descendants: 1,
    });
    expect(sessionCount(dbPath)).toBe(2);
  });

  test("--dry-run still reports an unknown id as a miss", async () => {
    const dbPath = join(workDir, "session-rm-dry-missing.db");
    seedTree(dbPath);
    const dry = await runCli(["--db", dbPath, "--no-sync", "session", "rm", "4242", "--dry-run"]);
    expect(dry.code).toBe(1);
    expect(dry.stderr).toContain("no session with id 4242");
  });

  test("is offered by shell completion", async () => {
    const fish = await runCli(["completion", "fish"]);
    expect(fish.code).toBe(0);
    expect(fish.stdout).toContain("complete -c decant -f -a 'rm'");
    const zsh = await runCli(["completion", "zsh"]);
    expect(zsh.code).toBe(0);
    expect(zsh.stdout).toMatch(/\brm\b/);
  });
});
