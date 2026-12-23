import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { formatMcpServer, mcpServerOrigin } from "./mcp-names.ts";
import { canonicalModelId } from "./model-identity.ts";
import { RECOMMENDATION_KEY_CHARS } from "./recommendation-key.ts";
import { basename } from "./worktree.ts";

const LABEL_MAX = 120;
const LABEL_STRIP = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}"`]/gu;
const LABEL_SPACES = /\s+/g;

export function label(value: string): string {
  const flat = value.replace(LABEL_STRIP, " ").replace(LABEL_SPACES, " ").trim();
  const chars = [...flat];
  return chars.length > LABEL_MAX ? `${chars.slice(0, LABEL_MAX - 1).join("")}…` : flat;
}

export function quoted(value: string): string {
  return `"${label(value)}"`;
}

export function bareToolName(toolName: string, server: string): string {
  const prefix = `mcp__${server}__`;
  const bare = toolName.startsWith(prefix) ? toolName.slice(prefix.length) : toolName;
  return bare === "" ? toolName : bare;
}

export function projectLabels(root: string): [name: string, longerName: string] {
  return [basename(root), root.split("/").filter(Boolean).slice(-2).join("/")];
}

const KEY_MAX = 120;
const KEY_UNSAFE = new RegExp(`[^${RECOMMENDATION_KEY_CHARS}]+`, "g");
const KEY_EDGE_DASHES = /^-+|-+$/g;
const KEY_DIGEST_SUFFIX = /\.h[0-9a-f]{16}$/;
const NAME_IN_KEY = /^signal:(?:error|heavy-server|heavy-tool|hot-context|churn):(.+)$/s;
const KEY_SCOPE_SUFFIX = /\.[hp][0-9a-f]{16}$/;

export function keySegment(value: string): string {
  const cleaned = value.replace(KEY_UNSAFE, "-").slice(0, KEY_MAX).replace(KEY_EDGE_DASHES, "");
  return cleaned === value && !KEY_DIGEST_SUFFIX.test(value)
    ? cleaned
    : `${cleaned}.h${digest(value)}`;
}

export function digest(value: string): string {
  return createHash("sha256").update(value, "utf16le").digest("hex").slice(0, 16);
}

const MODEL_SIGNAL_KEY = "signal:cost-concentration";

const TEXT_COLUMNS = ["title", "detail", "suggestion", "prompt"] as const;

interface ArchivedNames {
  printed: Set<string>;
  inKeys: Set<string>;
}

/** Every name a recommendation can print or key on, for the archived sessions. */
function archivedNames(db: Database): ArchivedNames {
  const printed = new Set(["(unknown)"]);
  const inKeys = new Set<string>();
  const read = <T>(sql: string): T[] => db.query(sql).all() as T[];

  for (const { name } of read<{ name: string }>(
    "SELECT DISTINCT rel_path AS name FROM file_ref WHERE rel_path IS NOT NULL",
  )) {
    printed.add(label(name));
    inKeys.add(keySegment(name));
  }
  for (const { tool, server } of read<{ tool: string; server: string }>(
    `SELECT DISTINCT COALESCE(tool_name, '') AS tool, COALESCE(mcp_server, '') AS server
       FROM tool_call`,
  )) {
    const serverName = formatMcpServer(server);
    for (const name of [
      tool,
      bareToolName(tool, server),
      server,
      serverName,
      `${serverName} (${mcpServerOrigin(server)})`,
    ]) {
      printed.add(label(name));
    }
    inKeys.add(keySegment(tool)).add(keySegment(server));
  }
  for (const { name } of read<{ name: string }>(
    `SELECT model AS name FROM session_model_usage
     UNION SELECT model FROM session WHERE model IS NOT NULL`,
  )) {
    printed.add(label(name)).add(label(canonicalModelId(name)));
  }
  for (const { path, root } of read<{ path: string; root: string }>(
    `SELECT DISTINCT p.path AS path, COALESCE(p.root_path, p.path) AS root
       FROM project p JOIN session s ON s.project_id = p.id`,
  )) {
    for (const name of [path, root, ...projectLabels(root)]) {
      printed.add(label(name));
    }
  }
  return { printed, inKeys };
}

/** Removes signals with a name that no archived session has. */
export function deleteSignalsWithoutSource(db: Database): void {
  const signals = db
    .query(
      `SELECT key, concat_ws(char(10), ${TEXT_COLUMNS.join(", ")}) AS text
         FROM recommendation WHERE kind = 'signal'`,
    )
    .all() as { key: string; text: string }[];
  if (signals.length === 0) {
    return;
  }
  const names = archivedNames(db);
  const remove = db.prepare("DELETE FROM recommendation WHERE key = ?1");
  try {
    for (const { key, text } of signals) {
      if (!hasSource(key, text, names)) {
        remove.run(key);
      } else {
        replaceNames(db, key, namesOfDeletedModels(key, text, names));
      }
    }
  } finally {
    remove.finalize();
  }
}

/** Names of a model that only deleted sessions reached by that route. */
function namesOfDeletedModels(key: string, text: string, { printed }: ArchivedNames): string[] {
  return key === MODEL_SIGNAL_KEY ? quotedNames(text).filter((name) => !printed.has(name)) : [];
}

function replaceNames(db: Database, key: string, models: readonly string[]): void {
  const set = TEXT_COLUMNS.map((column) => `${column} = replace(${column}, ?2, ?3)`).join(", ");
  for (const model of models) {
    db.query(`UPDATE recommendation SET ${set} WHERE key = ?1`).run(
      key,
      `"${model}"`,
      quoted(canonicalModelId(model)),
    );
  }
}

function quotedNames(text: string): string[] {
  return [...text.matchAll(/"([^"]*)"/g)].map(([, name = ""]) => name);
}

function hasSource(key: string, text: string, { printed, inKeys }: ArchivedNames): boolean {
  const name = NAME_IN_KEY.exec(key)?.[1];
  const isArchived = (quotedName: string): boolean =>
    printed.has(quotedName) ||
    (key === MODEL_SIGNAL_KEY && printed.has(canonicalModelId(quotedName)));
  return (
    (name == null || inKeys.has(name) || inKeys.has(name.replace(KEY_SCOPE_SUFFIX, ""))) &&
    quotedNames(text).every(isArchived)
  );
}
