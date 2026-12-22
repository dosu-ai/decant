# Contributing to Decant

Thanks for improving Decant. Bug reports, feature proposals, documentation
fixes, and code contributions are welcome.

Before sharing logs or fixtures, remember that coding-agent transcripts can
contain source code, prompts, credentials, and local paths. Use synthetic data
only. See [Security and privacy](#security-and-privacy) below.

## Report a bug or propose a feature

Use the repository's issue templates. Paste the output of `decant doctor`,
which reports the version, install method, platform, schema versions,
discovery counts for each source, and archived session counts without any
transcript content. Add the exact
command, the expected result, and the actual result. A small, hand-written
synthetic reproduction is especially helpful.

Report security vulnerabilities privately through [SECURITY.md](SECURITY.md),
not a public issue.

## Development setup

Requirements:

- Bun 1.4.4 or newer.
- [just](https://just.systems), which runs the full local gate and the
  recipes in `justfile`.
- Docker only when changing the container build.
- Optional: [pre-commit](https://pre-commit.com) for local hooks.
- Optional: [T3 Code](https://t3.codes). `t3.json` declares project actions,
  but T3 runs them only after you import them under Settings → Projects →
  Actions → Import from t3.json. Once imported, `Setup Worktree` installs
  dependencies before the agent starts in worktrees you create, and in ones an
  agent creates with Full access. The other actions need `just` and run its
  `ts-check`, `fmt`, `serve-scratch`, and `dist-check` recipes.

```sh
git clone https://github.com/dosu-ai/decant.git
cd decant
bun run dev
```

`bun run dev` performs a frozen dependency install, starts the local UI at
<http://127.0.0.1:3000>, indexes existing sessions, and watches for changes.

Install the optional hooks with:

```sh
pre-commit install
```

Once the hooks are installed, formatting and the type check run on each
commit, and the test suite runs on `git push`.

## Before you start

Review time is limited, so agree on the problem before writing a large change:

- Bug fixes, pricing updates, and documentation fixes can go straight to a
  pull request. Link the issue if one exists.
- New sources, new commands, new UI features, and changes to existing behavior
  need an issue or a [discussion](https://github.com/dosu-ai/decant/discussions)
  first, where a maintainer agrees on the direction and scope.
- Solve one problem per pull request. A second fix or an unrelated cleanup
  goes in its own pull request.

If a maintainer picks up a stalled pull request, they continue it on a
maintainer branch with your commits squashed into one and a `Co-authored-by`
trailer crediting you, then close the original with a link to the new one.

## Make a change

Branch from `main`, keep the change focused, and add or update tests alongside
behavior changes. Coding agents should read [AGENTS.md](AGENTS.md) for the
architecture, invariants, and documentation map.

Useful contribution paths:

- New source parser, following [Add a source](docs/adding-a-source.md).
- Model pricing, which requires updating `src/cost.ts`, resolving new model ID
  spellings in `src/model-identity.ts`, adding focused tests, and citing dated first-party rates in
  [Pricing estimates](docs/pricing.md).
- Local API: update the implementation, `docs/api/openapi.yaml`,
  `docs/api/routes.md`, and contract tests together.
- Schema, which requires adding a new migration and never editing a migration
  already committed to a branch. Update the effective schema and migration
  tests together.
- UI: include a screenshot or short recording in the pull request.

When testing against a scratch archive, pass `--no-sync` or set
`DECANT_NO_SYNC` so it is not populated from your real session directories:

```sh
bun run src/cli.ts --db /tmp/decant-dev.db --no-sync serve --no-open
```

## Validate

Run the focused tests while iterating, then the full local gate before opening
a pull request:

```sh
bun test
bunx tsc --noEmit
bunx biome check .
bun run scripts/pr-policy.ts
just check
```

`scripts/pr-policy.ts` compares your branch with `origin/main` and fails if a
migration already on `main` changed, if a model rate or the route manifest
(`src/route-paths.ts`) changed without its docs, or if a fixture contains a
real home-directory path, email address, or key-shaped string. Add the
`docs-not-needed` label to a pull request when such a change truly needs no
doc update. Locally, set `PR_LABELS=docs-not-needed` before `just check` or
`just policy` to do the same.

`just check` also runs `scripts/dist-check.ts`, which builds and installs staged
native/npm artifacts, so it needs network access. It validates that the
compiled binary ships React's production build and passes distribution smoke
tests. If
Docker is in scope and available, also run a local image build and `--help`
smoke.

Do not weaken or remove tests to make a change pass.

## Commits and pull requests

- Use Conventional Commit prefixes such as `feat:`, `fix:`, `docs:`, `test:`,
  `refactor:`, and `chore:`.
- Sign commits. The protected `main` branch requires verified commits.
- Keep one concern per pull request and explain the user-visible outcome.
- Fill in every section of the pull request template, including the schema
  and privacy checkboxes, and keep its layout. Verification names the commands
  and checks you ran and what you saw. "Tests pass" alone is not evidence.
- Run `bun run scripts/pr-policy.ts` before pushing. It runs the same policy
  checks as CI: migrations already on `main` stay unchanged, docs change
  alongside rate and route-manifest changes, and fixtures get a pattern scan
  for real-looking home paths, emails, and credentials. It cannot see an edit
  to a migration you committed earlier on your own branch, and passing the
  scan does not prove a fixture is synthetic.
- Upload screenshots and recordings with the pull request: drag them into the
  description on GitHub, or, with push access, run
  `gh pr edit <n> --attach <image>`, which appends the upload to the current
  description. Add `--body-file <file>` only when that file holds the whole
  current description, because it replaces the body. Never commit PR-only
  assets.
- If a coding agent wrote the change, end the description with the model and
  harness.
- Link the issue the pull request closes when one exists.
- While a pull request waits on CI or review, wait for check and review events
  instead of polling. Check each bot finding against the source, fix the real
  ones, and answer false positives with a reason.
- Keep `main` green, as every pull request needs passing CI and review.

CodeRabbit reviews every pull request once it leaves draft. Its approval is
enough to merge unless the change touches a path in `.github/CODEOWNERS`, which
needs a maintainer's review. Maintainers squash-merge pull requests.

## Security and privacy

- Never commit real Claude Code, Codex, Gemini CLI, OpenCode, Cursor CLI,
  GitHub Copilot CLI, or Copilot Chat in VS Code sessions (including
  OpenCode's `opencode.db`, Cursor's `store.db`, Copilot CLI's `events.jsonl`,
  and VS Code's `chatSessions` files), a personal Decant archive,
  exported real sessions, tokens, keys, or `.env` files. Do not put content from
  these sources in fixtures or issues without sanitising it first.
- Write fixtures from scratch using invented prompts, paths, tool results, and
  identifiers. Editing a real transcript does not make it synthetic.
- Keep logs and issue output redacted. Prefer record shapes, counts, and field
  names over content.
- Decant stays offline at runtime. Features that require hosted services,
  outbound runtime calls, or LLM calls are out of scope.

## License

By contributing, you agree that your contributions are licensed under the
[Apache License 2.0](LICENSE).
