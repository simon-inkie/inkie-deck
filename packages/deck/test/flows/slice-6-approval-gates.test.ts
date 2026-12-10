/**
 * Slice 6 Part 2 standing-approval proofs, G4, G5 and G9 to G11 (SPEC .specs/155-flows-slice-6).
 * Synthetic definitions, fake adapters, a fake verifier, a temporary git repository and a
 * temporary inbox only.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { selectPreanswer } from "../../app/lib/flows/decisions.js";
import { buildDeterministicApprovalNoticeId, type InboxBridgeTarget } from "../../app/lib/flows/inbox-bridge.server.js";
import { loadRunState } from "../../app/lib/flows/load-run.server.js";
import { OperatorVerificationError } from "../../app/lib/flows/operator-identity.server.js";
import { acquireOwnerLock } from "../../app/lib/flows/owner.server.js";
import { readFlowCardStream } from "../../app/lib/flows/reader.server.js";
import { planAndApproveRun, runFlow, submitHandoffReturn, type CrashPoint } from "../../app/lib/flows/runner.server.js";
import { FlowGrantRefusedError, openFlowsGrantStore, openFlowsStore } from "../../app/lib/flows/store.server.js";
import type { FlowEvent } from "../../app/lib/flows/types.js";
import {
  decideFlowFromUi,
  FlowGrantIneligibleError,
  saveFlowPreanswerFromUi,
} from "../../app/lib/flows/ui-actions.server.js";
import type { FileInboxRepository } from "../../app/lib/inbox.server.js";
import { action as flowsAction } from "~/routes/api.flows";
import {
  browserRequest,
  createGrant,
  DEFAULT_PROJECT as projectId,
  loopbackContext,
  recordingAdapter,
  setupGrantHarness,
  simpleGrantFlow,
  startUnderGrant,
  verifiedOperator,
  writeCatalogueFlow,
  type GrantHarness,
} from "./slice-6-approval-fixture.js";

const ticketFlow = `flow: grant-ticket
version: 1
title: Synthetic ticket to PR
output:
  kind: branch_ready
workspace:
  kind: git-worktree
  base: main
roles:
  builder:
    runtime: pty
limits:
  budget:
    steps: 20
    tokens: 50000
steps:
  - id: intake
    type: decision
    title: Confirm ticket scope
    options:
      - key: start
        label: Start work
      - key: stop
        label: Stop run
        end: stopped
  - id: build
    type: agent
    role: builder
    outputs:
      - branch
      - head_sha
  - id: verify
    type: check
    against: build.head_sha
    run:
      - test
    on_fail:
      goto: build
  - id: ready
    type: decision
    title: Ready for human PR action
    always: decide
    options:
      - key: open-pr-myself
        label: Open PR myself
        end: done
      - key: stop
        label: Stop run
        end: stopped
`;

const checksFlow = `flow: grant-checks
version: 1
output:
  kind: branch_ready
limits:
  max_attempts: 10
  max_rewinds: 10
  same_check_fail_limit: 3
  budget:
    steps: 40
    tokens: 50000
steps:
  - id: build
    type: agent
    outputs: [draft]
  - id: verify
    type: check
    against: draft
    run: [check_nonempty]
    on_fail:
      goto: build
  - id: ready
    type: decision
    always: decide
    options:
      - key: open-pr-myself
        label: Open PR myself
        end: done
      - key: stop
        label: Stop run
        end: stopped
`;

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function events(h: GrantHarness, runId: string): FlowEvent[] {
  return loadRunState(projectId, runId, { dataRoot: h.dataRoot }).events;
}

function activeHandoffId(h: GrantHarness, runId: string): string {
  return loadRunState(projectId, runId, { dataRoot: h.dataRoot }).state.activeHandoff!.handoffId;
}

async function verifiedDecide(
  h: GrantHarness,
  runId: string,
  choiceKey: string,
  runOptions: Record<string, unknown>,
) {
  const handoffId = activeHandoffId(h, runId);
  const operator = verifiedOperator(h, "grant_gate_answer", { projectId, runId, handoffId, choiceKey });
  return decideFlowFromUi({ projectId, runId, handoffId, choiceKey, dataRoot: h.dataRoot, operator, inbox: h.inbox, runOptions });
}

function revokeGrant(h: GrantHarness, grantId: string): void {
  const grants = openFlowsGrantStore(projectId, { dataRoot: h.dataRoot });
  try {
    grants.revokeGrant(grantId);
  } finally {
    grants.close();
  }
}

/** An inbox repository whose writes fail while `failing(block)` says so. */
function flakyInbox(h: GrantHarness, failing: (block: string) => boolean): InboxBridgeTarget {
  const inner = h.repo;
  const repo = new Proxy(inner, {
    get(target, prop, receiver) {
      if (prop === "writeReply") {
        return async (agent: string, participant: string, block: unknown) => {
          if (failing(JSON.stringify(block))) throw new Error("synthetic inbox write failure");
          return target.writeReply(agent, participant, block as never);
        };
      }
      const value = Reflect.get(target, prop, receiver) as unknown;
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  }) as FileInboxRepository;
  return { ...h.inbox, repo };
}

/** The deterministic approval notice ID from the committed row's sequence and hash. */
function approvalNoticeId(h: GrantHarness, runId: string): string {
  const store = openFlowsStore(projectId, { dataRoot: h.dataRoot, readonly: true });
  try {
    const approval = store.getEvents(runId).find((row) => row.event_type === "flow_approved")!;
    return buildDeterministicApprovalNoticeId(runId, approval.seq, approval.hash);
  } finally {
    store.close();
  }
}

async function actionIds(h: GrantHarness): Promise<string[]> {
  const blocks = await h.repo.readBlocks(h.inbox.agentName, h.inbox.participantName);
  return blocks.map((b) => b.actionCard?.actionId).filter((id): id is string => Boolean(id));
}

describe("slice 6 standing approval: scope, gates, notices, resume, refusals", { timeout: 90_000 }, () => {
  let h: GrantHarness;
  let calls: string[];

  beforeEach(() => {
    h = setupGrantHarness();
    calls = [];
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    h.cleanup();
  });

  describe("with a git repository", () => {
    let repoRoot: string;
    let worktreeRoot: string;
    let runOptions: Record<string, unknown>;

    beforeEach(() => {
      repoRoot = path.join(h.scratch, "repo");
      worktreeRoot = path.join(h.scratch, "worktrees");
      fs.mkdirSync(repoRoot);
      fs.mkdirSync(worktreeRoot);
      git(repoRoot, ["init", "--quiet", "--initial-branch=main"]);
      git(repoRoot, ["config", "user.email", "fixture@example.invalid"]);
      git(repoRoot, ["config", "user.name", "Fixture"]);
      fs.writeFileSync(path.join(repoRoot, "README.md"), "fixture\n");
      git(repoRoot, ["add", "README.md"]);
      git(repoRoot, ["commit", "--quiet", "-m", "base"]);
      runOptions = {
        workspaceRepoRoot: repoRoot,
        worktreeRoot,
        adapters: { builder: builderAdapter() },
        checkCommands: { test: { command: process.execPath, args: ["-e", "process.exit(0)"] } },
      };
    });

    function builderAdapter(onDispatch?: () => void) {
      return {
        id: "fixture-builder",
        runtimeKind: "pty" as const,
        async dispatch(ctx: { step: { id: string }; worktreePath?: string }) {
          calls.push(ctx.step.id);
          fs.writeFileSync(path.join(ctx.worktreePath!, "fix.txt"), "the fix\n");
          git(ctx.worktreePath!, ["add", "fix.txt"]);
          git(ctx.worktreePath!, ["-c", "user.email=fixture@example.invalid", "-c", "user.name=Fixture", "commit", "--quiet", "-m", "fix"]);
          onDispatch?.();
          return { kind: "agent" as const, tokensUsed: 100 };
        },
      };
    }

    const flowBranches = () => git(repoRoot, ["branch", "--list", "flow-*"]);

    // -------------------------------------------------------------------------
    // G4 scope, G5 gates, G11 inbox routing: synthetic ticket-to-PR
    // -------------------------------------------------------------------------
    it("G4/G5/G11: waits at each gate for a verified answer, ignores inbox answers and keeps only a local branch", async () => {
      const hash = writeCatalogueFlow(h, "grant-ticket", ticketFlow);
      const grant = createGrant(h, { projectId, flowRef: "grant-ticket", flowHash: hash });
      const start = () => startUnderGrant(h, { runId: "ticket", grantId: grant.grantId, flowRef: "grant-ticket", runOptions });

      await expect(start()).resolves.toMatchObject({ finalStatus: "waiting_decision", created: true });
      const intake = loadRunState(projectId, "ticket", { dataRoot: h.dataRoot }).state.activeHandoff!;
      expect(intake.stepId).toBe("intake");

      // G11: the gate is routed to an inbox card with its offered choices; an inbox answer is not proof.
      const cards = await h.repo.readBlocks(h.inbox.agentName, h.inbox.participantName);
      expect(cards.some((b) => b.card !== undefined && JSON.stringify(b).includes(intake.handoffId))).toBe(true);
      await h.repo.answerCard(h.inbox.agentName, h.inbox.participantName, intake.handoffId, "start");
      await expect(start()).resolves.toMatchObject({ finalStatus: "waiting_decision", created: false });
      expect(calls).toEqual([]);
      expect(events(h, "ticket").some((e) => e.type === "handoff_returned")).toBe(false);

      // An unverified decide is refused, with or without a body actorId.
      await expect(decideFlowFromUi({ projectId, runId: "ticket", handoffId: intake.handoffId, choiceKey: "start",
        dataRoot: h.dataRoot, inbox: h.inbox, runOptions })).rejects.toBeInstanceOf(OperatorVerificationError);
      await expect(decideFlowFromUi({ projectId, runId: "ticket", handoffId: intake.handoffId, choiceKey: "start",
        dataRoot: h.dataRoot, inbox: h.inbox, runOptions, operator: { actorId: "operator-1" } }))
        .rejects.toBeInstanceOf(OperatorVerificationError);
      // The route refuses a Deck-launched runtime answering the gate.
      vi.stubEnv("FLOWS_DATA_ROOT", h.dataRoot);
      vi.stubEnv("HOST", undefined);
      h.probe.verdict = "deck_runtime";
      const request = browserRequest({ intent: "decide", projectId, runId: "ticket", handoffId: intake.handoffId, choiceKey: "start" });
      const refused = await flowsAction({ request, url: new URL(request.url), pattern: "/api/flows", params: {}, context: loopbackContext } as never)
        .catch((thrown: unknown) => thrown as Response);
      expect(refused.status).toBe(403);
      h.probe.verdict = "not_runtime";
      expect(calls).toEqual([]);

      // G5: the verified answer advances to build and verify, then the always-decide gate waits.
      await expect(verifiedDecide(h, "ticket", "start", runOptions)).resolves.toMatchObject({ finalStatus: "waiting_decision" });
      expect(calls).toEqual(["build"]);
      const ready = loadRunState(projectId, "ticket", { dataRoot: h.dataRoot }).state.activeHandoff!;
      expect(ready).toMatchObject({ stepId: "ready", alwaysDecide: true });
      await h.repo.answerCard(h.inbox.agentName, h.inbox.participantName, ready.handoffId, "open-pr-myself");
      await expect(start()).resolves.toMatchObject({ finalStatus: "waiting_decision" });

      const returned = events(h, "ticket").filter((e) => e.type === "handoff_returned");
      expect(returned).toHaveLength(1);
      expect(returned[0]).toMatchObject({ actor: "human", data: { actorId: "verified-op" } });

      await expect(verifiedDecide(h, "ticket", "open-pr-myself", runOptions))
        .resolves.toMatchObject({ finalStatus: "finished", terminalOutcome: "done" });
      // G4: the only effect is a retained local branch carrying the commit; no remote exists.
      const branch = loadRunState(projectId, "ticket", { dataRoot: h.dataRoot }).state.stepStates["build"]!.outputs["branch"]!;
      expect(flowBranches()).toContain(branch);
      expect(git(repoRoot, ["show", `${branch}:fix.txt`])).toBe("the fix");
      expect(git(repoRoot, ["remote"])).toBe("");
      expect(git(repoRoot, ["rev-parse", "main"])).toBe(git(repoRoot, ["rev-parse", `${branch}~1`]));
    });

    it("G4: a revocation during the agent attempt retains no branch and stops before the next action", async () => {
      const yaml = ticketFlow.replace(/  - id: intake[\s\S]*?end: stopped\n(?=  - id: build)/, "");
      const hash = writeCatalogueFlow(h, "grant-ticket", yaml);
      const grant = createGrant(h, { projectId, flowRef: "grant-ticket", flowHash: hash });
      const revoke = () => {
        const grants = openFlowsGrantStore(projectId, { dataRoot: h.dataRoot });
        try {
          grants.revokeGrant(grant.grantId);
        } finally {
          grants.close();
        }
      };
      const res = await startUnderGrant(h, { runId: "revoked", grantId: grant.grantId, flowRef: "grant-ticket",
        runOptions: { ...runOptions, adapters: { builder: builderAdapter(revoke) } } });
      expect(res).toMatchObject({ finalStatus: "stopped", terminalReason: "grant_revoked" });
      expect(calls).toEqual(["build"]);
      expect(flowBranches()).toBe("");
      expect(events(h, "revoked").some((e) => e.type === "step_started" && e.stepId === "verify")).toBe(false);
    });

    it("R1-3: a revocation racing result retention after the pre-retention read publishes nothing", async () => {
      const yaml = ticketFlow.replace(/  - id: intake[\s\S]*?end: stopped\n(?=  - id: build)/, "");
      const hash = writeCatalogueFlow(h, "grant-ticket", yaml);
      const grant = createGrant(h, { projectId, flowRef: "grant-ticket", flowHash: hash });
      // evaluateSignals runs after the adapter returned and the pre-retention read passed, before
      // the artefact and result are committed: the revocation lands in that window.
      const res = await startUnderGrant(h, { runId: "raced", grantId: grant.grantId, flowRef: "grant-ticket",
        runOptions: { ...runOptions, evaluateSignals: ({ step }: { step: { id: string } }) => {
          if (step.id === "build") revokeGrant(h, grant.grantId);
          return {};
        } } });
      expect(res).toMatchObject({ finalStatus: "stopped", terminalReason: "grant_revoked" });
      expect(calls).toEqual(["build"]);
      const ledger = events(h, "raced");
      expect(ledger.filter((e) => e.type === "artefact_recorded" || e.type === "step_result")).toEqual([]);
      expect(ledger.filter((e) => "stepId" in e && e.stepId === "build").map((e) => e.type))
        .toEqual(["step_started", "step_failed", "judgement"]);
      expect(flowBranches()).toBe("");
    });
  });

  it("R1-3: a revocation after the last result stops the run instead of finishing done", async () => {
    const hash = writeCatalogueFlow(h, "grant-simple", simpleGrantFlow());
    const grant = createGrant(h, { projectId, flowRef: "grant-simple", flowHash: hash });
    let judged = 0;
    const res = await startUnderGrant(h, { runId: "late", grantId: grant.grantId, flowRef: "grant-simple",
      runOptions: { adapter: recordingAdapter(calls), onCrashPoint: (point: CrashPoint) => {
        if (point === "K9_AFTER_JUDGEMENT" && ++judged === 3) revokeGrant(h, grant.grantId);
      } } });
    expect(calls).toEqual(["one", "two", "three"]);
    expect(res).toMatchObject({ finalStatus: "stopped", terminalReason: "grant_revoked" });
    const late = events(h, "late");
    expect(late.at(-1)).toMatchObject({ type: "run_finished", data: { outcome: "stopped", reasonCode: "grant_revoked" } });
    // Step three's result was committed before the revocation, so it stands; only `done` is refused.
    expect(late.at(-2)).toMatchObject({ type: "judgement", stepId: "three", data: { final: "continue" } });
  });

  it("R1-3: a verified done answer after revocation records the answer but stops the run", async () => {
    const yaml = simpleGrantFlow("grant-gate-done").replace("  - id: two\n    type: agent\n  - id: three\n    type: agent\n", `  - id: ready
    type: decision
    always: decide
    options:
      - key: open-pr-myself
        label: Open PR myself
        end: done
      - key: stop
        label: Stop
        end: stopped
`);
    const hash = writeCatalogueFlow(h, "grant-gate-done", yaml);
    const grant = createGrant(h, { projectId, flowRef: "grant-gate-done", flowHash: hash });
    const runOptions = { adapter: recordingAdapter(calls) };
    await expect(startUnderGrant(h, { runId: "gate-done", grantId: grant.grantId, flowRef: "grant-gate-done", runOptions }))
      .resolves.toMatchObject({ finalStatus: "waiting_decision" });
    revokeGrant(h, grant.grantId);
    await expect(verifiedDecide(h, "gate-done", "open-pr-myself", runOptions))
      .resolves.toMatchObject({ finalStatus: "stopped", terminalReason: "grant_revoked" });
    const ledger = events(h, "gate-done");
    expect(ledger.filter((e) => e.type === "handoff_returned")).toHaveLength(1);
    expect(ledger.some((e) => e.type === "run_finished" && e.data.outcome === "done")).toBe(false);
  });

  it("G4: refuses out-of-scope outcomes and outputs, and expiry before the second dispatch stops the run", async () => {
    const hash = writeCatalogueFlow(h, "grant-simple", simpleGrantFlow());
    for (const outcome of ["push", "merge", "send", "deploy"]) {
      expect(() => createGrant(h, { projectId, flowRef: "grant-simple", flowHash: hash, allowedOutcomes: [outcome] })).toThrow();
    }
    const prHash = writeCatalogueFlow(h, "grant-pr", simpleGrantFlow("grant-pr").replace("kind: branch_ready", "kind: pull_request"));
    expect(() => createGrant(h, { projectId, flowRef: "grant-pr", flowHash: prHash }))
      .toThrow(expect.objectContaining({ reason: "out_of_scope_output" }) as unknown as Error);

    // The grant lapses while the check settles; the check is not a retained result, so only the
    // pre-dispatch admission of `three` can stop the run.
    const checkYaml = simpleGrantFlow("grant-expiry").replace("  - id: two\n    type: agent\n",
      "  - id: two\n    type: check\n    against: draft\n    run: [check_nonempty]\n");
    const expiryHash = writeCatalogueFlow(h, "grant-expiry", checkYaml);
    const expiresAt = Date.now() + 4000;
    const grant = createGrant(h, { projectId, flowRef: "grant-expiry", flowHash: expiryHash,
      expiresAt: new Date(expiresAt).toISOString() });
    const res = await startUnderGrant(h, { runId: "expired", grantId: grant.grantId, flowRef: "grant-expiry",
      runOptions: {
        adapter: recordingAdapter(calls),
        stepTimeoutMs: 30_000,
        onCheckRun: async ({ defaultPassed }: { defaultPassed: boolean }) => {
          while (Date.now() <= expiresAt + 50) await new Promise((r) => setTimeout(r, 50));
          return { passed: defaultPassed };
        },
      } });
    expect(res).toMatchObject({ finalStatus: "stopped", terminalReason: "grant_expired" });
    expect(calls).toEqual(["one"]);
    expect(events(h, "expired").filter((e) => e.type === "step_started").map((e) => "stepId" in e && e.stepId)).toEqual(["one", "two"]);
  });

  // ---------------------------------------------------------------------------
  // G5: pre-answers confer no authority
  // ---------------------------------------------------------------------------
  it("G5: the store refuses a pre-answer on a grant run and the always-decide guard refuses a saved answer", async () => {
    const hash = writeCatalogueFlow(h, "grant-checks", checksFlow.replace("  - id: ready", `  - id: confirm
    type: decision
    options:
      - key: go
        label: Go
      - key: stop
        label: Stop
        end: stopped
  - id: ready`));
    const grant = createGrant(h, { projectId, flowRef: "grant-checks", flowHash: hash });
    // Admitted but not yet started: the only window in which a pre-answer could be saved.
    const lock = acquireOwnerLock(projectId, h.dataRoot);
    try {
      const store = openFlowsStore(projectId, { dataRoot: h.dataRoot, ownerLock: lock });
      try {
        store.admitGrantRun({ runId: "pre", grantId: grant.grantId, flowRef: "grant-checks", flowHash: hash,
          flowYamlBytes: fs.readFileSync(path.join(h.projectRoot, ".deck", "flows", "grant-checks.yaml"), "utf8"),
          source: "project", expectedDecisions: ["confirm"] });
      } finally {
        store.close();
      }
    } finally {
      lock.release();
    }
    expect(() => saveFlowPreanswerFromUi({ projectId, runId: "pre", flowHash: hash, stepId: "confirm", choiceKey: "go",
      dataRoot: h.dataRoot })).toThrow(/standing approval takes no pre-answers/);

    // A human-approved run carries a saved event; re-aimed at the always-decide step it is never applied.
    const yaml = fs.readFileSync(path.join(h.projectRoot, ".deck", "flows", "grant-checks.yaml"), "utf8");
    planAndApproveRun({ projectId, runId: "human", flowYaml: yaml, dataRoot: h.dataRoot });
    saveFlowPreanswerFromUi({ projectId, runId: "human", flowHash: hash, stepId: "confirm", choiceKey: "go", dataRoot: h.dataRoot });
    await expect(runFlow(projectId, "human", { dataRoot: h.dataRoot, adapter: recordingAdapter(calls),
      onCheckRun: () => ({ passed: true }) })).resolves.toMatchObject({ finalStatus: "waiting_decision" });
    const { flow, state, events: ledger } = loadRunState(projectId, "human", { dataRoot: h.dataRoot });
    expect(state.activeHandoff).toMatchObject({ stepId: "ready", alwaysDecide: true });
    const reaimed = ledger.map((e) => e.type === "preanswer_given"
      ? { ...e, data: { ...e.data, stepId: "ready", choiceKey: "open-pr-myself" } }
      : e);
    expect(selectPreanswer({
      step: flow.steps.find((s) => s.id === "ready")!,
      handoff: state.activeHandoff!,
      now: ledger.at(-1)!.at,
      events: reaimed,
      budgetRemaining: state.budgetRemaining,
      rewindsRemaining: 6,
    })).toBeUndefined();
  });

  // ---------------------------------------------------------------------------
  // G9: approval and step notices, delivered before further dispatch
  // ---------------------------------------------------------------------------
  it("PR fix 6: an admission delayed across the expiry boundary is refused on the commit-time clock", async () => {
    const hash = writeCatalogueFlow(h, "grant-simple", simpleGrantFlow());
    const expiresAt = new Date(Date.now() + 60_000).toISOString();
    const grant = createGrant(h, { projectId, flowRef: "grant-simple", flowHash: hash, expiresAt });
    // The caller took its timestamp before the boundary, then waited for the write lock past it.
    const takenBeforeLock = new Date(Date.parse(expiresAt) - 30_000).toISOString();
    vi.useFakeTimers({ toFake: ["Date"], now: Date.parse(expiresAt) + 1_000 });
    const lock = acquireOwnerLock(projectId, h.dataRoot);
    try {
      const store = openFlowsStore(projectId, { dataRoot: h.dataRoot, ownerLock: lock });
      try {
        expect(() => store.admitGrantRun({ runId: "late", grantId: grant.grantId, flowRef: "grant-simple", flowHash: hash,
          flowYamlBytes: fs.readFileSync(path.join(h.projectRoot, ".deck", "flows", "grant-simple.yaml"), "utf8"),
          source: "project", expectedDecisions: [], at: takenBeforeLock })).toThrow(expect.objectContaining({ reason: "expired" }));
        expect(store.getGrantRun("late")).toBeFalsy();
      } finally {
        store.close();
      }
    } finally {
      lock.release();
      vi.useRealTimers();
    }
  });

  it("G9: a failed start notice is retried twice before any dispatch, then posted once", async () => {
    const hash = writeCatalogueFlow(h, "grant-simple", simpleGrantFlow());
    const grant = createGrant(h, { projectId, flowRef: "grant-simple", flowHash: hash });
    let failures = 2;
    const inbox = flakyInbox(h, () => failures-- > 0);
    const start = () => startUnderGrant(h, { runId: "notice", grantId: grant.grantId, flowRef: "grant-simple", inbox,
      runOptions: { adapter: recordingAdapter(calls) } });

    await expect(start()).rejects.toThrow(/synthetic inbox write failure/);
    const approval = events(h, "notice").find((e) => e.type === "flow_approved")!;
    expect(approval.data).toMatchObject({ by: "standing_approval", scope: grant.grantId });
    expect(calls).toEqual([]);
    await expect(start()).rejects.toThrow(/synthetic inbox write failure/);
    expect(calls).toEqual([]);
    await expect(start()).resolves.toMatchObject({ terminalOutcome: "done", created: false });
    expect(calls).toEqual(["one", "two", "three"]);

    const noticeId = approvalNoticeId(h, "notice");
    expect((await actionIds(h)).filter((id) => id === noticeId)).toHaveLength(1);
    const blocks = await h.repo.readBlocks(h.inbox.agentName, h.inbox.participantName);
    expect(JSON.stringify(blocks.find((b) => b.actionCard?.actionId === noticeId))).toContain(grant.grantId);
    expect(readFlowCardStream(projectId, "notice", { dataRoot: h.dataRoot })!.approval)
      .toEqual({ by: "standing_approval", seq: approval.seq, scope: grant.grantId });
  });

  it("G9: a committed step notice that fails to post blocks the next dispatch until delivered", async () => {
    const hash = writeCatalogueFlow(h, "grant-simple", simpleGrantFlow());
    const grant = createGrant(h, { projectId, flowRef: "grant-simple", flowHash: hash });
    let broken = true;
    const inbox = flakyInbox(h, (block) => broken && block.includes("flaky_suspected"));
    const runOptions = {
      adapter: recordingAdapter(calls),
      evaluateSignals: ({ step }: { step: { id: string } }) => (step.id === "one" ? { flakyFlipCount: 1 } : {}),
    };
    const start = () => startUnderGrant(h, { runId: "step-notice", grantId: grant.grantId, flowRef: "grant-simple", inbox,
      runOptions });
    // The first start posts the approval, then the step notice for `one` fails.
    await expect(start()).rejects.toThrow(/synthetic inbox write failure/);
    expect(calls).toEqual(["one"]);
    const notify = events(h, "step-notice").find((e) => e.type === "judgement" && e.data.final === "notify");
    expect(notify).toMatchObject({ stepId: "one" });
    for (let retry = 0; retry < 2; retry++) {
      await expect(start()).rejects.toThrow(/synthetic inbox write failure/);
      expect(calls).toEqual(["one"]);
    }
    broken = false;
    await expect(start()).resolves.toMatchObject({ terminalOutcome: "done" });
    expect(calls).toEqual(["one", "two", "three"]);
    const ids = await actionIds(h);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toContain(approvalNoticeId(h, "step-notice"));
    expect(ids.length).toBe(2);
  });

  // ---------------------------------------------------------------------------
  // G10: durable same-check counts and interrupted decision resume
  // ---------------------------------------------------------------------------
  it("G10: a resumed run reaches the same repeated-check limit and settles a durable answer once", async () => {
    const hash = writeCatalogueFlow(h, "grant-checks", checksFlow);
    const grant = createGrant(h, { projectId, flowRef: "grant-checks", flowHash: hash });
    const emptyAdapter = () => recordingAdapter(calls, undefined, () => Buffer.alloc(0));
    let checkCalls = 0;
    const failingCheck = () => {
      checkCalls += 1;
      return { passed: false, errorClass: "tests" };
    };

    const straight = await startUnderGrant(h, { runId: "straight", grantId: grant.grantId, flowRef: "grant-checks",
      runOptions: { adapter: emptyAdapter(), onCheckRun: failingCheck } });
    expect(straight).toMatchObject({ finalStatus: "waiting_decision" });
    const limit = checkCalls;
    expect(limit).toBe(3);
    const straightJudgement = events(h, "straight").filter((e) => e.type === "judgement").at(-1)!;
    expect(straightJudgement).toMatchObject({ stepId: "verify", data: { final: "decide" } });
    expect(JSON.stringify(straightJudgement.data)).toContain("same_check_repeat");
    expect(events(h, "straight").filter((e) => e.type === "check_result").every((e) => e.data.errorClass === "tests")).toBe(true);

    checkCalls = 0;
    let crashed = false;
    const crashAfterSecondCheck = (point: CrashPoint) => {
      if (point === "K9_AFTER_JUDGEMENT" && checkCalls === 2 && !crashed) {
        crashed = true;
        throw new Error("process killed");
      }
    };
    await expect(startUnderGrant(h, { runId: "resumed", grantId: grant.grantId, flowRef: "grant-checks",
      runOptions: { adapter: emptyAdapter(), onCheckRun: failingCheck, onCrashPoint: crashAfterSecondCheck } }))
      .rejects.toThrow(/process killed/);
    expect(readFlowCardStream(projectId, "resumed", { dataRoot: h.dataRoot })!.grantResumable).toBe(true);
    await expect(startUnderGrant(h, { runId: "resumed", grantId: grant.grantId, flowRef: "grant-checks",
      runOptions: { adapter: emptyAdapter(), onCheckRun: failingCheck } })).resolves.toMatchObject({ finalStatus: "waiting_decision" });
    expect(checkCalls).toBe(limit);
    expect(events(h, "resumed").filter((e) => e.type === "judgement").at(-1)).toMatchObject({ stepId: "verify", data: { final: "decide" } });

    // A verified answer is made durable, then the process dies before applying it.
    const handoffId = activeHandoffId(h, "resumed");
    const operator = verifiedOperator(h, "grant_gate_answer", { projectId, runId: "resumed", handoffId, choiceKey: "stop" });
    expect(submitHandoffReturn({ projectId, runId: "resumed", handoffId, choiceKey: "stop", dataRoot: h.dataRoot,
      actor: "human", actorId: "ignored", operator })).toMatchObject({ accepted: true });
    expect(readFlowCardStream(projectId, "resumed", { dataRoot: h.dataRoot })!.grantResumable).toBe(true);
    const before = checkCalls;
    for (let i = 0; i < 2; i++) {
      await startUnderGrant(h, { runId: "resumed", grantId: grant.grantId, flowRef: "grant-checks",
        runOptions: { adapter: emptyAdapter(), onCheckRun: failingCheck } });
    }
    expect(checkCalls).toBe(before);
    const final = loadRunState(projectId, "resumed", { dataRoot: h.dataRoot });
    expect(final.state.status).toBe("stopped");
    expect(final.events.filter((e) => e.type === "handoff_returned")).toHaveLength(1);
    expect(final.events.find((e) => e.type === "handoff_returned")).toMatchObject({ data: { actorId: "verified-op" } });
  });

  // ---------------------------------------------------------------------------
  // G11: refusals with zero forbidden dispatches
  // ---------------------------------------------------------------------------
  it("G11: refuses each ineligible start with zero dispatches, re-resolving the catalogue on every start", async () => {
    const yaml = simpleGrantFlow();
    const hash = writeCatalogueFlow(h, "grant-simple", yaml);
    const grant = createGrant(h, { projectId, flowRef: "grant-simple", flowHash: hash });
    const adapter = recordingAdapter(calls);
    const attempt = (runId: string, over: { flowRef?: string; project?: string; grantId?: string } = {}) =>
      startUnderGrant(h, { runId, grantId: over.grantId ?? grant.grantId, flowRef: over.flowRef ?? "grant-simple",
        ...(over.project ? { project: over.project } : {}), runOptions: { adapter } });

    // Wrong project: the grant does not exist there.
    await expect(attempt("r-project", { project: "other-project" })).rejects.toMatchObject({ reason: "unknown_grant" });
    // New, unapproved definition: a different catalogue flow under the same grant.
    writeCatalogueFlow(h, "grant-other", simpleGrantFlow("grant-other"));
    await expect(attempt("r-new", { flowRef: "grant-other" })).rejects.toMatchObject({ reason: "changed_hash" });
    // Saved editor draft only, and an unknown (inline) reference.
    const drafts = path.join(h.projectRoot, ".deck", "flows", "drafts");
    fs.mkdirSync(drafts, { recursive: true });
    fs.writeFileSync(path.join(drafts, "grant-draft.yaml"), simpleGrantFlow("grant-draft"));
    await expect(attempt("r-draft", { flowRef: "grant-draft" })).rejects.toBeInstanceOf(FlowGrantIneligibleError);
    await expect(attempt("r-inline", { flowRef: "grant-inline" })).rejects.toMatchObject({ reason: "not_in_catalogue" });
    // A catalogue file whose name differs from its flow name cannot be re-resolved on Resume.
    writeCatalogueFlow(h, "grant-alias", yaml);
    await expect(attempt("r-alias", { flowRef: "grant-alias" })).rejects.toMatchObject({ reason: "not_in_catalogue" });
    // Dynamic children: a subflow step never validates into the catalogue.
    writeCatalogueFlow(h, "grant-sub", simpleGrantFlow("grant-sub").replace("  - id: three\n    type: agent\n", "  - id: three\n    type: flow\n    flow: grant-simple\n"));
    await expect(attempt("r-sub", { flowRef: "grant-sub" })).rejects.toBeInstanceOf(FlowGrantIneligibleError);
    // Revoked and expired grants.
    const revoked = createGrant(h, { projectId, flowRef: "grant-simple", flowHash: hash });
    const grants = openFlowsGrantStore(projectId, { dataRoot: h.dataRoot });
    try {
      grants.revokeGrant(revoked.grantId);
    } finally {
      grants.close();
    }
    await expect(attempt("r-revoked", { grantId: revoked.grantId })).rejects.toMatchObject({ reason: "revoked" });
    const expiring = createGrant(h, { projectId, flowRef: "grant-simple", flowHash: hash,
      expiresAt: new Date(Date.now() + 60_000).toISOString() });
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 120_000 });
    await expect(attempt("r-expired", { grantId: expiring.grantId })).rejects.toBeInstanceOf(FlowGrantRefusedError);
    vi.useRealTimers();
    expect(calls).toEqual([]);

    // Changed hash after admission: the ledger's `source: project` is not proof on a retry.
    let crashed = false;
    await expect(startUnderGrant(h, { runId: "r-changed", grantId: grant.grantId, flowRef: "grant-simple",
      runOptions: { adapter, onCrashPoint: () => { if (!crashed) { crashed = true; throw new Error("interrupted"); } } } }))
      .rejects.toThrow(/interrupted/);
    expect(events(h, "r-changed")[0]).toMatchObject({ type: "run_planned", data: { source: "project" } });
    const dispatched = calls.length;
    writeCatalogueFlow(h, "grant-simple", yaml.replace("tokens: 5000", "tokens: 4999"));
    await expect(attempt("r-changed")).rejects.toMatchObject({ reason: "changed_hash" });
    fs.rmSync(path.join(h.projectRoot, ".deck", "flows", "grant-simple.yaml"));
    await expect(attempt("r-changed")).rejects.toMatchObject({ reason: "not_in_catalogue" });
    expect(calls).toHaveLength(dispatched);

    for (const runId of ["r-project", "r-new", "r-draft", "r-inline", "r-alias", "r-sub", "r-revoked", "r-expired"]) {
      const store = openFlowsStore(projectId, { dataRoot: h.dataRoot, readonly: true });
      try {
        expect(store.getRun(runId)).toBeNull();
      } finally {
        store.close();
      }
    }
  });
});
