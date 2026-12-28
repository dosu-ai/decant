import { Database } from "bun:sqlite";

export {
  bracketSearchMatches,
  SEARCH_MATCH_END,
  SEARCH_MATCH_START,
} from "./search-markers.ts";

const MIN_PREFIX_QUERY_CHARS = 3;
const ASCII_TERM_RE = /[A-Za-z0-9]+/g;

function isAscii(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    if (value.charCodeAt(i) > 0x7f) return false;
  }
  return true;
}

let tokenizerStatements: {
  del: ReturnType<Database["prepare"]>;
  ins: ReturnType<Database["prepare"]>;
  lastTerm: ReturnType<Database["prepare"]>;
} | null = null;

function getTokenizerStatements() {
  if (tokenizerStatements != null) return tokenizerStatements;
  const db = new Database(":memory:");
  db.exec(
    "CREATE VIRTUAL TABLE t USING fts5(text); CREATE VIRTUAL TABLE v USING fts5vocab(t, instance);",
  );
  tokenizerStatements = {
    del: db.prepare("DELETE FROM t"),
    ins: db.prepare("INSERT INTO t(text) VALUES (?1)"),
    lastTerm: db.prepare("SELECT term FROM v ORDER BY offset DESC LIMIT 1"),
  };
  return tokenizerStatements;
}

function finalFtsTermLength(token: string): number {
  if (isAscii(token)) {
    const terms = token.match(ASCII_TERM_RE);
    return terms?.at(-1)?.length ?? 0;
  }
  const { del, ins, lastTerm } = getTokenizerStatements();
  del.run();
  ins.run(token);
  const row = lastTerm.get() as { term: string } | null;
  return row == null ? 0 : [...row.term].length;
}

export function buildFtsQuery(input: string): string {
  const tokens = searchTokens(input.toWellFormed().replaceAll("\u0000", " "));
  if (tokens.length === 0) {
    return '""';
  }
  return tokens
    .map((token, index) => {
      const quoted = `"${token.replaceAll('"', '""')}"`;
      return index === tokens.length - 1 && finalFtsTermLength(token) >= MIN_PREFIX_QUERY_CHARS
        ? `${quoted}*`
        : quoted;
    })
    .join(" ");
}

function searchTokens(input: string): string[] {
  const tokens: string[] = [];
  let index = 0;

  while (index < input.length) {
    while (index < input.length && /\s/u.test(input[index] ?? "")) {
      index += 1;
    }
    if (index >= input.length) {
      break;
    }

    const quoted = input[index] === '"';
    if (quoted) {
      index += 1;
    }
    let token = "";
    while (index < input.length) {
      const character = input[index] ?? "";
      if (character === "\\" && input[index + 1] === '"') {
        token += '"';
        index += 2;
        continue;
      }
      if (quoted && character === '"') {
        index += 1;
        break;
      }
      if (!quoted && /\s/u.test(character)) {
        break;
      }
      token += character;
      index += 1;
    }
    tokens.push(token);
  }

  return tokens;
}
