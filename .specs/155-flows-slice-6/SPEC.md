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

- **J1.** Open: a per-step `judge:` assesses the same attempt after its outcome and raises that attempt's judgement. A separate `agent` node with `role: judge` and `differs_from` runs after the reviewer returns, consumes its own step, and leaves a private `judgement.yaml` for the engine's deterministic rules. The separate node's event adds a closed verdict and optional stop-item code. Lean: per-step `judge:` through a declared role. The placement, budget and record differ and need a maintainer decision before implementation. Test: judge placement fixture checks the chosen order and attempts. Deliberate failure: dispatch the judge before the reviewed outcome is recorded. (`engine.ts:242`, `adapter.server.ts:53`, #155)
- **J2.** Decided: use the existing `FlowStepAdapter` seam with an explicit judge request and result. Inject a fixture adapter, send only the declared read inputs and apply the existing timeout and cancellation pattern. Central model configuration #176 can follow independently. Test: adapter invocation fixture records the role and bounded request. Deliberate failure: forward an undeclared output. (`adapter.server.ts:23`, `adapter.server.ts:53`, `adapter.server.ts:380`)
- **J3.** Decided: keep one server-owned default light model profile in local project flow settings. A node's `model:` can override it with a configured profile ID. Pin the resolved ID for the run, including on resume. An unresolved profile takes the J5 failure path. Test: profile fixture compares defaults across two projects, an override and a resume after a settings change. Deliberate failure: ignore the node override. (`adapter.server.ts:27`, #176)
- **J4.** Decided: validate `{ outcome, reason, confidence, evidence }` strictly. `reason` carries a code from the node's subset of `FlowReasonCodeSchema` and optional private text. Require finite confidence from 0 to 1, initially accepting 0.8 and above. Resolve every evidence reference against the attempt's declared, persisted inputs: an artefact ID and verified SHA-256, a check event sequence and ledger hash, or a file and line at the recorded commit. The public judgement carries `final`, `ruleHits`, `reasonCodes`, `engineTokens` and any store-minted `privateRef`. Store reason text, evidence and confidence in private details. Reserve `unsupported_judgement` for the engine and retain the existing successful `continue` envelope. Test: evidence and projection fixture includes a planted private reason and an invalid reference. Deliberate failure: skip the reference resolver. (`types.ts:197`, `types.ts:249`, `types.ts:380`, `store.server.ts:314`, `store.server.ts:1123`, `store.server.ts:2778`)
- **J5.** Decided: combine limits and rules with the model and any safety raise at the monotonic floor, ordered `continue < notify < decide < stop`. Timeout, malformed or missing response, low confidence or unresolved evidence contributes at least `decide` with `unsupported_judgement`. A `stop` stays `stop`. Apply the combined result before choosing a transition, clearing rewinds and reruns at `decide` or `stop`. Test: outcome property fixture checks all ranks with each failure mode. Deliberate failure: replace the maximum with the model outcome. (`engine.ts:498`)
- **J6.** Decided: commit one local judge intent per attempt with the rule floor and a token reservation before dispatch, outside deterministic event batches. Bound the call by that reservation and skip dispatch at a hard stop or ceiling. Settle once with actual usage in `judgement.engineTokens`, or charge the reservation if usage is unknown. Replay charges the recorded judgement once. If an intent survives without a judgement, recover to at least `decide` with `unsupported_judgement` and preserve a recorded `stop`. Never invoke the model again for that intent. Test: interrupted-judge fixture kills after invocation and before judgement, then resumes twice. Deliberate failure: dispatch again from the unresolved intent. (`types.ts:249`, `store.server.ts:330`, `store.server.ts:420`, `replay.ts:340`, `replay.ts:392`)
- **J7.** Decided: for the per-step option in J1, use an optional strict `judge: { role, read, reasons, model? }` on the base step schema for all step types. Require a declared role, bounded typed read references, closed reason codes and a bounded profile ID when supplied. Validate at the existing YAML boundary. Existing definitions remain valid. If J1 selects the separate node, validate its role and independence references on the agent schema. Test: validator golden fixtures include old flows, each eligible step type and malformed judge definitions. Deliberate failure: accept an unknown judge key. (`validator.ts:56`, `validator.ts:97`, `validator.ts:121`)

