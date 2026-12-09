import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FlowRoleConflictError, type FlowStepAdapter, type FlowStepAdapterContext } from "../../app/lib/flows/adapter.server.js";
import { combineJudgeOutcome, type JudgeContribution, type StepJudgementDecision } from "../../app/lib/flows/engine.js";
import { importFlowProgress } from "../../app/lib/flows/importer.server.js";
import { buildJudgeInputs, isJudgeStep, recoverJudgeIntent } from "../../app/lib/flows/judge.server.js";
import { loadRunState } from "../../app/lib/flows/load-run.server.js";
import { readFlowCardStream } from "../../app/lib/flows/reader.server.js";
import {
  approveRun,
  planRun,
  runFlow,
  saveJudgeSettings,
  submitHandoffReturn,
  type CrashPoint,
} from "../../app/lib/flows/runner.server.js";
import { canonicalJsonStringify, openFlowsStore, type FlowJudgeSettings } from "../../app/lib/flows/store.server.js";
import { FlowRepoPathSchema, type FlowEvent, type FlowJudgementEvent } from "../../app/lib/flows/types.js";
import { validateFlowYaml } from "../../app/lib/flows/validator.js";

const actorId = "operator-1";
const CANARY = "canary_undeclared_output";
const PLANTED = "PLANTED private reason text";
const OUTCOMES = ["continue", "notify", "decide", "stop"] as const;
const ODD_PATH = "src/my file $x \u00e9.mjs";

const judgeFlowYaml = `flow: judge-fixture
version: 1
roles:
  builder:
    runtime: stub
  reviewer:
    runtime: stub
  judge:
    runtime: stub
limits:
  budget:
    steps: 20
    tokens: 5000
steps:
  - id: build
    type: agent
    role: builder
    outputs: [draft]
  - id: verify
    type: check
    against: draft
    run: [check_nonempty]
  - id: review
    type: handoff
    to: reviewer
  - id: judge
    type: agent
    role: judge
    differs_from: [builder, reviewer]
    reads:
      - step: build
        kind: artefact
      - step: build
        kind: commit
      - step: verify
        kind: check
      - step: review
        kind: verdict
    reason_codes: [ok, review_comment, scope_drift]
`;

const settingsLight: FlowJudgeSettings = {
  defaultProfileId: "light",
  profiles: { light: { reserveTokens: 300 }, heavy: { reserveTokens: 900 } },
};
const settingsHeavy: FlowJudgeSettings = {
  defaultProfileId: "heavy",
  profiles: { light: { reserveTokens: 300 }, heavy: { reserveTokens: 900 } },
};

type VerdictFactory = (ctx: FlowStepAdapterContext) => unknown;

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function crashAt(target: CrashPoint) {
  return (point: CrashPoint) => {
    if (point === target) throw new Error(`Simulated interruption at ${point}`);
  };
}

function judgementsFor(events: FlowEvent[], stepId: string): FlowJudgementEvent[] {
  return events.filter((e): e is FlowJudgementEvent => e.type === "judgement" && e.stepId === stepId);
}

function rule(final: StepJudgementDecision["final"], extra: Partial<StepJudgementDecision> = {}): StepJudgementDecision {
  return {
    final,
    ruleHits: final === "continue" ? ["step_passed"] : ["budget_near"],
    reasonCodes: final === "continue" ? ["ok"] : ["budget_near"],
    engineTokens: 0,
    shouldRewind: false,
    shouldRerunCheck: false,
    ...extra,
  };
}

