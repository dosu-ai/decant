import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeFifo } from "./stalled-directory.ts";

const SERVICE_STOP_GRACE_MS = 10_000;
const HOST_LIFETIME_PAST_THE_STOP_GRACE_MS = SERVICE_STOP_GRACE_MS + 1_000;
const SIGTERM_DELAY_AFTER_STARTUP_MS = 25;
const EXIT_AFTER_SIGTERM_MS = SERVICE_STOP_GRACE_MS + 5_000;

test("a completed supervised serve leaves no stop-grace force-exit timer behind to exit its library host", async () => {
  const root = mkdtempSync(join(tmpdir(), "decant-serve-process-"));
  const program = `
    import { runCli } from "./src/cli.ts";
    import { configureLogging } from "./src/logging.ts";
    import { join } from "node:path";
    const root = process.env.DECANT_TEST_HOME;
    let stopSent = false;
    configureLogging({ write(line) {
      if (!stopSent && JSON.parse(line)["event.name"] === "decant.server.started") {
        stopSent = true;
        setTimeout(() => process.kill(process.pid, "SIGTERM"), ${SIGTERM_DELAY_AFTER_STARTUP_MS});
      }
    }});
    const result = await runCli(
      ["--db", join(root, "archive.db"), "--no-sync", "serve", "--no-open", "--port", "0"],
      {
        homeDir: root,
        env: { DECANT_SERVICE: "1", DECANT_NO_SYNC: "1", DECANT_UPDATE_CHECK: "0" },
      },
    );
    if (result.code !== 0) throw new Error(result.stderr);
    console.log("serve-returned");
    await Bun.sleep(${HOST_LIFETIME_PAST_THE_STOP_GRACE_MS});
    console.log("host-survived");
  `;
  const proc = Bun.spawn([process.execPath, "--eval", program], {
    cwd: join(import.meta.dir, ".."),
    env: { ...process.env, DECANT_TEST_HOME: root, DECANT_CONFIG_DIR: join(root, "config") },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: 20_000,
    killSignal: "SIGKILL",
  });
  try {
    const [code, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    expect(stderr).toBe("");
    expect(code).toBe(0);
    expect(stdout).toContain("serve-returned");
    expect(stdout).toContain("host-survived");
  } finally {
    proc.kill("SIGKILL");
    await proc.exited;
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);

function environmentRootedAt(home: string): Record<string, string> {
  const inherited = Object.entries(process.env).filter(
    ([name, value]) => value != null && !name.startsWith("DECANT_") && !name.startsWith("XDG_"),
  ) as [string, string][];
  return { ...Object.fromEntries(inherited), HOME: home, DECANT_UPDATE_CHECK: "0" };
}

function sessionInUnansweringProject(home: string): void {
  const project = join(home, "project");
  const logs = join(home, ".claude", "projects", "project");
  mkdirSync(project, { recursive: true });
  mkdirSync(logs, { recursive: true });
  makeFifo(join(project, ".git"));
  writeFileSync(
    join(logs, "session.jsonl"),
    `${JSON.stringify({
      type: "user",
      uuid: "message-1",
      sessionId: "session-1",
      cwd: project,
      timestamp: "2026-01-02T03:04:05.000Z",
      message: { role: "user", content: "hello" },
    })}\n`,
  );
}

async function stopServeOnceLogged(
  home: string,
  environment: Record<string, string>,
  logged: string,
): Promise<{ code: number | null; signal: NodeJS.Signals | number | null; stderr: string }> {
  const proc = Bun.spawn(
    [
      process.execPath,
      join(import.meta.dir, "..", "src", "cli.ts"),
      "--db",
      join(home, "archive.db"),
      "serve",
      "--no-open",
      "--port",
      "0",
    ],
    {
      env: { ...environmentRootedAt(home), ...environment },
      stdin: "ignore",
      stdout: "ignore",
      stderr: "pipe",
      timeout: 40_000,
      killSignal: "SIGKILL",
    },
  );
  let stderr = "";
  let stopping: ReturnType<typeof setTimeout> | null = null;
  const decoder = new TextDecoder();
  try {
    for await (const chunk of proc.stderr) {
      stderr += decoder.decode(chunk, { stream: true });
      if (stopping == null && stderr.includes(logged)) {
        proc.kill("SIGTERM");
        stopping = setTimeout(() => proc.kill("SIGKILL"), EXIT_AFTER_SIGTERM_MS);
      }
    }
    await proc.exited;
    return { code: proc.exitCode, signal: proc.signalCode, stderr };
  } finally {
    if (stopping != null) {
      clearTimeout(stopping);
    }
    proc.kill("SIGKILL");
    await proc.exited;
  }
}

test.each([
  ["in a terminal", {}],
  ["as the background service", { DECANT_SERVICE: "1" }],
])(
  "serve %s exits on SIGTERM while a project directory still has not answered",
  async (_, environment) => {
    const home = mkdtempSync(join(tmpdir(), "decant-serve-unanswered-"));
    try {
      sessionInUnansweringProject(home);
      const stopped = await stopServeOnceLogged(home, environment, "decant.sync.completed");
      expect(stopped.stderr).toContain("decant.server.stopped");
      expect(stopped).toMatchObject({ code: 0, signal: null });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  },
  60_000,
);
