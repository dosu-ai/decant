import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import * as fc from "fast-check";
import { contextWindowForSession } from "../src/context-window.ts";
import { closeDb, openDb } from "../src/db.ts";
import { sync } from "../src/ingest.ts";
import { search } from "../src/query.ts";
import {
  assertDatabaseIntegrity,
  type CanonicalSnapshot,
  captureCanonicalSnapshot,
  captureFtsResults,
  type FileMutation,
  isolatedConfig,
  runDifferentialScenario,
  type ScenarioStep,
  SOURCE_ROOTS,
} from "./helpers/ingest-oracle.ts";

const CWD = "/home/dev/work/app";
const CLAUDE_PROJECT = `${SOURCE_ROOTS.claude}/-home-dev-work-app`;
const CLAUDE_MODEL = "claude-sonnet-5";

type Rec = Record<string, unknown>;

function jsonl(records: Rec[]): string {
  return records.map((record) => `${JSON.stringify(record)}\n`).join("");
}

function rowsOf(snapshot: CanonicalSnapshot, table: keyof CanonicalSnapshot, session?: string) {
  return snapshot[table].filter((row) => session == null || row.session_key === session);
}

function sessionRow(snapshot: CanonicalSnapshot, key: string): Rec {
  const row = snapshot.session.find((s) => `${s.tool}:${s.source_session_id}` === key);
  expect(row).toBeDefined();
  return row as Rec;
}

function claudePath(session: string): string {
  return `${CLAUDE_PROJECT}/${session}.jsonl`;
}

function cUser(
  session: string,
  uuid: string,
  parent: string | null,
  at: string,
  content: unknown,
  extra: Rec = {},
): Rec {
  return {
    type: "user",
    uuid,
    parentUuid: parent,
    sessionId: session,
    timestamp: at,
    cwd: CWD,
    gitBranch: "main",
    version: "2.1.0",
    message: { role: "user", content },
    ...extra,
  };
}

interface AssistantChunk {
  requestId?: string;
  messageId?: string;
  usage?: Rec | null;
  content: unknown[];
  model?: string;
  stop?: string | null;
  extra?: Rec;
}

function cAssistant(
  session: string,
  uuid: string,
  parent: string | null,
  at: string,
  chunk: AssistantChunk,
): Rec {
  return {
    type: "assistant",
    uuid,
    parentUuid: parent,
    sessionId: session,
    timestamp: at,
    cwd: CWD,
    gitBranch: "main",
    version: "2.1.0",
    ...(chunk.requestId == null ? {} : { requestId: chunk.requestId }),
    message: {
      ...(chunk.messageId == null ? {} : { id: chunk.messageId }),
      role: "assistant",
      model: chunk.model ?? CLAUDE_MODEL,
      stop_reason: chunk.stop ?? null,
      ...(chunk.usage === null ? {} : { usage: chunk.usage ?? usage(100, 20) }),
      content: chunk.content,
    },
    ...chunk.extra,
  };
}

function usage(input: number, output: number, cacheRead = 0, cacheCreation = 0): Rec {
  return {
    input_tokens: input,
    output_tokens: output,
    cache_read_input_tokens: cacheRead,
    cache_creation_input_tokens: cacheCreation,
  };
}

const forkAction = fc.record({
  session: fc.nat({ max: 2 }),
  kind: fc.constantFrom("turn", "turn", "chunk", "chunk", "chunk", "drop", "result"),
  pick: fc.nat({ max: 20 }),
  output: fc.integer({ min: 1, max: 900 }),
  duplicate: fc.boolean(),
  start: fc.constantFrom("branch", "branch", "fork-session", "empty"),
});

const forkHistory = fc.array(fc.array(forkAction, { minLength: 1, maxLength: 4 }), {
  minLength: 3,
  maxLength: 8,
});

type ForkAction = typeof forkAction extends fc.Arbitrary<infer Action> ? Action : never;

/** Turns generated actions into files. A session whose first action finds
 * another transcript may start as a copy of it, the way `/branch` or
 * `--fork-session` writes one. */
function forkHistorySteps(history: readonly ForkAction[][]): ScenarioStep[] {
  const ids = [1, 2, 3].map((n) => `c4000000-0000-4000-8000-00000000000${n}`);
  const transcripts: Rec[][] = [[], [], []];
  let clock = 0;
  const now = (): string => {
    clock += 1;
    return at(Math.floor(clock / 60), clock % 60);
  };
  const messageIdOf = (record: Rec): unknown => (record.message as Rec | undefined)?.id;
  const reply = (session: string, action: ForkAction, id: unknown, from: unknown): Rec =>
    cAssistant(session, `a${clock}`, null, now(), {
      requestId: `req_${id}${action.duplicate ? "_dup" : ""}`,
      messageId: String(id),
      usage: usage(1000, action.output, 300, 100),
      content: [{ type: "text", text: `Reply ${id}` }],
      ...(from == null ? {} : { extra: { forkedFrom: from } }),
    });

  /** Totals that cover every reply and name one-hour writes the replies do not. */
  const result = (session: string, action: ForkAction): Rec => ({
    type: "result",
    subtype: "success",
    uuid: `r${clock}`,
    sessionId: session,
    timestamp: now(),
    usage: {
      ...usage(200_000, 200_000, 60_000, 20_000),
      cache_creation: { ephemeral_1h_input_tokens: action.pick * 1000 },
    },
  });

  const startOf = (index: number, action: ForkAction): Rec[] => {
    const session = ids[index] as string;
    const source = [1, 2]
      .map((step) => (index + step) % 3)
      .find((other) => (transcripts[other] as Rec[]).length > 0);
    if (source == null || action.start === "empty") {
      return [];
    }
    const history = transcripts[source] as Rec[];
    const copied = history.slice(0, 1 + (action.pick % history.length));
    if (action.start === "fork-session") {
      return [
        { type: "mode", mode: "default", sessionId: session, timestamp: now() },
        ...copied.map((record) => ({ ...record, sessionId: session })),
      ];
    }
    return copied.map((record) => ({
      ...record,
      sessionId: session,
      forkedFrom: { sessionId: ids[source], messageUuid: String(record.uuid ?? "u") },
    }));
  };

  return history.map((actions, step) => {
    const mutations: FileMutation[] = [];
    for (const action of actions) {
      const index = action.session;
      const session = ids[index] as string;
      const existing = transcripts[index] as Rec[];
      const replies = existing.filter((record) => messageIdOf(record) != null);
      const target = replies[action.pick % Math.max(1, replies.length)];
      if (action.kind === "drop" && target != null) {
        const kept = existing.filter((record) => messageIdOf(record) !== messageIdOf(target));
        if (kept.length > 0) {
          transcripts[index] = kept;
          mutations.push({ op: "rewrite", path: claudePath(session), content: jsonl(kept) });
          continue;
        }
      }
      const added = existing.length === 0 ? startOf(index, action) : [];
      if (action.kind === "result") {
        added.push(result(session, action));
      } else if (action.kind === "chunk" && target != null) {
        added.push(reply(session, action, messageIdOf(target), target.forkedFrom));
      } else {
        added.push(reply(session, action, `msg_${clock}`, null));
      }
      transcripts[index] = [...existing, ...added];
      mutations.push(
        existing.length === 0
          ? write(claudePath(session), added)
          : append(claudePath(session), added),
      );
    }
    return { label: `step ${step}`, mutations };
  });
}

function expectOneBillingSessionPerMessage(snapshot: CanonicalSnapshot): void {
  const billedIn = new Map<string, Set<unknown>>();
  for (const row of snapshot.message) {
    const id = (JSON.parse(String(row.decoded_raw)) as { message?: { id?: string } }).message?.id;
    if (id != null && row.output_tokens != null) {
      billedIn.set(id, (billedIn.get(id) ?? new Set()).add(row.session_key));
    }
  }
  expect([...billedIn].filter(([, sessions]) => sessions.size !== 1)).toEqual([]);
}

function toolResult(id: string, content: string, isError = false): Rec {
  return { type: "tool_result", tool_use_id: id, is_error: isError, content };
}

function at(minute: number, second = 0): string {
  return `2026-11-01T10:${String(minute).padStart(2, "0")}:${String(second).padStart(2, "0")}.000Z`;
}

function expectValidEconomicsTotals(db: Database): undefined {
  const checkpoints = db.query("SELECT state_blob FROM ingest_checkpoint").all() as {
    state_blob: Uint8Array;
  }[];
  expect(checkpoints.length).toBeGreaterThan(0);
  for (const { state_blob } of checkpoints) {
    const state = JSON.parse(new TextDecoder().decode(Bun.zstdDecompressSync(state_blob))) as {
      economics: { valid: boolean };
    };
    expect(state.economics.valid).toBe(true);
  }
}

function oneSyncPerRecord(path: string, records: Rec[]): ScenarioStep[] {
  return records.map((record, i) => ({
    label: `record ${i}`,
    mutations: [i === 0 ? write(path, [record]) : append(path, [record])],
    afterSync: expectValidEconomicsTotals,
  }));
}

function append(path: string, records: Rec[]): FileMutation {
  return { op: "append", path, content: jsonl(records) };
}

function write(path: string, records: Rec[]): FileMutation {
  return { op: "write", path, content: jsonl(records) };
}

