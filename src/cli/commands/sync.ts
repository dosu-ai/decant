import { existsSync } from "node:fs";
import { decideOpen, displayUrl, openBrowser } from "../../browser.ts";
import { shellQuote } from "../../distill.ts";
import { sync as ingestSync } from "../../ingest.ts";
import { getDecantLogger, logWatchEvent } from "../../logging.ts";
import { compactPendingStorage, storageCompactionPending } from "../../message-storage.ts";
import { DEFAULT_SERVE_HOST, DEFAULT_SERVE_PORT } from "../../serve-defaults.ts";
import {
  binaryFingerprint,
  isServiceProcess,
  SERVICE_RESTART_EXIT_CODE,
  serviceBinary,
  serviceStatus,
  watchBinary,
} from "../../service.ts";
import {
  DEFAULT_DEBOUNCE_MS,
  DEFAULT_SYNC_INTERVAL_MS,
  startWatch,
  type WatchEvent,
} from "../../watch.ts";
import type { CliContext } from "../context.ts";
import { collectOption, parseInteger, parsePort } from "../parse.ts";
import { renderUpdateNotice } from "../update-notice.ts";

export function registerSyncCommands(ctx: CliContext): void {
  const { program, io } = ctx;
  const watchLogger = getDecantLogger("watch");
  const serverLogger = getDecantLogger("server");

  const runSync = (commandOptions: {
    claudeDir?: string;
    codexDir?: string;
    geminiDir?: string;
    opencodeDir?: string;
    cursorDir?: string;
    copilotDir?: string;
    vscodeCopilotDir?: string;
    atifDir?: string;
    hermesDir?: string;
    piDir?: string;
    path?: string[];
  }): number => {
    const missingPath = commandOptions.path?.find((path) => !existsSync(path));
    if (missingPath != null) {
      io.writeErr(`error: --path does not exist: ${missingPath}\n`);
      return 2;
    }

    return ctx.withArchive(
      (archive) => {
        const report = ingestSync(archive.db, {
          ...archive.config,
          sourcePaths: commandOptions.path,
        });
        if ((commandOptions.path?.length ?? 0) === 0 && storageCompactionPending(archive.db)) {
          let lastProgress = Date.now();
          const compacted = compactPendingStorage(archive.db, undefined, ({ phase, result }) => {
            if (ctx.globals().quiet || Date.now() - lastProgress < 1_000) return;
            const label =
              phase === "messages"
                ? "messages"
                : phase === "tool_results"
                  ? "tool results"
                  : "session source records";
            io.writeErr(
              `compacting legacy archive: compressed ${result.compressed} ${label}, saved ${result.saved_bytes} bytes\n`,
            );
            lastProgress = Date.now();
          });
          if (
            !ctx.globals().quiet &&
            (compacted.messages.compressed > 0 ||
              compacted.toolResults.compressed > 0 ||
              compacted.chunks.compressed > 0)
          ) {
            const chunkSummary =
              compacted.chunks.compressed > 0
                ? `, and ${compacted.chunks.compressed} chunked session records (saved ${compacted.chunks.saved_bytes} bytes)`
                : "";
            io.writeErr(
              `compacted legacy archive: ${compacted.messages.compressed} messages (saved ${compacted.messages.saved_bytes} bytes), ` +
                `${compacted.toolResults.compressed} tool results (saved ${compacted.toolResults.saved_bytes} bytes)${chunkSummary}. ` +
                "Run `decant --no-sync db vacuum` to reclaim freed pages on disk.\n",
            );
          }
        }
        const dbFlag = ctx.globals().db ?? (ctx.env ?? process.env).DECANT_DB;
        const issuesHint =
          report.issues > 0
            ? `inspect affected sessions with: decant ${dbFlag ? `--db ${shellQuote(archive.config.dbPath)} ` : ""}ls --json | ` +
              "jq '[.[] | select(.ingest_issue_count + .informational_ingest_issue_count > 0)]' " +
              "(issue detail: GET /api/sessions/:id/issues under `decant serve`)"
            : undefined;
        const jsonReport = {
          scanned: report.scanned,
          ingested: report.ingested,
          skipped: report.skipped,
          issues: report.issues,
          issues_by_code: report.issuesByCode,
          failed: report.failed,
          ...(issuesHint != null ? { issues_hint: issuesHint } : {}),
        };
        if (ctx.isJson()) {
          ctx.writeJson(jsonReport);
        } else if (!ctx.globals().quiet) {
          io.writeErr(
            `synced: ${report.scanned} scanned, ${report.ingested} ingested, ` +
              `${report.skipped} skipped, ${report.issues} issues, ${report.failed} failed\n`,
          );
          if (issuesHint != null) {
            io.writeErr(`  ${issuesHint}\n`);
          }
        }
        return (report.issuesByCode.unparsed_line ?? 0) > 0 ? 3 : 0;
      },
      {
        create: true,
        overrides: {
          claudeDir: commandOptions.claudeDir,
          codexDir: commandOptions.codexDir,
          geminiDir: commandOptions.geminiDir,
          opencodeDir: commandOptions.opencodeDir,
          cursorDir: commandOptions.cursorDir,
          copilotDir: commandOptions.copilotDir,
          vscodeCopilotDir: commandOptions.vscodeCopilotDir,
          atifDir: commandOptions.atifDir,
          hermesDir: commandOptions.hermesDir,
          piDir: commandOptions.piDir,
        },
      },
    );
  };

  program
    .command("sync")
    .description("scan session directories and upsert new or changed sessions")
    .option("--claude-dir <dir>", "override the Claude projects directory")
    .option("--codex-dir <dir>", "override the Codex home directory")
    .option("--gemini-dir <dir>", "override the Gemini CLI tmp directory")
    .option("--opencode-dir <dir>", "override the OpenCode data directory")
    .option("--cursor-dir <dir>", "override the Cursor CLI chats directory")
    .option("--copilot-dir <dir>", "override the GitHub Copilot CLI session-state directory")
    .option(
      "--vscode-copilot-dir <dir>",
      "override the VS Code User directory read for Copilot Chat",
    )
    .option("--atif-dir <dir>", "override the directory read for ATIF trajectory files")
    .option("--hermes-dir <dir>", "override the Hermes Agent home directory")
    .option("--pi-dir <dir>", "override the Pi sessions directory")
    .option(
      "--path <path>",
      "ingest only this source file or directory (repeatable)",
      collectOption,
      [] as string[],
    )
    .action(
      (commandOptions: {
        claudeDir?: string;
        codexDir?: string;
        geminiDir?: string;
        opencodeDir?: string;
        cursorDir?: string;
        copilotDir?: string;
        vscodeCopilotDir?: string;
        atifDir?: string;
        hermesDir?: string;
        piDir?: string;
        path?: string[];
      }) => ctx.run(() => runSync(commandOptions)),
    );

  const emitWatchEvent = (event: WatchEvent): void => {
    if (!ctx.globals().quiet) {
      logWatchEvent(watchLogger, event);
    }
    if (ctx.isJson()) {
      io.writeOut(`${JSON.stringify(event)}\n`);
    }
  };

  program
    .command("watch")
    .description("watch session directories and keep the session log index current")
    .option("--claude-dir <dir>", "override the Claude projects directory")
    .option("--codex-dir <dir>", "override the Codex home directory")
    .option("--gemini-dir <dir>", "override the Gemini CLI tmp directory")
    .option("--opencode-dir <dir>", "override the OpenCode data directory")
    .option("--cursor-dir <dir>", "override the Cursor CLI chats directory")
    .option("--copilot-dir <dir>", "override the GitHub Copilot CLI session-state directory")
    .option(
      "--vscode-copilot-dir <dir>",
      "override the VS Code User directory read for Copilot Chat",
    )
    .option("--atif-dir <dir>", "override the directory read for ATIF trajectory files")
    .option("--hermes-dir <dir>", "override the Hermes Agent home directory")
    .option("--pi-dir <dir>", "override the Pi sessions directory")
    .option("--interval-ms <ms>", "fallback sweep interval", parseInteger, DEFAULT_SYNC_INTERVAL_MS)
    .option(
      "--debounce-ms <ms>",
      "quiet period before file events sync (a busy log still syncs every 5s)",
      parseInteger,
      DEFAULT_DEBOUNCE_MS,
    )
    .option(
      "--no-fs-watch",
      "disable native filesystem watching and rely on sweeps (OpenCode databases are still polled)",
    )
    .action(
      (commandOptions: {
        claudeDir?: string;
        codexDir?: string;
        geminiDir?: string;
        opencodeDir?: string;
        cursorDir?: string;
        copilotDir?: string;
        vscodeCopilotDir?: string;
        atifDir?: string;
        hermesDir?: string;
        piDir?: string;
        intervalMs?: number;
        debounceMs?: number;
        fsWatch?: boolean;
      }) =>
        ctx.run(async () => {
          const config = ctx.resolve({
            claudeDir: commandOptions.claudeDir,
            codexDir: commandOptions.codexDir,
            geminiDir: commandOptions.geminiDir,
            opencodeDir: commandOptions.opencodeDir,
            cursorDir: commandOptions.cursorDir,
            copilotDir: commandOptions.copilotDir,
            vscodeCopilotDir: commandOptions.vscodeCopilotDir,
            atifDir: commandOptions.atifDir,
            hermesDir: commandOptions.hermesDir,
            piDir: commandOptions.piDir,
          });
          const signal = waitForProcessSignal();
          try {
            const handle = startWatch({
              config,
              intervalMs: commandOptions.intervalMs,
              debounceMs: commandOptions.debounceMs,
              enableWatch: commandOptions.fsWatch !== false,
              onEvent: emitWatchEvent,
            });
            try {
              await signal.promise;
            } finally {
              await handle.stop();
            }
          } finally {
            signal.cancel();
          }
        }),
    );

  program
    .command("serve")
    .description(
      "serve the web UI and keep the index current (the default when run with no arguments)",
    )
    .option("--host <host>", "host to bind", DEFAULT_SERVE_HOST)
    .option("--port <n>", "port to bind", parsePort, DEFAULT_SERVE_PORT)
    .option("--claude-dir <dir>", "override the Claude projects directory")
    .option("--codex-dir <dir>", "override the Codex home directory")
    .option("--gemini-dir <dir>", "override the Gemini CLI tmp directory")
    .option("--opencode-dir <dir>", "override the OpenCode data directory")
    .option("--cursor-dir <dir>", "override the Cursor CLI chats directory")
    .option("--copilot-dir <dir>", "override the GitHub Copilot CLI session-state directory")
    .option(
      "--vscode-copilot-dir <dir>",
      "override the VS Code User directory read for Copilot Chat",
    )
    .option("--atif-dir <dir>", "override the directory read for ATIF trajectory files")
    .option("--hermes-dir <dir>", "override the Hermes Agent home directory")
    .option("--pi-dir <dir>", "override the Pi sessions directory")
    .option("--interval-ms <ms>", "fallback sweep interval", parseInteger, DEFAULT_SYNC_INTERVAL_MS)
    .option(
      "--debounce-ms <ms>",
      "quiet period before file events sync (a busy log still syncs every 5s)",
      parseInteger,
      DEFAULT_DEBOUNCE_MS,
    )
    .option(
      "--no-fs-watch",
      "disable native filesystem watching and rely on sweeps (OpenCode databases are still polled)",
    )
    .option(
      "--trusted-peer <peer>",
      "allow API requests from this peer IP/CIDR when bound broadly (repeatable or comma-separated)",
      collectOption,
      [] as string[],
    )
    .option("--no-open", "do not open the browser after the server starts")
    .action(
      (commandOptions: {
        host?: string;
        port?: number;
        claudeDir?: string;
        codexDir?: string;
        geminiDir?: string;
        opencodeDir?: string;
        cursorDir?: string;
        copilotDir?: string;
        vscodeCopilotDir?: string;
        atifDir?: string;
        hermesDir?: string;
        piDir?: string;
        intervalMs?: number;
        debounceMs?: number;
        fsWatch?: boolean;
        trustedPeer?: string[];
        open?: boolean;
      }) =>
        ctx.run(async () => {
          const config = ctx.resolve({
            claudeDir: commandOptions.claudeDir,
            codexDir: commandOptions.codexDir,
            geminiDir: commandOptions.geminiDir,
            opencodeDir: commandOptions.opencodeDir,
            cursorDir: commandOptions.cursorDir,
            copilotDir: commandOptions.copilotDir,
            vscodeCopilotDir: commandOptions.vscodeCopilotDir,
            atifDir: commandOptions.atifDir,
            hermesDir: commandOptions.hermesDir,
            piDir: commandOptions.piDir,
          });
          const syncEnabled = ctx.shouldSync();
          const { parsePeerList, serve: serveApp } = await import("../../server.ts");
          const environment = ctx.env ?? process.env;
          const supervised = isServiceProcess(environment);
          const host = commandOptions.host ?? DEFAULT_SERVE_HOST;
          const wanted = commandOptions.port ?? DEFAULT_SERVE_PORT;
          const binaryPath = supervised ? serviceBinary(ctx.serviceOptions).path : null;
          const binaryAtStart = binaryPath == null ? null : binaryFingerprint(binaryPath);
          let requestShutdown: () => void = () => undefined;
          const shutdownRequested = new Promise<void>((resolve) => {
            requestShutdown = resolve;
          });
          const start = (): ReturnType<typeof serveApp> =>
            serveApp({
              config,
              hostname: host,
              port: wanted,
              trustedPeers:
                commandOptions.trustedPeer != null && commandOptions.trustedPeer.length > 0
                  ? commandOptions.trustedPeer.flatMap((value) => parsePeerList(value))
                  : undefined,
              logger: ctx.globals().quiet ? undefined : serverLogger,
              watch: syncEnabled
                ? {
                    intervalMs: commandOptions.intervalMs,
                    debounceMs: commandOptions.debounceMs,
                    enableWatch: commandOptions.fsWatch !== false,
                    onEvent: emitWatchEvent,
                  }
                : undefined,
              onShutdownRequested: () => requestShutdown(),
              service: ctx.serviceOptions,
            });
          let server: ReturnType<typeof serveApp>;
          try {
            server = supervised
              ? await bindWhenFree(start, () =>
                  serverLogger.warning("Port in use; waiting for it to be released.", {
                    "event.name": "decant.service.port_busy",
                    "server.port": wanted,
                  }),
                )
              : start();
          } catch (error) {
            if (isPortInUse(error)) {
              const url = displayUrl(host, wanted);
              const background = await serviceStatus(ctx.serviceOptions).catch(() => null);
              if (background?.running === true && background.url === `http://127.0.0.1:${wanted}`) {
                const decision = openDecision(commandOptions.open !== false, environment);
                io.writeErr(
                  `Decant is already running in the background at ${url}\n` +
                    "Stop it with: decant service uninstall\n",
                );
                if (decision.open && decision.command != null) {
                  openBrowser(url, decision.command);
                }
                return 0;
              }
              io.writeErr(
                `error: port ${wanted} is already in use — is Decant already running at ${url}?\n` +
                  "Pick another port with: decant serve --port <n>\n",
              );
              return 1;
            }
            throw error;
          }
          const signal = waitForProcessSignal();
          let exitCode = 0;
          let stopBinaryWatch: (() => void) | null = null;
          try {
            if (!ctx.globals().quiet) {
              serverLogger.info("Server started.", {
                "event.name": "decant.server.started",
                "server.address": host,
                "server.port": server.port,
                "watch.enabled": syncEnabled,
                "service.supervised": supervised,
              });
            }
            const boundPort = server.port ?? wanted;
            const url = displayUrl(host, boundPort);
            const decision = openDecision(commandOptions.open !== false, environment);
            if (!ctx.globals().quiet && !supervised) {
              io.writeErr(serveBanner(url, decision.open));
            }
            void ctx.pendingUpdateNotice?.then(
              (status) => {
                const notice = renderUpdateNotice(status);
                if (notice != null) {
                  io.writeErr(notice);
                }
              },
              () => undefined,
            );
            if (decision.open && decision.command != null) {
              openBrowser(url, decision.command);
            }
            stopBinaryWatch =
              binaryPath == null
                ? null
                : watchBinary(
                    binaryPath,
                    () => {
                      exitCode = SERVICE_RESTART_EXIT_CODE;
                      serverLogger.info("Decant was updated; restarting the background service.", {
                        "event.name": "decant.service.binary_changed",
                      });
                      requestShutdown();
                    },
                    {
                      intervalMs: BINARY_CHECK_MS,
                      settleMs: BINARY_SETTLE_MS,
                      initial: binaryAtStart,
                    },
                  );
            await Promise.race([signal.promise, shutdownRequested]);
          } finally {
            signal.cancel();
            stopBinaryWatch?.();
            ctx.serverStopped = true;
            const forceExit = supervised
              ? setTimeout(() => {
                  serverLogger.warning("Shutdown is stuck; exiting so the service can restart.", {
                    "event.name": "decant.service.stop_timeout",
                  });
                  process.exit(exitCode);
                }, SERVICE_STOP_GRACE_MS)
              : null;
            forceExit?.unref?.();
            // Force-close: a graceful stop() never resolves while a browser
            // tab's /api/events SSE connection is open (Bun waits for active
            // connections to end on their own), which would hang shutdown
            // indefinitely on Ctrl-C.
            await server.stop(true);
            if (forceExit != null) {
              clearTimeout(forceExit);
            }
            if (!ctx.globals().quiet) {
              serverLogger.info("Server stopped.", {
                "event.name": "decant.server.stopped",
                "server.address": host,
                "server.port": server.port,
              });
            }
          }
          return exitCode;
        }),
    );
}

