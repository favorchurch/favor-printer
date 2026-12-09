# Agent instructions

## Testing

- **What to test:** behavior, contracts, invariants and state transitions (printer lifecycle, backlog, status reducer, IPC and relay contracts). No snapshots and no tests that mirror the implementation. Technique: fast-check model-based tests ([favor-printer#9](https://github.com/favorchurch/favor-printer/issues/9), [rock-steward#156](https://github.com/favorchurch/rock-steward/issues/156)). Write deep properties for touched business-rule modules and as pre-merge proof; routine changes get ordinary example tests.
- **Setup:** package root is the repo root (`package.json`, `pnpm-lock.yaml`). Node >=22.13 (CI pins 22.13.0), pnpm 10 via `corepack enable`. Install with `pnpm install --frozen-lockfile`.
- **Tier 1, changeset checks:** `pnpm exec vitest run <path>` for the files you touched, then `pnpm typecheck`.
- **Tier 2, PR-ready proof:** `pnpm lint && pnpm typecheck && pnpm test`. All three must exit 0.
- **Tier 3, post-merge or deep runs:** raise property depth with `FC_NUM_RUNS=<n> pnpm test` (default 200 per property, from `app/src/shared/testing/property.ts`). Run `pnpm dist` for the unsigned build that CI also runs.
- **Tier 4, real data or credentials:** none in the Vitest suite. The only live test (`scripts/e2e-relay-sim.test.ts`) is skipped unless `RUN_LIVE_E2E` is set and targets a local RSVP checkout, never prod. Signing, notarization and real-printer checks are manual and outside the suite.
- **Replay a fast-check failure:** properties use the fixed `PROPERTY_SEED`, so rerun the same file. To replay a reported counterexample, set the printed values: `FC_SEED=<seed> FC_PATH="<path>" pnpm exec vitest run <file>`.
- **iOS:** `ios/` tests run in Xcode separately and are not part of `pnpm test`.
- **Boundaries:** tests never touch real printers, RSVP prod, signing secrets or other privileged secrets. There are no Rock or database reads or mutations here, and no Python or Deno code, so those guards do not apply. Keep the existing safety guards: `privacy.test.ts` (no PII in logs or UI), the secret-scan and vendor-check workflows, and the no-secrets CI job.
- **CI:** `.github/workflows/ci.yml` is canonical. It runs on `macos-latest`: install, lint, typecheck, test and an unsigned `pnpm dist`. Results appear in the GitHub Actions run for the PR.
- **Actions availability (checked 2026-10-13 with `gh api repos/favorchurch/favor-printer/actions/permissions`):** Actions is enabled but `allowed_actions` is `local_only`, so workflows that use marketplace actions currently end in `startup_failure`. Re-check with the same `gh api` command before relying on this. Until that changes, the test receipt is the local Tier 2 output quoted with its exit code in the PR or issue. Once Actions runs, the receipt is the PR's Actions run.
- **Ownership:** [rock-steward#157](https://github.com/favorchurch/rock-steward/issues/157) owns CI cadence, caching, runner and action permissions, required-check semantics and rollout. This is the single canonical testing section. Do not add a second one in CLAUDE.md or README.md.
- **Not allowed as checks:** `--passWithNoTests`, `--fix` commands, or scripts that are not in `package.json`.

## Releasing and signing

- **Procedure:** `docs/RELEASING.md`. Local signing and notarization use the keychain and credentials described in its "Signing keychain on the release Mac" section. Passwords and keys are never written to tracked files, logs or transcripts.
- **Keychain:** `~/Library/Keychains/favor-printer-beta6.keychain-db`, selected with `CSC_KEYCHAIN`. Its password is in the login keychain item `favor-printer-signing-keychain` (copy in `.secrets/`, ignored by git). The `.p12` backup in `.secrets/` rebuilds it. Capture the password into a variable, for example `KCPW="$(security find-generic-password -w ...)"`, and never run that command bare, because it prints the password into the transcript.
- **Publishing:** a release is published only with explicit approval for the channel. Beta tags (`vX.Y.Z-beta.N`) go to the Preview channel as a Pre-release. Never toggle the pre-release flag while publishing.

<!-- favor-review-policy:start -->
## Mandatory Favor PR review

Every pull request in this repository **MUST** be reviewed by Favor Review, the canonical PR review service, by posting the PR comment `/review` (default reviewer). Use `gh pr comment <n> --body "/review"`.

- **MUST NOT** replace it with self-review, a locally dispatched reviewer, a subagent, a direct model call or `@claude review`. These may supplement it only.
- **MUST** honor an explicit reviewer choice with the documented syntax: `/review codex`, `/review sonnet`, `/review opus`, `/review sonnet sub`, `/review opus sub` (default is `/review` or `/review shared`). Never switch reviewer silently.
- **MUST** confirm the published review is for the PR's current HEAD and base, and resolve blocking findings before merging. After any push, request the review again with the same command.
- **MUST** fail visibly: if the review fails, is unavailable, or the reviewer's subscription is exhausted, say so on the PR and stop. Do not merge on an acknowledgement alone. Only if the service is genuinely unavailable for this repository and repository policy permits another independent review may you use one, recorded on the PR as a **bootstrap exception** (never called a Favor Review).
- Reviews never authorize a merge by themselves; branch protection, required checks and deployment rules still apply.

Full instructions: the `favor-review` skill in https://github.com/favorchurch/favor-skills and https://github.com/favorchurch/favor-review/blob/main/docs/USAGE.md.
<!-- favor-review-policy:end -->