describe("incremental ingest matches a fresh ingest: Claude Code", () => {
  test("a live session appended turn by turn, with tool calls answered in the next chunk", () => {
    const S = "c1a00000-0000-4000-8000-000000000001";
    const path = claudePath(S);
    const steps: ScenarioStep[] = [
      {
        label: "prompt and a reply that reads and edits",
        mutations: [
          write(path, [
            cUser(S, "u1", null, at(0), "Refactor the greeting module"),
            cAssistant(S, "a1", "u1", at(0, 5), {
              requestId: "req_a1",
              messageId: "msg_a1",
              stop: "tool_use",
              usage: usage(1200, 180, 0, 400),
              content: [
                { type: "thinking", thinking: "Read the module, then edit it.", signature: "sig" },
                { type: "text", text: "Reading the greeting module first." },
                {
                  type: "tool_use",
                  id: "toolu_read",
                  name: "Read",
                  input: { file_path: `${CWD}/src/greet.ts` },
                },
                {
                  type: "tool_use",
                  id: "toolu_edit",
                  name: "Edit",
                  input: {
                    file_path: `${CWD}/src/greet.ts`,
                    old_string: "hi",
                    new_string: "hello",
                  },
                },
              ],
            }),
          ]),
        ],
      },
      {
        label: "tool results, one failing, and a write",
        mutations: [
          append(path, [
            cUser(S, "u2", "a1", at(1), [toolResult("toolu_read", "export const greet = 'hi';")]),
            cUser(S, "u3", "u2", at(1, 2), [
              toolResult("toolu_edit", "String to replace not found", true),
            ]),
            cAssistant(S, "a2", "u3", at(1, 10), {
              requestId: "req_a2",
              messageId: "msg_a2",
              stop: "tool_use",
              usage: usage(1500, 90, 1200),
              content: [
                {
                  type: "tool_use",
                  id: "toolu_write",
                  name: "Write",
                  input: { file_path: `${CWD}/README.md`, content: "# Greeting\n" },
                },
              ],
            }),
          ]),
        ],
      },
      {
        label: "write result, a summary, and a second prompt with a shell call",
        mutations: [
          append(path, [
            cUser(S, "u4", "a2", at(2), [toolResult("toolu_write", "File created")]),
            cAssistant(S, "a3", "u4", at(2, 5), {
              requestId: "req_a3",
              messageId: "msg_a3",
              stop: "end_turn",
              usage: usage(1600, 40, 1500),
              content: [{ type: "text", text: "Updated the greeting and wrote a README." }],
            }),
            cUser(S, "u5", "a3", at(5), "Now run the tests"),
            cAssistant(S, "a4", "u5", at(5, 4), {
              requestId: "req_a4",
              messageId: "msg_a4",
              stop: "tool_use",
              usage: usage(1700, 30, 1600),
              content: [
                { type: "thinking", thinking: "Use bun test.", signature: "sig2" },
                {
                  type: "tool_use",
                  id: "toolu_bash",
                  name: "Bash",
                  input: { command: "bun test" },
                },
              ],
            }),
          ]),
        ],
      },
      {
        label: "shell result and the final reply",
        mutations: [
          append(path, [
            cUser(S, "u6", "a4", at(6), [toolResult("toolu_bash", "12 pass\n0 fail")]),
            cAssistant(S, "a5", "u6", at(6, 3), {
              requestId: "req_a5",
              messageId: "msg_a5",
              stop: "end_turn",
              usage: usage(1800, 25, 1700),
              content: [{ type: "text", text: "All twelve tests pass." }],
            }),
          ]),
        ],
      },
    ];
    const { snapshot, fts } = runDifferentialScenario({
      name: "claude-live-append",
      steps,
      queries: ["greeting", "README", "bun test", "twelve", "Bash"],
    });
    const key = `claude_code:${S}`;
    const calls = rowsOf(snapshot, "tool_call", key);
    expect(calls.map((c) => [c.tool_name, c.has_result, c.is_error])).toEqual([
      ["Read", 1, 0],
      ["Edit", 1, 1],
      ["Write", 1, 0],
      ["Bash", 1, 0],
    ]);
    expect(rowsOf(snapshot, "file_ref", key).length).toBeGreaterThanOrEqual(2);
    expect(rowsOf(snapshot, "block", key).some((b) => b.type === "thinking")).toBe(true);
    expect(sessionRow(snapshot, key).error_count).toBe(1);
    expect(fts.every((capture) => capture.direct.length > 0)).toBe(true);
  });

  test("streamed chunks of one request whose usage grows in a later chunk", () => {
    const S = "c1b00000-0000-4000-8000-000000000002";
    const path = claudePath(S);
    const { snapshot } = runDifferentialScenario({
      name: "claude-retroactive-billing",
      steps: [
        {
          label: "first chunk of req_1 with provisional usage",
          mutations: [
            write(path, [
              cUser(S, "u1", null, at(10), "Summarize the changelog"),
              cAssistant(S, "a1", "u1", at(10, 2), {
                requestId: "req_1",
                messageId: "msg_1",
                usage: usage(900, 4),
                content: [{ type: "thinking", thinking: "Scan the changelog.", signature: "s1" }],
              }),
            ]),
          ],
        },
        {
          label: "later chunks of req_1 carry the final usage",
          mutations: [
            append(path, [
              cAssistant(S, "a1b", "a1", at(10, 3), {
                requestId: "req_1",
                messageId: "msg_1",
                usage: usage(900, 310),
                content: [{ type: "text", text: "The changelog lists three fixes." }],
              }),
              cAssistant(S, "a1c", "a1b", at(10, 4), {
                requestId: "req_1",
                messageId: "msg_1",
                usage: usage(900, 420),
                stop: "tool_use",
                content: [
                  { type: "tool_use", id: "toolu_grep", name: "Grep", input: { pattern: "fix" } },
                ],
              }),
            ]),
          ],
        },
        {
          label: "result of the tool and the first chunk of req_2",
          mutations: [
            append(path, [
              cUser(S, "u2", "a1c", at(11), [
                toolResult("toolu_grep", "fix: one\nfix: two\nfix: three"),
              ]),
              cAssistant(S, "a2", "u2", at(11, 2), {
                requestId: "req_2",
                messageId: "msg_2",
                usage: usage(1100, 2, 900),
                content: [{ type: "text", text: "Confirmed" }],
              }),
            ]),
          ],
        },
        {
          label: "req_2 completes and a result record closes the run",
          mutations: [
            append(path, [
              cAssistant(S, "a2b", "a2", at(11, 3), {
                requestId: "req_2",
                messageId: "msg_2",
                usage: usage(1100, 95, 900),
                stop: "end_turn",
                content: [{ type: "text", text: "Confirmed three fixes in the changelog." }],
              }),
              {
                type: "result",
                subtype: "success",
                sessionId: S,
                usage: { input_tokens: 2000, output_tokens: 515 },
              },
            ]),
          ],
        },
      ],
      queries: ["changelog", "fixes", "Grep"],
    });
    const key = `claude_code:${S}`;
    expect(rowsOf(snapshot, "billed_request", key).map((r) => r.request_id)).toEqual([
      "msg_1",
      "msg_2",
    ]);
    const billedOutputs = rowsOf(snapshot, "message", key)
      .filter((m) => m.output_tokens != null)
      .map((m) => m.output_tokens);
    expect(billedOutputs).toContain(420);
    expect(billedOutputs).not.toContain(4);
  });

  test("a compaction boundary and its summary appended mid-session", () => {
    const S = "c1c00000-0000-4000-8000-000000000003";
    const path = claudePath(S);
    const { snapshot } = runDifferentialScenario({
      name: "claude-compaction",
      steps: [
        {
          label: "two turns",
          mutations: [
            write(path, [
              cUser(S, "u1", null, at(20), "Explain the cache layer"),
              cAssistant(S, "a1", "u1", at(20, 5), {
                requestId: "req_c1",
                messageId: "msg_c1",
                stop: "end_turn",
                usage: usage(40000, 300),
                content: [{ type: "text", text: "The cache layer wraps reads." }],
              }),
              cUser(S, "u2", "a1", at(21), "And the eviction policy?"),
              cAssistant(S, "a2", "u2", at(21, 5), {
                requestId: "req_c2",
                messageId: "msg_c2",
                stop: "end_turn",
                usage: usage(90000, 200),
                content: [{ type: "text", text: "Eviction is least recently used." }],
              }),
            ]),
          ],
        },
        {
          label: "compaction",
          mutations: [
            append(path, [
              {
                type: "system",
                subtype: "compact_boundary",
                uuid: "s1",
                parentUuid: "a2",
                sessionId: S,
                timestamp: at(22),
                cwd: CWD,
                content: "Conversation compacted",
                compactMetadata: { trigger: "auto", preTokens: 90200 },
              },
              cUser(
                S,
                "u3",
                "s1",
                at(22, 1),
                "This session is being continued from a previous conversation. Summary: cache layer and eviction.",
                { isCompactSummary: true },
              ),
            ]),
          ],
        },
        {
          label: "turns after compaction",
          mutations: [
            append(path, [
              cUser(S, "u4", "u3", at(23), "Write a test for eviction"),
              cAssistant(S, "a4", "u4", at(23, 5), {
                requestId: "req_c4",
                messageId: "msg_c4",
                stop: "end_turn",
                usage: usage(8000, 150),
                content: [{ type: "text", text: "Added an eviction test." }],
              }),
            ]),
          ],
        },
      ],
      queries: ["eviction", "compacted", "continued"],
    });
    expect(sessionRow(snapshot, `claude_code:${S}`).compaction_count).toBe(1);
  });

  test("a torn last line completed later, and a UTF-8 character split across chunks", () => {
    const S = "c1d00000-0000-4000-8000-000000000004";
    const path = claudePath(S);
    const reply = JSON.stringify(
      cAssistant(S, "a1", "u1", at(30, 5), {
        requestId: "req_t1",
        messageId: "msg_t1",
        stop: "end_turn",
        content: [{ type: "text", text: "The torn line is whole again." }],
      }),
    );
    const unicode = Buffer.from(
      `${JSON.stringify(
        cAssistant(S, "a2", "u2", at(31, 5), {
          requestId: "req_t2",
          messageId: "msg_t2",
          stop: "end_turn",
          content: [{ type: "text", text: "Café naïve résumé ☕ 🚀 done" }],
        }),
      )}\n`,
      "utf8",
    );
    const rocket = unicode.indexOf(Buffer.from("🚀", "utf8"));
    const splitAt = rocket + 2;
    const { snapshot } = runDifferentialScenario({
      name: "claude-torn-line",
      steps: [
        {
          label: "prompt plus half a reply with no newline",
          mutations: [
            {
              op: "write",
              path,
              content: `${JSON.stringify(cUser(S, "u1", null, at(30), "Mend the torn line"))}\n${reply.slice(0, 120)}`,
            },
          ],
        },
        {
          label: "rest of the reply and a new prompt",
          mutations: [
            {
              op: "append",
              path,
              content: `${reply.slice(120)}\n${JSON.stringify(cUser(S, "u2", "a1", at(31), "Say it in French ☕"))}\n`,
            },
          ],
        },
        {
          label: "reply cut inside a four-byte character",
          mutations: [{ op: "append", path, content: unicode.subarray(0, splitAt) }],
        },
        {
          label: "the character's remaining bytes and one more turn",
          mutations: [
            { op: "append", path, content: unicode.subarray(splitAt) },
            append(path, [cUser(S, "u3", "a2", at(32), "Merci")]),
          ],
        },
      ],
      queries: ["torn", "café", "résumé", "merci"],
    });
    const texts = rowsOf(snapshot, "block", `claude_code:${S}`).map((b) => b.text);
    expect(texts).toContain("Café naïve résumé ☕ 🚀 done");
    expect(texts).toContain("The torn line is whole again.");
  });

  test("a file truncated, rewritten with a new prefix, and rewritten at the same size", () => {
    const S = "c1e00000-0000-4000-8000-000000000005";
    const path = claudePath(S);
    const turn = (n: number, word: string): Rec[] => [
      cUser(S, `u${n}`, n === 1 ? null : `a${n - 1}`, at(40 + n), `Prompt ${n} about ${word}`),
      cAssistant(S, `a${n}`, `u${n}`, at(40 + n, 5), {
        requestId: `req_r${n}`,
        messageId: `msg_r${n}`,
        stop: "end_turn",
        usage: usage(100 * n, 10 * n),
        content: [{ type: "text", text: `Answer ${n} about ${word}` }],
      }),
    ];
    const firstTwo = jsonl([...turn(1, "alpha"), ...turn(2, "alpha")]);
    const torn = `${firstTwo}${jsonl(turn(3, "alpha")).slice(0, 90)}`;
    const sameSizeBefore = jsonl([...turn(1, "gamma"), ...turn(2, "gamma")]);
    const sameSizeAfter = jsonl([...turn(1, "delta"), ...turn(2, "delta")]);
    expect(Buffer.byteLength(sameSizeAfter)).toBe(Buffer.byteLength(sameSizeBefore));
    const { snapshot } = runDifferentialScenario({
      name: "claude-truncate-rewrite",
      steps: [
        {
          label: "three turns",
          mutations: [write(path, [...turn(1, "alpha"), ...turn(2, "alpha"), ...turn(3, "alpha")])],
        },
        {
          label: "two more turns",
          mutations: [append(path, [...turn(4, "alpha"), ...turn(5, "alpha")])],
        },
        {
          label: "truncated back to two turns",
          mutations: [{ op: "truncate", path, size: Buffer.byteLength(firstTwo) }],
        },
        { label: "truncated mid-line", mutations: [{ op: "rewrite", path, content: torn }] },
        {
          label: "rewritten larger with a changed prefix",
          mutations: [
            write(path, [
              cUser(S, "u0", null, at(40), "A brand new opening prompt about beta"),
              ...turn(1, "beta"),
              ...turn(2, "beta"),
              ...turn(3, "beta"),
            ]),
          ],
        },
        {
          label: "rewritten smaller",
          mutations: [{ op: "rewrite", path, content: sameSizeBefore }],
        },
        {
          label: "rewritten at the same size",
          mutations: [{ op: "rewrite", path, content: sameSizeAfter }],
        },
      ],
      queries: ["alpha", "beta", "gamma", "delta", "opening"],
    });
    const texts = rowsOf(snapshot, "block", `claude_code:${S}`).map((b) => b.text);
    expect(texts).toContain("Answer 2 about delta");
    expect(texts.some((t) => String(t).includes("gamma"))).toBe(false);
  });

  test("a subagent file and in-file sidechain messages that appear mid-session", () => {
    const S = "c1f00000-0000-4000-8000-000000000006";
    const path = claudePath(S);
    const agentDir = `${CLAUDE_PROJECT}/${S}/subagents`;
    const agentPath = `${agentDir}/agent-alpha.jsonl`;
    const sidechain = (
      uuid: string,
      parent: string | null,
      t: string,
      role: "user" | "assistant",
      text: string,
    ): Rec =>
      role === "user"
        ? cUser(S, uuid, parent, t, text, { isSidechain: true, agentId: "alpha" })
        : cAssistant(S, uuid, parent, t, {
            requestId: `req_${uuid}`,
            messageId: `msg_${uuid}`,
            stop: "end_turn",
            usage: usage(300, 40),
            content: [{ type: "text", text }],
            extra: { isSidechain: true, agentId: "alpha" },
          });
    const { snapshot } = runDifferentialScenario({
      name: "claude-subagent",
      steps: [
        {
          label: "root spawns a subagent",
          mutations: [
            write(path, [
              cUser(S, "u1", null, at(50), "Audit the auth flow"),
              cAssistant(S, "a1", "u1", at(50, 3), {
                requestId: "req_root1",
                messageId: "msg_root1",
                stop: "tool_use",
                content: [
                  {
                    type: "tool_use",
                    id: "toolu_task",
                    name: "Task",
                    input: { prompt: "inspect auth", subagent_type: "explorer" },
                  },
                ],
              }),
            ]),
          ],
        },
        {
          label: "subagent file with its sidecar, and sidechain records in the root",
          mutations: [
            { op: "mkdir", path: agentDir },
            {
              op: "write",
              path: `${agentDir}/agent-alpha.meta.json`,
              content: JSON.stringify({
                toolUseId: "toolu_task",
                agentType: "explorer",
                spawnDepth: 1,
              }),
            },
            write(agentPath, [
              sidechain("sa-u1", null, at(50, 10), "user", "inspect auth"),
              sidechain("sa-a1", "sa-u1", at(50, 20), "assistant", "Found the token refresh path."),
            ]),
            append(path, [
              sidechain("sc-u1", "a1", at(50, 11), "user", "inspect auth"),
              sidechain("sc-a1", "sc-u1", at(50, 21), "assistant", "Sidechain notes on auth."),
            ]),
          ],
        },
        {
          label: "subagent finishes and the root gets its result",
          mutations: [
            append(agentPath, [
              sidechain("sa-u2", "sa-a1", at(51), "user", "anything else?"),
              sidechain(
                "sa-a2",
                "sa-u2",
                at(51, 10),
                "assistant",
                "Auth is sound; refresh is rate limited.",
              ),
            ]),
            append(path, [
              cUser(S, "u2", "a1", at(52), [
                toolResult("toolu_task", "Auth is sound; refresh is rate limited."),
              ]),
              cAssistant(S, "a2", "u2", at(52, 5), {
                requestId: "req_root2",
                messageId: "msg_root2",
                stop: "end_turn",
                content: [{ type: "text", text: "The audit found no problems." }],
              }),
            ]),
          ],
        },
      ],
      queries: ["auth", "refresh", "audit"],
    });
    const child = snapshot.session.find((s) => s.is_subagent === 1);
    expect(child?.parent_session_key).toBe(`claude_code:${S}`);
    expect(child?.agent_type).toBe("explorer");
    expect(child?.spawn_tool_use_id).toBe("toolu_task");
    expect(sessionRow(snapshot, `claude_code:${S}`).sidechain_message_count).toBeGreaterThan(0);
  });

  describe("a main transcript whose first records are a sidechain", () => {
    const S = "c1f10000-0000-4000-8000-000000000016";
    const T = "c1f20000-0000-4000-8000-000000000017";
    const model = "claude-haiku-4-5";
    const opening: Rec[] = [
      cUser(S, "sc-u1", null, at(1), "Inspect auth", { isSidechain: true }),
      cAssistant(S, "sc-a1", "sc-u1", at(1, 5), {
        requestId: "req_side",
        messageId: "msg_side",
        model,
        usage: usage(5_950, 40),
        content: [{ type: "text", text: "Sidechain notes on auth." }],
        extra: { isSidechain: true },
      }),
      {
        type: "system",
        subtype: "compact_boundary",
        uuid: "sc-c1",
        sessionId: S,
        timestamp: at(1, 10),
        isSidechain: true,
        content: "Conversation compacted",
        compactMetadata: { trigger: "auto", preTokens: 250_000 },
      },
      cUser(S, "u1", null, at(2), "Audit the auth flow"),
    ];
    const reply = (session: string, uuid: string, t: string, id: string, tokens: Rec): Rec =>
      cAssistant(session, uuid, "u1", t, {
        requestId: `req_${id}`,
        messageId: `msg_${id}`,
        model,
        usage: tokens,
        content: [{ type: "text", text: `Reply ${uuid}` }],
      });
    const expectStoredWindowMatchesTimeline = (db: Database): undefined => {
      const stored = db
        .query<{ id: number } & Rec, []>(
          `SELECT id, context_window_tokens, peak_context_tokens, turn_count, compaction_count
             FROM session`,
        )
        .all();
      for (const row of stored) {
        const timeline = contextWindowForSession(db, row.id);
        expect(row).toEqual({
          id: row.id,
          context_window_tokens: timeline?.window_tokens,
          peak_context_tokens: timeline?.peak_tokens,
          turn_count: timeline?.turn_count,
          compaction_count: timeline?.compactions.length,
        });
      }
    };

    test("keeps the sidechain out of the context window when the peak reply is replaced", () => {
      const path = claudePath(S);
      const { snapshot } = runDifferentialScenario({
        name: "claude-leading-sidechain-replaced-peak",
        steps: [
          {
            label: "sidechain records, then a main reply that sets the peak",
            mutations: [write(path, [...opening, reply(S, "a6", at(2, 5), "6", usage(6_980, 10))])],
          },
          {
            label: "the reply is replaced with a smaller context",
            mutations: [append(path, [reply(S, "a6b", at(2, 6), "6", usage(1_593, 50))])],
            afterSync: expectStoredWindowMatchesTimeline,
          },
        ],
        queries: [],
      });
      expect(sessionRow(snapshot, `claude_code:${S}`)).toMatchObject({
        peak_context_tokens: 1_593,
        context_window_tokens: 200_000,
        turn_count: 1,
        compaction_count: 0,
      });
    });

    test("keeps the sidechain out of the context window when another session claims a reply", () => {
      const { snapshot } = runDifferentialScenario({
        name: "claude-leading-sidechain-claimed-reply",
        steps: [
          {
            label: "sidechain records, then two main replies",
            mutations: [
              write(claudePath(S), [
                ...opening,
                reply(S, "a6", at(2, 5), "6", usage(6_980, 10)),
                reply(S, "a7", at(2, 9), "7", usage(1_593, 10)),
              ]),
            ],
          },
          {
            label: "an older session holding the first reply arrives",
            mutations: [
              write(claudePath(T), [
                cUser(T, "u1", null, at(0), "Audit the auth flow"),
                reply(T, "a6", at(0, 5), "6", usage(6_980, 10)),
              ]),
            ],
            afterSync: expectStoredWindowMatchesTimeline,
          },
        ],
        queries: [],
      });
      expect(sessionRow(snapshot, `claude_code:${S}`)).toMatchObject({
        peak_context_tokens: 1_593,
        context_window_tokens: 200_000,
        turn_count: 1,
        compaction_count: 0,
      });
    });
  });

  test("a subagent file beside its parent keeps its context window after an unflagged record", () => {
    const S = "c1f30000-0000-4000-8000-000000000018";
    const path = `${CLAUDE_PROJECT}/agent-alpha.jsonl`;
    const { snapshot } = runDifferentialScenario({
      name: "claude-sibling-agent-file",
      steps: [
        {
          label: "the subagent replies",
          mutations: [
            write(path, [
              cUser(S, "u1", null, at(1), "Inspect auth", { isSidechain: true }),
              cAssistant(S, "a1", "u1", at(1, 5), {
                requestId: "req_1",
                messageId: "msg_1",
                usage: usage(5_950, 40),
                content: [{ type: "text", text: "Auth is sound." }],
                extra: { isSidechain: true },
              }),
            ]),
          ],
        },
        {
          label: "a system record without the sidechain flag",
          mutations: [
            append(path, [
              {
                type: "system",
                subtype: "informational",
                uuid: "s1",
                sessionId: S,
                timestamp: at(1, 10),
                content: "Synthetic notice",
              },
            ]),
          ],
        },
      ],
      queries: [],
    });
    expect(snapshot.session).toHaveLength(1);
    expect(snapshot.session[0]).toMatchObject({
      is_subagent: 1,
      peak_context_tokens: 5_950,
      turn_count: 1,
    });
  });

  test("branched sessions that share request ids, arriving in separate syncs", () => {
    const ORIGINAL = "c2000000-0000-4000-8000-000000000001";
    const FORK = "c2000000-0000-4000-8000-000000000002";
    const BRANCH = "c2000000-0000-4000-8000-000000000003";
    const turn = (
      session: string,
      id: string,
      minute: number,
      input: number,
      output: number,
      from?: string,
    ): Rec[] => {
      const marker = from == null ? {} : { forkedFrom: { sessionId: from, messageUuid: `u${id}` } };
      return [
        cUser(session, `u${id}`, null, at(minute), `Prompt ${id} on the release`, marker),
        cAssistant(session, `a${id}`, `u${id}`, at(minute, 5), {
          requestId: `req_${id}`,
          messageId: `msg_${id}`,
          stop: "end_turn",
          usage: { input_tokens: input, output_tokens: output },
          content: [
            { type: "thinking", thinking: "Considering." },
            { type: "text", text: `Reply ${id} on the release.` },
          ],
          extra: from == null ? {} : { forkedFrom: { sessionId: from, messageUuid: `a${id}` } },
        }),
      ];
    };
    const { snapshot } = runDifferentialScenario({
      name: "claude-branches",
      steps: [
        {
          label: "original first turn",
          mutations: [write(claudePath(ORIGINAL), turn(ORIGINAL, "1", 1, 1000, 2000))],
        },
        {
          label: "--fork-session copy with its own turn",
          mutations: [
            write(claudePath(FORK), [
              { type: "mode", mode: "default", sessionId: FORK, timestamp: at(4) },
              ...turn(FORK, "1", 1, 1000, 2000),
              ...turn(FORK, "2", 5, 1000, 500),
            ]),
          ],
        },
        {
          label: "both grow",
          mutations: [
            append(claudePath(FORK), turn(FORK, "3", 20, 3000, 700)),
            append(claudePath(ORIGINAL), turn(ORIGINAL, "4", 30, 4000, 900)),
          ],
        },
        {
          label: "/branch copy of the original",
          mutations: [
            write(claudePath(BRANCH), [
              ...turn(BRANCH, "1", 1, 1000, 2000, ORIGINAL),
              ...turn(BRANCH, "5", 40, 2000, 300),
            ]),
          ],
        },
      ],
      queries: ["release", "Considering"],
    });
    expect(snapshot.billed_request.map((r) => [r.request_id, r.session_key])).toEqual([
      ["msg_1", `claude_code:${ORIGINAL}`],
      ["msg_2", `claude_code:${FORK}`],
      ["msg_3", `claude_code:${FORK}`],
      ["msg_4", `claude_code:${ORIGINAL}`],
      ["msg_5", `claude_code:${BRANCH}`],
    ]);
    expect(snapshot.unbilled_request.length).toBeGreaterThan(0);
  });

  test("forked session appends incrementally across new turns, repeated unbilled requests, and a late parent", () => {
    const PARENT = "c2000000-0000-4000-8000-000000000010";
    const FORK = "c2000000-0000-4000-8000-000000000011";
    const turn = (
      session: string,
      id: string,
      minute: number,
      input: number,
      output: number,
      extra: Rec = {},
    ): Rec[] => [
      cUser(session, `u-${session}-${id}`, null, at(minute), `Prompt ${id} in ${session}`, extra),
      cAssistant(session, `a-${session}-${id}`, `u-${session}-${id}`, at(minute, 5), {
        requestId: `req_${id}`,
        messageId: `msg_${id}`,
        stop: "end_turn",
        usage: {
          input_tokens: input,
          output_tokens: output,
          cache_read_input_tokens: 500,
          cache_creation_input_tokens: 200,
          cache_creation: { ephemeral_5m_input_tokens: 150, ephemeral_1h_input_tokens: 50 },
        },
        content: [
          { type: "thinking", thinking: `Thinking about ${id}.` },
          { type: "text", text: `Answer ${id} for billing parity.` },
        ],
        extra,
      }),
    ];

    const forkedMarker = { forkedFrom: { sessionId: PARENT, messageUuid: "u-shared" } };
    const { snapshot } = runDifferentialScenario({
      name: "claude-fork-incremental-billing",
      steps: [
        {
          label: "fork arrives first with copied turns and its own turn",
          mutations: [
            write(claudePath(FORK), [
              ...turn(FORK, "shared_1", 1, 1000, 400, forkedMarker),
              ...turn(FORK, "shared_2", 2, 950, 320, forkedMarker),
              ...turn(FORK, "fork_own_1", 5, 1200, 300),
            ]),
          ],
        },
        {
          label: "parent arrives later and claims the first copied request",
          mutations: [
            write(claudePath(PARENT), [
              ...turn(PARENT, "shared_1", 1, 1000, 400),
              ...turn(PARENT, "parent_own_1", 3, 900, 250),
            ]),
          ],
        },
        {
          label: "fork appends a new turn after parent claimed the copied request",
          mutations: [append(claudePath(FORK), turn(FORK, "fork_own_2", 10, 1400, 350))],
        },
        {
          label: "fork appends another new turn (steady-state incremental with unbilled_request)",
          mutations: [append(claudePath(FORK), turn(FORK, "fork_own_3", 12, 1600, 420))],
        },
        {
          label:
            "fork appends a streaming update with higher output for an already-unbilled request",
          mutations: [
            append(claudePath(FORK), [
              cAssistant(FORK, "a-fork-shared-grow", "a-fork-shared_1", at(14, 1), {
                requestId: "req_shared_1",
                messageId: "msg_shared_1",
                stop: "end_turn",
                usage: {
                  input_tokens: 1000,
                  output_tokens: 550,
                  cache_read_input_tokens: 500,
                  cache_creation_input_tokens: 200,
                  cache_creation: { ephemeral_5m_input_tokens: 150, ephemeral_1h_input_tokens: 50 },
                },
                content: [
                  { type: "thinking", thinking: "More copied thinking." },
                  { type: "text", text: "Updated copied answer." },
                ],
                extra: forkedMarker,
              }),
            ]),
          ],
        },
        {
          label:
            "fork appends a lower-output trailing chunk and a distinct requestId repeating the same unbilled message.id",
          mutations: [
            append(claudePath(FORK), [
              cAssistant(FORK, "a-fork-shared-low", "a-fork-shared-grow", at(15, 1), {
                requestId: "req_shared_1",
                messageId: "msg_shared_1",
                stop: null,
                usage: { input_tokens: 1000, output_tokens: 100 },
                content: [{ type: "text", text: "Lower output chunk." }],
                extra: forkedMarker,
              }),
              cAssistant(FORK, "a-fork-shared-dup", "a-fork-shared-low", at(15, 2), {
                requestId: "req_shared_1_dup",
                messageId: "msg_shared_1",
                stop: "end_turn",
                usage: { input_tokens: 1000, output_tokens: 200 },
                content: [{ type: "text", text: "Repeated unbilled message id." }],
                extra: forkedMarker,
              }),
            ]),
          ],
        },
        {
          label: "parent grows to claim the second copied request and fork appends afterward",
          mutations: [
            append(claudePath(PARENT), [
              ...turn(PARENT, "shared_2", 18, 950, 320),
              ...turn(PARENT, "parent_own_2", 19, 1100, 280),
            ]),
            append(claudePath(FORK), turn(FORK, "fork_own_4", 20, 1800, 500)),
          ],
        },
        {
          label: "parent is rewritten without shared_2 restoring that turn to fork",
          mutations: [
            {
              op: "rewrite",
              path: claudePath(PARENT),
              content: jsonl([
                ...turn(PARENT, "shared_1", 1, 1000, 400),
                ...turn(PARENT, "parent_own_1", 3, 900, 250),
                ...turn(PARENT, "parent_own_2", 19, 1100, 280),
              ]),
            },
          ],
        },
        {
          label: "fork appends incrementally after partial restoration",
          mutations: [append(claudePath(FORK), turn(FORK, "fork_own_5", 22, 1300, 360))],
        },
      ],
      queries: ["billing parity", "Updated copied answer"],
    });

    expect(snapshot.billed_request.map((r) => [r.request_id, r.session_key])).toEqual([
      ["msg_fork_own_1", `claude_code:${FORK}`],
      ["msg_fork_own_2", `claude_code:${FORK}`],
      ["msg_fork_own_3", `claude_code:${FORK}`],
      ["msg_fork_own_4", `claude_code:${FORK}`],
      ["msg_fork_own_5", `claude_code:${FORK}`],
      ["msg_parent_own_1", `claude_code:${PARENT}`],
      ["msg_parent_own_2", `claude_code:${PARENT}`],
      ["msg_shared_1", `claude_code:${PARENT}`],
      ["msg_shared_2", `claude_code:${FORK}`],
    ]);
    expect(
      snapshot.unbilled_request.filter((r) => r.session_key === `claude_code:${FORK}`).length,
    ).toBe(2);
  });

  test("a streamed chunk that replaces the first of two requests for one message moves the claim to the second", () => {
    const S = "c2000000-0000-4000-8000-000000000031";
    const reply = (uuid: string, second: number, requestId: string, output: number): Rec =>
      cAssistant(S, uuid, null, at(1, second), {
        requestId,
        messageId: "msg_1",
        usage: usage(1000, output),
        content: [{ type: "text", text: `Reply ${uuid}` }],
      });
    const { snapshot } = runDifferentialScenario({
      name: "claude-two-requests-one-message",
      steps: [
        {
          label: "one message under two request IDs",
          mutations: [
            write(claudePath(S), [reply("a1", 1, "req_1", 10), reply("a2", 2, "req_1_dup", 20)]),
          ],
        },
        {
          label: "the first request grows",
          mutations: [append(claudePath(S), [reply("a3", 3, "req_1", 30)])],
        },
      ],
      queries: ["Reply"],
    });
    expect(snapshot.billed_request.map((r) => [r.request_id, r.message_seq])).toEqual([
      ["msg_1", 1],
    ]);
  });

  test("a parent read after its fork takes back every request the fork copied for one message", () => {
    const FORK = "c2000000-0000-4000-8000-000000000041";
    const PARENT = "c2000000-0000-4000-8000-000000000042";
    const reply = (session: string, uuid: string, requestId: string, output: number): Rec =>
      cAssistant(session, uuid, null, at(1), {
        requestId,
        messageId: "msg_1",
        usage: usage(1000, output),
        content: [{ type: "text", text: `Reply ${uuid}` }],
        extra: session === FORK ? { forkedFrom: { sessionId: PARENT, messageUuid: "a1" } } : {},
      });
    const { snapshot } = runDifferentialScenario({
      name: "claude-fork-two-requests-one-message",
      steps: [
        {
          label: "the fork alone",
          mutations: [
            write(claudePath(FORK), [
              reply(FORK, "f1", "req_1", 10),
              reply(FORK, "f2", "req_1_dup", 20),
            ]),
          ],
        },
        {
          label: "its parent",
          mutations: [write(claudePath(PARENT), [reply(PARENT, "a1", "req_1", 10)])],
        },
      ],
      queries: ["Reply"],
    });
    expect(snapshot.unbilled_request.map((r) => [r.session_key, r.message_seq])).toEqual([
      [`claude_code:${FORK}`, 0],
      [`claude_code:${FORK}`, 1],
    ]);
    expect(sessionRow(snapshot, `claude_code:${FORK}`)).toMatchObject({
      total_input_tokens: 0,
      total_output_tokens: 0,
      estimated_cost_usd: 0,
    });
  });

  for (const kept of ["1", "2"]) {
    test(`a parent that keeps only shared reply ${kept} returns the other with its one-hour writes`, () => {
      const FORK = "c2000000-0000-4000-8000-000000000051";
      const PARENT = "c2000000-0000-4000-8000-000000000052";
      const reply = (session: string, id: string): Rec =>
        cAssistant(session, `a${id}`, null, at(1, Number(id)), {
          requestId: `req_${id}`,
          messageId: `msg_${id}`,
          usage: usage(1000, 10, 0, 100),
          content: [{ type: "text", text: `Reply ${id}` }],
          extra: session === FORK ? { forkedFrom: { sessionId: PARENT, messageUuid: "a" } } : {},
        });
      const total = {
        type: "result",
        uuid: "r1",
        sessionId: FORK,
        timestamp: at(2),
        usage: { ...usage(2000, 20, 0, 200), cache_creation: { ephemeral_1h_input_tokens: 100 } },
      };
      const { snapshot } = runDifferentialScenario({
        name: "claude-fork-one-hour-writes",
        steps: [
          {
            label: "the fork with one-hour writes only in its result",
            mutations: [write(claudePath(FORK), [reply(FORK, "1"), reply(FORK, "2"), total])],
          },
          {
            label: "the parent takes the first reply",
            mutations: [write(claudePath(PARENT), [reply(PARENT, "1")])],
          },
          {
            label: "the parent takes the second reply",
            mutations: [append(claudePath(PARENT), [reply(PARENT, "2")])],
          },
          {
            label: "the parent drops one",
            mutations: [
              {
                op: "rewrite",
                path: claudePath(PARENT),
                content: jsonl([reply(PARENT, kept)]),
              },
            ],
          },
        ],
        queries: ["Reply"],
      });
      expect(sessionRow(snapshot, `claude_code:${FORK}`)).toMatchObject({
        total_cache_creation_tokens: 100,
        total_cache_creation_1h_tokens: 100,
      });
    });
  }

  test("generated parent and fork histories that repeat messages under two request IDs", () => {
    fc.assert(
      fc.property(forkHistory, (history) => {
        const steps = forkHistorySteps(history);
        if (steps.length > 0) {
          const { snapshot } = runDifferentialScenario({
            name: "claude-generated-forks",
            steps,
            queries: ["Reply"],
          });
          expectOneBillingSessionPerMessage(snapshot);
        }
      }),
      { numRuns: 30, seed: 34 },
    );
  }, 60_000);

  test("a copied reply that was retried after its stream broke adds no reasoning to the fork", () => {
    const PARENT = "c2000000-0000-4000-8000-000000000040";
    const FORK = "c2000000-0000-4000-8000-000000000041";
    const reply = (
      session: string,
      minute: number,
      requestId: string,
      messageId: string,
      output: number,
      content: Rec,
      extra: Rec = {},
    ): Rec =>
      cAssistant(session, `a-${messageId}`, null, at(minute), {
        requestId,
        messageId,
        usage: usage(1000, output),
        content: [content],
        extra,
      });
    const thinking = { type: "thinking", thinking: "Weighing the options." };
    const text = { type: "text", text: "Done." };
    const retried = (session: string, extra: Rec = {}): Rec[] => [
      reply(session, 1, "req_retried", "msg_broken_stream", 30, thinking, extra),
      reply(session, 2, "req_retried", "msg_full_response", 300, thinking, extra),
    ];

    const { snapshot } = runDifferentialScenario({
      name: "claude-fork-copies-retried-reply",
      steps: [
        {
          label: "the fork holds only copied replies",
          mutations: [
            write(claudePath(PARENT), retried(PARENT)),
            write(claudePath(FORK), retried(FORK, { forkedFrom: { sessionId: PARENT } })),
          ],
        },
        {
          label: "the fork adds a reply without thinking",
          mutations: [append(claudePath(FORK), [reply(FORK, 3, "req_own", "msg_own", 200, text)])],
        },
      ],
      queries: [],
    });
    expect(
      Object.fromEntries(
        snapshot.session.map((r) => [r.source_session_id, r.est_reasoning_tokens]),
      ),
    ).toEqual({ [PARENT]: 300, [FORK]: 0 });
  });

  test("forked session stays incremental after parent drops all shared requests", () => {
    const PARENT = "c2000000-0000-4000-8000-000000000020";
    const FORK = "c2000000-0000-4000-8000-000000000021";
    const turn = (session: string, id: string, minute: number, extra: Rec = {}): Rec[] => [
      cUser(session, `u-${session}-${id}`, null, at(minute), `Prompt ${id}`, extra),
      cAssistant(session, `a-${session}-${id}`, `u-${session}-${id}`, at(minute, 5), {
        requestId: `req_${id}`,
        messageId: `msg_${id}`,
        stop: "end_turn",
        usage: {
          input_tokens: 900,
          output_tokens: 240,
          cache_read_input_tokens: 400,
          cache_creation_input_tokens: 100,
        },
        content: [
          { type: "thinking", thinking: `Plan ${id}.` },
          { type: "text", text: `Reply ${id}.` },
        ],
        extra,
      }),
    ];
    const forkedMarker = { forkedFrom: { sessionId: PARENT, messageUuid: "u-shared" } };
    const { snapshot } = runDifferentialScenario({
      name: "claude-fork-full-restore",
      steps: [
        {
          label: "parent and fork arrive sharing one turn",
          mutations: [
            write(claudePath(PARENT), [
              ...turn(PARENT, "shared_a", 1),
              ...turn(PARENT, "parent_keep", 2),
            ]),
            write(claudePath(FORK), [
              ...turn(FORK, "shared_a", 1, forkedMarker),
              ...turn(FORK, "fork_1", 4),
            ]),
          ],
        },
        {
          label: "fork appends while shared_a is unbilled",
          mutations: [append(claudePath(FORK), turn(FORK, "fork_2", 6))],
        },
        {
          label: "parent is rewritten without shared_a releasing it back to fork",
          mutations: [
            {
              op: "rewrite",
              path: claudePath(PARENT),
              content: jsonl(turn(PARENT, "parent_keep", 2)),
            },
          ],
        },
        {
          label: "fork appends incrementally after all unbilled rows clear",
          mutations: [append(claudePath(FORK), turn(FORK, "fork_3", 8))],
        },
      ],
      queries: ["Reply fork_3"],
    });
    expect(snapshot.unbilled_request).toEqual([]);
    expect(snapshot.billed_request.map((r) => [r.request_id, r.session_key])).toEqual([
      ["msg_fork_1", `claude_code:${FORK}`],
      ["msg_fork_2", `claude_code:${FORK}`],
      ["msg_fork_3", `claude_code:${FORK}`],
      ["msg_parent_keep", `claude_code:${PARENT}`],
      ["msg_shared_a", `claude_code:${FORK}`],
    ]);
  });

  describe("a reply billed to a forked session changes after the fork", () => {
    const PARENT = "c2000000-0000-4000-8000-000000000030";
    const FORK = "c2000000-0000-4000-8000-000000000031";
    const LATER_FORK = "c2000000-0000-4000-8000-000000000032";
    const reply = (session: string, id: string, minute: number, overrides: Rec = {}): Rec => {
      const { copiedFrom, output = 100, model = CLAUDE_MODEL, ...rest } = overrides;
      const record = cAssistant(session, `a-${session}-${id}-${minute}`, null, at(minute), {
        requestId: `req_${id}`,
        messageId: `msg_${id}`,
        usage: { input_tokens: 1000, output_tokens: output },
        content: [
          { type: "thinking", thinking: "ok" },
          { type: "text", text: "abcd" },
        ],
        ...(copiedFrom === undefined ? {} : { extra: { forkedFrom: { sessionId: copiedFrom } } }),
        ...rest,
      });
      return { ...record, message: { ...(record.message as Rec), model } };
    };
    const forkWithOneCopiedReply = [
      write(claudePath(PARENT), [reply(PARENT, "copied", 1)]),
      write(claudePath(FORK), [
        reply(FORK, "copied", 1, { copiedFrom: PARENT }),
        reply(FORK, "own", 2),
      ]),
    ];

    test("the larger copy moves the cost to the session it was copied from", () => {
      const { snapshot } = runDifferentialScenario({
        name: "claude-fork-replacement-names-its-origin",
        steps: [
          {
            label: "two sessions hold the same reply and the first one pays",
            mutations: [
              ...forkWithOneCopiedReply,
              write(claudePath(LATER_FORK), [reply(LATER_FORK, "own", 2)]),
            ],
          },
          {
            label: "the paying session repeats the reply as a copy",
            mutations: [
              append(claudePath(FORK), [
                reply(FORK, "own", 3, { copiedFrom: LATER_FORK, output: 150 }),
              ]),
            ],
          },
        ],
        queries: [],
      });
      expect(snapshot.billed_request.map((r) => [r.request_id, r.session_key])).toEqual([
        ["msg_copied", `claude_code:${PARENT}`],
        ["msg_own", `claude_code:${LATER_FORK}`],
      ]);
    });

    test("a reply recorded without a model leaves no usage behind when it is replaced", () => {
      const opus = "claude-opus-4-6";
      const { snapshot } = runDifferentialScenario({
        name: "claude-fork-replacement-without-model",
        steps: [
          {
            label: "the fork's own reply has no model",
            mutations: [
              write(claudePath(PARENT), [reply(PARENT, "copied", 1)]),
              write(claudePath(FORK), [
                reply(FORK, "copied", 1, { copiedFrom: PARENT }),
                reply(FORK, "own", 2, { model: null }),
              ]),
            ],
          },
          {
            label: "later replies make another model the session's main one",
            mutations: [
              append(
                claudePath(FORK),
                ["t", "u", "v"].map((id, i) => reply(FORK, id, 3 + i, { model: opus })),
              ),
            ],
          },
          {
            label: "the reply is replaced",
            mutations: [
              append(claudePath(FORK), [reply(FORK, "own", 6, { model: opus, output: 150 })]),
            ],
          },
        ],
        queries: [],
      });
      expect(
        snapshot.session_model_usage
          .filter((r) => r.session_key === `claude_code:${FORK}`)
          .map((r) => [r.model, r.requests]),
      ).toEqual([[opus, 4]]);
    });

    test.each([
      ["no message id", null],
      ["another message id", "msg_other"],
    ])(
      "a longer copied reply with %s leaves other replies' reasoning alone",
      (_name, messageId) => {
        runDifferentialScenario({
          name: `claude-fork-reasoning-${messageId}`,
          steps: [
            { label: "fork", mutations: forkWithOneCopiedReply },
            {
              label: "the copied reply gains text",
              mutations: [
                append(claudePath(FORK), [
                  reply(FORK, "copied", 3, {
                    messageId,
                    output: 1,
                    content: [{ type: "text", text: "x".repeat(40) }],
                  }),
                ]),
              ],
            },
          ],
          queries: [],
        });
      },
    );
  });

  test("a replaced chunk lowers the context peak when its replacement is smaller or on a sidechain", () => {
    for (const [name, input, extra] of [
      ["smaller", 40, {}],
      ["sidechain", 9000, { isSidechain: true }],
    ] as const) {
      const S = "c1e00000-0000-4000-8000-000000000032";
      const response = (uuid: string, second: number, tokens: Rec, more: Rec = {}): Rec =>
        cAssistant(S, uuid, null, at(40, second), {
          requestId: "req_peak",
          messageId: "msg_peak",
          usage: tokens,
          content: [{ type: "text", text: `Chunk ${uuid}` }],
          extra: more,
        });
      const { snapshot } = runDifferentialScenario({
        name: `claude-context-peak-${name}`,
        steps: oneSyncPerRecord(claudePath(S), [
          cUser(S, "u1", null, at(40), "Track the context peak"),
          cAssistant(S, "a1", null, at(40, 1), {
            requestId: "req_first",
            messageId: "msg_first",
            usage: usage(500, 20),
            content: [{ type: "text", text: "First" }],
          }),
          response("a2", 2, usage(9000, 5)),
          response("a3", 3, usage(input, 60), extra),
        ]),
        queries: [],
      });
      expect(sessionRow(snapshot, `claude_code:${S}`).peak_context_tokens).toBe(500);
    }
  });

  test("a response billed to another session leaves later output out of planning", () => {
    const ORIGIN = "c1f00000-0000-4000-8000-000000000033";
    const COPY = "c1f00000-0000-4000-8000-000000000034";
    const shared = (session: string): Rec =>
      cAssistant(session, "shared", null, at(41, 1), {
        requestId: "req_shared",
        messageId: "msg_shared",
        usage: usage(100, 100),
        content: [{ type: "thinking", thinking: "Think it through." }],
      });
    const { snapshot } = runDifferentialScenario({
      name: "claude-copied-reasoning",
      steps: [
        {
          label: "both sessions hold the shared response",
          mutations: [
            write(claudePath(ORIGIN), [cUser(ORIGIN, "u1", null, at(41), "Go"), shared(ORIGIN)]),
            write(claudePath(COPY), [cUser(COPY, "u2", null, at(41), "Go"), shared(COPY)]),
          ],
        },
        ...[ORIGIN, COPY].map((session) => ({
          label: `${session} gets a response without blocks`,
          mutations: [
            append(claudePath(session), [
              cAssistant(session, `empty-${session}`, null, at(42), {
                requestId: `req_empty_${session}`,
                messageId: `msg_empty_${session}`,
                usage: usage(100, 50),
                content: [],
              }),
            ]),
          ],
        })),
      ],
      queries: [],
    });
    const estimates = [ORIGIN, COPY].map(
      (session) => sessionRow(snapshot, `claude_code:${session}`).est_reasoning_tokens,
    );
    expect(estimates).toContain(0);
  });

  test("replacing a sidechain response that never counted keeps the turn count", () => {
    const S = "c1f00000-0000-4000-8000-000000000035";
    const response = (name: string, second: number, tokens: Rec, extra: Rec = {}): Rec =>
      cAssistant(S, `${name}-${second}`, null, at(43, second), {
        requestId: `req_${name}`,
        messageId: `msg_${name}`,
        usage: tokens,
        content: [{ type: "text", text: `${name} ${second}` }],
        extra,
      });
    const { snapshot } = runDifferentialScenario({
      name: "claude-sidechain-turn-count",
      steps: oneSyncPerRecord(claudePath(S), [
        response("a", 1, usage(100, 5)),
        response("b", 2, usage(200, 5), { isSidechain: true }),
        response("b", 3, usage(200, 9)),
        response("a", 4, usage(0, 9)),
      ]),
      queries: [],
    });
    expect(sessionRow(snapshot, `claude_code:${S}`)).toMatchObject({
      turn_count: 1,
      peak_context_tokens: 200,
    });
  });

  test("a response whose billing came back from another session can still be replaced", () => {
    const ORIGIN = "c1f00000-0000-4000-8000-000000000036";
    const COPY = "c1f00000-0000-4000-8000-000000000037";
    for (const [later, turns] of [
      [200, 1],
      [0, 0],
    ] as const) {
      const reply = (session: string, name: string, second: number, tokens: Rec): Rec =>
        cAssistant(session, `${name}-${second}`, null, at(46, second), {
          requestId: `req_${name}`,
          messageId: `msg_${name}`,
          usage: tokens,
          content: [{ type: "text", text: `${name} ${second}` }],
        });
      const { snapshot } = runDifferentialScenario({
        name: `claude-billing-restored-${later}`,
        steps: [
          {
            label: "the origin owns the shared response",
            mutations: [
              write(claudePath(ORIGIN), [
                cUser(ORIGIN, "u1", null, at(45), "Go"),
                reply(ORIGIN, "shared", 1, usage(800, 10)),
              ]),
              write(claudePath(COPY), [reply(COPY, "shared", 1, usage(800, 10))]),
            ],
          },
          {
            label: "the origin drops it",
            mutations: [
              write(claudePath(ORIGIN), [cUser(ORIGIN, "u2", null, at(45), "Start over")]),
            ],
          },
          {
            label: "the copy gets its own response",
            mutations: [append(claudePath(COPY), [reply(COPY, "own", 2, usage(later, 10))])],
          },
          {
            label: "the shared response is replaced",
            mutations: [
              append(claudePath(COPY), [reply(COPY, "shared", 3, usage(Math.min(50, later), 100))]),
            ],
          },
        ],
        queries: [],
      });
      const copy = sessionRow(snapshot, `claude_code:${COPY}`);
      expect(copy.peak_context_tokens).toBe(later);
      expect(copy.turn_count).toBe(turns);
    }
  });

  test("a split response keeps its thinking when its message id is not a string", () => {
    for (const [i, id] of [7, 7.5, true].entries()) {
      const S = `c1f00000-0000-4000-8000-00000000004${i}`;
      const chunk = (second: number, output: number, content: unknown): Rec =>
        cAssistant(S, `n${second}`, null, at(44, second), {
          requestId: "req_number",
          usage: usage(100, output),
          content: [content],
        });
      const withId = (record: Rec): Rec => ({
        ...record,
        message: { ...(record.message as Rec), id },
      });
      const { snapshot } = runDifferentialScenario({
        name: `claude-message-id-${i}`,
        steps: oneSyncPerRecord(claudePath(S), [
          withId(chunk(1, 10, { type: "thinking", thinking: "Hm." })),
          withId(chunk(2, 50, { type: "text", text: "8 bytes." })),
        ]),
        queries: [],
      });
      const [economics] = rowsOf(snapshot, "session_economics", `claude_code:${S}`);
      const vector = economics?.vector as
        | { buckets: Record<string, { generation: number }> }
        | undefined;
      expect(vector?.buckets.planning?.generation).toBe(48);
      expect(vector?.buckets.communicating?.generation).toBe(2);
    }
  });

  test("responses split across syncs keep economics totals valid from the first prompt on", () => {
    const S = "c1d00000-0000-4000-8000-000000000031";
    const chunk = (
      uuid: string,
      second: number,
      response: string,
      output: number,
      content: unknown[],
      extra: Rec = {},
    ): Rec =>
      cAssistant(S, uuid, null, at(30, second), {
        requestId: `req_${response}`,
        messageId: `msg_${response}`,
        usage: usage(1100, output, 700),
        content,
        extra,
      });
    const thinking = (text: string): unknown => ({ type: "thinking", thinking: text });
    const text = (value: string): unknown => ({ type: "text", text: value });
    const tool = (id: string, name: string, input: Rec): unknown => ({
      type: "tool_use",
      id,
      name,
      input,
    });
    const sidechain = { isSidechain: true };
    const { snapshot } = runDifferentialScenario({
      name: "claude-split-responses",
      steps: oneSyncPerRecord(claudePath(S), [
        cUser(S, "u1", null, at(30), "Split every response"),
        chunk("a1", 1, "same", 307, [thinking("The usage repeats on every chunk.")]),
        chunk("a2", 2, "same", 307, [text("Reading the module.")]),
        chunk("a3", 3, "same", 307, [tool("toolu_1", "Read", { file_path: `${CWD}/a.ts` })]),
        cUser(S, "u2", null, at(30, 4), [toolResult("toolu_1", "export const a = 1;")]),
        chunk("b1", 5, "grows", 3, [thinking("The usage grows on every chunk.")]),
        chunk("b2", 6, "grows", 111, [text("Editing the module now.")]),
        chunk("c1", 7, "between", 53, [thinking("A sidechain replies in between.")], sidechain),
        chunk("b3", 8, "grows", 419, [
          tool("toolu_2", "Edit", { file_path: `${CWD}/a.ts`, old_string: "1", new_string: "2" }),
        ]),
        chunk("c2", 9, "between", 71, [text("The sidechain is done.")], sidechain),
        cUser(S, "u3", null, at(30, 10), [toolResult("toolu_2", "File updated")]),
        chunk("d1", 11, "last", 0, [thinking("No output is billed yet.")]),
        chunk("d2", 12, "last", 97, [text("Changed the constant to two.")]),
      ]),
      queries: ["module", "sidechain"],
    });
    expect(
      rowsOf(snapshot, "message", `claude_code:${S}`)
        .filter((m) => m.output_tokens != null)
        .map((m) => m.output_tokens),
    ).toEqual([307, 419, 71, 97]);
  });
});