const BINARY_CHECK_MS = 60_000;
const BINARY_SETTLE_MS = 2_000;
const SERVICE_STOP_GRACE_MS = 10_000;
const BIND_RETRY_FAST_MS = 250;
const BIND_RETRY_SLOW_MS = 2_000;
const BIND_FAST_WINDOW_MS = 30_000;

async function bindWhenFree<T>(start: () => T, onFirstWait: () => void): Promise<T> {
  const startedAt = Date.now();
  let warned = false;
  for (;;) {
    try {
      return start();
    } catch (error) {
      if (!isPortInUse(error)) {
        throw error;
      }
      if (!warned) {
        warned = true;
        onFirstWait();
      }
      const fast = Date.now() - startedAt < BIND_FAST_WINDOW_MS;
      await Bun.sleep(fast ? BIND_RETRY_FAST_MS : BIND_RETRY_SLOW_MS);
    }
  }
}

function openDecision(enabled: boolean, environment: Record<string, string | undefined>) {
  return decideOpen({
    enabled,
    env: {
      BROWSER: environment.BROWSER,
      DECANT_NO_OPEN: environment.DECANT_NO_OPEN,
      CI: environment.CI,
    },
    isTTY: process.stdout.isTTY === true,
    platform: process.platform,
  });
}

function serveBanner(url: string, opening: boolean): string {
  return [
    "",
    "  Decant is running.",
    "",
    `    ${url}`,
    "",
    opening
      ? "  Opening your browser — the printed link works if it does not."
      : "  Open the link in your browser.",
    "  Ctrl-C stops the server; decant --help lists every command.",
    "",
    "",
  ].join("\n");
}

function isPortInUse(error: unknown): boolean {
  if (typeof error !== "object" || error == null) {
    return false;
  }
  const { code, message } = error as { code?: string; message?: string };
  return code === "EADDRINUSE" || (message?.includes("in use") ?? false);
}

function waitForProcessSignal(): { promise: Promise<void>; cancel: () => void } {
  let done: () => void = () => undefined;
  const promise = new Promise<void>((resolve) => {
    done = (): void => {
      process.off("SIGINT", done);
      process.off("SIGTERM", done);
      resolve();
    };
    process.once("SIGINT", done);
    process.once("SIGTERM", done);
  });
  return { promise, cancel: () => done() };
}
