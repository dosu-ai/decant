import type { Database } from "bun:sqlite";
import { formatMcpServer, mcpServerOrigin } from "./mcp-names.ts";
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

function serverLabels(server: string): string[] {
  const name = formatMcpServer(server);
  return [server, name, `${name} (${mcpServerOrigin(server)})`];
}

/** Every name a recommendation can quote, as the recommendation prints it. */
export function quotableNames(db: Database, sessionIds: readonly number[] | null): Set<string> {
  const names = new Set<string>();
  const ids = JSON.stringify(sessionIds ?? []);
  const scope = (column: string): string =>
    sessionIds == null ? "" : `AND ${column} IN (SELECT value FROM json_each(?1))`;
  const read = <T>(sql: string): T[] =>
    db.query(sql).all(...(sessionIds == null ? [] : [ids])) as T[];

  for (const { name } of read<{ name: string }>(
    `SELECT DISTINCT rel_path AS name FROM file_ref
      WHERE rel_path IS NOT NULL ${scope("session_id")}`,
  )) {
    names.add(quoted(name));
  }
  for (const { tool, server } of read<{ tool: string | null; server: string | null }>(
    `SELECT DISTINCT tool_name AS tool, mcp_server AS server FROM tool_call
      WHERE 1 ${scope("session_id")}`,
  )) {
    const servers = server == null || server === "" ? [] : serverLabels(server);
    if (tool != null) {
      names.add(quoted(tool));
      for (const name of servers) {
        names.add(`${quoted(bareToolName(tool, server ?? ""))} on ${quoted(name)}`);
      }
    }
    for (const name of servers) {
      names.add(quoted(name));
    }
  }
  for (const { name } of read<{ name: string }>(
    `SELECT model AS name FROM session_model_usage WHERE 1 ${scope("session_id")}
     UNION SELECT model FROM session WHERE model IS NOT NULL ${scope("id")}`,
  )) {
    names.add(quoted(name));
  }
  for (const { path, root } of read<{ path: string; root: string }>(
    `SELECT DISTINCT p.path AS path, COALESCE(p.root_path, p.path) AS root
       FROM project p JOIN session s ON s.project_id = p.id
      WHERE 1 ${scope("s.id")}`,
  )) {
    for (const name of [path, root, ...projectLabels(root)]) {
      names.add(quoted(name));
    }
  }
  return names;
}

export function namesInSignals(db: Database, sessionIds: readonly number[]): Set<string> {
  const text = signalTexts(db)
    .map((signal) => signal.text)
    .join("\n");
  if (text === "") {
    return new Set();
  }
  return new Set([...quotableNames(db, sessionIds)].filter((name) => text.includes(name)));
}

/** Removes signals quoting one of `names` once no archived session has that name. */
export function deleteSignalsWithoutSource(db: Database, names: ReadonlySet<string>): void {
  if (names.size === 0) {
    return;
  }
  const remaining = quotableNames(db, null);
  const gone = [...names].filter((name) => !remaining.has(name));
  const remove = db.prepare("DELETE FROM recommendation WHERE key = ?1");
  try {
    for (const { key, text } of signalTexts(db)) {
      if (gone.some((name) => text.includes(name))) {
        remove.run(key);
      }
    }
  } finally {
    remove.finalize();
  }
}

function signalTexts(db: Database): { key: string; text: string }[] {
  return db
    .query(
      `SELECT key, concat_ws(char(10), title, detail, suggestion, prompt) AS text
         FROM recommendation WHERE kind = 'signal'`,
    )
    .all() as { key: string; text: string }[];
}
