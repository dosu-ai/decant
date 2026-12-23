# How Decant analytics work

Decant derives analytics from the normalized session records already stored in
the local archive. It does not call a model or upload transcripts. This page
defines the units behind the CLI, API, UI, and reports so their numbers can be
interpreted consistently.

## Scope and dates

The `from` and `to` filters are inclusive UTC calendar dates. A session belongs
to a window according to the date prefix of its `started_at` timestamp. Invalid
date strings are ignored by the API, so callers that need a strict contract
should validate dates before sending them.

Tool and MCP aggregates follow the same rule, so a call made just after midnight
counts on the day its session started. The Tools page summary cards (total
calls, error rate, median and p95 elapsed, top tool) share that scope with the
tool and MCP tables. The page's tool and server filters narrow the cards, while
the "Errors only" and minimum-elapsed filters narrow only the call list. The
call list itself is the exception to the session rule: it filters each call by
its own timestamp, so a call appears on the day it ran.

The live "today" totals are another exception. They cover the server's local
calendar day, converted to a UTC range before it is compared with
`started_at`.

The per-day charts in Analytics and in the analytics report draw every UTC day
from the start of the selected range to its end. The by-day rows from the API
list only days that had sessions, so the charts add the missing days as zero:
an idle stretch shows as empty bars instead of disappearing from the axis.
"All time" spans the first to the last day with sessions. A range longer than
92 days draws one point per UTC week starting Monday instead of one per day.
The cost line leaves a gap, not a zero, on a day or a week whose sessions all
lack usage data, and it is not smoothed between points. Idle days stay zero and
do not make such a week known. The busiest-hour and
busiest-weekday charts are the exception: they bucket session starts in the
server's local time zone, which the chart names.

Archived and deleted sessions are excluded by default. Statistics endpoints
that accept `include_archived=true` can include user-archived sessions; deleted
sessions remain excluded. See [Archive and data lifecycle](data-lifecycle.md).

## Session source

The `source` filter scopes analytics to the client that produced a session:
`claude_code` for Claude Code, `gemini_cli` for Gemini CLI, `opencode` for
OpenCode, `cursor_cli` for Cursor CLI, `copilot_cli` for GitHub Copilot CLI,
`vscode_copilot` for Copilot Chat in VS Code, `atif` for imported ATIF
trajectories, `hermes` for Hermes Agent, `pi` for Pi, and, for Codex, the recorded producer metadata splits sessions into
`codex_app`, `codex_cli`, and `codex_other`. That
split reads only the session's own `originator` and `source` metadata. Desktop
origins (`Codex Desktop`, `codex_work_desktop`) count as the app, and CLI
origins (`source: cli`, or the legacy `codex-tui` originator) count as the CLI.
Every other Codex session, such as one from an editor extension, the SDK,
`codex exec`, or a third-party client, counts as `codex_other`, so the three
Codex buckets add up to the Codex total.
The filter describes the producing client only and never infers an account
identity, email address, or organization.

A selected source narrows which sessions are in scope. The metric definitions
do not change. `GET /api/metadata/session-sources` lists the source
values represented by visible sessions so the picker can omit empty ones, and
the analytics report names the selected source. Source-filtered reports omit
archive-wide insights because signals use archive-wide evidence.

## Sessions, runs, and subagents

A top-level session is a run that is not marked as a subagent. A subagent is a
nested run linked to a parent session.

- `sessions` in aggregate statistics counts top-level sessions only. So do the
  hour and weekday histograms and the per-model daily sparklines, so each one
  sums to the matching `sessions` count.
- Message, tool-call, token, and estimated-cost totals include all visible
  sessions in scope, including subagents.
- `GET /api/sessions` omits subagents as list rows by default.
  `include_subagents=true` includes them; `with_subagents=true` attaches nested
  summaries to the returned rows.
- `subagent_count` and `subagent_estimated_cost_usd` on one summary describe its
  direct children. For a complete tree, request subagents as rows and join them
  by `parent_session_id`; attached nested summaries are capped at five levels.

This distinction matters when comparing throughput with cost: a single
top-level session can coordinate many separately metered runs.

Insights count sessions the same way. The abandoned-rate and ingest-health
signals divide by top-level sessions in the window, and the search-heavy
signal divides by the top-level sessions of one repository. The
hot-context, churn, search-heavy, and ingest-health signals credit a
subagent's file reads, edits, searches, and diagnostics to the top-level
session that started it, so one session that fans out to five subagents counts
once. The abandoned rate reads only top-level outcome labels.

## Repositories and worktrees

Each project path records the repository root it belongs to. A worktree created
by Git, T3 Code, Conductor, or a similar tool points at the repository it came
from; any other project is its own root. The `repo` dimension and the `repo`
filter group by that root, so a repository's row and its filtered session list
include every worktree's sessions. The `project` dimension and filter still
match one exact path. The Analytics "By repository" table shows the twelve
costliest repositories in the range, then applies the chosen sort to them.

## Work type and completion labels

