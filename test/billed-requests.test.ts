import type { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { defaultPricing, estimateCost } from "../src/cost.ts";
import { closeDb, openDb } from "../src/db.ts";
import { type IngestConfig, sync, upsertSession } from "../src/ingest.ts";
import type { TokenUsage } from "../src/model.ts";
import { setSessionUserState } from "../src/session-user-state.ts";
import { parseClaudeSession } from "../src/sources/claude.ts";
import { materializeSessionEconomics } from "../src/token-economics.ts";

const workDir = mkdtempSync(join(tmpdir(), "decant-billed-requests-test-"));
afterAll(() => rmSync(workDir, { recursive: true, force: true }));

let caseCounter = 0;
function freshCase(): { db: Database; config: IngestConfig; dir: string } {
  caseCounter += 1;
  const dir = join(workDir, `case-${caseCounter}`);
  mkdirSync(dir, { recursive: true });
  return {
    db: openDb(join(dir, "archive.db")),
    config: { claudeDir: join(dir, "claude"), codexDir: join(dir, "codex") },
    dir,
  };
}

const MODEL = "claude-sonnet-5";
const ORIGINAL = "aaaaaaaa-0000-4000-8000-000000000001";
const BRANCH = "bbbbbbbb-0000-4000-8000-000000000002";
const SECOND_BRANCH = "cccccccc-0000-4000-8000-000000000003";
const COPY_OF_SECOND_COPY = "dddddddd-0000-4000-8000-000000000004";
const COPY_OF_FIRST_COPY = "eeeeeeee-0000-4000-8000-000000000005";
const FIRST_COPY_OF_MISSING_ORIGINAL = "ffffffff-0000-4000-8000-000000000006";
const SECOND_ORIGINAL = "99999999-0000-4000-8000-000000000007";

interface Turn {
  id: string;
  prompt: string;
  at: string;
  input: number;
  output: number;
  thinking?: boolean;
  cacheCreation?: number;
  cacheCreation1h?: number;
}

const FIRST: Turn = {
  id: "1",
  prompt: "Summarize the README.",
  at: "2026-11-01T10:00:00.000Z",
  input: 1_000,
  output: 2_000,
};
const SECOND: Turn = {
  id: "2",
  prompt: "Now list the open questions.",
  at: "2026-11-01T10:05:00.000Z",
  input: 1_000,
  output: 500,
};
const THIRD: Turn = {
  id: "3",
  prompt: "Draft the changelog entry.",
  at: "2026-11-01T10:20:00.000Z",
  input: 3_000,
  output: 700,
};
const FOURTH: Turn = {
  id: "4",
  prompt: "Write the release note.",
  at: "2026-11-01T10:30:00.000Z",
  input: 4_000,
  output: 900,
};

/** One prompt and its reply, written the way Claude Code journals them. A copy
 * in a branched session differs only in `sessionId`, plus `forkedFrom` when
 * `/branch` made it. */
function turn(session: string, t: Turn, forkedFrom?: string): object[] {
  const marker = forkedFrom == null ? {} : { forkedFrom: { sessionId: forkedFrom } };
  return [
    {
      type: "user",
      uuid: `u${t.id}`,
      sessionId: session,
      timestamp: t.at,
      cwd: "/work/repro",
      message: { role: "user", content: t.prompt },
      ...(forkedFrom == null
        ? {}
        : { forkedFrom: { sessionId: forkedFrom, messageUuid: `u${t.id}` } }),
    },
    {
      type: "assistant",
      uuid: `a${t.id}`,
      parentUuid: `u${t.id}`,
      sessionId: session,
      timestamp: t.at.replace(":00.000Z", ":05.000Z"),
      requestId: `req_${t.id}`,
      message: {
        id: `msg_${t.id}`,
        role: "assistant",
        model: MODEL,
        stop_reason: "end_turn",
        usage: {
          input_tokens: t.input,
          output_tokens: t.output,
          ...(t.cacheCreation == null
            ? {}
            : {
                cache_creation_input_tokens: t.cacheCreation,
                cache_creation: {
                  ephemeral_5m_input_tokens: t.cacheCreation - (t.cacheCreation1h ?? 0),
                  ephemeral_1h_input_tokens: t.cacheCreation1h ?? 0,
                },
              }),
        },
        content: [
          ...(t.thinking === true ? [{ type: "thinking", thinking: "Considering." }] : []),
          { type: "text", text: `Reply ${t.id}.` },
        ],
      },
      ...(forkedFrom == null
        ? {}
        : { forkedFrom: { ...marker.forkedFrom, messageUuid: `a${t.id}` } }),
    },
  ];
}

function jsonl(records: object[]): string {
  return `${records.map((record) => JSON.stringify(record)).join("\n")}\n`;
}

/** `claude --resume <id> --fork-session`: new records first, stamped when the
 * fork was made, then the copied history with its original timestamps. */
function forkSessionTranscript(
  copied: Turn[],
  own: Turn[],
  session = BRANCH,
  forkedAt = "2026-11-01T10:04:00.000Z",
): string {
  return jsonl([
    { type: "mode", mode: "default", sessionId: session, timestamp: forkedAt },
    ...copied.flatMap((t) => turn(session, t)),
    ...own.flatMap((t) => turn(session, t)),
  ]);
}

/** `/branch`: the copied history comes first and every copied record names the
 * session it came from. */
function branchTranscript(copied: Turn[], own: Turn[], session = BRANCH, from = ORIGINAL): string {
  return jsonl([
    ...copied.flatMap((t) => turn(session, t, from)),
    ...own.flatMap((t) => turn(session, t)),
  ]);
}

function originalTranscript(turns: Turn[]): string {
  return jsonl(turns.flatMap((t) => turn(ORIGINAL, t)));
}

function write(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function sourcePath(config: IngestConfig, session: string): string {
  return join(config.claudeDir, "proj", `${session}.jsonl`);
}

function usage(...turns: Turn[]): TokenUsage {
  return {
    input: turns.reduce((sum, t) => sum + t.input, 0),
    output: turns.reduce((sum, t) => sum + t.output, 0),
    cacheRead: 0,
    cacheCreation: 0,
    cacheCreation1h: 0,
    reasoning: 0,
  };
}

function cost(...turns: Turn[]): number {
  return estimateCost(MODEL, usage(...turns), defaultPricing());
}

interface Stored {
  input: number;
  output: number;
  cost: number;
  messages: number;
  billed: number;
  model_input: number;
  model_output: number;
  requests: number;
}

function stored(db: Database, session: string): Stored {
  return db
    .query(
      `SELECT s.total_input_tokens AS input, s.total_output_tokens AS output,
              s.estimated_cost_usd AS cost, s.message_count AS messages,
              (SELECT COUNT(*) FROM message m
                WHERE m.session_id = s.id AND m.output_tokens IS NOT NULL) AS billed,
              (SELECT SUM(u.input_tokens) FROM session_model_usage u
                WHERE u.session_id = s.id) AS model_input,
              (SELECT SUM(u.output_tokens) FROM session_model_usage u
                WHERE u.session_id = s.id) AS model_output,
              (SELECT SUM(u.requests) FROM session_model_usage u
                WHERE u.session_id = s.id) AS requests
         FROM session s WHERE s.source_session_id = ?1`,
    )
    .get(session) as Stored;
}

function expectBilled(db: Database, session: string, messages: number, ...turns: Turn[]): void {
  const row = stored(db, session);
  const expected = usage(...turns);
  expect({ ...row, cost: undefined }).toEqual({
    input: expected.input,
    output: expected.output,
    cost: undefined,
    messages,
    billed: turns.length,
    model_input: expected.input,
    model_output: expected.output,
    requests: turns.length,
  });
  expect(row.cost).toBeCloseTo(cost(...turns), 12);
}

function archiveTotals(db: Database): { input: number; output: number; cost: number } {
  return db
    .query(
      `SELECT SUM(total_input_tokens) AS input, SUM(total_output_tokens) AS output,
              SUM(estimated_cost_usd) AS cost
         FROM session`,
    )
    .get() as { input: number; output: number; cost: number };
}

function ingest(db: Database, session: string, content: string): void {
  upsertSession(db, parseClaudeSession(session, content), `/x/${session}.jsonl`, 1, 2);
}

function estimate(db: Database, session: string): number {
  return (
    db
      .query("SELECT est_reasoning_tokens AS n FROM session WHERE source_session_id = ?1")
      .get(session) as { n: number }
  ).n;
}

function storeAsAReleaseThatBilledTheCopiedTurnTwice(db: Database): void {
  db.exec(`
    DELETE FROM billed_request;
    DELETE FROM unbilled_request;
    UPDATE message
       SET input_tokens = json_extract(raw, '$.message.usage.input_tokens'),
           output_tokens = json_extract(raw, '$.message.usage.output_tokens')
     WHERE role = 'assistant';
    UPDATE session
       SET total_input_tokens = 2000, total_output_tokens = 2500
     WHERE source_session_id = '${BRANCH}';
    UPDATE session_model_usage SET format_version = 2;
  `);
}

function remove(db: Database, session: string): void {
  const row = db.query("SELECT id FROM session WHERE source_session_id = ?1").get(session) as {
    id: number;
  };
  expect(setSessionUserState(db, row.id, "deleted")).toBe(true);
}

function archiveState(db: Database): Record<string, unknown[]> {
  return {
    sessions: db
      .query(
        `SELECT source_session_id, total_input_tokens, total_output_tokens,
                total_cache_read_tokens, total_cache_creation_tokens,
                total_cache_creation_1h_tokens, est_reasoning_tokens, estimated_cost_usd
           FROM session ORDER BY source_session_id`,
      )
      .all(),
    models: db
      .query(
        `SELECT s.source_session_id, u.model, u.tier, u.requests, u.input_tokens,
                u.output_tokens, u.cache_read_tokens, u.cache_creation_tokens,
                u.cache_creation_1h_tokens
           FROM session_model_usage u JOIN session s ON s.id = u.session_id
          ORDER BY 1, 2, 3`,
      )
      .all(),
    billedMessages: db
      .query(
        `SELECT s.source_session_id, m.seq, m.input_tokens, m.output_tokens,
                m.cache_creation_tokens
           FROM message m JOIN session s ON s.id = m.session_id
          WHERE m.output_tokens IS NOT NULL
          ORDER BY 1, 2`,
      )
      .all(),
    billed: db
      .query(
        `SELECT b.request_id, s.source_session_id
           FROM billed_request b JOIN session s ON s.id = b.session_id
          ORDER BY 1`,
      )
      .all(),
    unbilled: db
      .query(
        `SELECT s.source_session_id, u.request_id, u.input_tokens, u.output_tokens,
                u.cache_creation_tokens, u.cache_creation_1h_tokens, u.totals_reduced
           FROM unbilled_request u JOIN session s ON s.id = u.session_id
          ORDER BY 1, 2`,
      )
      .all(),
  };
}

function stateOf(...sources: [string, string][]): Record<string, unknown[]> {
  const { db } = freshCase();
  for (const [session, content] of sources) {
    ingest(db, session, content);
  }
  const state = archiveState(db);
  closeDb(db);
  return state;
}

function permutations<T>(items: readonly T[]): T[][] {
  if (items.length <= 1) {
    return [[...items]];
  }
  return items.flatMap((item, index) =>
    permutations([...items.slice(0, index), ...items.slice(index + 1)]).map((rest) => [
      item,
      ...rest,
    ]),
  );
}

function branchAlone(session: string, content: string): Stored & { estimate: number } {
  const { db } = freshCase();
  ingest(db, session, content);
  const row = { ...stored(db, session), estimate: estimate(db, session) };
  closeDb(db);
  return row;
}

describe("requests copied into a branched Claude Code session", () => {
  test("a --fork-session copy is not billed again", () => {
    const { db, config } = freshCase();
    write(sourcePath(config, ORIGINAL), originalTranscript([FIRST]));
    sync(db, config);
    write(sourcePath(config, BRANCH), forkSessionTranscript([FIRST], [SECOND]));
    sync(db, config);

    expectBilled(db, ORIGINAL, 2, FIRST);
    expectBilled(db, BRANCH, 4, SECOND);
    const totals = archiveTotals(db);
    expect(totals).toMatchObject({ input: 2_000, output: 2_500 });
    expect(totals.cost).toBeCloseTo(cost(FIRST, SECOND), 12);

    expect(sync(db, config).ingested).toBe(0);
    expectBilled(db, ORIGINAL, 2, FIRST);
    expectBilled(db, BRANCH, 4, SECOND);
    closeDb(db);
  });

  test("a /branch copy is not billed again", () => {
    const { db } = freshCase();
    ingest(db, ORIGINAL, originalTranscript([FIRST, SECOND]));
    ingest(db, BRANCH, branchTranscript([FIRST, SECOND], [THIRD]));

    expectBilled(db, ORIGINAL, 4, FIRST, SECOND);
    expectBilled(db, BRANCH, 6, THIRD);
    closeDb(db);
  });

  test("a turn whose original is not in the archive stays billed", () => {
    const { db } = freshCase();
    ingest(db, BRANCH, branchTranscript([FIRST], [SECOND]));

    expectBilled(db, BRANCH, 4, FIRST, SECOND);
    closeDb(db);
  });

  test("each turn counts once whichever transcript is read first", () => {
    const { db } = freshCase();
    ingest(db, BRANCH, forkSessionTranscript([FIRST], [SECOND]));
    ingest(db, ORIGINAL, originalTranscript([FIRST]));

    const totals = archiveTotals(db);
    expect(totals).toMatchObject({ input: 2_000, output: 2_500 });
    expect(totals.cost).toBeCloseTo(cost(FIRST, SECOND), 12);
    closeDb(db);
  });

  test("an original read after its --fork-session copy takes the turn back", () => {
    const { db } = freshCase();
    ingest(db, BRANCH, forkSessionTranscript([FIRST], [SECOND]));
    ingest(db, ORIGINAL, originalTranscript([FIRST]));

    expectBilled(db, ORIGINAL, 2, FIRST);
    expectBilled(db, BRANCH, 4, SECOND);
    closeDb(db);
  });

  test("an original read after its /branch copy takes the turn back", () => {
    const { db } = freshCase();
    ingest(db, BRANCH, branchTranscript([FIRST], [SECOND]));
    ingest(db, ORIGINAL, originalTranscript([FIRST]));

    expectBilled(db, ORIGINAL, 2, FIRST);
    expectBilled(db, BRANCH, 4, SECOND);
    closeDb(db);
  });

  test("the earlier of two --fork-session copies keeps a turn in either order", () => {
    const sources: [string, string][] = [
      [BRANCH, forkSessionTranscript([FIRST], [SECOND])],
      [
        SECOND_BRANCH,
        forkSessionTranscript([FIRST], [THIRD], SECOND_BRANCH, "2026-11-01T10:10:00.000Z"),
      ],
    ];
    for (const order of [sources, [...sources].reverse()]) {
      const { db } = freshCase();
      for (const [session, content] of order) {
        ingest(db, session, content);
      }
      expectBilled(db, BRANCH, 4, FIRST, SECOND);
      expectBilled(db, SECOND_BRANCH, 4, THIRD);
      closeDb(db);
    }
  });

  test("a /branch copy keeps a turn over a branch made from it in either order", () => {
    const sources: [string, string][] = [
      [BRANCH, branchTranscript([FIRST], [SECOND])],
      [SECOND_BRANCH, branchTranscript([FIRST, SECOND], [THIRD], SECOND_BRANCH, BRANCH)],
    ];
    for (const order of [sources, [...sources].reverse()]) {
      const { db } = freshCase();
      for (const [session, content] of order) {
        ingest(db, session, content);
      }
      expectBilled(db, BRANCH, 4, FIRST, SECOND);
      expectBilled(db, SECOND_BRANCH, 6, THIRD);
      closeDb(db);
    }
  });

  test("the original keeps its turns when it grows after the branch", () => {
    const { db, config } = freshCase();
    const original = sourcePath(config, ORIGINAL);
    write(original, originalTranscript([FIRST]));
    sync(db, config);
    write(sourcePath(config, BRANCH), forkSessionTranscript([FIRST], [SECOND]));
    sync(db, config);

    appendFileSync(original, jsonl(turn(ORIGINAL, THIRD)));
    utimesSync(original, new Date(), new Date(Date.now() + 5_000));
    expect(sync(db, config).ingested).toBe(1);

    expectBilled(db, ORIGINAL, 4, FIRST, THIRD);
    expectBilled(db, BRANCH, 4, SECOND);
    closeDb(db);
  });

  test("a branch that grows stays free of the copied turns", () => {
    const { db, config } = freshCase();
    write(sourcePath(config, ORIGINAL), originalTranscript([FIRST]));
    const branch = sourcePath(config, BRANCH);
    write(branch, forkSessionTranscript([FIRST], [SECOND]));
    sync(db, config);

    appendFileSync(branch, jsonl(turn(BRANCH, THIRD)));
    utimesSync(branch, new Date(), new Date(Date.now() + 5_000));
    expect(sync(db, config).ingested).toBe(1);

    expectBilled(db, ORIGINAL, 2, FIRST);
    expectBilled(db, BRANCH, 6, SECOND, THIRD);
    closeDb(db);
  });

  test("sessions stored before the fix are corrected from their archived rows", () => {
    const { db, config, dir } = freshCase();
    write(sourcePath(config, ORIGINAL), originalTranscript([FIRST]));
    sync(db, config);
    write(sourcePath(config, BRANCH), forkSessionTranscript([FIRST], [SECOND]));
    sync(db, config);

    storeAsAReleaseThatBilledTheCopiedTurnTwice(db);
    rmSync(join(dir, "claude"), { recursive: true });

    expect(sync(db, config).ingested).toBe(0);
    expectBilled(db, ORIGINAL, 2, FIRST);
    expectBilled(db, BRANCH, 4, SECOND);
    expect(sync(db, config).repriced).toBeUndefined();

    remove(db, ORIGINAL);
    expectBilled(db, BRANCH, 4, FIRST, SECOND);
    closeDb(db);
  });

  const replyWithoutUsage = (): object[] => {
    const [prompt, reply] = turn(BRANCH, SECOND) as [object, { message: object }];
    return [
      prompt,
      { ...reply, message: { ...reply.message, usage: undefined } },
      {
        type: "result",
        uuid: "r1",
        sessionId: BRANCH,
        timestamp: "2026-11-01T10:06:00.000Z",
        usage: { input_tokens: 1_000, output_tokens: 200 },
      },
    ];
  };
  const thinkingReply = (): object[] => turn(BRANCH, { ...SECOND, thinking: true });

  for (const [name, own, storedEstimate] of [
    ["the reasoning of a copied retry", replyWithoutUsage, 30],
    ["none of its own reasoning", thinkingReply, 0],
  ] as const) {
    for (const [format, sources] of [
      [4, "kept"],
      [4, "gone"],
      [5, "kept"],
      [5, "gone"],
    ] as const) {
      test(`a fork stored with ${name} matches a clean read after an upgrade from format ${format}, sources ${sources}`, () => {
        const { db, config, dir } = freshCase();
        const copied = { ...FIRST, thinking: true };
        const [prompt, reply] = turn(BRANCH, copied, ORIGINAL) as [object, { message: object }];
        const [, partial] = turn(BRANCH, { ...copied, output: 30 }, ORIGINAL) as [
          object,
          { message: object },
        ];
        const history = [
          prompt,
          { ...partial, message: { ...partial.message, id: "msg_1_partial" } },
          reply,
        ];
        const original = history.map((record) => ({
          ...record,
          sessionId: ORIGINAL,
          forkedFrom: undefined,
        }));
        write(sourcePath(config, ORIGINAL), jsonl(original));
        write(sourcePath(config, BRANCH), jsonl([...history, ...own()]));
        sync(db, config);
        const derived = () =>
          db
            .query(
              `SELECT s.id, s.est_reasoning_tokens, e.vector_json
                 FROM session s JOIN session_economics e ON e.session_id = s.id
                ORDER BY s.id`,
            )
            .all();
        const clean = derived();

        const { id } = db
          .query("SELECT id FROM session WHERE source_session_id = ?1")
          .get(BRANCH) as { id: number };
        db.query("UPDATE session SET est_reasoning_tokens = ?2 WHERE id = ?1").run(
          id,
          storedEstimate,
        );
        materializeSessionEconomics(db, id);
        db.query("UPDATE session_model_usage SET format_version = ?1").run(format);
        expect(derived()).not.toEqual(clean);
        if (sources === "gone") {
          rmSync(join(dir, "claude"), { recursive: true });
        }

        expect(sync(db, config).ingested).toBe(0);
        expect(derived()).toEqual(clean);
        closeDb(db);
      });
    }
  }

  test("a result record that covers the copied history loses it too", () => {
    const { db } = freshCase();
    ingest(db, ORIGINAL, originalTranscript([FIRST]));
    ingest(
      db,
      BRANCH,
      forkSessionTranscript([FIRST], [SECOND]) +
        jsonl([{ type: "result", usage: { input_tokens: 2_000, output_tokens: 2_500 } }]),
    );

    expectBilled(db, BRANCH, 4, SECOND);
    closeDb(db);
  });

  test("a result record for the new run alone is kept as recorded", () => {
    const { db } = freshCase();
    ingest(db, ORIGINAL, originalTranscript([FIRST]));
    ingest(
      db,
      BRANCH,
      forkSessionTranscript([FIRST], [SECOND]) +
        jsonl([{ type: "result", usage: { input_tokens: 1_000, output_tokens: 500 } }]),
    );

    expectBilled(db, BRANCH, 4, SECOND);
    closeDb(db);
  });

  test("the reasoning estimate shrinks with the output that left", () => {
    const { db } = freshCase();
    const thinking: Turn = { ...FIRST, thinking: true };
    ingest(db, ORIGINAL, originalTranscript([thinking]));
    ingest(db, BRANCH, forkSessionTranscript([thinking], [{ ...SECOND, thinking: true }]));

    expect(estimate(db, ORIGINAL)).toBeGreaterThan(1_900);
    expect(estimate(db, BRANCH)).toBeGreaterThan(400);
    expect(estimate(db, BRANCH)).toBeLessThanOrEqual(500);
    closeDb(db);
  });

  test("a copied turn's thinking leaves the branch with it", () => {
    const { db } = freshCase();
    const thinking: Turn = { ...FIRST, thinking: true };
    ingest(db, ORIGINAL, originalTranscript([thinking]));
    ingest(db, BRANCH, forkSessionTranscript([thinking], [SECOND]));

    expect(estimate(db, ORIGINAL)).toBe(FIRST.output - 2);
    expect(estimate(db, BRANCH)).toBe(0);
    closeDb(db);
  });

  test("a branch's own thinking stays when the copied turn had none", () => {
    const { db } = freshCase();
    ingest(db, ORIGINAL, originalTranscript([FIRST]));
    ingest(db, BRANCH, forkSessionTranscript([FIRST], [{ ...SECOND, thinking: true }]));

    expect(estimate(db, ORIGINAL)).toBe(0);
    expect(estimate(db, BRANCH)).toBe(SECOND.output - 2);
    closeDb(db);
  });

  test("two /branch copies of a missing original keep a turn in the same one in either order", () => {
    const sources: [string, string][] = [
      [SECOND_BRANCH, branchTranscript([FIRST], [THIRD], SECOND_BRANCH, ORIGINAL)],
      [BRANCH, branchTranscript([FIRST], [SECOND], BRANCH, ORIGINAL)],
    ];
    for (const order of [sources, [...sources].reverse()]) {
      const { db } = freshCase();
      for (const [session, content] of order) {
        ingest(db, session, content);
      }
      expectBilled(db, BRANCH, 4, FIRST, SECOND);
      expectBilled(db, SECOND_BRANCH, 4, THIRD);
      closeDb(db);
    }
  });

  test("deleting the original bills the copy again while its source is still there", () => {
    const { db, config } = freshCase();
    write(sourcePath(config, ORIGINAL), originalTranscript([FIRST]));
    write(sourcePath(config, BRANCH), forkSessionTranscript([FIRST], [SECOND]));
    sync(db, config);
    expectBilled(db, BRANCH, 4, SECOND);

    remove(db, ORIGINAL);
    expectBilled(db, BRANCH, 4, FIRST, SECOND);
    expect(sync(db, config).ingested).toBe(0);
    expectBilled(db, BRANCH, 4, FIRST, SECOND);
    expect(db.query("SELECT COUNT(*) AS n FROM unbilled_request").get()).toEqual({ n: 0 });
    closeDb(db);
  });

  const branches: [string, string][] = [
    ["--fork-session", forkSessionTranscript([FIRST], [{ ...SECOND, thinking: true }])],
    ["/branch", branchTranscript([{ ...FIRST, thinking: true }], [SECOND])],
    [
      "--fork-session with a result record for the whole transcript",
      forkSessionTranscript([FIRST], [SECOND]) +
        jsonl([{ type: "result", usage: { input_tokens: 2_000, output_tokens: 2_500 } }]),
    ],
    [
      "--fork-session with a result record for the new run alone",
      forkSessionTranscript([FIRST], [SECOND]) +
        jsonl([{ type: "result", usage: { input_tokens: 1_000, output_tokens: 500 } }]),
    ],
  ];
  for (const [kind, content] of branches) {
    test(`deleting the original restores a ${kind} copy from stored rows in either order`, () => {
      const alone = branchAlone(BRANCH, content);
      const sources: [string, string][] = [
        [ORIGINAL, originalTranscript([{ ...FIRST, thinking: true }])],
        [BRANCH, content],
      ];
      for (const order of [sources, [...sources].reverse()]) {
        const { db } = freshCase();
        for (const [session, transcript] of order) {
          ingest(db, session, transcript);
        }
        expect(stored(db, BRANCH).billed).toBe(1);

        remove(db, ORIGINAL);
        expect({ ...stored(db, BRANCH), estimate: estimate(db, BRANCH) }).toEqual(alone);
        const totals = archiveTotals(db);
        expect(totals).toMatchObject({ input: alone.input, output: alone.output });
        expect(totals.cost).toBeCloseTo(alone.cost, 12);
        closeDb(db);
      }
    });
  }

  test("a result record for the new run alone is not inflated when the copy is restored", () => {
    const { db } = freshCase();
    ingest(db, ORIGINAL, originalTranscript([FIRST]));
    ingest(
      db,
      BRANCH,
      forkSessionTranscript([FIRST], [SECOND]) +
        jsonl([{ type: "result", usage: { input_tokens: 1_000, output_tokens: 500 } }]),
    );

    remove(db, ORIGINAL);
    const row = stored(db, BRANCH);
    expect(row).toMatchObject({ input: 1_000, output: 500, billed: 2, requests: 2 });
    expect(row).toMatchObject({ model_input: 1_000, model_output: 500 });
    closeDb(db);
  });

  test("deleting the original hands a turn to the copy the others were made from", () => {
    const sources: [string, string][] = [
      [ORIGINAL, originalTranscript([FIRST])],
      [SECOND_BRANCH, branchTranscript([FIRST, SECOND], [THIRD], SECOND_BRANCH, BRANCH)],
      [BRANCH, branchTranscript([FIRST], [SECOND])],
    ];
    for (const order of [sources, [...sources].reverse()]) {
      const { db } = freshCase();
      for (const [session, content] of order) {
        ingest(db, session, content);
      }
      remove(db, ORIGINAL);
      expectBilled(db, BRANCH, 4, FIRST, SECOND);
      expectBilled(db, SECOND_BRANCH, 6, THIRD);
      closeDb(db);
    }
  });

  test("a chain of /branch copies bills a turn in its first copy in every read order", () => {
    const thirdCopy: [string, string] = [
      COPY_OF_SECOND_COPY,
      branchTranscript([FIRST], [FOURTH], COPY_OF_SECOND_COPY, COPY_OF_FIRST_COPY),
    ];
    const secondCopy: [string, string] = [
      COPY_OF_FIRST_COPY,
      branchTranscript([FIRST], [THIRD], COPY_OF_FIRST_COPY, FIRST_COPY_OF_MISSING_ORIGINAL),
    ];
    const firstCopy: [string, string] = [
      FIRST_COPY_OF_MISSING_ORIGINAL,
      branchTranscript([FIRST], [SECOND], FIRST_COPY_OF_MISSING_ORIGINAL, ORIGINAL),
    ];
    const orders = permutations([thirdCopy, secondCopy, firstCopy]);
    expect(orders).toHaveLength(6);
    const settled = stateOf(firstCopy, secondCopy, thirdCopy);
    const withoutFirstCopy = stateOf(secondCopy, thirdCopy);
    for (const order of orders) {
      const { db } = freshCase();
      for (const [session, content] of order) {
        ingest(db, session, content);
      }
      expectBilled(db, FIRST_COPY_OF_MISSING_ORIGINAL, 4, FIRST, SECOND);
      expectBilled(db, COPY_OF_FIRST_COPY, 4, THIRD);
      expectBilled(db, COPY_OF_SECOND_COPY, 4, FOURTH);
      expect(archiveState(db)).toEqual(settled);

      remove(db, FIRST_COPY_OF_MISSING_ORIGINAL);
      expectBilled(db, COPY_OF_FIRST_COPY, 4, FIRST, THIRD);
      expectBilled(db, COPY_OF_SECOND_COPY, 4, FOURTH);
      expect(archiveState(db)).toEqual(withoutFirstCopy);
      closeDb(db);
    }
  });

  test("a restored copy gets back only the one-hour cache writes its totals lost", () => {
    const cached: Turn = { ...FIRST, cacheCreation: 100, cacheCreation1h: 100 };
    const branch: [string, string] = [
      BRANCH,
      forkSessionTranscript([cached], [SECOND]) +
        jsonl([
          {
            type: "result",
            usage: { input_tokens: 2_000, output_tokens: 2_500, cache_creation_input_tokens: 100 },
          },
        ]),
    ];
    const alone = stateOf(branch);
    expect(alone.sessions).toMatchObject([
      { total_cache_creation_tokens: 100, total_cache_creation_1h_tokens: 0 },
    ]);
    const original: [string, string] = [ORIGINAL, originalTranscript([cached])];
    for (const order of [
      [original, branch],
      [branch, original],
    ]) {
      const { db } = freshCase();
      for (const [session, content] of order) {
        ingest(db, session, content);
      }
      expect(stored(db, BRANCH).billed).toBe(1);

      remove(db, ORIGINAL);
      expect(archiveState(db)).toEqual(alone);
      closeDb(db);
    }
  });

  const fromOriginal: Turn = {
    id: "5",
    prompt: "Check the build.",
    at: "2026-11-01T09:00:00.000Z",
    input: 1_000,
    output: 1_000,
  };
  const fromSecondOriginal: Turn = {
    id: "6",
    prompt: "Check the tests.",
    at: "2026-11-01T09:30:00.000Z",
    input: 1_000,
    output: 1_000,
  };
  const branchOwn: Turn = {
    id: "7",
    prompt: "Fix the failing test.",
    at: "2026-11-01T10:10:00.000Z",
    input: 1_000,
    output: 1_000,
  };
  function twoOriginals(first: Turn, second: Turn): [string, string][] {
    return [
      [ORIGINAL, jsonl(turn(ORIGINAL, first))],
      [SECOND_ORIGINAL, jsonl(turn(SECOND_ORIGINAL, second))],
    ];
  }

  test("totals that never covered every reply stay as recorded in every read order", () => {
    const branch: [string, string] = [
      BRANCH,
      forkSessionTranscript([fromOriginal, fromSecondOriginal], [branchOwn]) +
        jsonl([{ type: "result", usage: { input_tokens: 2_000, output_tokens: 2_000 } }]),
    ];
    const sources = [...twoOriginals(fromOriginal, fromSecondOriginal), branch];
    const settled = stateOf(...sources);
    expect(settled.sessions).toContainEqual(
      expect.objectContaining({
        source_session_id: BRANCH,
        total_input_tokens: 2_000,
        total_output_tokens: 2_000,
      }),
    );
    const orders = permutations(sources);
    expect(orders).toHaveLength(6);
    for (const order of orders) {
      const { db } = freshCase();
      for (const [session, content] of order) {
        ingest(db, session, content);
      }
      expect(archiveState(db)).toEqual(settled);
      closeDb(db);
    }
  });

  test("restoring copies in either order gives back the one-hour writes their totals lost", () => {
    const cached: Turn = { ...fromOriginal, cacheCreation: 100 };
    const branch: [string, string] = [
      BRANCH,
      forkSessionTranscript([cached, fromSecondOriginal], [branchOwn]) +
        jsonl([
          {
            type: "result",
            usage: {
              input_tokens: 3_000,
              output_tokens: 3_000,
              cache_creation_input_tokens: 100,
              cache_creation: { ephemeral_1h_input_tokens: 100 },
            },
          },
        ]),
    ];
    const alone = stateOf(branch);
    expect(alone.sessions).toMatchObject([
      { total_cache_creation_tokens: 100, total_cache_creation_1h_tokens: 100 },
    ]);
    const sources = [...twoOriginals(cached, fromSecondOriginal), branch];
    for (const order of permutations(sources)) {
      for (const removals of [
        [ORIGINAL, SECOND_ORIGINAL],
        [SECOND_ORIGINAL, ORIGINAL],
      ]) {
        const { db } = freshCase();
        for (const [session, content] of order) {
          ingest(db, session, content);
        }
        expect(stored(db, BRANCH).billed).toBe(1);
        for (const session of removals) {
          remove(db, session);
        }
        expect(archiveState(db)).toEqual(alone);
        closeDb(db);
      }
    }
  });

  for (const branchSource of ["kept", "removed"]) {
    test(`an original rewritten without a shared turn hands it to the copy (branch source ${branchSource})`, () => {
      const { db, config } = freshCase();
      const original = sourcePath(config, ORIGINAL);
      const branch = sourcePath(config, BRANCH);
      const branchContent = forkSessionTranscript([FIRST], [THIRD]);
      write(original, originalTranscript([FIRST, SECOND]));
      write(branch, branchContent);
      sync(db, config);
      expectBilled(db, BRANCH, 4, THIRD);

      if (branchSource === "removed") {
        rmSync(branch);
      }
      write(original, originalTranscript([SECOND]));
      utimesSync(original, new Date(), new Date(Date.now() + 5_000));
      expect(sync(db, config).ingested).toBe(1);

      expectBilled(db, ORIGINAL, 2, SECOND);
      expectBilled(db, BRANCH, 4, FIRST, THIRD);
      expect(archiveState(db)).toEqual(
        stateOf([ORIGINAL, originalTranscript([SECOND])], [BRANCH, branchContent]),
      );
      closeDb(db);
    });
  }

  test("deleting a copy leaves the original's billing alone", () => {
    const { db } = freshCase();
    ingest(db, ORIGINAL, originalTranscript([FIRST]));
    ingest(db, BRANCH, forkSessionTranscript([FIRST], [SECOND]));

    remove(db, BRANCH);
    expectBilled(db, ORIGINAL, 2, FIRST);
    expect(db.query("SELECT COUNT(*) AS n FROM unbilled_request").get()).toEqual({ n: 0 });
    closeDb(db);
  });

  describe("a reply recorded under two request IDs", () => {
    const REPEATED: Turn = { ...FIRST, output: 2_400 };

    function repeatedReply(session: string, forkedFrom?: string): string {
      const [, reply] = turn(session, REPEATED, forkedFrom);
      return jsonl([{ ...reply, uuid: "a1-again", requestId: "req_1_again" }]);
    }

    const original = originalTranscript([FIRST]) + repeatedReply(ORIGINAL);
    const branch =
      branchTranscript([FIRST], []) + repeatedReply(BRANCH, ORIGINAL) + jsonl(turn(BRANCH, SECOND));

    test("leaves the branch whole, whichever transcript is read first", () => {
      const sources: [string, string][] = [
        [ORIGINAL, original],
        [BRANCH, branch],
      ];
      for (const order of permutations(sources)) {
        const { db } = freshCase();
        for (const [session, content] of order) {
          ingest(db, session, content);
        }
        expectBilled(db, ORIGINAL, 3, FIRST, REPEATED);
        expectBilled(db, BRANCH, 5, SECOND);
        closeDb(db);
      }
    });

    test("leaves the branch whole when the original holds it under one request ID", () => {
      const sources: [string, string][] = [
        [ORIGINAL, originalTranscript([FIRST])],
        [BRANCH, branch],
      ];
      for (const order of permutations(sources)) {
        const { db } = freshCase();
        for (const [session, content] of order) {
          ingest(db, session, content);
        }
        expectBilled(db, ORIGINAL, 2, FIRST);
        expectBilled(db, BRANCH, 5, SECOND);
        closeDb(db);
      }
    });

    test("returns to the branch whole when the original is deleted", () => {
      const { db } = freshCase();
      ingest(db, ORIGINAL, original);
      ingest(db, BRANCH, branch);

      remove(db, ORIGINAL);
      expectBilled(db, BRANCH, 5, FIRST, REPEATED, SECOND);
      expect(db.query("SELECT COUNT(*) AS n FROM unbilled_request").get()).toEqual({ n: 0 });
      closeDb(db);
    });

    function openSynced(sources: [string, string][]): ReturnType<typeof freshCase> {
      const opened = freshCase();
      for (const [session, content] of sources) {
        write(sourcePath(opened.config, session), content);
      }
      sync(opened.db, opened.config);
      return opened;
    }

    /** Usage format 4 took only the claimed row off a session that lost a reply. */
    function storeAsFormat4LeftIt(db: Database): void {
      const repeated = `(SELECT id FROM message WHERE source_uuid = 'a1-again'
        AND session_id = (SELECT id FROM session WHERE source_session_id = '${BRANCH}'))`;
      db.exec(`
        DELETE FROM unbilled_request WHERE message_id = ${repeated};
        UPDATE message SET input_tokens = ${REPEATED.input}, output_tokens = ${REPEATED.output}
         WHERE id = ${repeated};
        UPDATE session
           SET total_input_tokens = total_input_tokens + ${REPEATED.input},
               total_output_tokens = total_output_tokens + ${REPEATED.output}
         WHERE source_session_id = '${BRANCH}';
        UPDATE session_model_usage SET format_version = 4;
      `);
      for (const { path, state_blob } of db
        .query("SELECT path, state_blob FROM ingest_checkpoint")
        .all() as { path: string; state_blob: Uint8Array }[]) {
        const state = JSON.parse(new TextDecoder().decode(Bun.zstdDecompressSync(state_blob)));
        db.query("UPDATE ingest_checkpoint SET state_blob = ?2 WHERE path = ?1").run(
          path,
          Bun.zstdCompressSync(JSON.stringify({ ...state, modelUsageFormat: 4 })),
        );
      }
    }

    test("is corrected by the first sync after an upgrade and stays so after an append", () => {
      const { db, config } = openSynced([
        [ORIGINAL, original],
        [BRANCH, branch],
      ]);
      storeAsFormat4LeftIt(db);
      expect(stored(db, BRANCH).billed).toBe(2);

      expect(sync(db, config).ingested).toBe(0);
      expectBilled(db, ORIGINAL, 3, FIRST, REPEATED);
      expectBilled(db, BRANCH, 5, SECOND);

      appendFileSync(sourcePath(config, BRANCH), jsonl(turn(BRANCH, THIRD)));
      expect(sync(db, config).ingested).toBe(1);
      expectBilled(db, BRANCH, 7, SECOND, THIRD);
      closeDb(db);
    });

    test("is corrected from archived rows when the sources are gone", () => {
      const { db, config, dir } = openSynced([
        [ORIGINAL, original],
        [BRANCH, branch],
      ]);
      storeAsFormat4LeftIt(db);

      expect(sync(db, { ...config, claudeDir: join(dir, "missing") }).ingested).toBe(0);
      expectBilled(db, ORIGINAL, 3, FIRST, REPEATED);
      expectBilled(db, BRANCH, 5, SECOND);
      closeDb(db);
    });
  });

  test("deleting the session that bills a turn clears its claim", () => {
    const { db } = freshCase();
    ingest(db, ORIGINAL, originalTranscript([FIRST]));
    expect(db.query("SELECT COUNT(*) AS n FROM billed_request").get()).toEqual({ n: 1 });
    db.query("DELETE FROM session WHERE source_session_id = ?1").run(ORIGINAL);
    expect(db.query("SELECT COUNT(*) AS n FROM billed_request").get()).toEqual({ n: 0 });
    closeDb(db);
  });
});
