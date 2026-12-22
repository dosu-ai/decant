import type { Database } from "bun:sqlite";
import {
  bumpSyncStateGeneration,
  markSyncStateCleared,
  readSyncStateGeneration,
  SYNC_STATE_SEARCH_PURGE_CLEARED,
  SYNC_STATE_SEARCH_PURGE_PENDING,
} from "./sync-state.ts";

const MERGE_PAGES = 500;
const SEGMENTS_NEEDED_TO_MERGE = 2;

export function requestSearchPurge(db: Database): void {
  bumpSyncStateGeneration(db, SYNC_STATE_SEARCH_PURGE_PENDING);
}

export function searchPurgePending(db: Database): boolean {
  return (
    readSyncStateGeneration(db, SYNC_STATE_SEARCH_PURGE_PENDING) >
    readSyncStateGeneration(db, SYNC_STATE_SEARCH_PURGE_CLEARED)
  );
}

/**
 * Merges the full-text index until no deleted row's words are left in it, and
 * returns false if cancelled first. Each merge commits on its own, so other
 * writers can run in between and a stopped purge resumes on the next call.
 *
 * FTS5 keeps a deleted row's words until its segments merge. A merge command
 * writes at least its page limit unless it runs out of segments first:
 * https://sqlite.org/fts5.html#the_merge_command
 */
export function purgeDeletedSearchText(db: Database, cancel?: { aborted: boolean }): boolean {
  while (searchPurgePending(db)) {
    const generation = readSyncStateGeneration(db, SYNC_STATE_SEARCH_PURGE_PENDING);
    // FTS5 otherwise stops an unfinished merge once new rows outnumber its segments.
    command(db, "usermerge", SEGMENTS_NEEDED_TO_MERGE);
    let pages = -MERGE_PAGES;
    let stoppedAtPageLimit = true;
    while (stoppedAtPageLimit) {
      if (cancel?.aborted === true) {
        return false;
      }
      stoppedAtPageLimit = merge(db, pages) >= MERGE_PAGES;
      pages = MERGE_PAGES;
    }
    markSyncStateCleared(db, SYNC_STATE_SEARCH_PURGE_CLEARED, generation);
  }
  return true;
}

function merge(db: Database, pages: number): number {
  const before = totalChanges(db);
  command(db, "merge", pages);
  return totalChanges(db) - before;
}

function command(db: Database, name: "merge" | "usermerge", value: number): void {
  db.query("INSERT INTO block_fts(block_fts, rank) VALUES (?1, ?2)").run(name, value);
}

function totalChanges(db: Database): number {
  return (db.query("SELECT total_changes() AS n").get() as { n: number }).n;
}
