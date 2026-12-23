import type { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultPricing, estimateCost } from "../src/cost.ts";
import { closeDb, openDb } from "../src/db.ts";
import { type IngestConfig, sync } from "../src/ingest.ts";
import { encodeMessageRaw } from "../src/message-storage.ts";
import { emptyUsage } from "../src/model.ts";
import {
  messageProviders,
  modelRoutesMeta,
  noteRouteUsage,
  type RouteUsage,
  sessionModelRoutes,
} from "../src/model-provider.ts";
import { getSession, listSessions } from "../src/query.ts";
import { byDimension, totals } from "../src/stats.ts";
import { modelRouteLines } from "../src/ui/model-routes.tsx";

const workDir = mkdtempSync(join(tmpdir(), "decant-model-provider-test-"));
afterAll(() => rmSync(workDir, { recursive: true, force: true }));

const MODEL = "openai/gpt-5.6-sol";
const HEADER = {
  type: "session",
  version: 3,
  id: "s1",
  timestamp: "2026-11-03T08:00:00.000Z",
  cwd: "/decant-fixture/example",
};

const at = (minute: number) => `2026-11-03T08:0${minute}:00.000Z`;

function answer(
  minute: number,
  provider: string | undefined,
  input: number,
  fields: object = {},
): object {
  return {
    type: "message",
    id: `a${minute}`,
    parentId: null,
    timestamp: at(minute),
    message: {
      role: "assistant",
      content: [{ type: "text", text: "x".repeat(2_000) }],
      provider,
      model: MODEL,
      usage: { input, output: input / 10, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } },
      ...fields,
    },
  };
}

const jsonl = (...entries: object[]) =>
  entries.map((entry) => `${JSON.stringify(entry)}\n`).join("");

function archive(): { db: Database; file: string; config: IngestConfig } {
  const dir = mkdtempSync(join(workDir, "case-"));
  const piDir = join(dir, "pi");
  mkdirSync(join(piDir, "--work--"), { recursive: true });
  return {
    db: openDb(join(dir, "decant.db")),
    file: join(piDir, "--work--", "2026-11-03T08-00-00-000Z_s1.jsonl"),
    config: { claudeDir: join(dir, "claude"), codexDir: join(dir, "codex"), piDir },
  };
}

const breakdown = (db: Database) =>
  byDimension(db, "model")[0]?.recorded_models?.map((recorded) => [
    recorded.provider,
    recorded.sessions,
    recorded.input_tokens,
    recorded.output_tokens,
  ]);

const messages = (db: Database) =>
  getSession(db, 1)?.messages.map(({ model_provider }) => model_provider);

const providersOf = (db: Database) =>
  listSessions(db)[0]?.model_routes.map(({ provider }) => provider);