function codexLine(ts: string, type: string, payload: unknown, ordinal?: number): Rec {
  return { timestamp: ts, ...(ordinal == null ? {} : { ordinal }), type, payload };
}

function cxMessage(role: string, text: string): Rec {
  return {
    type: "message",
    role,
    content: [{ type: role === "user" ? "input_text" : "output_text", text }],
  };
}

function tokenCount(total: Rec, last: Rec): Rec {
  return {
    type: "token_count",
    info: { total_token_usage: total, last_token_usage: last, model_context_window: 258400 },
  };
}

describe("incremental ingest matches a fresh ingest: Codex", () => {
  test("a rollout that grows past 256 assistant blocks keeps economics totals valid", () => {
    const SESSION = "019a0000-0000-7000-8000-00000000c0f0";
    const path = `${SOURCE_ROOTS.codex}/sessions/2026/11/01/rollout-2026-11-01T09-00-00-${SESSION}.jsonl`;
    const start = Date.UTC(2026, 10, 1, 9);
    let elapsed = 0;
    let output = 0;
    const line = (type: string, payload: unknown): Rec => {
      elapsed += 1_700;
      return codexLine(new Date(start + elapsed).toISOString(), type, payload);
    };
    const turn = (n: number): Rec[] => {
      output += 137 + n;
      const patch = `*** Begin Patch\n*** Add File: f${n}.ts\n+${"x".repeat(n % 13)}\n*** End Patch`;
      const edits = n >= 40 && n % 3 === 0;
      const totals = { input_tokens: 900 * n, cached_input_tokens: 700 * n, output_tokens: output };
      return [
        line("response_item", cxMessage("assistant", `Step ${n} ${"detail ".repeat(n % 7)}`)),
        line("response_item", {
          type: "function_call",
          name: edits ? "apply_patch" : "exec_command",
          call_id: `call_${n}`,
          arguments: JSON.stringify(edits ? { input: patch } : { cmd: `rg step${n}` }),
        }),
        line("response_item", {
          type: "function_call_output",
          call_id: `call_${n}`,
          output: `result ${n}`,
        }),
        line(
          "event_msg",
          tokenCount(
            { ...totals, reasoning_output_tokens: 31 * n },
            {
              input_tokens: 900,
              cached_input_tokens: 700,
              output_tokens: 137 + n,
              reasoning_output_tokens: 31,
            },
          ),
        ),
      ];
    };
    const turns = (from: number, to: number): Rec[] =>
      Array.from({ length: to - from }, (_, i) => turn(from + i)).flat();
    const { snapshot } = runDifferentialScenario({
      name: "codex-over-256-blocks",
      steps: [
        {
          label: "below the old limit, before the first edit",
          mutations: [
            write(path, [
              line("session_meta", { id: SESSION, cwd: CWD, cli_version: "0.120.0" }),
              line("turn_context", { cwd: CWD, model: "gpt-5.4", effort: "high" }),
              line("response_item", cxMessage("user", "Work through every step")),
              ...turns(1, 30),
            ]),
          ],
          afterSync: expectValidEconomicsTotals,
        },
        ...[60, 120, 127, 129, 131, 200].map((to, i, ends) => ({
          label: `up to turn ${to}`,
          mutations: [append(path, turns(ends[i - 1] ?? 30, to))],
          afterSync: expectValidEconomicsTotals,
        })),
      ],
      queries: ["Step 199"],
    });
    const key = `codex:${SESSION}`;
    const assistantBlocks = rowsOf(snapshot, "message", key).filter((m) => m.role === "assistant");
    expect(assistantBlocks.length).toBeGreaterThan(256);
    const [economics] = rowsOf(snapshot, "session_economics", key);
    const vector = economics?.vector as
      | { buckets: Record<string, { generation: number; generation_orientation: number }> }
      | undefined;
    expect(vector?.buckets.code?.generation).toBeGreaterThan(0);
    expect(vector?.buckets.planning?.generation_orientation).toBeGreaterThan(0);
  });

  test("a rollout appended across token counts, MCP events, compaction, and a forked subagent", () => {
    const PARENT = "019a0000-0000-7000-8000-00000000c0de";
    const CHILD = "019a0000-0000-7000-8000-00000000c0df";
    const dir = `${SOURCE_ROOTS.codex}/sessions/2026/11/01`;
    const parentPath = `${dir}/rollout-2026-11-01T09-00-00-${PARENT}.jsonl`;
    const childPath = `${dir}/rollout-2026-11-01T09-10-00-${CHILD}.jsonl`;
    const t = (m: number, s = 0): string =>
      `2026-11-01T09:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}.000Z`;
    const { snapshot } = runDifferentialScenario({
      name: "codex-append",
      steps: [
        {
          label: "meta, prompt, a shell call, and an assistant reply whose usage comes later",
          mutations: [
            write(parentPath, [
              codexLine(t(0), "session_meta", {
                id: PARENT,
                cwd: CWD,
                originator: "codex_cli_rs",
                cli_version: "0.120.0",
                git: { branch: "main" },
              }),
              codexLine(t(0, 1), "turn_context", { cwd: CWD, model: "gpt-5.4", effort: "high" }),
              codexLine(t(0, 2), "response_item", cxMessage("user", "Patch the parser")),
              codexLine(t(0, 3), "response_item", {
                type: "function_call",
                name: "exec_command",
                call_id: "call_e1",
                arguments: JSON.stringify({ cmd: "rg parser" }),
              }),
              codexLine(t(0, 4), "response_item", {
                type: "function_call_output",
                call_id: "call_e1",
                output: "src/parser.ts",
              }),
              codexLine(
                t(0, 5),
                "response_item",
                cxMessage("assistant", "Found the parser module."),
              ),
            ]),
          ],
        },
        {
          label: "token count stamps the earlier reply, and an event-only MCP call",
          mutations: [
            append(parentPath, [
              codexLine(
                t(0, 6),
                "event_msg",
                tokenCount(
                  {
                    input_tokens: 900,
                    cached_input_tokens: 700,
                    output_tokens: 60,
                    reasoning_output_tokens: 10,
                  },
                  {
                    input_tokens: 900,
                    cached_input_tokens: 700,
                    output_tokens: 60,
                    reasoning_output_tokens: 10,
                  },
                ),
              ),
              codexLine(t(1), "event_msg", {
                type: "mcp_tool_call_end",
                call_id: "mcp-call-1",
                invocation: {
                  server: "docs",
                  tool: "lookup",
                  arguments: { query: "parser grammar" },
                },
                duration: { secs: 1, nanos: 0 },
                result: {
                  Ok: { content: [{ type: "text", text: "grammar notes" }], isError: false },
                },
              }),
              codexLine(
                t(1, 2),
                "response_item",
                cxMessage("assistant", "The grammar notes confirm the fix."),
              ),
            ]),
          ],
        },
        {
          label: "compaction, then a new turn, and a forked subagent rollout appears",
          mutations: [
            append(parentPath, [
              codexLine(t(2), "compacted", {
                message: "Summary: parser patched.",
                replacement_history: [],
              }),
              codexLine(
                t(2, 1),
                "event_msg",
                tokenCount(
                  { input_tokens: 900, cached_input_tokens: 700, output_tokens: 60 },
                  { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0 },
                ),
              ),
              codexLine(t(3), "turn_context", { cwd: CWD, model: "gpt-5.4", effort: "medium" }),
              codexLine(t(3, 1), "response_item", cxMessage("user", "Spawn a reviewer")),
            ]),
            write(childPath, [
              codexLine(
                t(10),
                "session_meta",
                {
                  id: CHILD,
                  forked_from_id: PARENT,
                  parent_thread_id: PARENT,
                  subagent_history_start_ordinal: 3,
                  cwd: CWD,
                  source: {
                    subagent: {
                      thread_spawn: {
                        parent_thread_id: PARENT,
                        depth: 1,
                        agent_nickname: "Ada",
                        agent_role: "reviewer",
                      },
                    },
                  },
                },
                0,
              ),
              codexLine(t(10, 1), "session_meta", { id: PARENT, cwd: CWD }, 1),
              codexLine(t(10, 2), "response_item", cxMessage("user", "Patch the parser"), 2),
              codexLine(
                t(10, 3),
                "turn_context",
                { cwd: CWD, model: "gpt-5.4-mini", effort: "low" },
                3,
              ),
              codexLine(t(10, 4), "response_item", cxMessage("user", "Review the parser patch"), 4),
            ]),
          ],
        },
        {
          label: "both rollouts grow",
          mutations: [
            append(childPath, [
              codexLine(
                t(10, 5),
                "response_item",
                cxMessage("assistant", "The reviewer approves the patch."),
                5,
              ),
              codexLine(
                t(10, 6),
                "event_msg",
                tokenCount(
                  { input_tokens: 300, cached_input_tokens: 0, output_tokens: 20 },
                  { input_tokens: 300, cached_input_tokens: 0, output_tokens: 20 },
                ),
                6,
              ),
            ]),
            append(parentPath, [
              codexLine(
                t(3, 5),
                "response_item",
                cxMessage("assistant", "Reviewer spawned and approved."),
              ),
              codexLine(
                t(3, 6),
                "event_msg",
                tokenCount(
                  { input_tokens: 1400, cached_input_tokens: 900, output_tokens: 90 },
                  { input_tokens: 500, cached_input_tokens: 200, output_tokens: 30 },
                ),
              ),
            ]),
          ],
        },
      ],
      queries: ["parser", "grammar", "reviewer", "lookup"],
    });
    const parentKey = `codex:${PARENT}`;
    const stamped = rowsOf(snapshot, "message", parentKey).find((m) =>
      String(m.decoded_raw).includes("Found the parser module."),
    );
    expect(stamped?.output_tokens).toBe(60);
    expect(rowsOf(snapshot, "tool_call", parentKey).map((c) => c.tool_name)).toContain(
      "mcp__docs__lookup",
    );
    expect(sessionRow(snapshot, parentKey).compaction_count).toBe(1);
    const child = sessionRow(snapshot, `codex:${CHILD}`);
    expect(child.parent_session_key).toBe(parentKey);
    expect(child.title).toBe("Review the parser patch");
  });
});

