import type { Config } from "../config.ts";
import { exceptionAttributes, type StructuredLogger } from "../logging.ts";
import { workerError, workerUrl } from "../worker-runtime.ts";

const CLOSE_TIMEOUT_MS = 2_000;

export interface StorageCompactorOptions {
  spawn?: () => Worker;
  onError?: (error: Error) => void;
}

export function warnStorageCompactFailed(
  logger: StructuredLogger | undefined,
  error: unknown,
): void {
  logger?.warning("Legacy archive records are still uncompressed. The next run tries again.", {
    "event.name": "http.server.storage_compact.failed",
    ...exceptionAttributes(error),
  });
}

export class StorageCompactor {
  readonly #config: Config;
  readonly #spawn: () => Worker;
  readonly #onError: (error: Error) => void;
  readonly #cancel = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  #worker: Worker | null = null;
  #running: Promise<void> | null = null;

  constructor(config: Config, options: StorageCompactorOptions = {}) {
    this.#config = config;
    this.#spawn =
      options.spawn ?? (() => new Worker(workerUrl("sync-worker.ts"), { type: "module" }));
    this.#onError = options.onError ?? (() => {});
  }

  request(): void {
    if (this.#closing() || this.#running != null) {
      return;
    }
    this.#running = this.#run()
      .catch((error: unknown) =>
        this.#onError(error instanceof Error ? error : new Error(String(error))),
      )
      .finally(() => {
        this.#running = null;
      });
  }

  async settled(): Promise<void> {
    while (this.#running != null) {
      await this.#running;
    }
  }

  async close(): Promise<void> {
    Atomics.store(this.#cancel, 0, 1);
    const timer = setTimeout(() => this.#worker?.terminate(), CLOSE_TIMEOUT_MS);
    await this.settled();
    clearTimeout(timer);
  }

  #closing(): boolean {
    return Atomics.load(this.#cancel, 0) !== 0;
  }

  #run(): Promise<void> {
    return new Promise((resolve, reject) => {
      const worker = this.#spawn();
      this.#worker = worker;
      let failure: Error | null = null;
      worker.addEventListener("message", (event) => {
        const data = event.data as { type: "compacted" } | { type: "complete"; error: string };
        if (data.type === "complete") {
          failure = new Error(data.error);
        }
      });
      worker.addEventListener("error", (event) => {
        failure = workerError(event, "storage compaction worker failed");
        worker.terminate();
      });
      worker.addEventListener("close", () => {
        this.#worker = null;
        if (failure == null) {
          resolve();
        } else {
          reject(failure);
        }
      });
      worker.postMessage({
        type: "compact",
        config: this.#config,
        cancelBuffer: this.#cancel.buffer,
      });
    });
  }
}