describe("a session that switches provider", () => {
  test("splits its usage and keeps each message's own provider through appends", () => {
    const { db, file, config } = archive();
    writeFileSync(file, jsonl(HEADER, answer(1, "openrouter", 100)));
    sync(db, config);
    expect(breakdown(db)).toEqual([["openrouter", 1, 100, 10]]);

    appendFileSync(file, jsonl(answer(2, "openai", 300)));
    sync(db, config);
    expect(breakdown(db)).toEqual([
      ["openai", 1, 300, 30],
      ["openrouter", 0, 100, 10],
    ]);
    expect(messages(db)).toEqual(["openrouter", "openai"]);
    expect(providersOf(db)).toEqual(["openai", "openrouter"]);

    appendFileSync(file, jsonl(answer(3, undefined, 50)));
    sync(db, config);
    expect(breakdown(db)).toEqual([
      [null, 0, 50, 5],
      ["openai", 1, 300, 30],
      ["openrouter", 0, 100, 10],
    ]);
    expect(messages(db)).toEqual(["openrouter", "openai", null]);
    expect(providersOf(db)).toEqual(["openai", "openrouter", null]);

    const [row] = byDimension(db, "model");
    const cost = row?.recorded_models?.map((recorded) => recorded.estimated_cost_usd) ?? [];
    expect(cost.reduce((sum, part) => sum + part, 0)).toBeCloseTo(row?.estimated_cost_usd ?? 0, 12);
    expect((cost[1] ?? 0) / (cost[2] ?? 1)).toBeCloseTo(3, 10);
    closeDb(db);
  });

  test("bills a fork only to the providers that served it", () => {
    const { db, file, config } = archive();
    writeFileSync(
      file,
      jsonl(
        { ...HEADER, parentSession: "/decant-fixture/parent.jsonl", timestamp: at(2) },
        answer(1, "openrouter", 100),
        answer(3, "openai", 300),
      ),
    );
    sync(db, config);
    expect(breakdown(db)).toEqual([["openai", 1, 300, 30]]);
    expect(messages(db)).toEqual(["openrouter", "openai"]);
    closeDb(db);
  });

  const selects = (minute: number, provider: string) => ({
    type: "model_change",
    id: `m${minute}`,
    timestamp: at(minute),
    provider,
    modelId: MODEL,
  });

  test("keeps the selected provider on earlier messages after the selection changes", () => {
    const { db, file, config } = archive();
    writeFileSync(file, jsonl(HEADER, selects(1, "a"), answer(2, undefined, 100)));
    sync(db, config);
    expect(messages(db)).toEqual(["a"]);
    appendFileSync(file, jsonl(selects(3, "b"), answer(4, undefined, 300)));
    sync(db, config);
    expect(messages(db)).toEqual(["a", "b"]);
    expect(breakdown(db)).toEqual([
      ["a", 0, 100, 10],
      ["b", 1, 300, 30],
    ]);
    closeDb(db);
  });

  test("does not give a copied message the fork's provider", () => {
    const { db, file, config } = archive();
    writeFileSync(
      file,
      jsonl(
        { ...HEADER, parentSession: "/decant-fixture/parent.jsonl", timestamp: at(2) },
        answer(1, undefined, 100),
        answer(3, "openai", 300),
      ),
    );
    sync(db, config);
    expect(messages(db)).toEqual([null, "openai"]);
    closeDb(db);
  });

  test("ranks a provider by all its requests, across price tiers", () => {
    const { db, file, config } = archive();
    const haiku = (minute: number, provider: string, input: number) =>
      answer(minute, provider, input, { model: "claude-haiku-5-5" });
    writeFileSync(
      file,
      jsonl(HEADER, haiku(1, "x", 90_000), haiku(2, "x", 110_000), haiku(3, "y", 150_000)),
    );
    sync(db, config);
    expect(providersOf(db)).toEqual(["x", "y"]);
    expect(breakdown(db)?.map(([provider, sessions]) => [provider, sessions])).toEqual([
      ["x", 1],
      ["y", 0],
    ]);
    closeDb(db);
  });

  test("keeps a named provider's own figures beside a request that names no model", () => {
    const { db, file, config } = archive();
    const toolUsage = { input: 150_000, output: 50, cacheRead: 0, cacheWrite: 0 };
    writeFileSync(
      file,
      jsonl(HEADER, answer(1, "x", 100, { model: "claude-haiku-5-5" }), {
        type: "message",
        id: "t2",
        timestamp: at(2),
        message: { role: "toolResult", toolCallId: "c", content: "ok", usage: toolUsage },
      }),
    );
    sync(db, config);
    expect(breakdown(db)?.map(([provider, , input, output]) => [provider, input, output])).toEqual([
      [null, 150_000, 50],
      ["x", 100, 10],
    ]);
    const [row] = byDimension(db, "model");
    const named = row?.recorded_models?.find(({ provider }) => provider === "x");
    const usage = { ...emptyUsage(), input: 100, output: 10 };
    expect(named?.estimated_cost_usd).toBeCloseTo(
      estimateCost("claude-haiku-5-5", usage, defaultPricing()),
      12,
    );
    closeDb(db);
  });

  test("prices each request that names no model by its own prompt length", () => {
    const { db, file, config } = archive();
    const unnamed = { model: undefined };
    const large = { input: 120_000, output: 12_000, cacheRead: 0, cacheWrite: 0 };
    writeFileSync(
      file,
      jsonl(
        HEADER,
        answer(1, "a", 100, { model: "claude-haiku-5-5" }),
        answer(2, "b", 90_000, unnamed),
        answer(3, "b", 90_000, unnamed),
        {
          type: "message",
          id: "t4",
          timestamp: at(4),
          message: { role: "toolResult", toolCallId: "c", content: "ok", usage: large },
        },
      ),
    );
    sync(db, config);
    const cost = (input: number, output: number) =>
      estimateCost("claude-haiku-5-5", { ...emptyUsage(), input, output }, defaultPricing());
    const [row] = byDimension(db, "model");
    const costs = new Map(
      row?.recorded_models?.map((entry) => [entry.provider, entry.estimated_cost_usd]),
    );
    expect([...costs.keys()]).toEqual([null, "a", "b"]);
    expect(costs.get("a")).toBeCloseTo(cost(100, 10), 12);
    expect(costs.get("b")).toBeCloseTo(2 * cost(90_000, 9_000), 12);
    expect((costs.get(null) ?? 0) / (costs.get("b") ?? 1)).toBeCloseTo(
      (5 * large.input) / 180_000,
      6,
    );
    closeDb(db);
  });

  test.each([
    ["with providers", "openai", "openrouter"],
    ["without providers", undefined, undefined],
  ])("lists an ID that only answered without usage, %s", (_, first, second) => {
    const { db, file, config } = archive();
    writeFileSync(
      file,
      jsonl(
        HEADER,
        answer(1, first, 100, { model: "gpt-5.6-sol" }),
        answer(2, second, 0, { usage: undefined }),
        answer(3, second, 0, { usage: undefined, model: "gpt-5.4" }),
      ),
    );
    const expected = [
      { model: "gpt-5.6-sol", provider: first ?? null },
      { model: MODEL, provider: second ?? null },
    ];
    const listed = () => {
      const rows = byDimension(db, "model");
      expect(rows).toHaveLength(1);
      return rows[0]?.recorded_models?.map(({ model, provider }) => ({ model, provider }));
    };
    sync(db, config);
    expect(listSessions(db)[0]?.model_routes).toEqual(expected);
    expect(listed()).toEqual(expected);
    appendFileSync(file, jsonl(answer(4, first, 50, { model: "gpt-5.6-sol" })));
    sync(db, config);
    expect(listed()).toEqual(expected);
    closeDb(db);
  });

  test("lists the ID that answered beside the ID the session selected", () => {
    const { db, file, config } = archive();
    writeFileSync(
      file,
      jsonl(
        HEADER,
        { type: "model_change", id: "m1", timestamp: at(1), modelId: "gpt-5.6-sol" },
        answer(2, undefined, 0, { usage: undefined, model: "openrouter/openai/gpt-5.6-sol" }),
      ),
    );
    sync(db, config);
    const ids = ["gpt-5.6-sol", "openrouter/openai/gpt-5.6-sol"];
    expect(
      listSessions(db)[0]
        ?.model_routes.map(({ model }) => model)
        .sort(),
    ).toEqual(ids);
    expect(byDimension(db, "model")[0]?.recorded_models?.map(({ model }) => model)).toEqual(ids);
    closeDb(db);
  });

  test("labels a session from an answered reply with no usage and no model_change", () => {
    const { db, file, config } = archive();
    writeFileSync(
      file,
      jsonl(
        HEADER,
        answer(1, undefined, 0, { usage: undefined, model: "openrouter/openai/gpt-5.6-sol" }),
      ),
    );
    sync(db, config);
    expect(listSessions(db)[0]).toMatchObject({
      model: "openrouter/openai/gpt-5.6-sol",
      model_routes: [{ model: "openrouter/openai/gpt-5.6-sol", provider: null }],
    });
    expect(listSessions(db, { model: "gpt-5.6-sol" })).toHaveLength(1);
    expect(byDimension(db, "model")[0]?.key).toBe("gpt-5.6-sol");
    closeDb(db);
  });

  test("ignores an unanswered zero-usage error reply for model selection on fresh and incremental sync", () => {
    const { db, file, config } = archive();
    const first = jsonl(
      HEADER,
      answer(1, undefined, 0, { usage: undefined, model: "gpt-5.6-sol" }),
      {
        type: "message",
        id: "t1",
        timestamp: at(2),
        message: {
          role: "toolResult",
          toolCallId: "c1",
          toolName: "read",
          content: [{ type: "text", text: "ok" }],
          usage: { input: 100_000, output: 10_000, cacheRead: 0, cacheWrite: 0 },
        },
      },
    );
    const failedError = jsonl(
      answer(3, undefined, 0, {
        model: "gpt-5.4",
        content: [],
        errorMessage: "overloaded",
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      }),
    );
    writeFileSync(file, first);
    sync(db, config);
    const before = listSessions(db)[0];
    expect(before?.model).toBe("gpt-5.6-sol");

    writeFileSync(file, first + failedError);
    sync(db, config);
    expect(listSessions(db)[0]?.model).toBe("gpt-5.6-sol");
    expect(listSessions(db)[0]?.estimated_cost_usd).toBe(before?.estimated_cost_usd);
    expect(listSessions(db, { model: "gpt-5.6-sol" })).toHaveLength(1);

    const fresh = archive();
    writeFileSync(fresh.file, first + failedError);
    sync(fresh.db, fresh.config);
    expect(listSessions(fresh.db)[0]?.model).toBe("gpt-5.6-sol");
    expect(listSessions(fresh.db)[0]?.estimated_cost_usd).toBe(before?.estimated_cost_usd);
    closeDb(fresh.db);
    closeDb(db);
  });

  test("keeps providers and routes when the source is emptied, upgraded, and restored", () => {
    const { db, file, config } = archive();
    const written = jsonl(HEADER, answer(1, "openrouter", 100), answer(2, "openai", 300));
    writeFileSync(file, written);
    sync(db, config);
    const read = () => ({
      messages: messages(db),
      routes: listSessions(db)[0]?.model_routes,
      rows: byDimension(db, "model"),
    });
    const before = read();
    expect(before.messages).toEqual(["openrouter", "openai"]);

    writeFileSync(file, "");
    expect(sync(db, config).failed).toBe(0);
    expect(read()).toEqual(before);
    db.exec("UPDATE ingest_source SET ingest_revision = ingest_revision - 1");
    expect(sync(db, config).failed).toBe(0);
    expect(read()).toEqual(before);

    writeFileSync(file, written + jsonl(answer(3, "openai", 50)));
    expect(sync(db, config).ingested).toBe(1);
    expect(messages(db)).toEqual(["openrouter", "openai", "openai"]);
    expect(breakdown(db)).toEqual([
      ["openai", 1, 350, 35],
      ["openrouter", 0, 100, 10],
    ]);
    closeDb(db);
  });

  test("picks the session's model by its output across every recorded ID", () => {
    const { db, file, config } = archive();
    writeFileSync(
      file,
      jsonl(
        HEADER,
        answer(1, "a", 1_000, { model: "gpt-5.4" }),
        answer(2, "a", 600, { model: "gpt-5.6-sol" }),
        answer(3, "a", 600),
      ),
    );
    sync(db, config);
    expect(listSessions(db)[0]?.model).toBe("gpt-5.6-sol");
    expect(listSessions(db, { model: "GPT-5.6 Sol" })).toHaveLength(1);
    closeDb(db);
  });

  test("a popover's routes add up to its model's tokens and cost", () => {
    const { db, file, config } = archive();
    const models = [
      "claude-haiku-5-5",
      "anthropic/claude-haiku-5.5",
      "openrouter/openai/gpt-5.6-sol",
      "gpt-5.6-sol",
      "example-unpriced",
      undefined,
    ];
    const providers = ["openai", "openrouter", "anthropic", undefined];
    const inputs = [0, 100, 40_000, 90_000, 150_000];
    let seed = 7;
    const pick = <T>(from: readonly T[]): T => {
      seed = (seed * 48_271) % 2_147_483_647;
      return from[seed % from.length] as T;
    };
    for (let index = 0; index < 60; index++) {
      const requests = Array.from({ length: 1 + (index % 8) }, (_, minute) => {
        const input = pick(inputs);
        const cost = { total: pick([0, 0.25]) };
        const usage = { input, output: input / 10, cacheRead: pick([0, 500]), cacheWrite: 0, cost };
        return pick([true, true, true, false])
          ? answer(minute + 1, pick(providers), input, { model: pick(models), usage })
          : {
              type: "message",
              id: `t${minute}`,
              timestamp: at(minute + 1),
              message: { role: "toolResult", toolCallId: "c", content: "ok", usage },
            };
      });
      writeFileSync(
        file.replace("_s1", `_s${index}`),
        jsonl({ ...HEADER, id: `s${index}` }, ...requests),
      );
    }
    expect(sync(db, config)).toMatchObject({ ingested: 60, failed: 0 });

    const rows = byDimension(db, "model");
    const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);
    for (const row of rows) {
      if (row.key === "(unknown)") {
        expect(row.recorded_models).toEqual([]);
        continue;
      }
      const lines = modelRouteLines(row.recorded_models ?? []);
      expect(lines.every(({ tokens, cost }) => tokens >= 0 && cost >= 0)).toBe(true);
      expect(sum(lines.map(({ tokens }) => tokens))).toBe(row.input_tokens + row.output_tokens);
      expect(sum(lines.map(({ cost }) => cost))).toBeCloseTo(row.estimated_cost_usd, 8);
    }
    expect(rows.filter(({ recorded_models: ids }) => (ids?.length ?? 0) > 3)).not.toHaveLength(0);
    const archived = totals(db);
    expect(sum(rows.map((row) => row.input_tokens))).toBe(archived.input_tokens);
    expect(sum(rows.map((row) => row.output_tokens))).toBe(archived.output_tokens);
    expect(sum(rows.map((row) => row.estimated_cost_usd))).toBeCloseTo(
      archived.estimated_cost_usd,
      8,
    );
    closeDb(db);
  });

  test("shows both routes when one model has two recorded IDs", () => {
    const { db, file, config } = archive();
    writeFileSync(
      file,
      jsonl(
        HEADER,
        answer(1, "openai", 300, { model: "gpt-5.6-sol" }),
        answer(2, "openrouter", 100),
      ),
    );
    sync(db, config);
    expect(listSessions(db)[0]?.model_routes).toEqual([
      { model: "gpt-5.6-sol", provider: "openai" },
      { model: MODEL, provider: "openrouter" },
    ]);
    closeDb(db);
  });

  test("lists a provider that answered without usage, but not a failed request", () => {
    const { db, file, config } = archive();
    writeFileSync(
      file,
      jsonl(
        HEADER,
        answer(1, "openrouter", 50),
        answer(2, "openai", 0, { usage: undefined }),
        answer(3, "azure", 0, { content: [], errorMessage: "overloaded" }),
      ),
    );
    sync(db, config);
    expect(providersOf(db)).toEqual(["openrouter", "openai"]);
    expect(breakdown(db)).toEqual([
      ["openai", 0, 0, 0],
      ["openrouter", 1, 50, 5],
    ]);
    closeDb(db);
  });

  test("an upgrade fills in the providers of messages stored compressed", () => {
    const { db, file, config } = archive();
    writeFileSync(file, jsonl(HEADER, answer(1, "a", 100), answer(2, "b", 300)));
    sync(db, config);
    const clean = getSession(db, 1);
    const stored = db.query("SELECT id, raw_meta FROM message").all() as {
      id: number;
      raw_meta: string;
    }[];
    expect(encodeMessageRaw(JSON.stringify(answer(1, "a", 100))).rawMeta).not.toBeNull();
    for (const { id, raw_meta: json } of stored) {
      const older = JSON.parse(json) as { message: { provider?: string } };
      expect(older.message.provider).toBeDefined();
      delete older.message.provider;
      db.query("UPDATE message SET raw_meta = ?2 WHERE id = ?1").run(id, JSON.stringify(older));
    }
    db.exec("UPDATE ingest_source SET ingest_revision = ingest_revision - 1");
    expect(messages(db)).toEqual([null, null]);

    expect(sync(db, config).ingested).toBe(1);
    expect(getSession(db, 1)).toEqual(clean);
    appendFileSync(file, jsonl(answer(3, "c", 50)));
    expect(sync(db, config).failed).toBe(0);
    expect(messages(db)).toEqual(["a", "b", "c"]);
    closeDb(db);
  });

  test("keeps recorded costs with the provider that charged them", () => {
    const { db, file, config } = archive();
    const charged = (minute: number, provider: string, total: number) =>
      answer(minute, provider, 100, {
        model: "example-unpriced",
        usage: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0, cost: { total } },
      });
    writeFileSync(file, jsonl(HEADER, charged(1, "a", 0.3), charged(2, "b", 0.1)));
    sync(db, config);
    const recorded = byDimension(db, "model")[0]?.recorded_models ?? [];
    expect(recorded.map((entry) => entry.provider)).toEqual(["a", "b"]);
    expect(recorded[0]?.estimated_cost_usd).toBeCloseTo(0.3, 10);
    expect(recorded[1]?.estimated_cost_usd).toBeCloseTo(0.1, 10);
    closeDb(db);
  });
});