Work type and outcome are lightweight transcript-shape heuristics, not evidence
that a change shipped or achieved its goal. Work type starts with keywords in
the first user prompt and can fall back to the mix of file and web activity.
Codex `developer` messages and the AGENTS.md or environment context Codex
injects as a user message are system rows, so they are neither the first prompt
nor a turn. The same holds for the `<user_info>` environment block and
`<system_reminder>` text the Cursor CLI sends as a user message. Cursor runs a
subagent, and an MCP tool, through `CallDynamicTool`. Decant records the call
under the tool it ran, `Task` or `mcp__<server>__<tool>`, so subagent spawns
and MCP calls count the same way as in other sources. Copilot CLI writes a
subagent's events into its parent's journal and marks them with the
subagent's `agentId`. Decant counts them as sidechain rows, like Claude Code's
`isSidechain` rows in a parent transcript, so the subagent's prompt is not a
turn and its calls stay off the parent's context-window curve.
The summary Hermes Agent writes when it compacts a conversation in place can
be stored under the user role. Decant files it as a system row that marks the
compaction, so it is not a turn.
Outcome looks at how the main transcript ended: a normal assistant completion,
an interruption, a trailing user/tool turn, or an error result.

Use these labels to organize follow-up analysis. Do not treat `completed` as a
merged change, a passing test suite, or a successful business outcome without
joining Decant data to evidence from the system where the work landed.

The `outcome` dimension groups runs by the label of their top-level session.
A subagent's own label is usually empty, so its tokens and cost count under the
session that started it, found by following parent links through the whole
archive even when a date filter leaves the parent out. `sessions` in those rows
counts top-level sessions only, as everywhere else. Sessions with no label
(no main transcript to read) form the `(unclassified)` row, together with their
subagents, whatever those subagents' own labels are. A subagent whose parent is
not in the archive keeps its own label.

"Cost per completed session" divides all estimated cost in scope, abandoned and
failed sessions included, by the top-level sessions labelled `completed`. It
answers how much spend each finished conversation carries, failed attempts
included. It is not a cost per shipped change, for the reason above.

## Token and cost totals

Decant preserves provider-reported input, output, cache-read, cache-creation,
and reasoning usage when the source exposes it. Claude reasoning can be
estimated by subtraction when the source does not report it directly; the API
keeps reported and estimated reasoning separate.

`input_tokens` counts prompt tokens sent without a cache hit. Prompt tokens
read from the provider's cache are `cache_read_tokens`, and tokens written to it
are `cache_creation_tokens`. For agents that resend a long context every turn,
cache reads are usually most of the prompt volume, so Analytics shows them as
their own tile. Its cache hit rate is
`cache_read_tokens / (input_tokens + cache_read_tokens + cache_creation_tokens)`
over the same scope.

Estimated cost prices recorded usage at current API list prices (see
[Pricing](pricing.md)). It is not an invoice: a subscription plan, a negotiated
rate, or a free tier bills differently.

Claude journal records can split one API message across content blocks and
repeat its usage on each record. Decant counts that usage once, grouping by
`requestId` or `request_id`, with `message.id` as the fallback. It retains the
usage snapshot with the largest output count and uses the same grouping for
reasoning estimates. Records with neither identifier are counted separately.
All content blocks remain in the transcript. Stream `result` usage, when
present, takes precedence for session totals.

Claude Code's `/branch` and `claude --resume <id> --fork-session` start a new
transcript with a copy of the conversation so far. Each copied reply keeps its
`message.id` and usage. Decant bills an API message in one session and stores
the copy in the other session's transcript without usage. A session that
recorded one `message.id` under several request IDs keeps or loses the usage of
all of them together, because they belong to one API message. When the archive
holds the original of every copied reply, the branch's totals and cost cover
only the turns made after it was created. The session that made the request
keeps it, whichever transcript Decant reads first. A copied reply whose
original session is not in the archive stays billed, because nothing else
counts it. When only copies of a reply are archived, Decant ranks every
session that holds one. The copy nearest the root of the chain of `/branch`
copies among them keeps it, then the one that started first, then the one with
the lowest session ID. When a session loses or regains copied replies, its
reasoning estimate is recomputed from the replies it still bills. `result`
totals are reduced only when they cover every reply the transcript billed. A
`result` record for the new run alone is kept as recorded. A `result` can report
more one-hour cache writes than its replies do. The replies the session still
bills keep those extra writes first, and the copies take what does not fit, so
the split does not depend on the order in which the copies were found.

Gemini CLI reports usage per model turn in the Gemini API's shape, which Decant
normalizes at ingest: the reported prompt count already includes cached
content, so input is stored net of cache reads, and thought tokens are
reported outside the candidate count, so they are folded into output and also
recorded as reported reasoning.

OpenCode records `input`, `output`, `reasoning`, `cache.read`, and
`cache.write` counts on each assistant step. Decant stores input as reported,
output with reasoning included (reasoning is also recorded as reported), cache
reads as cache reads, and cache writes as cache creation. OpenCode 2.x, and
1.x from v1.3.16 on, record output without reasoning, so Decant stores
`output + reasoning`. Releases up to v1.3.15 recorded output that already
included reasoning, so Decant does not add reasoning again; OpenCode's recorded
cost for those steps charges reasoning twice, which matters only where Decant
falls back to the reported cost. A step's recorded `total` decides which
convention it follows. Without one, the OpenCode version recorded on the
session decides. OpenCode writes that version once, when the session is
created, so a session created before v1.3.16 and resumed on a later release
can be misclassified for steps that carry no `total`. Preview builds record a
version of the form `0.0.0-<channel>-<YYYYMMDDHHmm>`; Decant compares that
build time with the v1.3.16 release (2026-04-06).

