import { copyFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { IngestConfig } from "../../src/ingest.ts";
import { buildCursorChat } from "../cursor-fixture.ts";
import { buildHermesFixtureDb } from "../hermes-fixture.ts";
import { buildOpenCodeFixtureDb } from "../opencode-fixture.ts";

const repoRoot = join(import.meta.dir, "..", "..");

export function stageFixtures(caseDir: string, fixtures: string[]): IngestConfig {
  const claudeDir = join(caseDir, "sources", "claude");
  const codexDir = join(caseDir, "sources", "codex");
  const geminiDir = join(caseDir, "sources", "gemini");
  const opencodeDir = join(caseDir, "sources", "opencode");
  const cursorDir = join(caseDir, "sources", "cursor");
  const copilotDir = join(caseDir, "sources", "copilot", "session-state");
  const vscodeCopilotDir = join(caseDir, "sources", "vscode", "User");
  const atifDir = join(caseDir, "sources", "atif");
  const hermesDir = join(caseDir, "sources", "hermes");
  const piProjectDir = join(
    caseDir,
    "sources",
    "pi",
    "agent",
    "sessions",
    "--decant-fixture-pi-example--",
  );
  mkdirSync(claudeDir, { recursive: true });
  mkdirSync(join(codexDir, "sessions"), { recursive: true });
  mkdirSync(join(geminiDir, "synthetic-project", "chats"), { recursive: true });
  mkdirSync(opencodeDir, { recursive: true });
  const opencodeFixtures: string[] = [];
  const hermesFixtures: string[] = [];
  for (const fixture of fixtures) {
    const source = join(repoRoot, fixture);
    const name = basename(source);
    if (fixture.startsWith("fixtures/claude/")) copyFileSync(source, join(claudeDir, name));
    else if (fixture.startsWith("fixtures/codex/")) {
      copyFileSync(source, join(codexDir, "sessions", `rollout-${name}`));
    } else if (fixture.startsWith("fixtures/gemini/")) {
      copyFileSync(source, join(geminiDir, "synthetic-project", "chats", `session-${name}`));
    } else if (fixture.startsWith("fixtures/opencode/")) {
      opencodeFixtures.push(name);
    } else if (fixture.startsWith("fixtures/hermes/")) {
      hermesFixtures.push(name);
    } else if (fixture.startsWith("fixtures/pi/")) {
      mkdirSync(piProjectDir, { recursive: true });
      copyFileSync(source, join(piProjectDir, `2026-11-01T10-00-00-000Z_${name}`));
    } else if (fixture.startsWith("fixtures/cursor/")) {
      const chat = basename(dirname(source));
      buildCursorChat(join(cursorDir, "synthetic-workspace", chat), chat);
    } else if (fixture.startsWith("fixtures/copilot/")) {
      const session = basename(dirname(source));
      mkdirSync(join(copilotDir, session), { recursive: true });
      copyFileSync(source, join(copilotDir, session, "events.jsonl"));
    } else if (fixture.startsWith(`${VSCODE_FIXTURES}/`)) {
      stageVscodeSession(fixture, vscodeCopilotDir);
    } else if (fixture.startsWith(`${ATIF_FIXTURES}/`)) {
      stageAtifFlatOutsideHarborJobLayout(source, atifDir);
    } else {
      throw new Error(`Unsupported golden fixture path: ${fixture}`);
    }
  }
  writeFileSync(
    join(geminiDir, "synthetic-project", ".project_root"),
    "/synthetic/gemini-project\n",
  );
  buildOpenCodeFixtureDb(join(opencodeDir, "opencode.db"), opencodeFixtures);
  const opencodeConfigPath = join(opencodeDir, "opencode.json");
  writeFileSync(
    opencodeConfigPath,
    `${JSON.stringify({ mcp: { servers: { dosu: { type: "remote", url: "https://example.invalid/mcp" } } } })}\n`,
  );
  mkdirSync(hermesDir, { recursive: true });
  buildHermesFixtureDb(join(hermesDir, "state.db"), hermesFixtures);
  return {
    claudeDir,
    codexDir,
    geminiDir,
    opencodeDir,
    opencodeConfigPath,
    cursorDir,
    copilotDir,
    vscodeCopilotDir,
    atifDir,
    hermesDir,
    piDir: dirname(piProjectDir),
  };
}

const VSCODE_FIXTURES = "fixtures/vscode-copilot/User";
const ATIF_FIXTURES = "fixtures/atif";

function stageAtifFlatOutsideHarborJobLayout(source: string, atifDir: string): void {
  mkdirSync(atifDir, { recursive: true });
  copyFileSync(source, join(atifDir, basename(source)));
}

function stageVscodeSession(fixture: string, userDir: string): void {
  const relative = fixture.slice(VSCODE_FIXTURES.length + 1);
  const target = join(userDir, relative);
  mkdirSync(dirname(target), { recursive: true });
  copyFileSync(join(repoRoot, fixture), target);
  const workspace = join(repoRoot, dirname(dirname(fixture)), "workspace.json");
  if (basename(dirname(fixture)) === "chatSessions" && existsSync(workspace)) {
    copyFileSync(workspace, join(dirname(dirname(target)), "workspace.json"));
  }
}