describe("recorded provider metadata", () => {
  const routes: RouteUsage[] = [];
  const usage = { ...emptyUsage(), input: 10 };
  noteRouteUsage(routes, { model: "a", provider: "openai", usage });
  noteRouteUsage(routes, { model: "a", provider: "openai", usage });
  noteRouteUsage(routes, { model: "a", provider: "azure", usage: null, answered: true });
  noteRouteUsage(routes, { model: "a", provider: "bedrock", usage: null });
  noteRouteUsage(routes, { model: "b", provider: " ", usage });

  const session = (tool: string, provider: unknown, recorded: unknown) => ({
    tool,
    model: "a",
    providers_json: JSON.stringify([provider, recorded]),
  });

  const providers = (from: Parameters<typeof sessionModelRoutes>[0]) =>
    sessionModelRoutes(from, []).map(({ provider }) => provider);

  test("adds up usage per model and provider", () => {
    expect(routes.map(({ model, provider, usage: { input } }) => [model, provider, input])).toEqual(
      [
        ["a", "openai", 20],
        ["a", "azure", 0],
        ["b", null, 10],
      ],
    );
    expect(modelRoutesMeta([], "a")).toEqual({});
    expect(modelRoutesMeta(routes.slice(2), "a")).toEqual({});
  });

  test("keeps a provider that answered without usage, and leaves out one that did not", () => {
    expect(providers(session("pi", null, routes))).toEqual(["openai", "azure"]);
  });

  test("lists every ID of the session's model, and no other model", () => {
    const from = { ...session("pi", null, routes), model: "gpt-5.6-sol" };
    expect(
      sessionModelRoutes(from, ["", "openrouter/openai/gpt-5.6-sol", "gpt-5.6-sol:q4_K_M", "a"]),
    ).toEqual([
      { model: "gpt-5.6-sol", provider: null },
      { model: "openrouter/openai/gpt-5.6-sol", provider: null },
    ]);
    expect(sessionModelRoutes({ ...from, model: null }, ["a"])).toEqual([]);
  });

  test("covers a whole Codex session, but only the session's model elsewhere", () => {
    expect(messageProviders(session("codex", "openai", null))("b", null)).toBe("openai");
    expect(messageProviders(session("opencode", "openrouter", null))("a", null)).toBe("openrouter");
    expect(messageProviders(session("opencode", "openrouter", null))("b", null)).toBeNull();
    expect(messageProviders(session("codex", "openai", null))(null, null)).toBeNull();
  });

  test("reads route usage only from the parsers that write it", () => {
    for (const tool of ["codex", "atif", "claude_code"]) {
      expect(providers(session(tool, null, routes))).toEqual([null]);
    }
  });

  test("reads a session-wide provider only from the sources that record one", () => {
    for (const tool of ["atif", "claude_code", "pi"]) {
      expect(providers(session(tool, "example", null))).toEqual([null]);
      expect(messageProviders(session(tool, "example", null))("a", null)).toBeNull();
    }
    expect(providers(session("codex", "openai", null))).toEqual(["openai"]);
  });

  test("ignores values of the wrong shape", () => {
    for (const bad of [{}, 7, "openai", [null, "a", 7, ["a", "openai"], { model: "a" }]]) {
      expect(providers(session("pi", { name: "openai" }, bad))).toEqual([null]);
    }
    const odd = [{ model: "a", provider: { name: "x" }, usage: { input: "9", output: -1 } }];
    expect(providers(session("pi", null, odd))).toEqual([null]);
  });

  test("malformed metadata in the archive does not break the reads", () => {
    const { db } = archive();
    db.exec(`
      INSERT INTO session(id, tool, source_session_id, model, started_at, is_subagent, raw_meta)
      VALUES
        (1, 'codex', 'a', 'gpt-5.6-sol', '2026-05-03T10:00:00.000Z', 0, '{"model_routes":{}}'),
        (2, 'pi', 'b', 'gpt-5.6-sol', '2026-05-03T10:00:00.000Z', 0,
         '{"model_routes":[{"model":"gpt-5.6-sol","provider":{"name":"x"},"usage":{}}]}');
      INSERT INTO message(session_id, seq, role, model, raw)
      VALUES (2, 0, 'assistant', 'gpt-5.6-sol', '{"message":{"provider":{"name":"x"}}}');
    `);
    expect(listSessions(db).map((row) => row.model_routes)).toEqual([
      [{ model: "gpt-5.6-sol", provider: null }],
      [{ model: "gpt-5.6-sol", provider: null }],
    ]);
    expect(breakdown(db)).toEqual([[null, 2, 0, 0]]);
    expect(getSession(db, 2)?.messages.map((message) => message.model_provider)).toEqual([null]);
    db.exec("UPDATE session SET raw_meta = 'not json' WHERE id = 2");
    expect(breakdown(db)).toEqual([[null, 2, 0, 0]]);
    db.exec("UPDATE message SET raw = 'not json'");
    expect(listSessions(db).map((row) => row.model_provider)).toEqual([null, null]);
    expect(getSession(db, 2)?.messages.map((message) => message.model_provider)).toEqual([null]);
    closeDb(db);
  });
});
