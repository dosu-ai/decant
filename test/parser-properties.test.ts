import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { INGEST_ISSUE_CODES } from "../src/model.ts";
import { buildFtsQuery } from "../src/search-query.ts";
import { parseClaudeSession } from "../src/sources/claude.ts";
import { parseCodexSession } from "../src/sources/codex.ts";

const jsonLine = fc.json({ maxDepth: 3, stringUnit: "binary" });
const blankLine = fc.constantFrom("", " ", "\t", " \t ");
const brokenLine = jsonLine.map((line) => `${line}}`);

interface TaggedLine {
  line: string;
  broken: boolean;
}

const taggedLines = fc.array(
  fc.oneof(
    jsonLine.map((line): TaggedLine => ({ line, broken: false })),
    blankLine.map((line): TaggedLine => ({ line, broken: false })),
    brokenLine.map((line): TaggedLine => ({ line, broken: true })),
  ),
  { maxLength: 30 },
);

const arbitraryContent = fc.oneof(
  fc.string({ unit: "binary", maxLength: 2000 }),
  fc
    .array(fc.string({ unit: "binary", maxLength: 200 }), { maxLength: 20 })
    .map((lines) => lines.join("\n")),
);

const parsers = [
  {
    name: "parseClaudeSession",
    tool: "claude_code",
    parse: (content: string) => parseClaudeSession("prop-session", content),
  },
  {
    name: "parseCodexSession",
    tool: "codex",
    parse: (content: string) => parseCodexSession("prop-session", content, new Map()),
  },
] as const;

const searchDb = new Database(":memory:");
searchDb.exec(`
  CREATE VIRTUAL TABLE search_property_fts USING fts5(text);
  INSERT INTO search_property_fts(text) VALUES ('auth token flow'), ('quoted words'), ('go db id');
`);
afterAll(() => searchDb.close());