OpenCode 1.x keeps steps as parts of a message, and the message's own token
counts hold only its last step. Decant sums the message's per-step
(`step-finish`) usage instead, and counts one step per message, as 2.x does
per row. A 1.x message with no per-step records uses its own counts, and one
that recorded neither tokens nor cost (an unfinished request) has no usage.
1.x starts a new message for each step of a turn, so a message holds several
steps only after a retry. Such a message is priced and measured as one
request, so a long-prompt price tier and context occupancy see its summed
input.

Compaction steps carry their own usage and are counted; `opencode stats` does
not count them on a local install, so Decant can read slightly higher. In 1.x a
compaction is a request message plus the summary that answers it; Decant
stores the pair as one compaction record carrying the summary's usage, as it
does for a 2.x compaction row. OpenCode 2.x session totals also include title
generation, which never appears in a message row, so Decant's per-session
totals can read slightly lower than OpenCode's.

A fork copies its parent's messages with their original creation time.
Decant skips a fork's messages that are older than its session, so forked
history is counted once, in the parent. 2.x records the fork link, but 1.x
records none, and sessions OpenCode migrated from 1.x keep none, so for 1.x
sessions and sessions migrated from 1.x the timestamp is the only signal and
Decant skips by time. A native 2.x session without a fork link keeps every
message, so a clock change cannot drop its usage. `opencode stats` skips inherited rows only for sessions
with a fork link, so for a fork migrated from 1.x it counts the parent's
history again and reads higher than Decant. Decant differs from it here on
purpose. Messages past a revert point stay counted until OpenCode deletes them
at the next prompt; OpenCode's own migration keeps them too. A 1.x message
that holds only a subtask (a `/command` run as a subagent) is kept as a system
message, `Subtask (<agent>): <description>`, so the turn stays visible.

When OpenCode upgrades from 1.x it migrates sessions into its 2.x tables and
keeps the 1.x tables. The migration keeps message IDs but copies only each
message's last-step token counts, drops `total`, and folds a compaction request
and its summary into one compaction row with no usage. So when a 2.x session's
ID is also in the same database's 1.x tables, Decant reads its usage from the
1.x copy: each migrated assistant row takes the sum of its 1.x per-step
records, under the 1.x reasoning rules above, and a migrated compaction row
takes its summary's usage, model, and recorded cost. Rows the 1.x copy does not
hold were written by OpenCode 2.x after the migration and are read as 2.x rows.
If the 1.x copy is gone, Decant reads every row of the session by the
session's version, with last-step counts only, and a 2.x row added to a
session created before v1.3.16 can then be misread as already holding its
reasoning. Migrated rows keep their 1.x tool names and inputs: `read`, `edit`,
`write`, and `multiedit` calls give their `filePath` input as a file reference
(as for 1.x sessions), and `task` calls link subagents. When a 1.x binary
keeps writing a session after the migration, its 1.x copy is newer, and Decant
reads that copy instead.

File references preserve the original tool path. For Windows workspaces,
relative file paths normalize separators and compare drive and workspace names
without case differences. Files outside the workspace have no relative path.
Extension grouping uses the leaf filename with either separator. Names such as
`.env` and `Makefile` have no extension.

Costs are priced per API request, not per session. Each billed request is
charged at the model that served it and at its price tier: standard, fast mode,
or a long-prompt surcharge (see [pricing](pricing.md)). A session that switched
models, such as an Opus session that ran some requests on another Opus version,
is the sum of each model's share. Locally generated Claude records labeled
`<synthetic>`, and requests with no recorded model, are charged to the
session's model. When a session's per-request usage does not add up to its
totals, for example when a stream `result` record disagrees with the journal,
the whole session is priced at its model.

GitHub Copilot CLI 1.0.105 and later write each model call's usage as a
`session.usage_record` event, and Decant puts it on the assistant message with
the same `apiCallId`. Split assistant messages share one call, so its usage
is counted once on the first message. Replayed usage records with the same
`apiCallId` also count once. Reasoning text is deduplicated within a call,
while identical reasoning in later calls stays in the transcript. Older builds write only output tokens on each assistant
message (`assistant.message.outputTokens`). Copilot also writes cumulative
per-model usage snapshots, the `modelMetrics` of each `session.shutdown` and
the `providerModelMetrics` of each `session.usage_checkpoint`. Current Copilot
builds carry usage across a resume, so the last snapshot is the session total.
Older builds restarted usage at zero after a resume, so a snapshot that falls
below the one before it starts a new run, and Decant adds the earlier run's
usage. A restarted run that grows past the earlier run cannot be told apart
from a carried-over one, so such a session undercounts. When the usage records
summed per model are at least the snapshot total for every model, they are the
session total, which also counts a call made after the last snapshot, as in a
session that stopped mid-turn. Otherwise the snapshots are.

Successful Copilot compaction completions remain in the transcript even when
they have no summary, so their recorded occupancy and compaction count stay
available. Failed compaction attempts do not create a context boundary and
are excluded from the compaction count.

