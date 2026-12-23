# Local Serve API

`decant serve` runs the archive owner, source watcher, local HTTP API,
Server-Sent Events stream, and React UI in one Bun process. It listens on
`http://127.0.0.1:3000` by default.

The reference contract is [openapi.yaml](openapi.yaml). It describes every
`/api/*` operation, parameter, request body, response schema, and stable error
code. A running server exposes the same OpenAPI 3.1 document as JSON at
`GET /api/openapi.json`; its `info.version` is the running Decant version.

This page records the operational semantics around that contract.

## UI routes

- `GET /` (Analytics; grouped under Overview in the sidebar)
- `GET /projects`
- `GET /sessions`
- `GET /sessions/:id`
- `GET /search`
- `GET /analytics`
- `GET /insights`
- `GET /tools`
- `GET /files`
- `GET /settings`
- `GET /reports/analytics?from=YYYY-MM-DD&to=YYYY-MM-DD&source=SOURCE`
- `GET /reports/session/:id`

Any other non-API path returns `404` with the standard `not_found` error body.

The report UI routes render a light, print-ready preview with Back, Download
HTML, and Save as PDF controls. They read the local-only report operations;
the session preview intentionally omits transcript content.

Analytics statistics and reports accept a combined `source` filter. The
current values are `claude_code`, `codex_app`, `codex_cli`, `codex_other`,
`gemini_cli`, `opencode`, `cursor_cli`, `copilot_cli`, `vscode_copilot`, `atif`,
`hermes`, and `pi`.
An unknown value
returns `400` with the accepted values in `allowed`, before the archive is read. The Codex split reads
the source session's recorded `originator`/`source` metadata. The filter does
not infer an account identity. `GET /api/metadata/session-sources` returns only
source values represented by visible sessions in the local archive, and the
Analytics picker uses that list.

`GET /api/sessions`, `GET /api/stats/summary`, and
`GET /api/stats/by-dimension` also accept `repo`, a repository root path. It
matches sessions whose project is that root or one of its worktrees, where
`project` matches one exact path. `dim=repo` groups rows the same way, and
`dim=outcome` groups every run under the outcome label of its top-level
session: `completed`, `abandoned`, `failed`, or `(unclassified)`.

