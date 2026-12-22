import { expect, test } from "bun:test";
import { join } from "node:path";

const RESTART_CODE = 75;
const PENDING_WORK_MS = 250;
const LINE = `${"x".repeat(255)}\n`;
const LINES_PAST_A_PIPE_BUFFER = 1_024;
const ROOT = join(import.meta.dir, "..");

const BLOCKED_WORKER = `
  const blocked = new Worker(URL.createObjectURL(new Blob([
    "postMessage('ready'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);",
  ])));
  await new Promise((resolve) => { blocked.onmessage = resolve; });
`;

const CASES: [string, string][] = [
  ["with a blocked worker", BLOCKED_WORKER],
  ["with nothing blocked", ""],
];

function exitProgram(setup: string, work: string): string {
  return `
    import { exitOnceIdleOrAfterGrace } from "./src/cli/exit.ts";
    ${setup}
    ${work}
    exitOnceIdleOrAfterGrace(${RESTART_CODE});
  `;
}

async function run(command: string[]) {
  const proc = Bun.spawn(command, {
    cwd: ROOT,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "inherit",
    timeout: 20_000,
    killSignal: "SIGKILL",
  });
  const stdout = await new Response(proc.stdout).text();
  await proc.exited;
  return { code: proc.exitCode, signal: proc.signalCode, stdout: stdout.trim() };
}

test.each(CASES)(
  "exits %s, with its code, after pending work",
  async (_, setup) => {
    const work = `setTimeout(() => process.stdout.write("pending work ran"), ${PENDING_WORK_MS});`;
    expect(await run([process.execPath, "--eval", exitProgram(setup, work)])).toEqual({
      code: RESTART_CODE,
      signal: null,
      stdout: "pending work ran",
    });
  },
  30_000,
);

test.each(CASES)(
  "exits %s, after a slow reader takes its output",
  async (_, setup) => {
    const work = `for (let i = 0; i < ${LINES_PAST_A_PIPE_BUFFER}; i += 1) {
    process.stdout.write(${JSON.stringify(LINE)});
  }`;
    const throughSlowReader = '"$0" --eval "$1" | (sleep 0.3; wc -c)';
    const program = exitProgram(setup, work);
    expect(await run(["sh", "-c", throughSlowReader, process.execPath, program])).toEqual({
      code: 0,
      signal: null,
      stdout: String(LINE.length * LINES_PAST_A_PIPE_BUFFER),
    });
  },
  30_000,
);