describe("incremental ingest matches a fresh ingest: Pi", () => {
  test("nested calls answered in a later chunk, and a fork with copied entries", () => {
    const ORIGINAL = "5a1e0000-0000-4000-8000-0000000000a1";
    const FORK = "f0e10000-0000-4000-8000-0000000000a2";
    const dir = `${SOURCE_ROOTS.pi}/--home-dev-work-app--`;
    const originalPath = `${dir}/2026-11-01T10-00-00-000Z_${ORIGINAL}.jsonl`;
    const forkPath = `${dir}/2026-11-02T09-00-00-000Z_${FORK}.jsonl`;
    const piUsage = (input: number, output: number): Rec => ({
      input,
      output,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: input + output,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    });
    const entry = (id: string, parentId: string | null, ts: string, message: Rec): Rec => ({
      type: "message",
      id,
      parentId,
      timestamp: ts,
      message: { timestamp: 0, ...message },
    });
    const opening = [
      {
        type: "model_change",
        id: "p0000001",
        parentId: null,
        timestamp: "2026-11-01T10:00:00.100Z",
        provider: "anthropic",
        modelId: "claude-sonnet-5",
      },
      entry("p0000002", "p0000001", "2026-11-01T10:00:01.000Z", {
        role: "user",
        content: "Run the release script",
      }),
      entry("p0000003", "p0000002", "2026-11-01T10:00:03.000Z", {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "call_run",
            name: "run_script",
            arguments: { script: "release.sh" },
          },
        ],
        provider: "anthropic",
        model: "claude-sonnet-5",
        usage: piUsage(1200, 80),
        stopReason: "toolUse",
      }),
    ];
    const nested = entry("p0000004", "p0000003", "2026-11-01T10:00:05.000Z", {
      role: "toolResult",
      toolCallId: "call_run",
      toolName: "run_script",
      content: [{ type: "text", text: "release script finished" }],
      usage: piUsage(50, 5),
      nestedCalls: {
        complete: true,
        calls: [
          { id: "inner-1", name: "read", arguments: { path: "CHANGELOG.md" }, status: "ok" },
          { id: "inner-2", name: "bash", arguments: { command: "git tag" }, status: "error" },
        ],
      },
      isError: false,
    });
    const reply = entry("p0000005", "p0000004", "2026-11-01T10:00:07.000Z", {
      role: "assistant",
      content: [{ type: "text", text: "The release script ran; tagging failed." }],
      provider: "anthropic",
      model: "claude-sonnet-5",
      usage: piUsage(1400, 30),
      stopReason: "stop",
    });
    const header = (id: string, ts: string, parent?: string): Rec => ({
      type: "session",
      version: 3,
      id,
      timestamp: ts,
      cwd: CWD,
      ...(parent == null ? {} : { parentSession: parent }),
    });
    const { snapshot } = runDifferentialScenario({
      name: "pi-append",
      steps: [
        {
          label: "header and a tool call",
          mutations: [
            write(originalPath, [header(ORIGINAL, "2026-11-01T10:00:00.000Z"), ...opening]),
          ],
        },
        {
          label: "tool result with nested calls and a reply",
          mutations: [append(originalPath, [nested, reply])],
        },
        {
          label: "a fork copying the opening entries",
          mutations: [
            write(forkPath, [
              header(
                FORK,
                "2026-11-02T09:00:00.000Z",
                `/home/dev/.pi/agent/sessions/--home-dev-work-app--/2026-11-01T10-00-00-000Z_${ORIGINAL}.jsonl`,
              ),
              ...opening,
              entry("f0000001", "p0000003", "2026-11-02T09:00:10.000Z", {
                role: "user",
                content: "Retry the tag only",
              }),
            ]),
          ],
        },
        {
          label: "both grow",
          mutations: [
            append(forkPath, [
              entry("f0000002", "f0000001", "2026-11-02T09:00:12.000Z", {
                role: "assistant",
                content: [{ type: "text", text: "Tagged the release on retry." }],
                provider: "anthropic",
                model: "claude-sonnet-5",
                usage: piUsage(600, 20),
                stopReason: "stop",
              }),
            ]),
            append(originalPath, [
              entry("p0000006", "p0000005", "2026-11-01T10:01:00.000Z", {
                role: "user",
                content: "Thanks",
              }),
            ]),
          ],
        },
      ],
      queries: ["release", "tag", "run_script"],
    });
    const calls = rowsOf(snapshot, "tool_call", `pi:${ORIGINAL}`);
    expect(calls.map((c) => c.tool_name).sort()).toEqual(["bash", "read", "run_script"]);
    expect(snapshot.session.map((s) => s.source_session_id).sort()).toEqual(
      [ORIGINAL, FORK].sort(),
    );
  });
});