`dim=model` groups every recorded ID of a model into one row, whatever route it
came through. The row's `key` is the model's ID without the route, and
`recorded_models` splits the row's sessions, tokens, and cost by the ID and the
provider recorded for each request. `provider` is null for requests that name
none. `GET /api/analytics/model-sparklines` uses the same keys. The `model`
parameter of `GET /api/sessions` matches the same way: it accepts any recorded
ID of the model or its name, such as `GPT-5.6 Sol`. A session's own `model`
field is always the recorded ID. [Pricing](../pricing.md#how-a-recorded-id-finds-its-rate)
explains which IDs name the same model.

The API's `repo` takes one stored root and compares it as written. The CLI's
`--repo` on `decant ls` and `decant search` first resolves a directory, a
remote, or a repository name to stored roots, and includes every checkout that
shares the `origin` remote. `decant project ls --fields path,root_path` prints
each project beside its root.

## Access control

The API has no authentication. Any request that reaches the listener and passes
the local guard can read or mutate the whole archive.

- The default loopback bind admits local processes only.
- On a non-loopback bind, loopback source addresses and the trusted peers
  resolved at startup are admitted; every other source receives
  `403 forbidden_remote`.
- Trusted-peer sources use replacement precedence, not a union. The first
  present source wins: `--trusted-peer`, then `DECANT_TRUSTED_PEERS` whenever
  the variable is set, then `DECANT_TRUST_DEFAULT_GATEWAY=1`.
  `DECANT_TRUSTED_PEERS=` therefore means “trust nobody,” not “fall through.”
- Every trusted peer must be an IP address or an IPv4 CIDR. `decant serve`
  exits with an error at startup on an entry that could never match, such as
  `10.0.0.0/33` or a hostname, instead of silently trusting nobody.
- The gateway option contributes one address only when Decant proves the
  default route is a container veth to an on-link gateway inside
  `172.16.0.0/12`. It fails closed for host networking, macvlan/ipvlan,
  multi-homed hosts, and other unproven shapes. See
  [distribution.md](../distribution.md#docker).
- A write that sends `Origin` must name a loopback origin whose host and port
  equal the request's `Host` header, so a page on another localhost port gets
  `403 cross_origin_write`. `localhost`, `127.0.0.1`, and `[::1]` are distinct
  hosts here, and a missing port means the scheme's default. The bound port is
  not consulted, so a published port such as `-p 8080:3000` works when the
  browser's `Host` and `Origin` agree.
- `GET /api/events` is refused with `403 cross_origin_read` when the browser
  marks the request as coming from another page (`Sec-Fetch-Site` other than
  `same-origin` or `none`, or an `Origin` that fails the check above). Pages on
  other sites cannot read the stream anyway, but each open stream counts toward
  the client cap, so this keeps them from holding slots. `curl` and other
  clients that send neither header are admitted.
- Every UI page response sends `Content-Security-Policy: frame-ancestors
  'none'` and `X-Frame-Options: DENY`, so browsers refuse to show the UI inside
  another site's frame. A click inside such a frame would reach the API as a
  same-origin request that the `Origin` check cannot reject. UI pages also send
  `Referrer-Policy: no-referrer`, and UI pages, bundled assets, and JSON
  responses send `X-Content-Type-Options: nosniff`.
- The `Host` check is not authentication: a non-browser client can send
  `Host: localhost`. The `Origin` and `Sec-Fetch-Site` checks on writes are
  browser-drive protections, not credentials.

On a loopback bind, a command-line write may omit `Origin`. On a non-loopback
bind, a write that supplies neither `Origin` nor `Sec-Fetch-Site` is rejected
even when the source is trusted. For an explicit command-line write, supply an
`Origin` whose host and port match the `Host` header you send; for example:

```bash
curl --fail --silent --show-error \
  --request POST \
  --header 'Content-Type: application/json' \
  --header 'Origin: http://127.0.0.1:3000' \
  --data '{}' \
  http://127.0.0.1:3000/api/sync
```

If the client connects to a non-loopback address directly, it must also send a
loopback `Host` header. Admission still depends on the actual source address;
changing `Host` or `Origin` never makes an untrusted peer trusted.

The sync report counts oversized source files in `failed`. These files leave
archived rows and source metadata unchanged and are retried on every sync.

If a full read of a source that supports incremental ingestion ends before the
recorded file size, sync retries the read rather than archiving the partial
result. The report counts the file in `skipped` if those retries are exhausted.

## Response and archive semantics

JSON errors use the stable envelope `{ "error": string, "code": string, ... }`.
Expected recovery cases retain specific codes, including `archive_locked`,
`server_busy`, `schema_drift`, `schema_too_new`, `schema_too_old`,
`session_not_found`, and validation failures. `server_busy` is a retryable
`503`: `decant serve` runs heavy reads on two workers and queues at most 256
more, and refuses a read beyond that rather than letting the backlog grow.
`GET /api/events` answers the same way when 32 event streams are already
open. Unexpected failures return generic `internal_error` prose;
the structured stderr log retains the diagnostic.

`DECANT_NO_SYNC` and `--no-sync` suppress Decant-initiated startup, watch, and
sweep syncs. They do not disable `POST /api/sync`. A manual sync can share an
in-flight sync that already covers the request. If the watcher is syncing
only changed paths, the manual request waits for a full sync rather than
returning the watch sync's report.

Sync responses include `repriced` when stored session or activity costs changed.
A repricing-only sync also invalidates server economics caches and emits
`archive_updated`, even when `ingested` is zero. A sync that only regenerates
recommendations also emits `archive_updated` with `ingested` zero, but leaves
the economics caches alone.

`GET /api/sync-status` describes the server's current sync. `in_progress` turns
true when a sync starts and stays true if a queued sync takes over. For a sync
that starts on an idle server, `reason` and `progress` stay null until the sync
has discovered its sources and reported its first counts. When a queued sync
takes over, `in_progress` stays true while `reason` and `progress` reset to null
until the new sync reports its first update. Both reset to null when sync work
ends. A queued manual sync
clears `last_error` when it starts and again when it succeeds.
`archive_synced` is false only while a new archive waits for its first
completed sync. That is a sync that returned a report and was not cancelled,
even if the report counts individual file failures. The server opened the
archive with no sessions or ingested sources, and no sync has completed since.
A failed or cancelled sync leaves it false. Server-Sent Events are not replayed, so a client that connects or
reconnects during a sync reads this route to restore its state.

`GET /api/date-bounds` covers visible sessions only, with no
`include_archived` opt-in. `min` and `max` are the UTC calendar days of the
earliest and latest session start. `latest_started_at` is the latest start
time itself, so a client can name that day in its own time zone. Near midnight
UTC the local day can differ from `max`.

Session archive/delete state is local metadata. Archiving hides a session from
default lists, searches, and aggregate statistics. The `include_archived`
parameter on session-list and statistics operations opts it back into those
operations; full-text and command-palette search remain limited to visible
sessions. Deletion creates a tombstone keyed to source identity, so a later sync
does not restore the session. Neither operation modifies the source JSONL file.
Deletion removes the live rows, including descendants, and clears saved parser
state and diagnostics for source files no remaining session owns. It also
removes generated recommendations that name a file, tool, MCP server, model, or
project no remaining session uses. Catalog recommendations, and notes on
recommendations that stay, are not changed. The server purges deleted words from
the full-text index in the background, so a successful response does not mean
the purge has finished. SQLite may leave deleted text recoverable in freed pages
until `decant db vacuum` rewrites the archive. See
[What the archive stores](../data-lifecycle.md#what-the-archive-stores).

Session visibility also excludes sessions that hold no conversation. Claude Code
transcripts containing only local slash-command output, and Codex threads that
were created but never sent a prompt, are hidden from default lists, the
search index, and aggregate statistics in the same way as archived sessions.
Their rows stay in the archive and remain readable by id through
`GET /api/sessions/:id`. Each becomes visible once its source gains a real
prompt or reply.

`GET /api/update` is the only operation that can make an outbound request. It
asks the npm registry for the latest `@dosu/decant` version only when the
`updateCheck` setting or `DECANT_UPDATE_CHECK=1` turned checks on and the
cached answer in `update-check.json` is at least a day old. A failed check is
also cached, so an offline machine retries once an hour.

`GET /api/recommendations` rows carry `project_path`, `project_root`,
`project_label`, and `project_remote`. They are set on rows about one project
(re-read files, reworked files, and searches per session) and null on rows
about the whole setup (tool and MCP error rates, usage, model spend, the
abandoned rate, ingest health) and on catalog rows. `project_root` is the
value the `repo` filter takes. The archive stores no project on a
recommendation: the key of a project row ends in a digest of its repository
root, and the fields are resolved from the `project` table on each read.

`POST /api/launch/agent` accepts a `key` only when it uses the characters
recommendation keys are built from (`A-Z a-z 0-9 . _ : / -`, at most 256).
When the key belongs to a project row, the agent starts in that row's
`project_path` if it exists and is a directory. That is one filesystem check,
made at launch and never while listing. Otherwise the agent starts in the home
directory and the prompt says the project directory was not found.
`DECANT_SKILLS_DIR` overrides both. The response reports the directory as
`dir`. The request has no field that sets it.
`POST /api/launch/ide` requires an absolute `dir` that matches a project path or
root path in the archive. Both answer `400 invalid_request` otherwise.

`POST /api/background` accepts exactly `{ "enabled": boolean }` and only from
a loopback peer, because registering a login item persists on the machine. The
service it registers always serves the answering server's archive and port on
loopback. When `handoff` is true, the answering server stops about a quarter
second after responding so the service can bind its port. Poll
`GET /api/background` until `current` is true to know the service has taken
over. When `stopping` is true, the answering server is the service and stops
after responding. `409 background_unsupported` means this machine cannot run
the service, or the archive or executable path contains a control character
the unit file cannot hold. `500 background_failed` carries the launchd or
systemd error. Any other failure returns the generic `500 internal_error`,
and the server logs its details instead of sending them.

Report operations return self-contained, zero-JavaScript HTML. Session reports
omit transcript content by design.

Session summaries carry `cost_source`. `decant` means `estimated_cost_usd`
was priced from token usage at Decant's rates. `reported` means the source
recorded a per-request cost and Decant has no rate for the model, so the
recorded figure is shown (OpenCode records one; a recorded zero is never
used). `mixed` means some of the session's model rows were priced each way.
The label is decided when the session is read: a recorded figure counts only
while Decant still has no rate for its model, so a model that gains a rate
later reads as `decant` even if a figure was stored earlier.
Token-economics totals expose the reported share as `reported_cost_usd`.
`model_provider` is the provider route the model ran through when the source
records one. `model_routes` lists every recorded ID and provider behind the
session's model, busiest first, and a message's own `model_provider` names the one that
served it. OpenCode, Pi, and Copilot Chat in VS Code record a provider per
request, Hermes Agent per model, and Codex per session. `GET /api/config` includes `opencodeDir`, the OpenCode data
directory being read, `cursorDir`, the Cursor CLI chats directory,
`copilotDir`, the GitHub Copilot CLI session-state directory,
`vscodeCopilotDir`, the VS Code `User` directory read for Copilot Chat,
`atifDir`, the directory read for ATIF trajectory files (null when none is
configured), `hermesDir`, the Hermes Agent home directory (null when none
is configured), and `piDir`, the Pi sessions directory (null when none is
configured). When no override is set, Decant also reads VS Code Insiders'
`User` directory, which `vscodeCopilotDir` does not list.

Session summaries also carry `usage_available`. It is false for a session from
a source that may record no token usage, when none of the session's messages
carries any. Those sources are Cursor CLI, which stores none, Copilot Chat in
VS Code, whose builds from before April 2026 wrote none, ATIF trajectories,
where every metric is optional, and Hermes Agent, which records usage only per
session. A session with
`usage_available: false` reports `estimated_cost_usd` and token totals of 0.
Show them as unavailable, not free. An ATIF session without per-step token
counts still has usage when its `final_metrics` record token totals, zero
included, or when its estimated cost is above zero. A Hermes session has usage
when its token totals are above zero, or when Hermes recorded an API call or a
per-model usage row for it. Stats totals,
`/api/stats/by-dimension` rows, and `/api/projects` rows carry
`usage_sessions`, the number of top-level sessions in that scope or row with
usage available. A row whose `usage_sessions` is 0 has unavailable cost. One
where it is below `sessions` reports the cost of the sessions with usage
only.

### Session listing and command-palette index

`GET /api/sessions` returns a bare newest-first array, not an envelope with a
total or continuation token. Its `limit` defaults to 50 and has an effective
maximum of 100. Increment `offset` by the number of rows received; a final short
or empty page marks the end. When the result count is an exact multiple of the
page size, one empty request is required to confirm the end.

`GET /api/sessions/{id}` returns one page of the transcript. `message_limit`
defaults to 200 when omitted or zero and has an effective maximum of 2000;
`message_offset` starts at 0. Every response carries `message_offset`,
`message_limit`, and `has_more_messages`, so a client reads a long transcript
by advancing `message_offset` until `has_more_messages` is false. The summary,
subagents, and totals describe the whole session on every page.

`GET /api/sessions/{id}/issues` lists the problems ingest recorded for the
session's source file, oldest first. Each issue's `id` is its stable row
identity, so a client can key or deduplicate issues by it.

`GET /api/files`, `GET /api/tools/usage`, and `GET /api/tools/mcp-usage` return
aggregate rows. Their `limit` has an effective maximum of 1000.

`GET /api/tools/calls` filters its rows by each call's own timestamp, so a call
lands on the day it ran. Its first-page `summary` follows the aggregate rule
instead: calls from sessions whose `started_at` falls in the window, matching
`GET /api/tools/usage` and `GET /api/tools/mcp-usage`. The summary honors
`tool`, `server`, `session`, and `project`, and ignores `errors_only` and
`min_ms`, so `summary.calls` can differ from `total`.

Request bodies larger than 1 MiB get a `413` with an empty body before they
reach a route handler.
No documented request comes close to that size.

`GET /api/sessions/search-index` returns lightweight metadata for visible,
non-archived top-level sessions, newest first, as a bare array. Its `limit`
defaults to 5000, which is also its effective maximum. Page it like
`GET /api/sessions`: increment `offset` by the rows received, and a final short
or empty page marks the end. A session is visible when it is not user-archived,
not deleted, and not an empty conversation (Claude Code sessions that contain only
local slash-command output or Codex threads that were created but never received
a prompt). The search index is the command palette's local fuzzy-search haystack
and intentionally omits transcript content.

## Server-Sent Events

`GET /api/events` returns `text/event-stream`. The current event names are:

- `hello` — connection acknowledgement
- `ping` — heartbeat, normally every five seconds
- `ready` — source watcher initialized
- `sync_progress` — bounded progress snapshot for a running sync
- `sync` — terminal successful sync report
- `archive_updated` — archive-derived UI data changed; `reason` distinguishes
  the startup sync and background watcher activity from manual syncs,
  statistics rebuilds, and session-state changes
- `error` — watcher or sync failure
- `stopped` — source watcher stopped

Each `data` field is JSON and includes a matching `type`. The OpenAPI operation's
`x-sse-events` extension defines the payload schema for each name.

The server holds at most 32 event streams. Another request gets
`503 server_busy` with `retryable: true`. Events wait for a client that is
reading slowly and arrive in order. When more than 1 MiB is waiting, the server
discards it and ends the stream rather than dropping single events, because
`sync` and `error` are terminal. `EventSource` reconnects after the stream
ends, and the UI then reloads or offers the update it may have missed.
