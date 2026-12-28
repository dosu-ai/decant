export const SEARCH_MATCH_START = "\uE000";
export const SEARCH_MATCH_END = "\uE001";

export function bracketSearchMatches(snippet: string): string {
  return snippet.replaceAll(SEARCH_MATCH_START, "[").replaceAll(SEARCH_MATCH_END, "]");
}