describe("buildFtsQuery", () => {
  test("quotes words, preserves phrases, escapes quotes, and prefixes only final tokens of 3+ chars", () => {
    expect(buildFtsQuery("auth token")).toBe('"auth" "token"*');
    expect(buildFtsQuery('auth "token flow"')).toBe('"auth" "token flow"*');
    expect(buildFtsQuery('"say \\"hello\\"" next')).toBe('"say ""hello""" "next"*');
    expect(buildFtsQuery('"unfinished phrase')).toBe('"unfinished phrase"*');
    expect(buildFtsQuery('auth"token')).toBe('"auth""token"*');
    expect(buildFtsQuery("go")).toBe('"go"');
    expect(buildFtsQuery("go-")).toBe('"go-"');
    expect(buildFtsQuery("foo_ab")).toBe('"foo_ab"');
    expect(buildFtsQuery('"auth to"')).toBe('"auth to"');
    expect(buildFtsQuery('"auth tok"')).toBe('"auth tok"*');
    expect(buildFtsQuery("foo-bar")).toBe('"foo-bar"*');
    expect(buildFtsQuery("---")).toBe('"---"');
    expect(buildFtsQuery("abc\u093eab")).toBe('"abc\u093eab"');
    expect(buildFtsQuery("abc\u094dab")).toBe('"abc\u094dab"');
    expect(buildFtsQuery("abc\u19b0ab")).toBe('"abc\u19b0ab"');
    expect(buildFtsQuery("a\u{1fae0}b")).toBe('"a\u{1fae0}b"*');
    expect(buildFtsQuery("e\u0301a")).toBe('"e\u0301a"');
    expect(buildFtsQuery("cafe\u0301")).toBe('"cafe\u0301"*');
    expect(buildFtsQuery("sqlite db")).toBe('"sqlite" "db"');
    expect(buildFtsQuery("com")).toBe('"com"*');
  });

  test("prefix wildcard agrees with SQLite unicode61 final term length across edge cases", () => {
    const vocabDb = new Database(":memory:");
    try {
      vocabDb.exec(
        "CREATE VIRTUAL TABLE t USING fts5(text); CREATE VIRTUAL TABLE v USING fts5vocab(t, instance);",
      );
      const del = vocabDb.prepare("DELETE FROM t");
      const ins = vocabDb.prepare("INSERT INTO t(text) VALUES (?1)");
      const lastTerm = vocabDb.prepare("SELECT term FROM v ORDER BY offset DESC LIMIT 1");
      const edgeChars = fc.constantFrom(
        "a",
        "b",
        "c",
        "1",
        "-",
        "_",
        " ",
        '"',
        "\u0301",
        "\u093e",
        "\u094d",
        "\u19b0",
        "\u20dd",
        "\ue000",
        "\u{1fae0}",
      );
      fc.assert(
        fc.property(
          fc.oneof(
            fc.array(edgeChars, { minLength: 1, maxLength: 16 }).map((chars) => chars.join("")),
            fc.string({ unit: "binary", maxLength: 40 }),
          ),
          (input) => {
            const query = buildFtsQuery(input);
            del.run();
            ins.run(input.toWellFormed().replaceAll("\u0000", " "));
            const row = lastTerm.get() as { term: string } | null;
            const sqlLen = row == null ? 0 : [...row.term].length;
            if (query.endsWith("*")) {
              expect(sqlLen).toBeGreaterThanOrEqual(3);
            }
            if (!/[\s"]/u.test(input)) {
              expect(query.endsWith("*")).toBe(sqlLen >= 3);
            }
          },
        ),
        { numRuns: 300 },
      );
    } finally {
      vocabDb.close();
    }
  });

  test("always produces an FTS5-safe query for arbitrary user input", async () => {
    await fc.assert(
      fc.property(fc.string({ unit: "binary", maxLength: 300 }), (input) => {
        const query = buildFtsQuery(input);
        expect(() =>
          searchDb
            .query("SELECT rowid FROM search_property_fts WHERE search_property_fts MATCH ?")
            .all(query),
        ).not.toThrow();
      }),
    );
  });

  test("repairs lone UTF-16 surrogates before quoting", () => {
    for (const input of ["a\uD800:b", "a\uDFFF:b", "\uD800", "\uDFFF"]) {
      const query = buildFtsQuery(input);
      expect(() =>
        searchDb
          .query("SELECT rowid FROM search_property_fts WHERE search_property_fts MATCH ?")
          .all(query),
      ).not.toThrow();
      expect(query).not.toMatch(/[\uD800-\uDFFF]/u);
    }
  });
});

for (const { name, tool, parse } of parsers) {
  describe(name, () => {
    test("never throws and returns a well-formed session for arbitrary content", async () => {
      await fc.assert(
        fc.property(arbitraryContent, (content) => {
          const parsed = parse(content);
          const lineCount = content.split(/\n/).length;
          expect(parsed.session.tool).toBe(tool);
          expect(Array.isArray(parsed.session.messages)).toBe(true);
          for (const issue of parsed.issues) {
            expect(INGEST_ISSUE_CODES).toContain(issue.code);
            expect(issue.error).not.toBe("");
            if (issue.lineNo != null) {
              expect(issue.lineNo).toBeGreaterThanOrEqual(1);
              expect(issue.lineNo).toBeLessThanOrEqual(lineCount);
            }
            if (issue.code !== "unparsed_line") {
              expect(issue.rawLine).toBeNull();
            }
          }
        }),
      );
    });

    test("parses the same content to the same result", async () => {
      await fc.assert(
        fc.property(arbitraryContent, (content) => {
          expect(parse(content)).toEqual(parse(content));
        }),
      );
    });

    test("flags exactly the malformed lines as unparsed", async () => {
      await fc.assert(
        fc.property(taggedLines, (lines) => {
          const { issues } = parse(lines.map((tagged) => tagged.line).join("\n"));
          const unparsed = issues.filter((issue) => issue.code === "unparsed_line");
          const expected = lines.flatMap((tagged, index) => (tagged.broken ? [index + 1] : []));
          expect(unparsed.map((issue) => issue.lineNo)).toEqual(expected);
          for (const issue of unparsed) {
            expect(issue.error).not.toBe("");
            expect(issue.rawLine).toBe(lines[(issue.lineNo ?? 1) - 1]?.line ?? null);
            expect(issue.error).toBe("record is not valid JSON");
          }
        }),
      );
    });

    test("valid json lines and blank lines never become unparsed-line issues", async () => {
      await fc.assert(
        fc.property(fc.array(fc.oneof(jsonLine, blankLine), { maxLength: 30 }), (lines) => {
          const { issues } = parse(lines.join("\n"));
          expect(issues.filter((issue) => issue.code === "unparsed_line")).toEqual([]);
        }),
      );
    });

    test("numbers messages sequentially from zero", async () => {
      await fc.assert(
        fc.property(arbitraryContent, (content) => {
          const { session } = parse(content);
          for (const [index, message] of session.messages.entries()) {
            expect(message.seq).toBe(index);
          }
        }),
      );
    });
  });
}
