# #154 ACP slice 5 | Live adapter matrix close-out

- Issue #154 (epic, stays open)
- Branch `154-acp-slice-5-live-matrix`
- Started 2026-11-29

## TL;DR

Close out the unrun rows of the live adapter matrix from the
[slice 3 SPEC](../154-acp-slice-3/SPEC.md#manual-live-verification) and the
[slice 2 walkthrough](../154-acp-slice-2/SPEC.md#step-7-maintainer-live-agy-walkthrough)
with opt-in live tests, an offline sibling for each, a synthetic negative
control for the slice 4 Resume proof, and a receipt. This slice is test and
receipt work only: it changes no product code. The scope is proposed as a
fifth ACP slice; the roadmap does not define one.

## Scope

In scope:
- Version probe, signed-out sign-in instruction and key isolation for Codex
  ACP (A3, A4, A5), each with a live case and an offline sibling in
  `packages/deck/test/runner/codex-acp-live.test.ts`.
- A live concurrent Codex and Antigravity check (A6) in a new
  `packages/deck/test/runner/acp-live-concurrent.test.ts`.
- A synthetic negative control for Resume identity (A7) in
  `packages/deck/test/runner/acp-registry.test.ts`.
- The receipt, including the operator walkthrough rows (A8).

Out of scope (and where it goes instead):
- Product code changes. A failed live check is recorded here against its
  command and version, then fixed in its own pull request.
- The live Flows runtime adapter, which needs its own SPEC.
- Bundling or installing adapters: Deck resolves them from `PATH`.

## Verification contract

- **A3 (version probe).** The installed `codex-acp`, resolved from `PATH`,
  passes Deck's version probe at or above the Codex manifest floor, with the
  manifest's display name and `args: []`. The probe runs standalone, without
  the agent working directory or the Codex environment allowlist; the probe
  inside a configured launch is exercised by the A5 and A1 live starts.
  Offline sibling: the same check
  against a fixture executable on a fixture `PATH` that prints
  `codex-acp 2.8.0`. The floor is read from the manifest, never a literal.
- **A4 (signed out).** A Codex ACP session started through the registry with
  an empty temporary `CODEX_HOME` yields `auth.required` carrying the Codex
  sign-in instruction (`codex login`). If the adapter reports nothing at start,
  the check sends exactly one prompt. If a keyring login still authenticates,
  the result is inconclusive and is reported as skipped, never as a pass.
  Offline sibling: the same registry path with a fixture adapter that answers
  `initialize` with error `-32000`.
- **A5 (key isolation).** With sentinel `OPENAI_API_KEY` and `CODEX_API_KEY`
  set in the environment handed to the registry, the session process started
  for a Codex home has neither key in its environment, read from
  `/proc/<pid>/environ`. Offline sibling: the same check against a fixture
  adapter. Linux only; elsewhere the case skips with a reason.
- **A6 (concurrent sessions).** A Codex home and an Antigravity home start
  concurrently, each completes one bounded prompt, the Codex prompt is
  cancelled independently, and both stop. After shutdown no `.runner.lock`
  remains and no process group is alive. The offline equivalent is the
  existing concurrent case in `acp-registry.test.ts`.
- **A7 (negative control).** A fixture adapter that issues a new session ID
  on each fresh start shows that a second fresh start does not reuse the
  saved ID, while explicit Resume returns the saved ID. This makes the
  slice 4 equality assertion meaningful.
- **A8 (operator receipt).** Each operator walkthrough row below is recorded
  with date, adapter version and result, or marked PENDING with a reason.
  Slice 3 rows for advertised resume support and resuming a saved session
  are ticked by reference to the
  [slice 4 receipt](../154-acp-slice-4/SPEC.md#receipt), not rerun.

## Test plan

Offline first, from the repository root, with both live gates unset and a
fixture `tmux` on `PATH` that prints an empty window list:

```sh
env -u DECK_LIVE_CODEX_ACP -u DECK_LIVE_AGY_ACP PATH="$FIXTURE_BIN:$PATH" \
  pnpm -C packages/deck exec vitest run test/runner/
```

Only the live cases may skip. Live cases are opt-in:

| Variable | Enables |
| --- | --- |
| `DECK_LIVE_CODEX_ACP=1` | A3, A4 and A5 live cases, and the slice 4 A1 case |
| `DECK_LIVE_CODEX_ACP=1` and `DECK_LIVE_AGY_ACP=1` | A6 |

Live run, after operator approval, on Linux with the signed-in test accounts
and both adapters on `PATH`. Every case name carries its criterion ID, so
`-t` selects the new cases without repeating A1:

```sh
codex-acp --version
agy --version
DECK_LIVE_CODEX_ACP=1 pnpm -C packages/deck exec vitest run test/runner/codex-acp-live.test.ts -t "A3|A4|A5"
DECK_LIVE_CODEX_ACP=1 DECK_LIVE_AGY_ACP=1 pnpm -C packages/deck exec vitest run test/runner/acp-live-concurrent.test.ts
```

Live cases inherit the operator's environment and override only
`AGENTS_HOME`, `MC_ACP_RUNNER` and, for A4, `CODEX_HOME`. They never use the
real tmux server (`listWindows` returns no windows) and remove their temporary
Deck homes in `finally`. Harness turns have a 30 second deadline.

The live cases sit in the Vitest tree behind these flags, following the
slice 4 A1 precedent, so unset both live flags before running `pnpm test`.

### Live send cap

Live runs are capped at 12 sends in total, approved by the operator for this
slice. Every prompt or message to a real agent counts as one send, including
cancelled and signed-out ones. A start that fails without sending a prompt
is not counted. Planned use is 9: A3 and A5 none, A4
one, A6 three, the A8 walkthrough four and the coexisting Base agent one.
Retries may use only the remaining three. The running count is kept in the
receipt.

A ledger file under the user's cache directory enforces the cap for harness
sends only (A1, A4 and A6): the test helper counts its lines before each send
and refuses the send once 12 are recorded. This is best effort across
concurrent runs. Deleting the file resets the count. The walkthrough and Base
sends are not counted by the helper, so the operator adds one ledger line per
manual send before making it. The receipt stays the human record.

## Evidence limits

- The session PID is the process Deck spawns. For a launcher that starts a
  separate backend, A5 inspects the launcher's environment, not the
  backend's. The backend inherits from the launcher, so a key absent from the
  launcher is absent from the backend, but a key the launcher adds itself is
  not observed.
- The custom extension half of the slice 3 row "Confirm custom extensions fail
  safely and API keys are not inherited" needs a real adapter to emit an
  unknown extension, which cannot be triggered on demand. It stays open. The
  synthetic case in `acp-registry.test.ts` covers the Deck side only.
- A4 depends on the adapter reporting sign-in failure as error `-32000` or an
  "authentication required" message at session setup. Deck maps that error
  at setup, not during a prompt.
- A keyring login can authenticate despite an empty `CODEX_HOME`; A4 then
  records inconclusive.
- A6 is a smoke: cancel settles the cancelled turn and the other session stays running; it does not test two in-flight turns.

## RECEIPT

Append, for each observed host run, the date, tested SHA, platform (OS and
architecture), exact command, result and sends used. Include the observed
adapter version for live evidence. Keep credentials, account details, session
IDs, host paths and raw logs out of the receipt.

| Date | Tested SHA | Platform | Command | Result | Sends (running total) |
| --- | --- | --- | --- | --- | --- |
| 2026-11-29 | fe9dfd7 | Linux x64, WSL2, Node 22.23.2 | `env -u DECK_LIVE_CODEX_ACP -u DECK_LIVE_AGY_ACP PATH="$FIXTURE_BIN:$PATH" pnpm -C packages/deck exec vitest run test/runner/` | Offline gate passed: 153 passed, 8 skipped. The skips are the five live cases (A1, A3, A4, A5, A6) and three existing tmux runner contract cases that also skip on `main` | 0 (0) |
| 2026-11-29 | fe9dfd7 | Linux x64, WSL2 | `codex-acp --version` | Not run. `@agentclientprotocol/codex-acp` is not installed on the verification host, so A3, A4 and A5 live and A6 stay open. Installing it was outside this run's approval | 0 (0) |
| 2026-11-29 | fe9dfd7 | Linux x64, WSL2 | `agy --version` | 1.5.18. No `agy` live case ran: A6 needs both adapters, and the A8 rows need an operator | 0 (0) |

Proof by breakage, each run offline with the live gates unset and reverted
by the exact inverse edit:

| Criterion | Mutation | Observed |
| --- | --- | --- |
| A3 | Codex manifest `semverFloor` set to `99.0.0` | A3 offline failed |
| A4 | Registry stops passing `authHint` to the session | A4 offline failed: the card carried the Antigravity hint |
| A5 | `OPENAI_API_KEY` added to the Codex environment allowlist | A5 offline failed: the key was in the session environment |
| A6 | Shutdown skips the last active session | The existing concurrent registry case failed at its status assertion, before the lock file assertions |
| A7 | Registry launches with no saved session ID on Resume | A7 failed: Resume returned a new session ID |

## Operator walkthrough (A8)

From the [slice 2 walkthrough](../154-acp-slice-2/SPEC.md#step-7-maintainer-live-agy-walkthrough),
with a disposable test agent and a separate Base agent on the same machine.

| Row | Date | Adapter version | Result |
| --- | --- | --- | --- |
| Start the test agent over ACP from its thread | | | PENDING: needs an operator in the Deck UI |
| Distinctive prompt and reply shown in the thread | | | PENDING: needs an operator in the Deck UI |
| Permission card approved, action proceeds | | | PENDING: Deck never grants a permission itself, so an operator must answer the card |
| Permission card denied, action declined | | | PENDING: as above |
| Stop | | | PENDING: needs an operator in the Deck UI |
| Restart Deck, Resume last session, context kept | | | PENDING: needs an operator to restart Deck |
| Base fallback after removing `.runner` | | | PENDING: starts an agent in the real tmux session, needs operator approval and a disposable Base agent |
| Separate Base agent still runs and receives an inbox message | | | PENDING: wakes a real Base agent, needs operator approval |
| Codex quota windows and reset times match source data | | | PENDING: needs quota telemetry enabled in the Codex configuration, which this run did not change |
| Stale, disabled and Azure quota displays | | | PENDING: as above |
| Advertised resume support (slice 3) | 2026-11-28 | codex-acp 2.8.0 | Ticked by reference to the slice 4 receipt |
| Resume a saved session (slice 3) | 2026-11-28 | codex-acp 2.8.0 | Ticked by reference to the slice 4 receipt |

## Follow-ups

- Install `@agentclientprotocol/codex-acp` on the verification host, then run
  the A3, A4, A5 and A6 live commands above within the remaining send cap.
- The A8 operator walkthrough rows, with a disposable test agent.
- A4 live may show that the adapter reports sign-in failure only during a
  prompt. Deck maps the error at session setup only, so that would be a
  failed check to fix in its own pull request.
- A6 cancels after a fixed delay. Poll until the cancelled turn shows output
  before cancelling, so the cancel always lands on a running turn.
- Docs: reconcile the "out of `pnpm test`" wording in `AGENTS.md` and
  `docs/testing-and-evals.md` with the flag-gated live cases in the Vitest
  tree.

## Log

### 2026-11-29: branch and SPEC
- What changed: started the branch from `origin/main` and wrote this SPEC
  with the verification contract, test plan, send cap and an empty receipt.
- Why: the live matrix rows from slices 2 and 3 were never run.
- Supersedes: nothing, additive.
- Commits: 6aa3f00

### 2026-11-29: tests, offline gate and receipt
- What changed: added the A3, A4 and A5 live cases and offline siblings, the
  A6 live concurrent case and the A7 negative control; recorded the offline
  gate, the proof by breakage and the live rows not run.
- Why: the offline siblings and the negative control are the deterministic
  half of the contract; the live half waits for the Codex adapter on the host.
- Supersedes: nothing, additive. Gate 2 stays open until the live rows run.
- Commits: fe9dfd7 (tests), this commit (receipt). Live sends used: 0 of 12.