Copilot's `inputTokens` counts every prompt token, so Decant stores input net
of `cacheReadTokens` and `cacheWriteTokens`, records `cacheWriteTokens` as
cache creation, and reports reasoning tokens when Copilot records them. Each
model's totals are priced at that model's rate, so a session that switches
models is not priced entirely at one model. The session model is the one with
the most output tokens. Without any usage record or snapshot, as in a running
session on an older build, only the output tokens are known. Cost is
the underlying model's API list-price estimate, not a count of Copilot premium
requests. Legacy aggregate checkpoints that omit a model are priced at the
session model when it is known. They remain unpriced when no model is known.

Copilot Chat in VS Code records usage on each request, and only in builds from
April 2026 on. `completionTokens` sums the output of every model call the
request made, and Decant stores it as the turn's output. `promptTokens`, added
in June 2026 builds, is the prompt size of the request's last model call only,
with cache reads counted in and no cache split. Decant stores it as the turn's
input. That figure is also the context the turn ended with, so context-window
analytics read it directly. A turn with many tool calls sends many prompts, and
only the last is recorded, so the earlier prompts go uncounted. The last
prompt's cached part is charged at the full input rate. The cost of these sessions is therefore a rough list-price estimate, not a
count of Copilot premium requests or credits. VS Code records no reasoning
token count. Each turn is priced at the model that served it. When the "auto"
model was selected, that is the model VS Code names in the turn's
`autoModeResolution` part, else the `resolvedModel` the Copilot extension
recorded.

An imported ATIF trajectory carries the usage its producer wrote in each agent
step's `metrics`. ATIF counts cache reads and writes inside `prompt_tokens`, so
Decant subtracts `cached_tokens` and the cache writes in `metrics.extra` to get
input, and reads reasoning from `metrics.extra.reasoning_tokens`. Session
totals are the sum of the steps, not `final_metrics`, which can also count the
trajectory's subagents. Decant's own exports are the exception: their
`final_metrics`, or the `session_metrics` share when subagents are rolled in,
are the session's totals. Steps marked `is_copied_context` repeat another
trajectory's turns and count nothing. See
[ATIF imports](data-lifecycle.md#atif-imports).

Hermes Agent records usage only per session and per model, in its `sessions`
row and `session_model_usage` table, never per message. Hermes already stores
input net of cache reads and writes, so Decant reads its input, output,
cache-read, cache-write, and reasoning counts as written and prices each
model's share at that model's rate. A route Hermes ran for an auxiliary task,
such as title generation, counts as its own model row. Usage in the session
row that the per-model rows do not cover, as in a database from before Hermes
kept them, is charged to the session's model. If the per-model rows add up to
more than the session row, the rows are the totals. Hermes messages carry no
usage, so Hermes sessions have no per-message usage or context-window
occupancy. Decant does not use the cost Hermes estimated or the cost a
provider reported. A Hermes session with no recorded API call, no per-model
usage row, and no tokens reports reasoning, tokens, and cost as unavailable.

Pi records usage on each assistant reply and on cache-warming `usage` entries,
each naming its model. Its `input` already excludes cache reads and writes, and
its `reasoning` is part of `output`, so Decant reads them as written, with
`cacheWrite1h` as the one-hour share of cache writes. Usage a tool's own model
work recorded on its result names no model and is charged to the session's
model. Compaction and branch summaries are charged to the model selected when
Pi wrote them. A fork (`/fork`, `/clone`, or a session forked from another
file) begins with copies of the original's entries. Those copies keep their
transcript but count no usage, and the fork's start and active time begin at
the fork, so its own requests are dated on the day it was made. A fork whose
original was never archived therefore never counts the copied requests.

Cursor CLI records no token usage, so its sessions carry zero token and cost
columns. Neither does a Copilot Chat session from a VS Code build that predates
the usage fields, nor an ATIF trajectory whose steps carry no metrics, nor a
Hermes Agent session with no tokens, no recorded API call, and no per-model
usage row. Session summaries mark such sessions
`usage_available: false`, and the UI shows their tokens and cost as
unavailable instead of $0. Stats totals,
per-model, per-project, and per-day rows, and project rollups count only the
sessions with usage in `usage_sessions`. Wherever Decant shows cost, a total or
row made up only of sessions without usage reads "Unavailable" (or "-" in dense
tables) rather than free, and a mixed one shows the cost of the sessions that
recorded usage with an asterisk whose tooltip or footnote counts the rest. The
cost-per-day charts leave out days with no usage data. `decant tokens`
prints "-" for cost, with a note on stderr, when no session in scope records
usage, and `decant project ls` prints "-" for such a project and an asterisk
after a cost that leaves sessions out.

When Decant has no rate for a model, the cost OpenCode recorded for those
requests, an ATIF step's `metrics.cost_usd`, or Pi's `usage.cost.total` is used instead and the session's `cost_source` is `reported` (or
`mixed` when only some of its model rows fell back). A recorded cost of zero
is never used: subscription routes such as the GLM Coding Plan record zero,
which is a placeholder, not a price. A reported cost has no input/output
split; token-economics totals carry it as `reported_cost_usd`, and activity
buckets receive it by context-window share.

