export const SEARCH_MATCH_START = "\uE000";
export const SEARCH_MATCH_END = "\uE001";

export function bracketSearchMatches(snippet: string): string {
  return snippet.replaceAll(SEARCH_MATCH_START, "[").replaceAll(SEARCH_MATCH_END, "]");
}

const MIN_PREFIX_QUERY_CHARS = 3;
// Match SQLite FTS5's default unicode61 tokenizer (remove_diacritics=1):
// only its 25 stripped Latin combining diacritics attach inside a term, and
// the 21 Unicode 8+ Lo code points that Unicode 6.1 classified as Mc split terms.
const SQLITE_UNICODE61_DIACRITIC_RE =
  /[\u0300-\u0304\u0306-\u030c\u030f\u0311\u031b\u0323-\u0328\u032d-\u032e\u0330-\u0331]/gu;
const SQLITE_UNICODE61_TERM_RE =
  /(?:(?![\u19b0-\u19c0\u19c8\u19c9\u1cf2\u1cf3])[\p{L}\p{N}])(?:(?![\u19b0-\u19c0\u19c8\u19c9\u1cf2\u1cf3])[\p{L}\p{N}]|[\u0300-\u0304\u0306-\u030c\u030f\u0311\u031b\u0323-\u0328\u032d-\u032e\u0330-\u0331])*/gu;

function finalFtsTermLength(token: string): number {
  const terms = token.match(SQLITE_UNICODE61_TERM_RE);
  const last = terms?.at(-1);
  if (last == null) return 0;
  return [...last.replace(SQLITE_UNICODE61_DIACRITIC_RE, "")].length;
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
