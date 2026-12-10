# #155: Flows slice 6, judge and standing approval

- Issue: #155
- Branch: `155-flows-slice-6-spec`
- Started: 2026-11-29

## TL;DR

Add raise-only model judgement and let a local action start a run under a
human's standing approval for one exact flow hash. Keep spending bounded,
record each start, and route human decisions through the inbox.

## Scope

### Judge

- **J1.** Decided (2026-12-07): use a separate `agent` node with `role: judge` and `differs_from`, per the judge skill's Deck flows binding (section 6). It runs after the reviewer returns, consumes its own step, emits a closed verdict and optional stop-item code, and leaves a private `judgement.yaml` for the engine's deterministic rules. Because J4 and J6 below were written for the per-step option, align J4 (closed verdict, optional stop-item code) and J6 (intent sits on the judge's own step) with the separate-node shape before implementation. Test: judge placement fixture checks the chosen order and attempts. Deliberate failure: dispatch the judge before the reviewed outcome is recorded. (`engine.ts:242`, `adapter.server.ts:53`, #155)
- **J2.** Decided: use the existing `FlowStepAdapter` seam with an explicit judge request and result. Inject a fixture adapter, send only the declared read inputs and apply the existing timeout and cancellation pattern. Central model configuration #176 can follow independently. Test: adapter invocation fixture records the role and bounded request. Deliberate failure: forward an undeclared output. (`adapter.server.ts:23`, `adapter.server.ts:53`, `adapter.server.ts:380`)
- **J3.** Decided: keep one server-owned default light model profile in local project flow settings. A node's `model:` can override it with a configured profile ID. Pin the resolved ID for the run, including on resume. An unresolved profile takes the J5 failure path. Test: profile fixture compares defaults across two projects, an override and a resume after a settings change. Deliberate failure: ignore the node override. (`adapter.server.ts:27`, #176)
- **J4.** Decided: validate `{ outcome, reason, confidence, evidence }` strictly. `reason` carries a code from the node's subset of `FlowReasonCodeSchema` and optional private text. Require finite confidence from 0 to 1, initially accepting 0.8 and above. Resolve every evidence reference against the attempt's declared, persisted inputs: an artefact ID and verified SHA-256, a check event sequence and ledger hash, or a file and line at the recorded commit. The public judgement carries `final`, `ruleHits`, `reasonCodes`, `engineTokens` and any store-minted `privateRef`. Store reason text, evidence and confidence in private details. Reserve `unsupported_judgement` for the engine and retain the existing successful `continue` envelope. Test: evidence and projection fixture includes a planted private reason and an invalid reference. Deliberate failure: skip the reference resolver. (`types.ts:197`, `types.ts:249`, `types.ts:380`, `store.server.ts:314`, `store.server.ts:1123`, `store.server.ts:2778`)
- **J5.** Decided: combine limits and rules with the model and any safety raise at the monotonic floor, ordered `continue < notify < decide < stop`. Timeout, malformed or missing response, low confidence or unresolved evidence contributes at least `decide` with `unsupported_judgement`. A `stop` stays `stop`. Apply the combined result before choosing a transition, clearing rewinds and reruns at `decide` or `stop`. Test: outcome property fixture checks all ranks with each failure mode. Deliberate failure: replace the maximum with the model outcome. (`engine.ts:498`)
- **J6.** Decided: commit one local judge intent per attempt with the rule floor and a token reservation before dispatch, outside deterministic event batches. Bound the call by that reservation and skip dispatch at a hard stop or ceiling. Settle once with actual usage in `judgement.engineTokens`, or charge the reservation if usage is unknown. Replay charges the recorded judgement once. If an intent survives without a judgement, recover to at least `decide` with `unsupported_judgement` and preserve a recorded `stop`. Never invoke the model again for that intent. Test: interrupted-judge fixture kills after invocation and before judgement, then resumes twice. Deliberate failure: dispatch again from the unresolved intent. (`types.ts:249`, `store.server.ts:330`, `store.server.ts:420`, `replay.ts:340`, `replay.ts:392`)
- **J7.** Decided: following J1's separate-node decision, validate `role: judge`, `differs_from` independence references, bounded typed read references, closed reason codes and an optional bounded profile ID on the agent schema at the existing YAML boundary. Existing definitions remain valid. Test: validator golden fixtures include old flows, valid judge agent nodes and malformed judge definitions. Deliberate failure: accept an unknown judge key or missing independence reference. (`validator.ts:56`, `validator.ts:97`, `validator.ts:121`)

### Standing approval

- **G1.** Decided: keep grants in a project-local `flows.db` table across runs. A grant has a store-minted opaque ID, project ID, exact flow hash, allowed outcomes, budget, optional expiry and revocation state. Grant revocation commits under its own short lock, independent of the run owner lock. Projection exports only the run's approval envelope in G2. Test: grant store and projection fixture reopens the database and exports a run. Deliberate failure: include the grant record in the export. (`store.server.ts:1438`, `runner.server.ts:1140`, `store.server.ts:1444-1447`, `.specs/155-flows-slice-4/SPEC.md:28`)
- **G2.** Decided: extend `flow_approved` with a strict standing approval variant `{ flowHash, by: standing_approval, scope: <opaque grant id> }`, emitted by the runner. Preserve the legacy human payload and exact-pin validation. Import validates the envelope and displays recorded approval in read-only history without a local grant. Test: approval ledger fixture round-trips both variants and refuses legacy mutations, free-text scope and execution after import. Deliberate failure: allow import to start a grant-backed run. (`types.ts:63`, `store.server.ts:758`, `.specs/155-flows-slice-4/SPEC.md:22`)
- **G3.** <a name="g3"></a>Decided (2026-12-07): include same-user operator-verification controls (per-operation out-of-band confirmation for grant creation), configurable so an operator can enable or disable them (enabled by default; disabling explicitly accepts and documents the same-user OS shell limit). Existing approve, decide and preanswer paths prove no person: they accept a loopback request with no Origin header (`request-origin.server.ts:34`) and stamp `human` (`ui-actions.server.ts:453`, `store.server.ts:1857`). Grant creation and revocation, `start-under-grant`, and answers to grant-run gates and inbox cards stay disabled until verified operator identity handling is in place. A caller-supplied `actorId`, loopback or same-origin is never proof. The boundary must always hold against remote callers, cross-origin callers and Deck-launched runtimes, regardless of whether the same-user confirmation control is enabled or disabled. Revocation commits under G1's short lock. The runner rechecks the grant under G4 before each dispatch. A successful revocation bars later dispatch and later authorisation of scoped output (G4's one durable point), and the run stops before its next action. A non-judge agent or check attempt already dispatched settles without publication: its result is not retained as reviewable output, and its token reservation is charged once. A revocation that lands during a judge attempt is not covered by this settlement (R2-4, ticketed). Test: identity and revocation fixture covers Deck-launched runtime, remote and cross-origin refusals, same-user confirmation enabled and disabled modes, plus revocation during dispatch. Deliberate failure: accept a caller-supplied `actorId` as human proof. (`api.flows.tsx:295`, `ui-actions.server.ts:401`, `request-origin.server.ts:8`, `request-origin.server.ts:54`, #155)
- **G4.** Decided: v1 grant outcomes are the closed set `local_commit_ready_for_review`. A run may retain a local branch commit and finish at a ready-to-review diff. Push, merge, send and deploy stay human. Recheck the exact hash, project, allowed outcome, revocation and expiry at admission, resume and each dispatch. A grant authorises ready-for-review output only through grant-checked ledger appends (`artefact_recorded`, `step_result`, `run_finished(done)`), each checked in the same transaction as its own append. A committed revocation or expiry before the append bars that output: the step fails and the run stops with `grant_revoked` or `grant_expired`. Work in flight at revocation may leave private staging (an unpublished file, receipt or worktree). Before the stop, worktree recovery handles it; `purgeRun` clears artefact files and receipts. A crash after the stop commit needs manual Git cleanup, because terminal Resume returns without cleanup (`runner.server.ts:1395`). The `flow-...` branch is created at dispatch (`worktree.server.ts:217`), kept only after `step_result` commits, and rolled back best-effort on revocation. It is reviewable output only when that record exists. End-to-end retention needs the grant Start route to wire the workspace (R1-4). Order revocation and dispatch admission so a committed revocation blocks further work. Test: scope fixture verifies local branch retention and blocks out-of-scope effects, and checks that (a) revocation before the durable append leaves no recorded artefact, result or branch, (b) revocation after the last step stops the run instead of finishing `done`, (c) pending, not yet existing: staging left by a crash after the stop is cleaned up (needs R1-4 workspace wiring, and a post-stop crash currently needs manual Git cleanup). Deliberate failures: remove the pre-dispatch expiry check; keep the branch when `step_result` does not commit. (`worktree.server.ts:338`, #155)
- **G5.** Decided: a grant-backed run may reach an `always: decide` step and wait there for a fresh human answer from a verified operator under [G3](#g3). The existing `decideFlowFromUi` path stamps `human` without verifying that identity. Standing approval and pre-answers confer no authority at that gate. An unanswered gate cannot advance the flow. Test: assert the store refuses a live-only pre-answer save (`store.server.ts:776`). Then use a synthetic ledger already carrying a saved event to assert that the `always: decide` guard refuses to apply the saved answer (`decisions.ts:132`). The ticket-to-PR fixture reaches `ready` and stays waiting until a verified operator answers. Deliberate failure: allow the saved choice to settle `always: decide`. (`decisions.ts:55`, `runner.server.ts:595`, `.specs/155-flows-slice-5/SPEC.md:36`)
- **G6.** Decided: option A, add a local, same-origin `start-under-grant` POST action alongside Start. Check direct loopback and the existing same-origin guard. The action selects an existing grant and its exact eligible catalogue definition. Trigger sources go to slice 7. (`api.flows.tsx:252`, `request-origin.server.ts:8`, `validator.ts:109`, #155)
- **G7.** Decided: use the stable project and run ID as the delivery key. Validate the grant and atomically bind that key to the grant ID, pin and approval before dispatch. Identical retries return the same run and can recover pending delivery. Conflicting reuse is refused. Test: duplicate-start fixture races two requests and retries after commit before response. Deliberate failure: make an identical retry allocate a fresh run ID. (`runner.server.ts:400`, `store.server.ts:1641`)
- **G8.** Decided: apply the grant ceiling per run. Persist the lower of each pinned flow and grant limit at admission. Update `run_started` validation to accept a budget at most the pinned budget per dimension for `standing_approval` and require equality otherwise (`store.server.ts:791-795`). Replay and the stream read the recorded budget (`replay.ts:218`, `card-stream.ts:340`). Use that budget for dispatch reservations, including J6. Stop with `ceiling_reached` if the next action exceeds it. A completed run may use its last reserved unit. Test: budget fixture starts two runs under one grant and resumes the first at its ceiling. An import fixture has a lowered ceiling and no local grant and checks replay and stream totals against the recorded budget. Deliberate failure: use the uncapped flow budget at resume. (`runner.server.ts:2127`)
- **G9.** Decided: each accepted unattended start records `flow_approved`, shows standing approval in the stream and posts one inbox `notify` card linked to the approval's run ID, sequence and hash. Wire the inbox target and extend D7 replay with a deterministic card ID based on the approval, without inventing a step judgement. Retry failed delivery before further dispatch. The grant path requires delivery of committed notifications on the missing-claim and unanswered paths before moving on. Test: notice recovery fixture fails the start notice write after approval, retries twice and exercises the affected step notices. Deliberate failure: omit replay of the committed approval. (`runner.server.ts:462`, `runner.server.ts:1232`, `runner.server.ts:2926`, `ui-actions.server.ts:432`, `.specs/155-flows-d7-notify-replay/SPEC.md:24`)
- **G10.** Decided: require interrupted decision resume and durable same-check failure counts before unattended runs (`.specs/155-flows-slice-3/SPEC.md:107`). Expose Resume for interrupted grant runs, including when an answer is already durable. Settle that answer once. Persist a bounded `errorClass` on check failure and reconstruct same-check failure counts from the ledger. When a legacy record lacks `errorClass`, count all prior failures for that check (`runner.server.ts:3380`). Recheck the grant before further dispatch. Recovery uses an explicit Resume or an identical start retry. Test: restart fixture crashes after a durable answer, settles it once and reaches the same repeated-check limit as an uninterrupted run. Deliberate failure: reset the failure count on resume. (`api.flows.tsx:313`, `ui-actions.server.ts:451`, `runner.server.ts:1338`, `runner.server.ts:3371`)
- **G11.** Decided: refuse wrong project, changed hashes, new or unapproved definitions, saved or inline editor submissions, dynamic children and expired or revoked grants (G4). Resolve provenance on the server from the eligible catalogue. Refuse each protected dispatch in G4. Route unattended `decide` to a human inbox card using the existing head binding and offered choices, or `retry` and `stop` when absent. Inbox answers require a verified operator under [G3](#g3), including when submitted through `decideFlowFromUi`. Existing runtime permission requests still require a person. Test: refusal and routing fixture checks each refusal for zero forbidden dispatches and follows an inbox answer. Deliberate failure: treat ledger `source: project` as proof of eligibility. (`ui-actions.server.ts:263`, `decisions.ts:55`, #155)

### Out of scope

- Trigger sources move to slice 7 so the local start action can deliver standing approval without a trigger dispatcher (#155).
- Live runtimes and live model measurement wait for slice 3b. Agents answering `decide`, protected effects and cross-machine continuation are outside this slice. (`.specs/155-flows-slice-3/SPEC.md:31`, #155)

## Test plan

Run the named cases above in `test/flows/slice-6-judge.test.ts`,
`test/flows/slice-6-approval.test.ts` (G1 to G3, G6 to G8) and
`test/flows/slice-6-approval-gates.test.ts` (G4, G5, G9 to G11) and
`test/flows/slice-6-approval-ui.test.tsx` (stream approval and Resume) against synthetic flow definitions,
recorded evidence, temporary stores and worktrees, fake adapters and a fixture
inbox. Exercise the real flow action, runner, replay and projection boundaries.
Apply and reverse each deliberate failure in isolation. Use no live agents,
provider calls or external writes.

```sh
pnpm -C packages/deck exec vitest run test/flows/slice-6-judge.test.ts test/flows/slice-6-approval.test.ts test/flows/slice-6-approval-gates.test.ts test/flows/slice-6-approval-ui.test.tsx
```

## Follow-ups

- Align J4 (closed verdict, optional stop-item code) and J6 (intent on the judge's own step) with the J1 separate-node decision before judge implementation, and specify the G3 configurable confirmation setting before enabling grant management.
- After slice 3b, compare rules-only and judged runs on the same #179 fixture
  and base. Record tokens per accepted result, loops, correct and missed
  escalations, false alarms, repro on base and head, human time and replay
  agreement. Require zero false passes, at least as many correct escalations
  and fewer false alarms (#179).

## Progress log

### 2026-11-29: Specify slice 6

- Recorded the judge and standing-approval contracts, open decisions and
  fixture proofs.

### 2026-11-29: Independent review round

- R1-1 human identity unverified (G3, G5, G11) fixed in 15d76b3.
- R1-2 judge choice vs downstream contracts (J1) fixed in 15d76b3.
- R1-3 G5 negative control fixed in 15d76b3.
- R1-4 revocation lock fixed in 15d76b3.
- R1-5 portable budget validation (G8) fixed in 15d76b3.
- R1-6 G10 failure classes fixed in 15d76b3.
- R1-7 citations fixed in 15d76b3.
- Dangling references and the stale "Commit pending" line fixed in 15d76b3.

### 2026-11-29: Devin review round

- J1 wording, G11 wording and this log entry fixed in the next commit.
- The missing DCO sign-offs on the first two commits are with the owner.

### 2026-12-07: Maintainer decisions recorded (J1, G3)

- Recorded maintainer decision on J1: separate `agent` node with `role: judge` and `differs_from` (Option A), flagging J4 and J6 alignment before judge implementation.
- Recorded maintainer decision on G3: include same-user operator-verification controls for grant creation, configurable to enable or disable.

### 2026-12-09: Judge implementation (J1 to J7)

- Aligned J4 and J6 with the J1 separate-node decision: the closed verdict
  `{ outcome, reason, confidence, evidence, stopItem? }` comes from the judge
  node's own attempt, and the intent, rule floor and reservation sit on that
  attempt, not on the reviewed step.
- Node-level `differs_from` is a list of declared role names. The runner also
  refuses a judge adapter that shares an identity with any of them.
- The public judgement keeps `final`, `ruleHits`, `reasonCodes`,
  `engineTokens` and a store-minted `privateRef`. Reason text, confidence,
  evidence and `stopItem` live in the private `judgement.yaml` detail. A
  stop-list item raises the outcome to at least `decide`.
- The profile and its reservation are pinned per run at first start. Usage
  above the reservation takes the J5 path and charges the reservation.
- A crash between `step_started` and the intent row keeps the existing K1
  stop, since nothing was dispatched.
- G8 dependency: reservations are checked against the pinned flow budget;
  grant ceilings follow in Part 2.

### 2026-12-09: Standing approval implementation (G1 to G11)

- G1: grants live in `flow_grants`, bindings in `grant_runs`, both in the
  project `flows.db`. IDs are `grant_` plus 32 hex, minted by the store.
  Grant writes use a grant-only connection (`openFlowsGrantStore`) with its
  own `BEGIN IMMEDIATE`, so revocation commits while a runner holds the owner
  lock. The export carries only the run's `flow_approved` envelope.
- G2: `flow_approved` is a strict union of the legacy human payload and
  `{ flowHash, by: standing_approval, scope }`. The standing variant is
  runner-only and, live, must name a local grant covering the pin; historical
  import validates the shape without a grant. The stream shows the recorded
  approval. Plain Start refuses a grant-backed run.
- G3: `operator-identity.server.ts` mints a single-use `VerifiedOperator`
  bound to the digest of one operation (60 s). Remote, cross-origin (no
  Origin, or `Sec-Fetch-Site` other than `same-origin`) and Deck-launched
  runtime callers are refused in both modes. Grant creation adds an
  out-of-band code from a pluggable verifier (local console implementation,
  code on stderr); on by default, off with `DECK_FLOWS_GRANT_CONFIRMATION=0`,
  which accepts the documented same-user OS shell limit. The runtime probe
  maps the loopback peer port through `/proc` to a process and refuses when
  it or an ancestor carries `DECK_PTY_SESSION_ID`; it fails closed when it
  cannot map the peer.
- G4: dispatch admission re-reads the grant inside the `step_started`
  transaction; resume and pre-retention (agent result and local branch)
  recheck it. A refused attempt is settled with `step_failed`, a `stop`
  judgement (`ruleHits: [grant_invalid]`) and `run_finished` with
  `grant_revoked` or `grant_expired`. Grant-eligible definitions must have
  `output.kind` absent or `branch_ready`.
- G5: the store refuses `preanswer_given` on a standing-approval run. Gate
  answers on grant runs go through `submitHandoffReturn` with a verified
  operator, whose server-owned ID is stamped.
- G6/G7: `start-under-grant` resolves the exact catalogue definition, then
  `admitGrantRun` pins, plans, records the standing approval and binds the
  run in one transaction. An identical retry returns the same run (or
  `inProgress` while it runs); a different grant or pin, or a run without a
  binding, is a conflict.
- G8: the bound budget is min(pinned, grant) per dimension, recorded on
  `run_started`; replay and the stream read it, and J6 reservations are
  checked against it.
- G9: the approval notice ID is `act_` plus 20 hex of sha256 over the run
  ID, approval sequence and hash; it uses step `flow` and reason
  `standing_approval`. Committed notices are delivered before each dispatch
  on a grant run, and a failure stops the start until a retry delivers it.
  The missing-claim and unanswered paths record their notices as ledger
  `judgement(final: notify)` events, so this replay covers them by
  construction; the proofs exercise the approval notice and one step notice.
- G10: `check_result` carries an optional bounded `errorClass`
  (`unclassified` when out of shape); same-check counts are rebuilt from the
  ledger, counting all prior failures when any lacks a class. Resume is an
  identical start-under-grant retry; the stream offers it for an admitted or
  running grant run, including one with a durable answer.
- G11: eligibility is re-resolved from the catalogue on every start and
  retry, never from the ledger `source`. Drafts, inline YAML and unknown
  references, and a catalogue file whose name differs from its `flow:` name
  (the run records `flow.flow`, so Resume could not re-resolve it), are
  `not_in_catalogue`. Inbox-file answers on grant runs count
  as unanswered; the card is posted for routing only.
- Deliberate failures: each applied alone, red, restored, green. G6 has no
  named failure; dropping the loopback refusal was used. G2 and G8 have a
  second barrier (missing binding conflict; the store's ceiling rule), so
  their red shows the first barrier gone, not an unguarded dispatch.
- Gaps: the dev server load context carries no peer port, and the runtime
  probe reads `/proc` (Linux only), so grant operations are refused on the
  dev server and on macOS or Windows; only `DECK_PTY_SESSION_ID`
  marks a Deck runtime (PTY and ACP launches both set it); runtime
  permission requests are unchanged; a revocation that commits between the
  pre-retention check and the retaining commit is caught at the next
  dispatch, not before retention. `type: flow` steps do not validate today,
  so the dynamic-children refusal is defence in depth.
- Depends on Part 1 (J6 reservations, judge settlement). Trigger sources
  stay in slice 7.

### 2026-12-09: Part 2 review pass 1 fixes (R1-1 to R1-3)

- R1-1: the runtime probe matches the complete accepted socket tuple (the
  caller's address and port as the row's local endpoint, the server's as its
  remote endpoint; the production load context now carries the server's
  local address and port). More than one matching socket, no owner, an
  unreadable or unparseable ancestor stat, or an ancestry walk that does not
  reach init is `unknown`. A socket held by several processes is classified
  by every holder.
- R1-2: decision cards for grant runs carry `flow-project-id` and
  `flow-grant`. A thread Answer on such a card is checked against the ledger
  (head sequence and hash, open handoff, offered choice), needs a verified
  operator and settles through the verified decide path; the card is marked
  answered only after settlement. Refusals leave it open; free-text and
  pushback replies are refused on grant gates. Dismiss is unchanged (the run
  still treats it as unanswered).
- R1-3: the store checks the grant inside the transaction that commits
  `artefact_recorded`, `check_result`, an agent or check `step_result`, and
  `run_finished(done)`. A refused result settles the attempt and stops the
  run with the grant reason; a refused `done` (last step or a verified
  `end: done` answer) stops it instead. Branch retention follows the
  committed result rather than a separate read. Decision and handoff results
  record a person's answer and are not checked.

### 2026-12-09: Part 2 review pass 2 fix (R2-3)

- R2-3: an inbox Answer on a grant gate clears the card only when its own
  answer settled the gate; an expired gate returns 409 and keeps the card
  open, while the resumed run still records the expiry and its stop.

### 2026-12-09: G3/G4 revocation guarantee narrowed (maintainer decision, option A)

- Review passes 1 and 2 (R1-3, R2-5, R2-6) showed the runner cannot make a file write, receipt or Git branch atomic with a ledger commit. G3 and G4 now promise grant-checked ledger appends rather than atomic publication. Before the stop, worktree recovery and `purgeRun` clear staging; a post-stop crash needs manual Git cleanup. The branch is kept only after `step_result` commits, with best-effort rollback on revocation. Test (c) is pending and needs R1-4 workspace wiring. R2-4 (revocation during a judge attempt) stays ticketed. Wording corrected after review pass 3 (R3-1, R3-2, R3-3).

### 2026-12-10: Part 2 PR review fixes (six rows)

- Runtime probe: a process whose environment is unreadable and whose `/proc/<pid>/status` shows a different owner uid than the server skips only its marker check; the walk continues through its stat, so a marked ancestor above it (a runtime's `sudo` child) is still a runtime, and reaching init gives `not_runtime`. An unreadable same-user or unverifiable process, or an unreadable stat, still fails closed. EACCES fixtures in the tuple probe test. (A first version stopped the walk at the foreign process, which accepted a runtime's `sudo` child; corrected in a follow-up commit.)
- Grant cards are addressed to `mcUser(env)`, the participant the thread view uses, including when `MC_USER` is unset.
- An accepted decide on a grant run marks the gate's latest inbox card answered once; a refusal leaves it open. The inbox Answer path relies on the same call. Not handled: a crash between the durable answer and the card write (to be ticketed).
- R2-1: an inbox Answer marks the exact card it was given on, in that thread's repo, agent and participant, through the same single card-answer call; the stream path still marks the gate's card in the flows inbox target, and the resumed run's notices still go to the flows target.
- Resume is offered for grant runs in `waiting_decision`. It is the existing identical start retry, which writes the card only if missing. No delivery state was added, so the stream cannot tell a delivered card from a missing one and offers Resume for every waiting grant run; a retry with the card present is a no-op.
- Resume errors render beside the Resume button, visible without an active decision.
- F2: a waiting grant run whose grant is revoked or expired is refused at `runFlow` entry with `FlowGrantRefusedError`, using the existing run grant check, before any write (no ledger event, no inbox card). It is not stopped there because `run_finished` is barred while a gate is open. Consequences: a gate under a dead grant no longer records its `on_unanswered` expiry when resumed, and its card is not re-delivered; the run stays waiting. The decide path after an accepted answer is unaffected (the answer is committed first, so the run is no longer waiting) and still stops for the grant as in R1-3. The approved-state check is unchanged.
- The in-transaction grant check reads the server clock itself; the event `at` no longer decides expiry. Event timestamps are unchanged. No existing test relied on injecting `at` for expiry: the G4 expiry test waits in real time and G11 fakes `Date`, both of which still refuse.
