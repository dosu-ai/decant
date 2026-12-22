---
name: update-model-pricing
description: Add or change model token rates in Decant. Use when a provider publishes new pricing, a new model needs a rate, a model ID pattern fails to match, or a retired model should stop inheriting a current tier's price.
---

# Update model pricing

Rates live in `src/cost.ts`, `src/model-identity.ts` decides which model a
recorded ID names, and `docs/pricing.md` documents both. AGENTS.md
invariant 4 explains why stored costs follow current rates.

## Steps

1. Verify every rate against the provider's first-party pricing page. Do not
   use third-party aggregators or memory.
2. Add the rate in `src/cost.ts` under the model's canonical ID, or a
   `RATE_KEYS` entry when it bills at another entry's rates. Change
   `src/model-identity.ts` only when an ID spelling fails to resolve to its
   model. An unknown or retired model stays unpriced rather than falling
   through to another tier.
3. Update `docs/pricing.md`: the table row, the source link list, and the dated
   "verified on" sentence at the top.
4. Add cases to `test/cost.test.ts` for each new or changed pattern, including
   dated-suffix variants of the model ID, and new spellings to
   `test/model-identity.test.ts`.
5. If context-window sizes changed too, update the model window tests in
   `test/context-window.test.ts`.

## What happens to existing archives

Every sync reprices stored session and activity costs with current rates, so a
rate change needs no migration. Bump `INGEST_PIPELINE_REVISION` only when
unchanged sources must be re-derived, for example when session model selection
changes which model a session is attributed to. When an ID loses its rate or
changes price tier, bump `MODEL_USAGE_FORMAT_VERSION` in `src/model-usage.ts`.

## Goldens

Golden outputs that include cost change when a fixture model's rate changes.
Review that diff line by line, then regenerate with
`bun run scripts/regen-goldens.ts --i-reviewed-the-diff`.

## Prior art

`git log --oneline -- src/cost.ts docs/pricing.md` shows earlier pricing
changes and the tests that shipped with them.