describe("incremental ingest matches a fresh ingest: Copilot CLI", () => {
  test("usage records, tool executions, checkpoints, shutdowns, and replayed event ids", () => {
    const S = "c0b11000-0000-4000-8000-000000000001";
    const path = `${SOURCE_ROOTS.copilot}/${S}/events.jsonl`;
    let counter = 0;
    const ev = (type: string, data: Rec, seconds: number, id?: string): Rec => {
      counter += 1;
      return {
        type,
        data,
        id: id ?? `00000000-0000-4000-8000-2000000000${String(counter).padStart(2, "0")}`,
        timestamp: `2026-11-01T11:00:${String(seconds).padStart(2, "0")}.000Z`,
        parentId: null,
      };
    };
    const usageRecord = (call: string, input: number, output: number, seconds: number): Rec =>
      ev(
        "session.usage_record",
        {
          usage: {
            model: "claude-sonnet-4.5",
            apiCallId: call,
            inputTokens: input,
            outputTokens: output,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            reasoningTokens: 0,
            maxPromptTokens: 200000,
          },
        },
        seconds,
      );
    const first = [
      ev(
        "session.start",
        {
          sessionId: S,
          version: 1,
          producer: "copilot-agent",
          copilotVersion: "1.0.110",
          startTime: "2026-11-01T11:00:00.000Z",
          selectedModel: "claude-sonnet-4.5",
          context: { cwd: CWD, gitRoot: CWD, branch: "main" },
        },
        0,
      ),
      ev("user.message", { content: "Fix the flaky login test", interactionId: "int-1" }, 1),
      ev("assistant.turn_start", { turnId: "0", interactionId: "int-1" }, 2),
      usageRecord("call-a", 4000, 50, 3),
      ev(
        "assistant.message",
        {
          messageId: "m-1",
          content: "Looking at the test.",
          model: "claude-sonnet-4.5",
          apiCallId: "call-a",
          toolRequests: [
            {
              toolCallId: "tc-view",
              name: "view",
              arguments: { path: `${CWD}/test/login.test.ts` },
              type: "function",
            },
          ],
        },
        4,
      ),
      ev(
        "tool.execution_start",
        {
          toolCallId: "tc-view",
          toolName: "view",
          arguments: { path: `${CWD}/test/login.test.ts` },
        },
        5,
      ),
    ];
    const replayed = first[1] as Rec;
    const { snapshot } = runDifferentialScenario({
      name: "copilot-append",
      steps: [
        { label: "start, prompt, call, and a running tool", mutations: [write(path, first)] },
        {
          label: "tool completes, a replayed event, a checkpoint, and a reply billed later",
          mutations: [
            append(path, [
              ev(
                "tool.execution_complete",
                { toolCallId: "tc-view", success: true, result: { content: "it('logs in')" } },
                6,
              ),
              replayed,
              ev(
                "session.usage_checkpoint",
                {
                  providerModelMetrics: [
                    {
                      modelId: "claude-sonnet-4.5",
                      metrics: {
                        requests: { count: 1 },
                        usage: { inputTokens: 4000, outputTokens: 50 },
                      },
                    },
                  ],
                },
                7,
              ),
              ev(
                "assistant.message",
                {
                  messageId: "m-2",
                  content: "The login test waits on a timer.",
                  model: "claude-sonnet-4.5",
                  apiCallId: "call-b",
                },
                8,
              ),
            ]),
          ],
        },
        {
          label: "the late usage record and a shutdown",
          mutations: [
            append(path, [
              usageRecord("call-b", 4200, 40, 9),
              ev("assistant.turn_end", { turnId: "0" }, 10),
              ev(
                "session.shutdown",
                {
                  shutdownType: "routine",
                  currentModel: "claude-sonnet-4.5",
                  modelMetrics: {
                    "claude-sonnet-4.5": {
                      requests: { count: 2, cost: 1 },
                      usage: {
                        inputTokens: 8200,
                        outputTokens: 90,
                        cacheReadTokens: 0,
                        cacheWriteTokens: 0,
                      },
                    },
                  },
                },
                11,
              ),
            ]),
          ],
        },
        {
          label: "resumed with another turn and a second shutdown",
          mutations: [
            append(path, [
              ev(
                "user.message",
                { content: "Now make the timer injectable", interactionId: "int-2" },
                20,
              ),
              usageRecord("call-c", 5000, 70, 21),
              ev(
                "assistant.message",
                {
                  messageId: "m-3",
                  content: "The timer is injectable now.",
                  model: "claude-sonnet-4.5",
                  apiCallId: "call-c",
                },
                22,
              ),
              ev(
                "session.shutdown",
                {
                  shutdownType: "routine",
                  currentModel: "claude-sonnet-4.5",
                  modelMetrics: {
                    "claude-sonnet-4.5": {
                      requests: { count: 1, cost: 1 },
                      usage: {
                        inputTokens: 5000,
                        outputTokens: 70,
                        cacheReadTokens: 0,
                        cacheWriteTokens: 0,
                      },
                    },
                  },
                },
                23,
              ),
            ]),
          ],
        },
      ],
      queries: ["login", "timer", "view"],
    });
    const key = `copilot:${S}`;
    expect(
      rowsOf(snapshot, "message", key).filter((m) =>
        String(m.decoded_raw).includes("Fix the flaky login test"),
      ),
    ).toHaveLength(1);
    expect(rowsOf(snapshot, "tool_call", key).map((c) => [c.tool_name, c.has_result])).toEqual([
      ["view", 1],
    ]);
    expect(rowsOf(snapshot, "session_model_usage", key).length).toBeGreaterThan(0);
  });
});