### Standing approval

- **G1.** Decided: keep grants in a project-local `flows.db` table across runs. A grant has a store-minted opaque ID, project ID, exact flow hash, allowed outcomes, budget, optional expiry and revocation state. Projection exports only the run's approval envelope in G2. Test: grant store and projection fixture reopens the database and exports a run. Deliberate failure: include the grant record in the export. (`store.server.ts:1438`, `.specs/155-flows-slice-4/SPEC.md:28`)
- **G2.** Decided: extend `flow_approved` with a strict standing approval variant `{ flowHash, by: standing_approval, scope: <opaque grant id> }`, emitted by the runner. Preserve the legacy human payload and exact-pin validation. Import validates the envelope and displays recorded approval in read-only history without a local grant. Test: approval ledger fixture round-trips both variants and refuses legacy mutations, free-text scope and execution after import. Deliberate failure: allow import to start a grant-backed run. (`types.ts:63`, `store.server.ts:758`, `.specs/155-flows-slice-4/SPEC.md:22`)
- **G3.** Open: only the human operator can create or revoke a grant. Options are a trusted local operator session or per-operation human confirmation through an operator-controlled local channel. Lean: a trusted local operator session with a server-derived identity. Keep grant management disabled until that identity is available. A successful revocation bars later dispatch and scoped outcome publication. Settle any already-dispatched attempt and stop the run before its next action. Test: identity and revocation fixture covers agent and remote refusals plus revocation during dispatch. Deliberate failure: accept a caller-supplied `actorId` as human proof. (`api.flows.tsx:295`, `ui-actions.server.ts:401`, `request-origin.server.ts:8`, `request-origin.server.ts:54`, #155)
- **G4.** Decided: v1 grant outcomes are the closed set `local_commit_ready_for_review`. A run may retain a local branch commit and finish at a ready-to-review diff. Push, merge, send and deploy stay human. Recheck the exact hash, project, allowed outcome, revocation and expiry at admission, resume, each dispatch and before retaining the result. Order revocation and dispatch admission so a committed revocation blocks further work. Test: scope fixture verifies local branch retention and blocks out-of-scope effects. Deliberate failure: remove the pre-dispatch expiry check. (`worktree.server.ts:338`, #155)
- **G5.** Decided: a grant-backed run may reach an `always: decide` step and wait there for a fresh human answer. Standing approval and pre-answers confer no authority at that gate. An unanswered gate cannot advance the flow. Test: ticket-to-PR fixture reaches `ready` with a saved choice and stays waiting until a human answers. Deliberate failure: allow the saved choice to settle `always: decide`. (`decisions.ts:55`, `decisions.ts:132`, `runner.server.ts:595`, `.specs/155-flows-slice-5/SPEC.md:36`)
- **G6.** Decided: option A, add a local, same-origin `start-under-grant` POST action alongside Start. Check direct loopback and the existing same-origin guard. The action selects an existing grant and its exact eligible catalogue definition. Trigger sources go to slice 7. (`api.flows.tsx:252`, `request-origin.server.ts:8`, `validator.ts:109`, #155)
- **G7.** Decided: use the stable project and run ID as the delivery key. Validate the grant and atomically bind that key to the grant ID, pin and approval before dispatch. Identical retries return the same run and can recover pending delivery. Conflicting reuse is refused. Test: duplicate-start fixture races two requests and retries after commit before response. Deliberate failure: make an identical retry allocate a fresh run ID. (`runner.server.ts:400`, `store.server.ts:1641`)
- **G8.** Decided: apply the grant ceiling per run. Persist the lower of each pinned flow and grant limit at admission. Use the recorded effective step and token budget on replay and for dispatch reservations, including J6. Stop with `ceiling_reached` if the next action exceeds it. A completed run may use its last reserved unit. Test: budget fixture starts two runs under one grant and resumes the first at its ceiling. Deliberate failure: use the uncapped flow budget at resume. (`store.server.ts:788`, `replay.ts:217`, `runner.server.ts:2127`)
- **G9.** Decided: each accepted unattended start records `flow_approved`, shows standing approval in the stream and posts one inbox `notify` card linked to the approval's run ID, sequence and hash. Wire the inbox target and extend D7 replay with a deterministic card ID based on the approval, without inventing a step judgement. Retry failed delivery before further dispatch. R1-8 is a prerequisite for the grant path: deliver committed notifications on the missing-claim and unanswered paths before moving on. Test: notice recovery fixture fails the start notice write after approval, retries twice and exercises the affected step notices. Deliberate failure: omit replay of the committed approval. (`runner.server.ts:462`, `runner.server.ts:1232`, `runner.server.ts:2926`, `ui-actions.server.ts:432`, `.specs/155-flows-d7-notify-replay/SPEC.md:24`)
- **G10.** Decided: require R2-5 and R1-7 before unattended runs. Expose Resume for interrupted grant runs, including when an answer is already durable. Settle that answer once and reconstruct classified same-check failure counts from the ledger. Recheck the grant before further dispatch. Recovery uses an explicit Resume or an identical start retry. Test: restart fixture crashes after a durable answer, settles it once and reaches the same repeated-check limit as an uninterrupted run. Deliberate failure: reset the failure count on resume. (`api.flows.tsx:313`, `ui-actions.server.ts:451`, `runner.server.ts:1338`, `runner.server.ts:3371`)
- **G11.** Decided: refuse wrong project, changed hashes, new or unapproved definitions, saved or inline editor submissions, dynamic children and exhausted grants. Resolve provenance on the server from the eligible catalogue. Refuse each protected dispatch in G4. Route unattended `decide` to a human inbox card using the existing head binding and offered choices, or `retry` and `stop` when absent. Answers require G3's human identity. Existing runtime permission requests still require a person. Test: refusal and routing fixture checks each refusal for zero forbidden dispatches and follows an inbox answer. Deliberate failure: treat ledger `source: project` as proof of eligibility. (`ui-actions.server.ts:263`, `decisions.ts:55`, `.specs/154-agent-client-protocol/SPEC.md:263`, #155)

### Out of scope

- Trigger sources move to slice 7 so the local start action can deliver standing approval without a trigger dispatcher (#155).
- Live runtimes and live model measurement wait for slice 3b. Agents answering `decide`, protected effects and cross-machine continuation are outside this slice. (`.specs/155-flows-slice-3/SPEC.md:31`, #155)

## Test plan

Run the named cases above in `test/flows/slice-6-judge.test.ts` and
`test/flows/slice-6-grants.test.ts` against synthetic flow definitions,
recorded evidence, temporary stores and worktrees, fake adapters and a fixture
inbox. Exercise the real flow action, runner, replay and projection boundaries.
Apply and reverse each deliberate failure in isolation. Use no live agents,
provider calls or external writes.

```sh
pnpm -C packages/deck exec vitest run test/flows/slice-6-judge.test.ts test/flows/slice-6-grants.test.ts
```

## Follow-ups

- Resolve J1 before implementation and G3 before enabling grant management.
- After slice 3b, compare rules-only and judged runs on the same #179 fixture
  and base. Record tokens per accepted result, loops, correct and missed
  escalations, false alarms, repro on base and head, human time and replay
  agreement. Require zero false passes, at least as many correct escalations
  and fewer false alarms (#179).

## Progress log

### 2026-11-29: Specify slice 6

- Recorded the judge and standing-approval contracts, open decisions and
  fixture proofs. Commit pending.