For Claude Code, a session's `model` is the model named on most of its records,
counting every spelling of a model's ID together, and for Pi the one with the
most output tokens; other sources use the model their session metadata records. Whether Decant has a rate for a model does not affect that choice. The
model breakdown counts each session once, under that label, but splits tokens
and estimated cost by the model behind each request. A model can therefore show
tokens and cost with zero sessions. Each session's stored cost is divided among
its models in proportion to what their requests cost at current rates, so the
breakdown sums to the archive total. Every recorded ID of a model shares one
row, whatever route it came through, and local builds keep their own (see
[Pricing](pricing.md#how-a-recorded-id-finds-its-rate)). A popover on the
model's name shows where it ran: one line per route, with its share of the row's
tokens and its cost. Opening a route lists its IDs as recorded. A session that switched provider adds
to each one it used. The route is the provider the source recorded, or else a
gateway or host the ID itself names, such as `openrouter/`. A maker's name
alone, such as `openai/`, is not a route, because gateways write it too. When
neither says, the popover reads "Not recorded". Usage that names no model
counts under the session's recorded ID, so its route comes from that ID alone
and never from the provider another request named. Reasoning tokens are recorded
per session and stay with the session's label.

Costs use the current [pricing table](pricing.md). Every sync reconciles
stored session and activity costs, so historical estimates can change when
rates or pricing logic change. These are estimates of standard API token rates,
not a reconstruction of a ChatGPT subscription, Codex credits, discounts, or
provider invoices. Usage from unsupported models is retained, but aggregate
dollar totals exclude their unknown costs.

## Activity buckets

Token economics assigns generation, context-window volume, tool calls,
estimated cost, and active time to four buckets:

| Bucket | What it represents |
| --- | --- |
| `context` | Reading, searching, listing, web/MCP retrieval, read-only shell or Git commands, and messages from other agents. Unknown tools default here rather than overstating implementation. |
| `planning` | Thinking/reasoning blocks and explicit plan-management tools (`TodoWrite`, Claude Code task-list tools, Codex `update_plan`). |
| `code` | Structured edits, shell commands that clearly build, test, write, or otherwise mutate work, browser and desktop actions, REPL code, and note writes. |
| `communicating` | Visible text and other non-tool, non-thinking model output, plus questions to the user (`AskUserQuestion`, Codex `request_user_input`). |

Shell classification is deliberately conservative. Read-only commands such as
`rg`, `cat`, `sed -n`, and `git diff` are context; mutating or unrecognized
shell commands are code. Decant judges a compound command by every part, not by
its first word:

- It splits on `;`, `&&`, `||`, a backgrounding `&`, newlines, and pipes,
  ignoring separators inside quotes and `$(...)`, and the command is context
  only when every part is read-only. Heredoc bodies are data, so the command
  that reads them decides.
- `cd`, `export`, variable assignments, and loop keywords such as `for` and
  `done` change only the shell's state, so they never decide the bucket.
  `cd repo; grep -n x src | head` is context. Waiting (`sleep`,
  `gh pr checks --watch`) is code, because an agent waits on a build, a test
  run, or CI, and that time belongs to the work.
- Wrappers are classified by the command they run: `env X=1 git push`,
  `timeout 60 bun test`, `xargs rm`, `bash -lc "<script>"`, and the body of
  `$(...)`.
- One mutating part makes the whole command code, and so does an output
  redirect to a file (`>`, `>>`, `2>`, `&>`, `>&file`); `2>&1` and
  `>/dev/null` don't count.
- Some commands are read-only only with certain arguments. `git` reads through
  global options (`git -C dir log`), and `branch`, `tag`, `remote`, and
  `config` read only when they list or get. `gh pr view`, `gh run view`, and
  `gh api` GET requests read; `gh pr merge` and `gh api -X POST` write.
  `kubectl get`, `docker compose logs`, `find` or `fd` without `-delete` or a
  mutating `-exec`/`-x`, `sed` without `-i` or a `w`/`e` command, and
  `sqlite3 -readonly db '<sql>'` without `VACUUM INTO` or a file-writing
  dot-command read. SQL piped or fed to `sqlite3` on stdin is not visible, so
  it counts as code. A remote `curl` GET that prints its response is
  retrieval; a download, a request body, or a probe of a local dev server is
  code.

Browser, desktop-control, and REPL tools (Playwright, Claude in Chrome, computer
use, and JavaScript REPL MCP servers) split by what they do. Looking at a page
or screen (snapshots, screenshots, page text, console and network logs, tab
lists, `find`) and going somewhere (`navigate`, `wait`) is context. Sending
input or running code is code: clicks, typing, key presses, form fills,
selects, drags, hovers and mouse moves, scrolling, uploads, dialog handling,
resizing, `evaluate` and other in-page JavaScript, and every REPL call. Hover
counts as input because it fires page handlers and opens menus. Batch tools are
code when any action they carry is. Other MCP tools keep the context default.

Agent orchestration (`Agent`/`Task`, `SendMessage`, Codex `collaboration__*`,
`SubagentHandback`) stays in context: the parent reads what the other agent
reports. Writing a note or checkpoint (Codex `notes__write_file` and
`notes__append_to_file`, Obsidian `obsidian_append_content`, Dosu
`write_knowledge`) is code, but it is the agent's memory rather than the work
product, so it does not mark the first edit.

A bucket is an analytical attribution, not a provider billing field or a
quality judgment.

Recent Codex CLI versions run most actions through one `exec` tool. Its input
is a JavaScript program that calls `tools.exec_command`, `tools.apply_patch`,
`tools.update_plan`, MCP tools, and similar. Decant classifies each inner call
like the tool it names:

- The whole call takes the strongest inner bucket (code, then planning, then
  communicating, then context), so a program that reads a file and then patches
  it counts as code.
- Tool examples inside JavaScript strings, regex literals, or comments do not count as calls.
  Calls inside template interpolations do count.
- An `exec_command` whose command is assembled at runtime, rather than written
  as a literal, is treated like an unrecognized shell command, which is code.
- A program that calls no tools or cannot be parsed stays in context.
- `write_stdin`, which polls or answers a running `exec_command`, is code:
  the commands agents leave running are nearly always builds and test runs.

Acorn parses these programs for static tool-call inspection. Decant does not
execute the JavaScript or resolve variables, branches, or tool aliases.
Raw programs and JSON-encoded programs or `{input: ...}` objects follow the
same attribution rules.

OpenCode 2.x runs MCP tools from a JavaScript program passed to its `execute`
tool, and records each call the program made. Decant keeps `execute` as the
model's tool call and adds one tool call per recorded inner call. An inner
call to `<server>.<tool>` is an MCP call named `mcp__<server>__<tool>`, exactly
as a direct call to that server is. OpenCode writes `<server>` with the same
`[^a-zA-Z0-9_-]` to `_` replacement it applies to direct MCP tool names, so
both forms of a call share one `mcp_server`. Inner calls with no namespace
(`search`) or in the `opencode` namespace are OpenCode built-ins and keep
their recorded name. Any other namespace is treated as an MCP server, so a
plugin that adds its own namespace to code mode would count as MCP. OpenCode
1.x has no `execute` tool and calls MCP tools directly as `<server>_<tool>`,
which Decant names `mcp__<server>__<tool>` like a 2.x direct call.

Inner calls are tool-call rows, so these numbers count both the `execute`
call and each inner call:

- `decant tool stats` and `decant mcp stats`, and `GET /api/tools/usage` and
  `GET /api/tools/mcp-usage`.
- The Dosu MCP call counters on sessions.
- `tool_calls` in `decant stats` and in token-economics buckets.
- The activity report's "Tool calls" figure and its tool table.
- A session report's tool table, so it can sum to more than that session's
  "Tool calls" total below.

These follow transcript blocks instead, so an `execute` call counts once
however many inner calls it made:

- A single session's "Tool calls" total (session detail and the session
  report), which counts `tool_use` blocks.
- A session's `error_count`, which counts failed result blocks.

Each inner call takes its own error status and input, but OpenCode records
only the program's combined output, so an inner call has no result, output
size, or duration; the `execute` call carries the output's context-window
volume once. An inner call that was still `running` when the program ended
has no error status either. Inner calls add no transcript blocks, so search
and transcripts show the program and its output once.

Generation is allocated from per-message usage when available, then by block
size when it is not. Claude Code journals one API response as a record per
content block (thinking, text, each tool call) that share the API message id,
so the response's output is split across all of those records' blocks: the
visible blocks keep their size, and the remainder is planning when the response
has a thinking block. Time is not regrouped, because each record is written when
its block finishes, so the gap before a record is the time that block took.
OpenCode records reasoning tokens for each step (a 1.x message), so a step's
planning is its reported reasoning, capped at its output, and the visible
blocks split the rest by size. Some providers stream reasoning text but report
zero reasoning tokens; such a step keeps the estimate above. An empty
reasoning part stays as a thinking block, because providers that hide
reasoning still bill it.
Output with no visible block to carry it, such as an
assistant record whose content is empty, still counts as generation and goes
to `communicating`. Tool-result bytes contribute to context-window volume, and
so does the text of a message from another agent (a Codex `agent_message`),
which the model reads the way it reads an Agent or SendMessage result.

When a source repeats a tool-call ID, calls and results pair one-to-one in
occurrence order. An unmatched call has no result volume, outcome, or duration;
it does not borrow the last result of another call with the same ID. Parser
diagnostics still report repeated IDs and surplus results, and the raw blocks
remain in the transcript.

Some kept records are neither model output nor a tool call:

- A message from another agent, or compacted history, is input the model
  reads, so its time is context.
- An image or document the user attaches is part of the user's turn.
- Instructions the harness injects, such as Codex `developer` messages and
  the AGENTS.md and environment block Codex sends as a user message, are
  stored as role `system`. The gap before one closes on the next message
  instead, so it counts toward the user's prompt or the model's next step.
- CLI notices, record types a parser keeps as role `other` without
  recognizing them, and model-fallback notices never reach the model. They
  carry no generation, window volume, or time.

Bucket costs are proportional allocations of the session's estimated input and
output cost, so they reconcile to the total but should not be read as separate
provider charges. Archive and date-range totals split each session's cost by
that session's own activity and then add the sessions up, so an archive's
bucket costs always equal the sum of its sessions' bucket costs.

Some dollars have no activity to follow. Output cost from a session with no
generation goes to `communicating`, since model output without a tool call or
thinking block is what that bucket holds. Input cost from a session with no
generation or window volume goes to `context`, the same default unknown work
gets, rather than overstating implementation. These dollars take the phase
split of the session's window volume, and a session with no recorded activity
is orientation.

Token counts and active time are rounded once per total. Each total is then
apportioned to buckets by largest remainder, and each bucket to its phases the
same way. Buckets add up to the total, and a bucket's phases add up to the
bucket. Costs are not rounded.

The API returns `cost_share` unrounded. The UI's whole-number cost and time
percentages use largest-remainder rounding, so each column adds up to exactly
100% instead of drifting to 99% or 101%.

The "How sessions ended" share column is the exception. It rounds each row to
one decimal on its own, so 1,462 of 2,953 sessions reads 49.5% rather than
being pushed down to 49% to make room for another row. Ties round up. Each
label is within 0.05 points of the exact share, so the column can miss 100.0%
by up to 0.05 points per row: 1, 1, 1, and 13 sessions read 6.3%, 6.3%, 6.3%,
and 81.3%, which total 100.2%. A nonzero share below 0.05% reads `<0.1%`, and a
share at or above 99.95% that is not the whole reads `>99.9%`. A range with no
top-level sessions shows `-`.

### Search counting

This defines the search count behind the searches-per-session recommendation
signal (keys starting `signal:search-heavy`). It is separate from activity
buckets and does not change how shell commands are bucketed above. A search is
a `Grep` or `Glob` tool call, or a shell statement whose command is a search
binary such as `rg`, `grep`, or `find`, or `git grep`. Statements are split the
same way as for activity buckets, outside quotes and heredoc bodies, so
`cd src && rg handler` counts once and `rg 'a;b' src` is one search. The command
is found the same way too, past variable assignments, `env`, `timeout`,
`git -C dir`, and a `bash -lc "<script>"` wrapper.

Only the first stage of a pipeline counts. A command such as
`ps aux | grep node` or `ls | xargs grep foo` filters or fans out another
command's output rather than searching a repository, so it does not count, and
neither does a search wrapped by `sudo`. Shell commands inside a Codex `exec`
program count like any other shell statement when the command is a literal
string. Commands assembled at runtime are invisible to the count. These cases
can make the reported shell and Codex search volume too low.

## Orientation and implementation

Phases are orthogonal to activity buckets:

- **Orientation** is everything before the first detected file edit.
- **Implementation** begins with that edit and includes everything after it.
- A session that never edits a file is entirely orientation.

Structured edit tools establish the boundary directly, including an
`apply_patch` call inside a Codex `exec` program. Shell edits use narrow,
high-confidence patterns such as `git apply`, `sed -i`, and explicit file-write
APIs (Node `fs.writeFileSync`, Python `open(..., "w")`, and pathlib
`Path.write_text`/`write_bytes`). The classifier prefers missing a weak signal
over moving the boundary forward on a false positive.

## Active time and user wait

Active time is an attribution from message timestamps, not stopwatch time. The
gap between two messages is charged to the later message, split across that
message's blocks, and capped at five minutes. Gaps closed by user-authored text
are reported separately as `waiting_on_user_ms`, including the share of an
image or document attached to that prompt. A question the model asks through a
tool (`AskUserQuestion`, including MCP copies, and Codex `request_user_input`)
is communicating, but its result arrives when the user answers, so the gap
before that result is waiting on the user too, like the time before a typed
prompt. A harness record between two messages does not split the gap; it closes
on the next message the model or user produced.

OpenCode dates each assistant step when its generation ended: the 2.x
`time.streamed`, when the provider response ended. Without it (1.x messages,
2.x rows migrated from 1.x, and steps that failed), a step with tools or with
every part timed is dated at its latest part that finished streaming (a text or
reasoning end, or a tool's run start). The gap before a step is then its
first-token latency plus generation, and the gap from the step to a tool
result, dated at the tool's `completed`, is the part of the tool's run left
after generation ended. A tool that finished before the step's stream ended
adds no gap of its own; its run overlaps generation and stays in the step's
share. A step without those times falls back to its completion, which waits for
its tools, and only to its start when nothing else was recorded. Tool calls are
dated and timed from when they started to run: `ran`, the 1.x
`state.time.start`, or on a row migrated from 1.x the tool part's `created`. A
step's parts stream concurrently, so their times cannot separate reasoning from
visible output: the planning share of a step's time is its reported reasoning
tokens over its output tokens, and its visible blocks split the rest by size.
Planning time for OpenCode is therefore an apportionment by tokens, not a
measurement.

Each gap is measured from the latest timestamp seen so far, not the previous
message's. Parallel work can log a message earlier than the one before it:
Codex records an MCP call when it ends and dates the call back by its duration.
A step back in time adds nothing, so overlapping calls are not counted twice
and active time never exceeds the session's span. Session `active_seconds` and
bucket active time follow the same rule.

Consequences:

- long idle periods do not dominate the result;
- blockless or missing-timestamp messages cannot contribute;
- wall-clock session duration can be much larger than active time;
- time estimates are best for relative comparisons, not billing or timesheets.

## Context-window occupancy and compaction

For one model call, occupancy is:

`input_tokens + cache_read_tokens + cache_creation_tokens`

It is the prompt resident in the window for that call, not cumulative token
consumption. Peak occupancy is the largest observed call or recorded
pre-compaction occupancy. Codex logs can carry
an explicit model window, Copilot CLI records the main agent's prompt limit
(`maxPromptTokens`) on each usage record, and OpenCode sessions take theirs from the models.dev
catalog OpenCode caches (in its database for 2.x; for a database with no
catalog, which is how 1.x leaves it, the `models.json` cache file 1.x keeps; the
window is unknown when neither exists). Claude and Gemini infer the window from the model
when the source does not record one, as do ATIF trajectories whose model is a
Claude or Gemini model, and the API marks inferred values. An
inferred window grows to the next published tier when a call already exceeded
the smaller one, so an inferred peak never reads above 100%.

Compactions come from provider boundary records, for ATIF from system
steps whose `extra.context_management.type` is `compaction`, and for Hermes
Agent from the summary row an in-place compaction writes
(`_compressed_summary`). Pre- and post-compaction token
counts are preserved when the source supplies enough information; missing
values remain unavailable rather than being invented.

## Distilled command success

`decant distill` reports `success_rate` per normalized command across the
sessions in scope. It counts only calls with a recorded result. Codex does not
record per-call results, so those calls stay out of the rate, and a command no
call recorded a result for has a `null` rate. Script comments floor the
percentage, so a command that ever failed never reads `100% ok`, and they omit
the percentage when the rate is `null`. Commands whose recorded calls all failed
are left out of scripts.

## Comparison with the previous period

When the date range has both a start and an end, the Analytics tiles compare
each total with the range of the same length that ends the day before it
starts. "Last 30 days" ending November 5 compares with the 30 days ending
October 6. The change is shown as a percentage of the earlier value, or in
percentage points for the cache hit rate. Open ranges, such as All time, have
no previous period, and when the previous value is zero the tile shows no
comparison line.

## Insights signals

Every signal reads the last 30 days of visible sessions. Signals are
recomputed when a sync ingests or reprices sessions, and when a session is
archived, deleted, or restored.

A signal is either about one repository or about the whole setup. The three
repository signals group sessions by repository root, the same key as the
`repo` filter, so a worktree counts toward its repository and equal relative
paths in two repositories are two files. Each of those rows names its
repository and carries it in `project_root`, `project_path`, `project_label`,
and `project_remote`. Sessions with no project cannot produce them.

| Signal | Scope | Fires when |
| --- | --- | --- |
| Tool error rate | Setup | A tool has at least 20 calls, at least 5 errors, and an error rate of at least 12% |
| Heavy MCP server | Setup | One of the three most-called servers has at least 50 calls |
| Busy tool | Setup | One of the two most-called non-MCP tools has at least 200 calls |
| Spend concentration | Setup | One model has at least 40% of estimated cost |
| Abandoned rate | Setup | At least 10 top-level sessions have an outcome label and more than 25% of them are `abandoned` |
| Ingest health | Setup | At least 15 top-level sessions, and at least 10% of them carry a diagnostic other than `unparsed_line` |
| Re-read file | Repository | At least 8 sessions read a file and at most 2 edited, wrote, or deleted it |
| Reworked file | Repository | At least 6 sessions edited or wrote a file |
| Searches per session | Repository | A repository has at least 20 top-level sessions and at least 5 searches per session |

Calls, errors, and error rates are the ones the Tools and MCP tables report
for the same 30 days. The five-error floor keeps a rate measured on a handful
of failures, such as 3 errors in 20 calls, out of the list.

The list shows at most 12 signals, ranked by score. Tool errors rank by error
count, and a tool on a claude.ai connector counts half, because the server
cannot be fixed locally. Its row advises changing how agents call it. At most
three tool-error rows are shown. When five or more tools qualify, the rest
fold into one "more tools fail often" row that names the next five. With
exactly four, each keeps its row. Re-read files, reworked files, and searches
per session show at most two rows each. Usage signals (heavy server, busy
tool) score lowest, so they are the first to drop.

The abandoned rate is archive-wide. Its detail names the two repositories
with the most abandoned sessions. Decant has no per-session outcome filter, so
the row points at `decant stats --by outcome` for the mix.

An open signal that stops meeting its threshold is marked implemented with
the source `activity`, and reopens if it qualifies again. A signal that still
meets its threshold but is left out by one of the caps above is removed
instead, and returns as an open row when it ranks again. Marks made by a
person or an agent are kept in both cases.

Keys are stable. The key of a repository signal ends in `.p` and a 16-digit
digest of the repository root. Rows written before signals were per
repository had no such suffix. On the next sync a mark on one of those keys
moves to the new row when exactly one repository qualifies for that path, and
stays on the old key when more than one does. An old row nobody marked is
removed.

## Data quality signals

`unparsed_line` means Decant could not normalize a source line and is treated
as a substantive ingest issue. Other diagnostics, such as an unknown record
type or imperfect tool linkage, are informational format-drift sensors. Both
are preserved, but informational notices should not be described as data loss
without inspecting the session's issue details.

`unreachable_project_directory` is informational as well, but it describes this
machine and not the transcript format: the session's project directory did not
answer in time, so its OpenCode project configs were not read and MCP servers
configured only there are not recognized. It does not count toward the ingest
health recommendation. See
[Project directories that do not answer](data-lifecycle.md#project-directories-that-do-not-answer).

For the machine-readable field definitions, see the
[OpenAPI contract](api/openapi.yaml). For practical queries, see
[Local API recipes](api/recipes.md).