describe("incremental ingest matches a fresh ingest: Gemini CLI", () => {
  test("a chat log appended with $set checkpoints and a $rewindTo", () => {
    const S = "9e000000-0000-4000-8000-000000000001";
    const chats = `${SOURCE_ROOTS.gemini}/0f1e2d3c4b5a69788796a5b4c3d2e1f0/chats`;
    const path = `${chats}/session-2026-11-01T12-00-9e000000.jsonl`;
    const ts = (s: number): string => `2026-11-01T12:00:${String(s).padStart(2, "0")}.000Z`;
    const assistant = (id: string, s: number, text: string, extra: Rec = {}): Rec => ({
      id,
      timestamp: ts(s),
      type: "gemini",
      model: "gemini-3-pro",
      content: text,
      ...extra,
    });
    const user = (id: string, s: number, text: string): Rec => ({
      id,
      timestamp: ts(s),
      type: "user",
      content: [{ text }],
    });
    const { snapshot } = runDifferentialScenario({
      name: "gemini-append",
      steps: [
        {
          label: "header, a $set checkpoint, and a streaming reply",
          mutations: [
            {
              op: "write",
              path: `${SOURCE_ROOTS.gemini}/0f1e2d3c4b5a69788796a5b4c3d2e1f0/.project_root`,
              content: `${CWD}\n`,
            },
            write(path, [
              {
                sessionId: S,
                projectHash: "0f1e2d3c4b5a69788796a5b4c3d2e1f0",
                startTime: ts(0),
                lastUpdated: ts(0),
                kind: "main",
              },
              {
                $set: {
                  messages: [user("user-1", 1, "List the config files")],
                  lastUpdated: ts(1),
                },
              },
              assistant("gemini-1", 2, "Listing the config files."),
            ]),
          ],
        },
        {
          label: "the reply is replaced with its tool call and tokens",
          mutations: [
            append(path, [
              assistant("gemini-1", 2, "Listing the config files.", {
                toolCalls: [
                  {
                    id: "call-ls",
                    name: "list_directory",
                    args: { path: CWD },
                    status: "success",
                    timestamp: ts(3),
                    result: [
                      {
                        functionResponse: {
                          id: "call-ls",
                          name: "list_directory",
                          response: { output: "tsconfig.json\nbiome.json" },
                        },
                      },
                    ],
                  },
                ],
                tokens: { input: 800, output: 40, cached: 0, thoughts: 10, tool: 0, total: 850 },
              }),
              { $set: { lastUpdated: ts(4) } },
            ]),
          ],
        },
        {
          label: "a turn that is rewound and replaced",
          mutations: [
            append(path, [
              user("user-2", 10, "Delete biome.json"),
              assistant("gemini-2", 11, "Deleting biome.json now.", {
                tokens: { input: 900, output: 20, cached: 0, thoughts: 0, tool: 0, total: 920 },
              }),
              { $rewindTo: "user-2" },
              user("user-2b", 12, "Explain biome.json instead"),
            ]),
          ],
        },
        {
          label: "the explanation and a final checkpoint",
          mutations: [
            append(path, [
              assistant("gemini-3", 13, "biome.json configures formatting and lint.", {
                tokens: { input: 950, output: 30, cached: 100, thoughts: 0, tool: 0, total: 1080 },
              }),
              { $set: { lastUpdated: ts(14), summary: "Config walkthrough" } },
            ]),
          ],
        },
      ],
      queries: ["config", "biome", "Deleting"],
    });
    const texts = snapshot.block.map((b) => b.text);
    expect(texts).toContain("biome.json configures formatting and lint.");
    expect(texts).not.toContain("Deleting biome.json now.");
  });
});

