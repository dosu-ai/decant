export const SEARCH_MATCH_START = "\uE000";
export const SEARCH_MATCH_END = "\uE001";

export function bracketSearchMatches(snippet: string): string {
  return snippet.replaceAll(SEARCH_MATCH_START, "[").replaceAll(SEARCH_MATCH_END, "]");
}

const MIN_PREFIX_QUERY_CHARS = 3;

function finalFtsTermLength(token: string): number {
  const terms = token.match(/[\p{L}\p{M}\p{N}]+/gu);
  const last = terms?.at(-1);
  if (last == null) return 0;
  return [...last.replace(/\p{M}+/gu, "")].length;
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
