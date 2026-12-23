import type { Config } from "../config.ts";
import { exceptionAttributes, type StructuredLogger } from "../logging.ts";
import { workerError, workerUrl } from "../worker-runtime.ts";

const CLOSE_TIMEOUT_MS = 2_000;

export interface SearchPurgeOptions {
  spawn?: () => Worker;
  onError?: (error: Error) => void;
}

export function warnSearchPurgeFailed(logger: StructuredLogger | undefined, error: unknown): void {
  logger?.warning("Deleted text is still in the search index. The next sync tries again.", {
    "event.name": "http.server.search_purge.failed",
    ...exceptionAttributes(error),
  });
}

/** Runs the search-index purge off the request thread, one worker at a time. */
export class SearchPurger {
  readonly #config: Config;
  readonly #spawn: () => Worker;
  readonly #onError: (error: Error) => void;
  readonly #cancel = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  #worker: Worker | null = null;
  #running: Promise<void> | null = null;
  #requestedAgain = false;

  constructor(config: Config, options: SearchPurgeOptions = {}) {
    this.#config = config;
    this.#spawn =
      options.spawn ?? (() => new Worker(workerUrl("sync-worker.ts"), { type: "module" }));
    this.#onError = options.onError ?? (() => {});
  }

  request(): void {
    if (this.#closing()) {
      return;
    }
    if (this.#running != null) {
      this.#requestedAgain = true;
      return;
    }
    this.#running = this.#run()
      .catch((error: unknown) =>
        this.#onError(error instanceof Error ? error : new Error(String(error))),
      )
      .finally(() => {
        this.#running = null;
        if (this.#requestedAgain) {
          this.#requestedAgain = false;
          this.request();
        }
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
        const data = event.data as { type: "purged" } | { type: "complete"; error: string };
        if (data.type === "complete") {
          failure = new Error(data.error);
        }
      });
      worker.addEventListener("error", (event) => {
        failure = workerError(event, "search purge worker failed");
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
        type: "purge",
        config: this.#config,
        cancelBuffer: this.#cancel.buffer,
      });
    });
  }
}