const repoFixtures = join(import.meta.dir, "..", "fixtures");

function chunkLines(content: string, cuts: number[]): string[] {
  const lines = content.split(/(?<=\n)/);
  const out: string[] = [];
  let start = 0;
  for (const cut of [...cuts, lines.length]) {
    out.push(lines.slice(start, cut).join(""));
    start = cut;
  }
  return out.filter((chunk) => chunk !== "");
}

describe("incremental ingest matches a fresh ingest: Copilot Chat in VS Code", () => {
  test("a mutation log appended request by request", () => {
    const source = join(repoFixtures, "vscode-copilot", "User", "workspaceStorage", "5f3e9c1a");
    const workspace = `${SOURCE_ROOTS.vscode}/workspaceStorage/5f3e9c1a`;
    const path = `${workspace}/chatSessions/vscode-sample-session.jsonl`;
    const chunks = chunkLines(
      readFileSync(join(source, "chatSessions", "vscode-sample-session.jsonl"), "utf8"),
      [2, 5, 9, 12, 15, 18],
    );
    const steps: ScenarioStep[] = chunks.map((content, index) => ({
      label: `chunk ${index + 1}`,
      mutations: [
        index === 0 ? { op: "write", path, content } : { op: "append", path, content },
        ...(index === 0
          ? [
              {
                op: "write",
                path: `${workspace}/workspace.json`,
                content: readFileSync(join(source, "workspace.json"), "utf8"),
              } satisfies FileMutation,
            ]
          : []),
      ],
    }));
    const { snapshot } = runDifferentialScenario({
      name: "vscode-append",
      steps,
      queries: ["greeting", "README", "exclamation", "search_docs"],
    });
    const session = sessionRow(snapshot, "vscode_copilot:vscode-sample-session");
    expect(session.title).toBe("Fix the README greeting");
    expect(
      rowsOf(snapshot, "tool_call", "vscode_copilot:vscode-sample-session").length,
    ).toBeGreaterThan(0);
  });
});