// Each case drives real runs, stores and a temporary git repository; allow for a loaded machine.
describe("slice 6 judge node", { timeout: 30_000 }, () => {
  let scratch: string;
  let dataRoot: string;
  let repoRoot: string;
  let headSha: string;
  let judgeCalls: FlowStepAdapterContext[];
  let verdictFor: VerdictFactory;
  let judgeTokens: number | undefined;

  const projectId = "judge-project";
  const runId = "judge-run";

  beforeEach(() => {
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), "deck-flows-judge-"));
    dataRoot = path.join(scratch, "data");
    repoRoot = path.join(scratch, "repo");
    fs.mkdirSync(path.join(repoRoot, "src"), { recursive: true });
    git(repoRoot, ["init", "-b", "main"]);
    git(repoRoot, ["config", "user.name", "operator-1"]);
    git(repoRoot, ["config", "user.email", "operator-1@example.invalid"]);
    fs.writeFileSync(path.join(repoRoot, "src", "math.mjs"), "export function add(a, b) {\n  return a + b;\n}\n");
    fs.writeFileSync(path.join(repoRoot, "src", "empty.txt"), "");
    fs.writeFileSync(path.join(repoRoot, ODD_PATH), "export const odd = 1;\n");
    git(repoRoot, ["add", "."]);
    git(repoRoot, ["commit", "-m", "initial commit"]);
    headSha = git(repoRoot, ["rev-parse", "HEAD"]);
    judgeCalls = [];
    judgeTokens = 120;
    verdictFor = () => ({ outcome: "continue", reason: { code: "ok" }, confidence: 0.9, evidence: [] });
  });

  afterEach(() => {
    fs.rmSync(scratch, { force: true, recursive: true });
  });

  const builder: FlowStepAdapter = {
    id: "fixture-builder",
    runtimeKind: "stub",
    async dispatch() {
      return {
        kind: "agent",
        outputs: { status: "ok", branch: CANARY, head_sha: headSha },
        artifactBytes: Buffer.from("draft body\n", "utf8"),
        artifactName: "draft",
        tokensUsed: 100,
      };
    },
  };
  const reviewer: FlowStepAdapter = {
    id: "fixture-reviewer",
    runtimeKind: "stub",
    async dispatch() {
      return { kind: "handoff", verdict: "approve", actorId: "reviewer-1" };
    },
  };
  const judge: FlowStepAdapter = {
    id: "fixture-judge",
    runtimeKind: "stub",
    async dispatch(ctx) {
      judgeCalls.push(ctx);
      return { kind: "judge", verdict: verdictFor(ctx), ...(judgeTokens !== undefined ? { tokensUsed: judgeTokens } : {}) };
    },
  };

  function prepare(opts: { yaml?: string; settings?: FlowJudgeSettings | null; project?: string; run?: string } = {}) {
    const project = opts.project ?? projectId;
    const run = opts.run ?? runId;
    if (opts.settings !== null) {
      saveJudgeSettings({ projectId: project, settings: opts.settings ?? settingsLight, dataRoot });
    }
    const { flowHash } = planRun({ projectId: project, runId: run, flowYaml: opts.yaml ?? judgeFlowYaml, dataRoot });
    approveRun({ projectId: project, runId: run, flowHash, actorId, dataRoot });
  }

  function run(opts: { onCrashPoint?: (point: CrashPoint) => void; withReviewer?: boolean; project?: string; runId?: string; stepTimeoutMs?: number } = {}) {
    return runFlow(opts.project ?? projectId, opts.runId ?? runId, {
      dataRoot,
      workspaceRepoRoot: repoRoot,
      adapters: { builder, judge, ...(opts.withReviewer === false ? {} : { reviewer }) },
      ...(opts.stepTimeoutMs ? { stepTimeoutMs: opts.stepTimeoutMs } : {}),
      ...(opts.onCrashPoint ? { onCrashPoint: opts.onCrashPoint } : {}),
    });
  }

  function read(project = projectId, run = runId) {
    return loadRunState(project, run, { dataRoot });
  }

  function evidenceFrom(ctx: FlowStepAdapterContext) {
    const inputs = ctx.judge!.inputs;
    const artefact = inputs.find((i) => i.kind === "artefact")!;
    const check = inputs.find((i) => i.kind === "check")!;
    return {
      artefact: artefact.kind === "artefact" ? { kind: "artefact", artefactId: artefact.artefactId, sha256: artefact.sha256 } : null,
      check: check.kind === "check" ? { kind: "check", seq: check.seq, hash: check.hash } : null,
    };
  }

  describe("J1 placement: separate judge node after the reviewed outcome", () => {
    it("runs the judge on its own step and attempt after the reviewer's outcome is recorded", async () => {
      prepare();
      await expect(run()).resolves.toMatchObject({ finalStatus: "finished", terminalOutcome: "done" });
      const { events } = read();
      expect(judgeCalls).toHaveLength(1);

      const reviewJudgement = judgementsFor(events, "review")[0]!;
      const reviewReturn = events.find((e) => e.type === "handoff_returned" && e.stepId === "review")!;
      const judgeStart = events.find((e) => e.type === "step_started" && e.stepId === "judge")!;
      expect(reviewReturn.seq).toBeLessThan(reviewJudgement.seq);
      expect(reviewJudgement.seq).toBeLessThan(judgeStart.seq);
      expect(judgeStart).toMatchObject({ attemptId: judgeCalls[0]!.attemptId, data: { occurrence: 1 } });
      expect(judgeCalls[0]!.attemptId).not.toBe(reviewJudgement.attemptId);
      expect(judgementsFor(events, "judge")).toHaveLength(1);
      expect(judgeCalls[0]!.judge!.inputs).toContainEqual(expect.objectContaining({
        kind: "verdict", step: "review", choiceKey: "approve",
      }));
    });

    it("refuses to build judge inputs until the reviewed outcome is recorded", async () => {
      prepare();
      await run();
      const { events, flow } = read();
      const step = flow.steps.find(isJudgeStep)!;
      const reviewJudgement = judgementsFor(events, "review")[0]!;
      const store = openFlowsStore(projectId, { dataRoot, readonly: true });
      try {
        // The review has returned its verdict but its outcome is not yet judged.
        const beforeOutcome = events.slice(0, reviewJudgement.seq - 1);
        expect(beforeOutcome.some((e) => e.type === "handoff_returned" && e.stepId === "review")).toBe(true);
        expect(buildJudgeInputs({ store, runId, step, events: beforeOutcome })).toEqual({ ok: false, failure: "inputs_unrecorded" });
        expect(buildJudgeInputs({ store, runId, step, events })).toMatchObject({ ok: true });
      } finally {
        store.close();
      }
    });
  });

  describe("J2 adapter seam: explicit bounded judge request", () => {
    it("records the judge role and sends only the declared read inputs", async () => {
      prepare();
      await run();
      expect(judgeCalls).toHaveLength(1);
      const ctx = judgeCalls[0]!;
      expect(ctx.roleName).toBe("judge");
      expect(ctx.previousOutputs).toEqual({});
      expect(ctx.judge).toMatchObject({ profileId: "light", maxTokens: 300, reasonCodes: ["ok", "review_comment", "scope_drift"] });
      expect(ctx.judge!.inputs.map((i) => `${i.step}:${i.kind}`)).toEqual([
        "build:artefact", "build:commit", "verify:check", "review:verdict",
      ]);
      expect(ctx.judge!.inputs).toContainEqual(expect.objectContaining({ kind: "artefact", text: "draft body\n" }));
      const { signal: _signal, ...serialisable } = ctx;
      expect(JSON.stringify(serialisable)).not.toContain(CANARY);
    });

    it("refuses a judge adapter that shares an identity with a role it differs from", async () => {
      prepare();
      const twin: FlowStepAdapter = { ...judge, id: "judge-twin", identity: builder.identity ?? builder.id };
      await expect(runFlow(projectId, runId, { dataRoot, adapters: { builder, reviewer, judge: twin } }))
        .rejects.toThrow(FlowRoleConflictError);
      expect(judgeCalls).toHaveLength(0);
    });

    it("fails closed on an artefact over the input bound instead of clipping it", async () => {
      prepare();
      const bigBuilder: FlowStepAdapter = {
        ...builder,
        async dispatch(ctx) {
          const res = await builder.dispatch(ctx);
          return res.kind === "agent" ? { ...res, artifactBytes: Buffer.alloc(65_537, 0x61) } : res;
        },
      };
      await expect(runFlow(projectId, runId, { dataRoot, adapters: { builder: bigBuilder, reviewer, judge } }))
        .resolves.toMatchObject({ finalStatus: "waiting_decision" });
      expect(judgeCalls).toHaveLength(0);
      const judgement = judgementsFor(read().events, "judge")[0]!;
      expect(judgement.data).toMatchObject({ final: "decide", reasonCodes: ["unsupported_judgement"], engineTokens: 0 });
      const store = openFlowsStore(projectId, { dataRoot, readonly: true });
      try {
        expect(store.getPrivateDetail(runId, judgement.privateRef!)).toContain("failure: artefact_oversized");
      } finally {
        store.close();
      }
    });

    it("bounds the call with the step timeout and cancels it", async () => {
      prepare();
      let aborted = false;
      const slowJudge: FlowStepAdapter = {
        id: "slow-judge",
        runtimeKind: "stub",
        dispatch: (ctx) => new Promise((_, reject) => {
          ctx.signal.addEventListener("abort", () => {
            aborted = true;
            reject(new Error("aborted"));
          }, { once: true });
        }),
      };
      await expect(runFlow(projectId, runId, {
        dataRoot, stepTimeoutMs: 250, adapters: { builder, reviewer, judge: slowJudge },
      })).resolves.toMatchObject({ finalStatus: "waiting_decision" });
      expect(aborted).toBe(true);
      expect(judgementsFor(read().events, "judge")).toMatchObject([
        { data: { final: "decide", reasonCodes: ["unsupported_judgement"], engineTokens: 300 } },
      ]);
    });
  });

  describe("J3 model profiles: project default, node override, pinned per run", () => {
    it("uses each project's default and honours a node override", async () => {
      prepare({ project: "project-a", settings: settingsLight });
      prepare({ project: "project-b", settings: settingsHeavy });
      prepare({ project: "project-c", settings: settingsLight, yaml: judgeFlowYaml.replace("role: judge\n", "role: judge\n    model: heavy\n") });
      for (const project of ["project-a", "project-b", "project-c"]) {
        await expect(run({ project })).resolves.toMatchObject({ finalStatus: "finished" });
      }
      expect(judgeCalls.map((ctx) => [ctx.judge!.profileId, ctx.judge!.maxTokens])).toEqual([
        ["light", 300], ["heavy", 900], ["heavy", 900],
      ]);
    });

    it("keeps the pinned profile on resume after a settings change", async () => {
      prepare();
      await expect(run({ withReviewer: false })).resolves.toMatchObject({ finalStatus: "waiting_decision" });
      const handoff = read().state.activeHandoff!;
      expect(handoff.stepId).toBe("review");
      saveJudgeSettings({ projectId, settings: settingsHeavy, dataRoot });
      expect(submitHandoffReturn({
        projectId, runId, dataRoot, handoffId: handoff.handoffId, choiceKey: "approve", actor: "human", actorId,
      })).toEqual({ accepted: true });
      await expect(run({ withReviewer: false })).resolves.toMatchObject({ finalStatus: "finished" });
      expect(judgeCalls.map((ctx) => ctx.judge!.profileId)).toEqual(["light"]);
    });

    it("takes the unsupported path for an unresolved profile without dispatching", async () => {
      prepare({ yaml: judgeFlowYaml.replace("role: judge\n", "role: judge\n    model: missing\n") });
      await expect(run()).resolves.toMatchObject({ finalStatus: "waiting_decision" });
      expect(judgeCalls).toHaveLength(0);
      expect(judgementsFor(read().events, "judge")).toMatchObject([
        { data: { final: "decide", reasonCodes: ["unsupported_judgement"], engineTokens: 0 } },
      ]);
    });
  });

  describe("J4 verdict, evidence and projection", () => {
    it("keeps reason text, evidence and confidence private and resolves evidence", async () => {
      prepare();
      verdictFor = (ctx) => {
        const { artefact, check } = evidenceFrom(ctx);
        return {
          outcome: "notify",
          reason: { code: "review_comment", text: PLANTED },
          confidence: 0.93,
          evidence: [artefact, check, { kind: "file", commit: headSha, path: "src/math.mjs", line: 2 }],
          stopItem: undefined,
        };
      };
      await expect(run()).resolves.toMatchObject({ finalStatus: "finished" });
      const judgement = judgementsFor(read().events, "judge")[0]!;
      expect(judgement.data).toEqual({
        final: "notify", ruleHits: ["judge_verdict"], reasonCodes: ["review_comment"], engineTokens: 120,
      });
      expect(judgement.privateRef).toMatch(/^priv_[a-f0-9]{32}$/);

      const store = openFlowsStore(projectId, { dataRoot, readonly: true });
      try {
        const exported = store.exportProjectionLines(runId).join("\n");
        expect(exported).not.toContain(PLANTED);
        expect(exported).not.toContain("0.93");
        expect(exported).not.toContain("src/math.mjs");
        const detail = store.getPrivateDetail(runId, judgement.privateRef!)!;
        expect(detail).toContain(PLANTED);
        expect(detail).toContain("confidence: 0.93");
        expect(detail).toContain("src/math.mjs");
      } finally {
        store.close();
      }
    });

    it("imports a judged run read-only with the same charge and refuses forged engine tokens", async () => {
      prepare();
      verdictFor = () => ({ outcome: "notify", reason: { code: "review_comment", text: PLANTED }, confidence: 0.9, evidence: [] });
      await expect(run()).resolves.toMatchObject({ finalStatus: "finished" });
      const store = openFlowsStore(projectId, { dataRoot, readonly: true });
      let lines: string[];
      try {
        lines = store.exportProjectionLines(runId);
      } finally {
        store.close();
      }
      const projectRoot = path.join(scratch, "checkout");
      const ledgerDir = path.join(projectRoot, ".deck", "runs", runId);
      fs.mkdirSync(ledgerDir, { recursive: true });
      fs.writeFileSync(path.join(ledgerDir, "flow.yaml"), judgeFlowYaml);
      const ledger = path.join(ledgerDir, "events.jsonl");
      fs.writeFileSync(ledger, lines.join("\n") + "\n");
      const importedRoot = path.join(scratch, "imported");
      expect(importFlowProgress({ projectRoot, projectId, runId, dataRoot: importedRoot }))
        .toEqual({ insertedLines: lines.length, rejectedLines: 0 });
      const imported = loadRunState(projectId, runId, { dataRoot: importedRoot });
      expect(imported.state.budgetUsed.tokens).toBe(read().state.budgetUsed.tokens);
      expect(imported.state.budgetUsed.tokens).toBe(100 + 120);

      let prev = "0".repeat(64);
      const forged = lines.map((line) => {
        const event = JSON.parse(line) as FlowEvent;
        event.prev = prev;
        if (event.type === "judgement" && event.stepId === "build") event.data.engineTokens = 50;
        const encoded = canonicalJsonStringify(event);
        prev = createHash("sha256").update(encoded).digest("hex");
        return encoded;
      });
      fs.writeFileSync(ledger, forged.join("\n") + "\n");
      const rejectedRoot = path.join(scratch, "rejected");
      expect(() => importFlowProgress({ projectRoot, projectId, runId, dataRoot: rejectedRoot }))
        .toThrow("Invalid flow transition at ledger line");
      expect(fs.existsSync(rejectedRoot)).toBe(false);
    });

    it("resolves a repository path with spaces, Unicode and $", async () => {
      prepare();
      verdictFor = () => ({
        outcome: "continue", reason: { code: "ok" }, confidence: 0.9,
        evidence: [{ kind: "file", commit: headSha, path: ODD_PATH, line: 1 }],
      });
      await expect(run()).resolves.toMatchObject({ finalStatus: "finished" });
      expect(judgementsFor(read().events, "judge")[0]!.data).toMatchObject({ final: "continue" });
    });

    it("treats an empty blob as having no lines", async () => {
      prepare();
      verdictFor = () => ({
        outcome: "continue", reason: { code: "ok" }, confidence: 0.9,
        evidence: [{ kind: "file", commit: headSha, path: "src/empty.txt", line: 1 }],
      });
      await expect(run()).resolves.toMatchObject({ finalStatus: "waiting_decision" });
      expect(judgementsFor(read().events, "judge")[0]!.data).toMatchObject({
        final: "decide", reasonCodes: ["unsupported_judgement"],
      });
    });

    it("still refuses traversal, absolute and control-character evidence paths", () => {
      for (const ok of [ODD_PATH, "docs/read me.md", "a/$HOME/b"]) expect(FlowRepoPathSchema.safeParse(ok).success).toBe(true);
      for (const bad of ["/etc/passwd", "../x", "src/../../x", "a\u0000b", "a\nb", "a\u007fb", ""]) {
        expect(FlowRepoPathSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
      }
    });

    it("retains the existing successful continue envelope", async () => {
      prepare();
      verdictFor = (ctx) => ({
        outcome: "continue", reason: { code: "ok", text: PLANTED }, confidence: 0.8, evidence: [evidenceFrom(ctx).artefact],
      });
      await run();
      expect(judgementsFor(read().events, "judge")[0]!.data).toEqual({
        final: "continue", ruleHits: ["step_passed"], reasonCodes: ["ok"], engineTokens: 120,
      });
    });

    it.each([
      {
        name: "an artefact with a wrong hash",
        evidence: (ctx: FlowStepAdapterContext) => [{ ...evidenceFrom(ctx).artefact, sha256: "f".repeat(64) }],
      },
      {
        name: "a check with a wrong ledger hash",
        evidence: (ctx: FlowStepAdapterContext) => [{ ...evidenceFrom(ctx).check, hash: "e".repeat(64) }],
      },
      {
        name: "a file line past the end at the recorded commit",
        evidence: () => [{ kind: "file", commit: headSha, path: "src/math.mjs", line: 40 }],
      },
      {
        name: "a file at an undeclared commit",
        evidence: () => [{ kind: "file", commit: "a".repeat(40), path: "src/math.mjs", line: 1 }],
      },
    ])("floors $name to decide with unsupported_judgement", async ({ evidence }) => {
      prepare();
      verdictFor = (ctx) => ({ outcome: "continue", reason: { code: "ok" }, confidence: 0.95, evidence: evidence(ctx) });
      await expect(run()).resolves.toMatchObject({ finalStatus: "waiting_decision" });
      expect(judgementsFor(read().events, "judge")[0]!.data).toMatchObject({
        final: "decide", ruleHits: ["unsupported_judgement"], reasonCodes: ["unsupported_judgement"],
      });
    });

    it.each([
      { name: "an undeclared key", verdict: { outcome: "continue", reason: { code: "ok" }, confidence: 0.9, evidence: [], extra: 1 } },
      { name: "a reason outside the node subset", verdict: { outcome: "continue", reason: { code: "secret_found" }, confidence: 0.9, evidence: [] } },
      { name: "the engine-reserved reason", verdict: { outcome: "continue", reason: { code: "unsupported_judgement" }, confidence: 0.9, evidence: [] } },
      { name: "a non-finite confidence", verdict: { outcome: "continue", reason: { code: "ok" }, confidence: Number.NaN, evidence: [] } },
    ])("refuses $name", async ({ verdict }) => {
      prepare();
      verdictFor = () => verdict;
      await run();
      expect(judgementsFor(read().events, "judge")[0]!.data).toMatchObject({
        final: "decide", reasonCodes: ["unsupported_judgement"],
      });
    });

    it("escalates a cited stop-list item to decide", async () => {
      prepare();
      verdictFor = () => ({ outcome: "continue", reason: { code: "scope_drift" }, confidence: 0.9, evidence: [], stopItem: 5 });
      await run();
      expect(judgementsFor(read().events, "judge")[0]!.data).toMatchObject({
        final: "decide", ruleHits: ["judge_verdict"], reasonCodes: ["scope_drift"],
      });
    });
  });

  describe("J5 combined outcome at the monotonic floor", () => {
    it("combines every rule floor with every contribution by maximum", () => {
      const contributions: JudgeContribution[] = [
        ...OUTCOMES.map((outcome) => ({ kind: "verdict" as const, outcome, reasonCode: "review_comment" as const })),
        { kind: "unsupported" },
        { kind: "skipped" },
      ];
      for (const floor of OUTCOMES) {
        for (const contribution of contributions) {
          const model = contribution.kind === "verdict" ? contribution.outcome : contribution.kind === "unsupported" ? "decide" : "continue";
          const expected = OUTCOMES[Math.max(OUTCOMES.indexOf(floor), OUTCOMES.indexOf(model))]!;
          const combined = combineJudgeOutcome(rule(floor), contribution);
          expect(combined.final, `${floor} with ${JSON.stringify(contribution)}`).toBe(expected);
          if (contribution.kind === "unsupported") expect(combined.reasonCodes).toContain("unsupported_judgement");
        }
      }
    });

    it("clears rewinds and reruns at decide or stop", () => {
      const moving = rule("notify", { shouldRewind: true, shouldRerunCheck: true, rewindTargetStepId: "build" });
      expect(combineJudgeOutcome(moving, { kind: "verdict", outcome: "notify", reasonCode: "ok" })).toMatchObject({
        shouldRewind: true, shouldRerunCheck: true, rewindTargetStepId: "build",
      });
      for (const contribution of [{ kind: "unsupported" }, { kind: "verdict", outcome: "stop", reasonCode: "scope_drift" }] as const) {
        const combined = combineJudgeOutcome(moving, contribution);
        expect(combined).toMatchObject({ shouldRewind: false, shouldRerunCheck: false });
        expect(combined.rewindTargetStepId).toBeUndefined();
      }
    });

    it.each([
      { name: "malformed", verdict: () => ({ outcome: "maybe" }) },
      { name: "missing", verdict: () => undefined },
      { name: "low confidence", verdict: () => ({ outcome: "continue", reason: { code: "ok" }, confidence: 0.79, evidence: [] }) },
      { name: "unresolved evidence", verdict: () => ({ outcome: "continue", reason: { code: "ok" }, confidence: 0.9, evidence: [{ kind: "check", seq: 1, hash: "0".repeat(64) }] }) },
    ])("raises a $name response to at least decide", async ({ verdict }) => {
      prepare();
      verdictFor = verdict;
      await expect(run()).resolves.toMatchObject({ finalStatus: "waiting_decision" });
      expect(judgementsFor(read().events, "judge")).toMatchObject([
        { data: { final: "decide", ruleHits: ["unsupported_judgement"], reasonCodes: ["unsupported_judgement"] } },
      ]);
    });

    it("lets a model stop end the run and never lowers a raised verdict", async () => {
      prepare();
      verdictFor = () => ({ outcome: "stop", reason: { code: "scope_drift" }, confidence: 0.99, evidence: [] });
      await expect(run()).resolves.toMatchObject({ finalStatus: "stopped", terminalOutcome: "stopped" });
      expect(judgementsFor(read().events, "judge")[0]!.data).toMatchObject({ final: "stop", reasonCodes: ["scope_drift"] });
    });
  });

  describe("J6 judge intent, reservation and interrupted recovery", () => {
    it.each(["K_AFTER_JUDGE_DISPATCH", "K_AFTER_JUDGE_RESULT"] as const)(
      "settles once after a kill at %s and never dispatches again",
      async (point) => {
        prepare();
        await expect(run({ onCrashPoint: crashAt(point) })).rejects.toThrow(point);
        expect(judgeCalls).toHaveLength(1);
        expect(judgementsFor(read().events, "judge")).toHaveLength(0);

        for (let resume = 0; resume < 2; resume++) {
          await expect(run()).resolves.toMatchObject({ finalStatus: "waiting_decision" });
          expect(judgeCalls).toHaveLength(1);
        }
        const { events, state } = read();
        expect(judgementsFor(events, "judge")).toMatchObject([
          { data: { final: "decide", ruleHits: ["unsupported_judgement"], reasonCodes: ["unsupported_judgement"], engineTokens: 300 } },
        ]);
        expect(events.filter((e) => e.type === "step_started" && e.stepId === "judge")).toHaveLength(1);
        // Builder usage plus the reservation, charged once across both resumes.
        expect(state.budgetUsed.tokens).toBe(100 + 300);
      },
    );

    it("commits the intent before dispatch and charges actual usage once on replay", async () => {
      prepare();
      let intentAtDispatch: unknown;
      verdictFor = () => {
        const store = openFlowsStore(projectId, { dataRoot, readonly: true });
        try {
          intentAtDispatch = store.getJudgeIntents(runId);
        } finally {
          store.close();
        }
        return { outcome: "continue", reason: { code: "ok" }, confidence: 0.9, evidence: [] };
      };
      await run();
      expect(intentAtDispatch).toMatchObject([{ step_id: "judge", rule_floor: "continue", reservation_tokens: 300, profile_id: "light" }]);
      const first = read().state.budgetUsed.tokens;
      expect(first).toBe(100 + 120);
      expect(read().state.budgetUsed.tokens).toBe(first);
    });

    it("charges the reservation when usage is unknown or over the bound", async () => {
      prepare({ project: "p-unknown" });
      prepare({ project: "p-over" });
      judgeTokens = undefined;
      await run({ project: "p-unknown" });
      judgeTokens = 301;
      await run({ project: "p-over" });
      expect(judgementsFor(read("p-unknown").events, "judge")[0]!.data).toMatchObject({ final: "continue", engineTokens: 300 });
      expect(judgementsFor(read("p-over").events, "judge")[0]!.data).toMatchObject({
        final: "decide", reasonCodes: ["unsupported_judgement"], engineTokens: 300,
      });
    });

    it("lets a human answer the unsupported decide, and a retry is a fresh intent", async () => {
      prepare({ project: "p-continue" });
      prepare({ project: "p-retry" });
      verdictFor = () => ({ outcome: "maybe" });
      for (const project of ["p-continue", "p-retry"]) {
        await expect(run({ project })).resolves.toMatchObject({ finalStatus: "waiting_decision" });
      }
      expect(judgeCalls).toHaveLength(2);
      for (const [project, choiceKey] of [["p-continue", "continue"], ["p-retry", "retry"]] as const) {
        const handoff = read(project).state.activeHandoff!;
        expect(handoff).toMatchObject({ stepId: "judge", optionKeys: expect.arrayContaining([choiceKey]) });
        expect(submitHandoffReturn({
          projectId: project, runId, dataRoot, handoffId: handoff.handoffId, choiceKey, actor: "human", actorId,
        })).toEqual({ accepted: true });
      }
      verdictFor = () => ({ outcome: "continue", reason: { code: "ok" }, confidence: 0.9, evidence: [] });
      await expect(run({ project: "p-continue" })).resolves.toMatchObject({ finalStatus: "finished" });
      expect(judgeCalls).toHaveLength(2);
      await expect(run({ project: "p-retry" })).resolves.toMatchObject({ finalStatus: "finished" });
      expect(judgeCalls).toHaveLength(3);
      expect(judgeCalls[2]!.attemptId).not.toBe(judgeCalls[1]!.attemptId);
      const store = openFlowsStore("p-retry", { dataRoot, readonly: true });
      try {
        expect(store.getJudgeIntents(runId).map((intent) => intent.attempt_id)).toEqual([judgeCalls[1]!.attemptId, judgeCalls[2]!.attemptId]);
      } finally {
        store.close();
      }
    });

    it("shows the judge card's real tokens, wall time and status, charging tokens once", async () => {
      prepare({ project: "p-ok" });
      prepare({ project: "p-bad" });
      const slowJudge: FlowStepAdapter = {
        ...judge,
        async dispatch(ctx) {
          await new Promise((resolve) => setTimeout(resolve, 40));
          return judge.dispatch(ctx);
        },
      };
      const runWith = (project: string) =>
        runFlow(project, runId, { dataRoot, workspaceRepoRoot: repoRoot, adapters: { builder, reviewer, judge: slowJudge } });
      await expect(runWith("p-ok")).resolves.toMatchObject({ finalStatus: "finished" });
      verdictFor = () => ({ outcome: "maybe" });
      await expect(runWith("p-bad")).resolves.toMatchObject({ finalStatus: "waiting_decision" });

      for (const [project, tokens, status, cardState] of [
        ["p-ok", 120, "passed", "done"],
        ["p-bad", 120, "failed", "failed"],
      ] as const) {
        const { events, state } = read(project);
        const result = events.find((e) => e.type === "step_result" && e.stepId === "judge")!;
        expect(result.type === "step_result" && result.data.tokensUsed).toBe(0);
        expect(result.type === "step_result" && result.data.wallTimeMs).toBeGreaterThanOrEqual(30);
        expect(result.type === "step_result" && result.data.outputs.status).toBe(status === "passed" ? "ok" : "failed");
        expect(state.budgetUsed.tokens).toBe(100 + tokens);
        const card = readFlowCardStream(project, runId, { dataRoot })!.stepCards.find((c) => c.stepId === "judge")!;
        expect(card).toMatchObject({ tokensUsed: tokens, stepStatus: status, cardState });
        expect(card.wallTimeMs).toBeGreaterThanOrEqual(30);
        expect(readFlowCardStream(project, runId, { dataRoot })!.budget.tokensUsed).toBe(100 + tokens);
      }
    });

    it("skips dispatch at the token ceiling", async () => {
      prepare({ yaml: judgeFlowYaml.replace("tokens: 5000", "tokens: 350") });
      await expect(run()).resolves.toMatchObject({ finalStatus: "stopped", terminalReason: "ceiling_reached" });
      expect(judgeCalls).toHaveLength(0);
      expect(read().events.some((e) => e.type === "step_started" && e.stepId === "judge")).toBe(false);
    });

    it("preserves a recorded stop floor and spends nothing on recovery", () => {
      const intent = {
        run_id: runId, step_id: "judge", attempt_id: "judge_1", profile_id: "light",
        reservation_tokens: 300, created_at: 0,
      };
      expect(recoverJudgeIntent({ ...intent, rule_floor: "stop" })).toMatchObject({
        decision: { final: "stop" }, engineTokens: 0, dispatched: false,
      });
      expect(recoverJudgeIntent({ ...intent, rule_floor: "notify" })).toMatchObject({
        decision: { final: "decide", reasonCodes: expect.arrayContaining(["unsupported_judgement"]) }, engineTokens: 300,
      });
    });
  });

  describe("J7 validator golden fixtures", () => {
    const base = judgeFlowYaml;

    it("keeps existing definitions valid and accepts a valid judge node", () => {
      const library = fs.readFileSync(path.resolve(__dirname, "../../../../flows/library/ticket-to-pr.yaml"), "utf8");
      const stub = fs.readFileSync(path.resolve(__dirname, "fixtures/two-step-stub.yaml"), "utf8");
      for (const yaml of [library, stub]) expect(validateFlowYaml(yaml).valid).toBe(true);
      const valid = validateFlowYaml(base.replace("role: judge\n", "role: judge\n    model: heavy\n"));
      expect(valid.valid).toBe(true);
    });

    it.each([
      { name: "an unknown judge key", yaml: base.replace("role: judge\n", "role: judge\n    judge_mode: strict\n"), code: "unrecognized_keys" },
      { name: "a missing independence reference", yaml: base.replace("    differs_from: [builder, reviewer]\n", ""), code: "judge_missing_independence" },
      { name: "an undeclared independence role", yaml: base.replace("[builder, reviewer]", "[builder, auditor]"), code: "judge_invalid_independence" },
      { name: "self independence", yaml: base.replace("[builder, reviewer]", "[judge]"), code: "judge_invalid_independence" },
      { name: "judge keys on another agent", yaml: base.replace("role: builder\n", "role: builder\n    reason_codes: [ok]\n"), code: "judge_key_without_judge_role" },
      { name: "a forward read", yaml: base.replace("      - step: build\n        kind: artefact\n", "      - step: judge\n        kind: artefact\n"), code: "judge_invalid_read" },
      { name: "a mistyped read", yaml: base.replace("      - step: verify\n        kind: check\n", "      - step: verify\n        kind: artefact\n"), code: "judge_invalid_read" },
      { name: "an unknown read kind", yaml: base.replace("kind: verdict", "kind: transcript"), code: "invalid_value" },
      { name: "missing reads", yaml: base.replace(/    reads:\n(?: {6}.*\n| {8}.*\n)+/, ""), code: "judge_missing_reads" },
      { name: "an engine-reserved reason code", yaml: base.replace("[ok, review_comment, scope_drift]", "[ok, unsupported_judgement]"), code: "invalid_value" },
      { name: "a free-text reason code", yaml: base.replace("[ok, review_comment, scope_drift]", "[ok, looks_fine]"), code: "invalid_value" },
      { name: "missing reason codes", yaml: base.replace("    reason_codes: [ok, review_comment, scope_drift]\n", ""), code: "judge_missing_reason_codes" },
      { name: "an unbounded profile ID", yaml: base.replace("role: judge\n", "role: judge\n    model: Heavy Model!\n"), code: "invalid_format" },
    ])("refuses $name", ({ yaml, code }) => {
      const result = validateFlowYaml(yaml);
      expect(result.valid).toBe(false);
      if (result.valid) return;
      expect(result.errors.map((e) => e.code)).toContain(code);
    });
  });
});
