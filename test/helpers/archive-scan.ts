import type { Database } from "bun:sqlite";
import { decodeFactoredSkeleton, isFactoredMessageRaw } from "../../src/message-storage.ts";

const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

export interface ArchiveValue {
  column: string;
  text: string;
}

/** Every value in every table, search-index pages included, lowercased. */
export function* archiveValues(db: Database): Generator<ArchiveValue> {
  const tables = db
    .query(
      `SELECT name FROM sqlite_schema
        WHERE type = 'table' AND sql NOT LIKE 'CREATE VIRTUAL TABLE%' ORDER BY name`,
    )
    .all() as { name: string }[];
  for (const { name } of tables) {
    for (const row of db.query(`SELECT * FROM "${name}"`).iterate() as Iterable<
      Record<string, unknown>
    >) {
      for (const [column, value] of Object.entries(row)) {
        if (value != null) {
          yield { column: `${name}.${column}`, text: readable(value).toLowerCase() };
        }
      }
    }
  }
}

export function columnsHolding(db: Database, needle: string): string[] {
  const found = new Set<string>();
  for (const { column, text } of archiveValues(db)) {
    if (text.includes(needle.toLowerCase())) {
      found.add(column);
    }
  }
  return [...found].sort();
}

function readable(value: unknown): string {
  if (!(value instanceof Uint8Array)) {
    return String(value);
  }
  if (isFactoredMessageRaw(value)) {
    return decodeFactoredSkeleton(value);
  }
  const bytes = Buffer.from(value);
  return bytes.subarray(0, 4).equals(ZSTD_MAGIC)
    ? Buffer.from(Bun.zstdDecompressSync(bytes)).toString("utf8")
    : bytes.toString("latin1");
}