describe("incremental ingest matches a fresh ingest: repository fixtures replayed in chunks", () => {
  const cases: [string, string, string][] = [
    ["claude/enriched.jsonl", `${CLAUDE_PROJECT}/fixture-enriched.jsonl`, "auth"],
    ["claude/mcp.jsonl", `${CLAUDE_PROJECT}/fixture-mcp.jsonl`, "knowledge"],
    [
      "codex/enriched.jsonl",
      `${SOURCE_ROOTS.codex}/sessions/2026/05/04/rollout-2026-05-04T09-00-00-enriched.jsonl`,
      "patch",
    ],
    [
      "codex/mcp.jsonl",
      `${SOURCE_ROOTS.codex}/sessions/2026/05/06/rollout-2026-05-06T09-00-00-mcp.jsonl`,
      "synthetic",
    ],
    [
      "copilot/sample/events.jsonl",
      `${SOURCE_ROOTS.copilot}/copilot-sample-session/events.jsonl`,
      "greeting",
    ],
    [
      "copilot/resumed/events.jsonl",
      `${SOURCE_ROOTS.copilot}/copilot-resumed-session/events.jsonl`,
      "task",
    ],
    [
      "gemini/sample.jsonl",
      `${SOURCE_ROOTS.gemini}/synthetic-project/chats/session-2026-06-01T10-00-sample.jsonl`,
      "example",
    ],
    [
      "pi/sample.jsonl",
      `${SOURCE_ROOTS.pi}/--decant-fixture-pi-example--/2026-11-01T10-00-00-000Z_5a1e0000-0000-4000-8000-000000000001.jsonl`,
      "hello",
    ],
  ];
  for (const [fixture, target, query] of cases) {
    test(`${fixture} in three chunks, the middle one torn`, () => {
      const content = readFileSync(join(repoFixtures, fixture), "utf8");
      const lines = content.split(/(?<=\n)/);
      const third = Math.max(1, Math.floor(lines.length / 3));
      const head = lines.slice(0, third).join("");
      const middle = lines.slice(third, third * 2).join("");
      const tornAt = Math.floor(middle.length / 2);
      const tail = lines.slice(third * 2).join("");
      runDifferentialScenario({
        name: `replay-${fixture}`,
        steps: [
          { label: "head", mutations: [{ op: "write", path: target, content: head }] },
          {
            label: "torn middle",
            mutations: [{ op: "append", path: target, content: middle.slice(0, tornAt) }],
          },
          {
            label: "rest of middle",
            mutations: [{ op: "append", path: target, content: middle.slice(tornAt) }],
          },
          { label: "tail", mutations: [{ op: "append", path: target, content: tail }] },
        ],
        queries: [query],
      });
    });
  }
});

describe("incremental ingest and whole-second change detection", () => {
  const S = "c3000000-0000-4000-8000-000000000001";
  const path = claudePath(S);
  const turn = (n: number, word: string): Rec[] => [
    cUser(S, `u${n}`, n === 1 ? null : `a${n - 1}`, at(n), `Question ${n} on ${word}`),
    cAssistant(S, `a${n}`, `u${n}`, at(n, 5), {
      requestId: `req_s${n}`,
      messageId: `msg_s${n}`,
      stop: "end_turn",
      content: [{ type: "text", text: `Answer ${n} on ${word}` }],
    }),
  ];

  test("a file that grows twice within one second is still re-read", () => {
    runDifferentialScenario({
      name: "same-second-grow",
      steps: [
        { label: "first turn", mutations: [write(path, turn(1, "lamps"))] },
        {
          label: "second turn in the same second",
          clock: "hold",
          mutations: [append(path, turn(2, "lamps"))],
        },
      ],
      queries: ["lamps"],
    });
  });

  test("an empty directory created and removed between syncs changes nothing", () => {
    runDifferentialScenario({
      name: "mkdir-remove",
      steps: [
        { label: "first turn", mutations: [write(path, turn(1, "chairs"))] },
        {
          label: "a stray directory",
          mutations: [
            { op: "mkdir", path: `${CLAUDE_PROJECT}/scratch` },
            append(path, turn(2, "chairs")),
          ],
        },
        {
          label: "the directory is removed",
          mutations: [
            { op: "remove", path: `${CLAUDE_PROJECT}/scratch` },
            append(path, turn(3, "chairs")),
          ],
        },
      ],
      queries: ["chairs"],
    });
  });

  test("a same-size rewrite within the recorded second keeps the archived text because size and whole-second mtime both match", () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "decant-same-second-")));
    const db = openDb(join(dir, "archive.db"));
    try {
      const config = isolatedConfig(dir);
      const file = join(dir, path);
      mkdirSync(dirname(file), { recursive: true });
      const firstContent = jsonl(turn(1, "apple"));
      const secondContent = jsonl(turn(1, "grape"));
      expect(Buffer.byteLength(secondContent)).toBe(Buffer.byteLength(firstContent));
      const pinnedSeconds = Math.floor(Date.UTC(2026, 10, 1, 12, 0, 0) / 1000);

      writeFileSync(file, firstContent);
      utimesSync(file, pinnedSeconds, pinnedSeconds);
      expect(sync(db, config).ingested).toBe(1);

      writeFileSync(file, secondContent);
      utimesSync(file, pinnedSeconds, pinnedSeconds);
      const second = sync(db, config);
      expect(second.ingested).toBe(0);
      expect(second.skipped).toBe(1);
      expect(readFileSync(file, "utf8")).toContain("grape");
      expect(search(db, "apple").length).toBeGreaterThan(0);
      expect(search(db, "grape").length).toBe(0);
      assertDatabaseIntegrity(db);
    } finally {
      closeDb(db);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the differential oracle", () => {
  function syncedArchive(): { db: Database; dir: string } {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "decant-oracle-self-")));
    const config = isolatedConfig(dir);
    const S = "c4000000-0000-4000-8000-000000000001";
    const file = join(dir, claudePath(S));
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(
      file,
      jsonl([
        cUser(S, "u1", null, at(1), "Index the lighthouse notes"),
        cAssistant(S, "a1", "u1", at(1, 5), {
          requestId: "req_o1",
          messageId: "msg_o1",
          stop: "end_turn",
          content: [{ type: "text", text: "The lighthouse notes are indexed." }],
        }),
      ]),
    );
    const db = openDb(join(dir, "archive.db"));
    sync(db, config);
    return { db, dir };
  }

  test("notices a block whose text changed", () => {
    const { db, dir } = syncedArchive();
    try {
      const before = captureCanonicalSnapshot(db);
      const ftsBefore = captureFtsResults(db, ["lighthouse"]);
      db.run(
        "UPDATE block SET text = 'The harbor notes are indexed.' WHERE text LIKE 'The lighthouse%'",
      );
      expect(captureCanonicalSnapshot(db)).not.toEqual(before);
      expect(captureFtsResults(db, ["lighthouse"])).not.toEqual(ftsBefore);
      assertDatabaseIntegrity(db);
    } finally {
      closeDb(db);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("notices a stored message whose raw record changed", () => {
    const { db, dir } = syncedArchive();
    try {
      const before = captureCanonicalSnapshot(db);
      db.run("UPDATE message SET raw = '{}' WHERE seq = (SELECT MIN(seq) FROM message)");
      expect(captureCanonicalSnapshot(db).message).not.toEqual(before.message);
    } finally {
      closeDb(db);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("fails the integrity check when the search index loses a row", () => {
    const { db, dir } = syncedArchive();
    try {
      assertDatabaseIntegrity(db);
      db.run(
        `INSERT INTO block_fts(block_fts, rowid, text, tool_name, tool_input)
         SELECT 'delete', id, text, tool_name, tool_input FROM block WHERE text IS NOT NULL LIMIT 1`,
      );
      expect(() => assertDatabaseIntegrity(db)).toThrow();
    } finally {
      closeDb(db);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("search parity across the result cutoff", () => {
  test("a tie split by the 100-hit cutoff compares by group, not by block IDs", () => {
    const tiedSession = (session: string) =>
      jsonl(
        Array.from({ length: 60 }, (_, index) =>
          cUser(
            session,
            `${session}-u${index}`,
            index === 0 ? null : `${session}-u${index - 1}`,
            `2026-11-01T10:${String(index).padStart(2, "0")}:00.000Z`,
            "cutoffneedle",
          ),
        ),
      );
    const result = runDifferentialScenario({
      name: "cutoff tie",
      queries: ["cutoffneedle"],
      steps: [
        {
          label: "later session first",
          mutations: [{ op: "write", path: claudePath("tie-b"), content: tiedSession("tie-b") }],
        },
        {
          label: "earlier session second",
          mutations: [{ op: "write", path: claudePath("tie-a"), content: tiedSession("tie-a") }],
        },
      ],
    });
    const hits = result.fts[0]?.search.hits ?? [];
    expect(hits).toEqual([
      {
        cutoff_tie: {
          score: expect.any(Number),
          returned: 100,
          group_size: 120,
          candidates: expect.any(Array),
        },
      },
    ]);
    const cutoff = (hits[0] as { cutoff_tie: { candidates: string[] } }).cutoff_tie;
    expect(cutoff.candidates).toHaveLength(120);
  });
});

describe("scenario hooks", () => {
  test("an async afterSync hook fails the scenario instead of being ignored", () => {
    const asyncHook = (async () => {}) as unknown as (db: Database) => undefined;
    expect(() =>
      runDifferentialScenario({
        name: "async hook",
        queries: [],
        steps: [
          {
            label: "write",
            mutations: [
              {
                op: "write",
                path: claudePath("hook"),
                content: jsonl([cUser("hook", "u1", null, "2026-11-01T10:00:00.000Z", "hi")]),
              },
            ],
            afterSync: asyncHook,
          },
        ],
      }),
    ).toThrow("afterSync must be synchronous");
  });

  test("a rejecting async afterSync hook fails cleanly without an unhandled rejection", async () => {
    const rejectingHook = (async () => {
      throw new Error("boom");
    }) as unknown as (db: Database) => undefined;
    expect(() =>
      runDifferentialScenario({
        name: "rejecting async hook",
        queries: [],
        steps: [
          {
            label: "write",
            mutations: [
              {
                op: "write",
                path: claudePath("hook-reject"),
                content: jsonl([
                  cUser("hook-reject", "u1", null, "2026-11-01T10:00:00.000Z", "hi"),
                ]),
              },
            ],
            afterSync: rejectingHook,
          },
        ],
      }),
    ).toThrow("afterSync must be synchronous");
    await Bun.sleep(10);
  });
});
