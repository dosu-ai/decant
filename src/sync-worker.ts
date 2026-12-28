import type { Database } from "bun:sqlite";
import type { Config } from "./config.ts";
import { closeDb, openDb } from "./db.ts";
import { type SyncOptions, type SyncProgress, sync } from "./ingest.ts";
import { compactPendingStorage } from "./message-storage.ts";
import { purgeDeletedSearchText } from "./search-purge.ts";
import { committedEconomicsWrites } from "./sync-state.ts";

export interface SyncWorkerSyncOptions {
  candidatePaths?: string[];
  deferDerivedRefresh?: boolean;
  recommendationMinIntervalMs?: number;
}

type SyncWorkerRequest =
  | {
      type: "sync";
      id: number;
      config: Config;
      cancelBuffer: SharedArrayBuffer | null;
      options?: SyncWorkerSyncOptions;
    }
  | { type: "close" }
  | { type: "purge"; config: Config; cancelBuffer: SharedArrayBuffer }
  | { type: "compact"; config: Config; cancelBuffer: SharedArrayBuffer }
  | {
      type?: undefined;
      config: Config;
      cancelBuffer: SharedArrayBuffer | null;
      options?: SyncWorkerSyncOptions;
    };

type SyncWorkerMessage =
  | { type: "progress"; id?: number; progress: SyncProgress }
  | {
      type: "complete";
      id?: number;
      ok: true;
      report: ReturnType<typeof sync>;
      changedSessionIds: number[];
      tombstoned: boolean;
      ownEconomicsWrites: number;
      recommendationsRefreshed: boolean;
    }
  | { type: "purged" }
  | { type: "compacted" }
  | { type: "complete"; id?: number; ok: false; error: string };

let persistentDb: Database | null = null;
let persistentDbPath: string | null = null;

function closePersistentDb(): void {
  if (persistentDb != null) {
    try {
      closeDb(persistentDb);
    } catch {}
    persistentDb = null;
    persistentDbPath = null;
  }
}

function makeCancel(cancelBuffer: SharedArrayBuffer | null): { aborted: boolean } | undefined {
  const cancelView = cancelBuffer == null ? null : new Int32Array(cancelBuffer);
  return cancelView == null
    ? undefined
    : {
        get aborted(): boolean {
          return Atomics.load(cancelView, 0) !== 0;
        },
      };
}

function runSyncOnDb(
  db: Database,
  config: Config,
  cancelBuffer: SharedArrayBuffer | null,
  options: SyncWorkerSyncOptions | undefined,
  id?: number,
): SyncWorkerMessage {
  const changedSessionIds: number[] = [];
  let tombstoned = false;
  let recommendationsRefreshed = false;
  const economicsWritesBefore = committedEconomicsWrites(db);
  const syncOptions: SyncOptions = {
    ...(options?.candidatePaths != null ? { candidatePaths: options.candidatePaths } : {}),
    ...(options?.deferDerivedRefresh === true ? { deferDerivedRefresh: true } : {}),
    ...(options?.recommendationMinIntervalMs != null
      ? { recommendationMinIntervalMs: options.recommendationMinIntervalMs }
      : {}),
    onSessionChanged: (sessionId) => {
      changedSessionIds.push(sessionId);
    },
    onTombstoned: () => {
      tombstoned = true;
    },
    onEconomicsBulkChanged: () => {
      tombstoned = true;
    },
    onRecommendationsRefreshed: () => {
      recommendationsRefreshed = true;
    },
  };
  const report = sync(
    db,
    config,
    makeCancel(cancelBuffer),
    (progress) => {
      self.postMessage(
        id == null
          ? ({ type: "progress", progress } satisfies SyncWorkerMessage)
          : ({ type: "progress", id, progress } satisfies SyncWorkerMessage),
      );
    },
    syncOptions,
  );
  const ownEconomicsWrites = committedEconomicsWrites(db) - economicsWritesBefore;
  const completion = {
    report,
    changedSessionIds,
    tombstoned,
    ownEconomicsWrites,
    recommendationsRefreshed,
  };
  return id == null
    ? { type: "complete", ok: true, ...completion }
    : { type: "complete", id, ok: true, ...completion };
}

self.addEventListener("message", function onMessage(event) {
  // Dedicated worker: the only sender is the spawning parent thread, whose
  // messages carry an empty origin. Drop anything else.
  if (event.origin !== "") {
    return;
  }
  const request = event.data as SyncWorkerRequest;
  if (request.type === "close") {
    self.removeEventListener("message", onMessage);
    closePersistentDb();
    return;
  }

  if (request.type === "sync") {
    let result: SyncWorkerMessage;
    try {
      if (persistentDb == null || persistentDbPath !== request.config.dbPath) {
        closePersistentDb();
        persistentDb = openDb(request.config.dbPath);
        persistentDbPath = request.config.dbPath;
      }
      result = runSyncOnDb(
        persistentDb,
        request.config,
        request.cancelBuffer,
        request.options,
        request.id,
      );
    } catch (error) {
      closePersistentDb();
      result = {
        type: "complete",
        id: request.id,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
    self.postMessage(result);
    return;
  }

  self.removeEventListener("message", onMessage);
  let db: ReturnType<typeof openDb> | null = null;
  let result: SyncWorkerMessage;
  try {
    db = openDb(request.config.dbPath);
    if (request.type === "purge") {
      purgeDeletedSearchText(db, makeCancel(request.cancelBuffer));
      result = { type: "purged" };
    } else if (request.type === "compact") {
      compactPendingStorage(db, makeCancel(request.cancelBuffer));
      result = { type: "compacted" };
    } else {
      result = runSyncOnDb(db, request.config, request.cancelBuffer, request.options);
    }
  } catch (error) {
    result = {
      type: "complete",
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    if (db != null) {
      closeDb(db);
    }
  }
  self.postMessage(result);
});
