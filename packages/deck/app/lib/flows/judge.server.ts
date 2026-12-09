/**
 * judge.server.ts - Slice 6 judge node (J1 to J7).
 *
 * A judge is a separate `agent` node with `role: judge`. It runs after the steps it reads
 * have recorded their outcome, consumes its own step and attempt, and returns a closed
 * verdict through the existing FlowStepAdapter seam. The engine never trusts the verdict:
 * - Only the declared `reads` are sent (J2), resolved from the ledger and verified store.
 * - The profile is resolved from project settings, overridable per node and pinned per run (J3).
 * - The verdict is validated strictly and every evidence reference must resolve (J4).
 * - The model can only raise the rule floor; failures contribute at least `decide` (J5).
 * - A local intent with the rule floor and reservation is committed before dispatch, and a
 *   surviving intent is settled without dispatching again (J6).
 *
 * ASCII only - no em-dashes.
 */

import { execFile } from "node:child_process";
import { stringify as stringifyYaml } from "yaml";
import {
  FlowRoleConflictError,
  type FlowJudgeInput,
  type FlowJudgeRequest,
  type FlowStepAdapter,
  type FlowStepAdapterResult,
} from "./adapter.server.js";
import { combineJudgeOutcome, type JudgeContribution, type StepJudgementDecision } from "./engine.js";
import type {
  FlowJudgeIntentRow,
  FlowJudgeProfilePin,
  FlowJudgeSettings,
  FlowsStore,
} from "./store.server.js";
import {
  FLOW_JUDGE_MIN_CONFIDENCE,
  FlowJudgeVerdictSchema,
  type AgentStep,
  type FlowDefinition,
  type FlowEvent,
  type FlowJudgeEvidence,
  type FlowStep,
} from "./types.js";
import { JUDGE_ROLE } from "./validator.js";

const MAX_ARTEFACT_TEXT_BYTES = 65_536;
const FILE_EVIDENCE_TIMEOUT_MS = 10_000;

export type JudgeStep = AgentStep & { role: typeof JUDGE_ROLE };

export function isJudgeStep(step: FlowStep): step is JudgeStep {
  return step.type === "agent" && step.role === JUDGE_ROLE;
}

/** Resolve each judge node's profile: its `model:` override, else the project default (J3). */
export function resolveJudgeProfilePins(
  flow: FlowDefinition,
  settings: FlowJudgeSettings | null,
): Record<string, FlowJudgeProfilePin | null> {
  const pins: Record<string, FlowJudgeProfilePin | null> = {};
  for (const step of flow.steps) {
    if (!isJudgeStep(step)) continue;
    const profileId = step.model ?? settings?.defaultProfileId;
    const profile = profileId && settings && Object.hasOwn(settings.profiles, profileId)
      ? settings.profiles[profileId]
      : undefined;
    pins[step.id] = profileId && profile ? { profileId, reserveTokens: profile.reserveTokens } : null;
  }
  return pins;
}

/**
 * Enforce node-level `differs_from` at runtime: the adapter bound to the judge role must not
 * share an identity with the adapter of any role it names.
 */
export function assertJudgeIndependence(
  flow: FlowDefinition,
  roleAdapters: ReadonlyMap<string, FlowStepAdapter>,
): void {
  const judgeAdapter = roleAdapters.get(JUDGE_ROLE);
  if (!judgeAdapter) return;
  const judgeIdentity = judgeAdapter.identity ?? judgeAdapter.id;
  for (const step of flow.steps) {
    if (!isJudgeStep(step)) continue;
    for (const role of step.differs_from ?? []) {
      const other = roleAdapters.get(role);
      if (other && ((other.identity ?? other.id) === judgeIdentity || other.id === judgeAdapter.id)) {
        throw new FlowRoleConflictError(JUDGE_ROLE, role, judgeIdentity);
      }
    }
  }
}

function latestAttemptId(events: readonly FlowEvent[], stepId: string): string | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i]!;
    if (ev.type === "step_started" && ev.stepId === stepId) return ev.attemptId;
  }
  return undefined;
}

/**
 * The reviewed outcome is recorded when the read step's latest attempt carries a judgement
 * that let the flow move on: continue or notify, or a decide answered with a moving choice.
 */
function isReviewedOutcomeRecorded(events: readonly FlowEvent[], stepId: string, attemptId: string): boolean {
  const mine = events.filter((ev) => "attemptId" in ev && ev.stepId === stepId && ev.attemptId === attemptId);
  const judgement = mine.find((ev) => ev.type === "judgement");
  if (judgement?.type !== "judgement") return false;
  if (judgement.data.final === "continue" || judgement.data.final === "notify") return true;
  return mine.some((ev) =>
    ev.type === "handoff_returned" &&
    ev.data.resolution === "answered" &&
    ev.data.choiceKey !== "stop" &&
    ev.data.choiceKey !== "retry",
  );
}

export type JudgeInputsResult =
  | { ok: true; inputs: FlowJudgeInput[] }
  | { ok: false; failure: "inputs_unrecorded" | "artefact_oversized" };

/**
 * Build the judge's inputs from its declared reads only (J1, J2). Fails when a read step has
 * no recorded outcome yet or a declared input cannot be verified, so the judge is never
 * dispatched against an unrecorded or unverifiable outcome. An artefact larger than the
 * bound fails closed rather than being clipped under its full SHA-256.
 */
export function buildJudgeInputs(params: {
  store: FlowsStore;
  runId: string;
  step: JudgeStep;
  events: readonly FlowEvent[];
}): JudgeInputsResult {
  const unrecorded = { ok: false, failure: "inputs_unrecorded" } as const;
  const { store, runId, step, events } = params;
  const rowHashBySeq = new Map(store.getEvents(runId).map((row) => [row.seq, row.hash]));
  const inputs: FlowJudgeInput[] = [];
  for (const read of step.reads ?? []) {
    const attemptId = latestAttemptId(events, read.step);
    if (!attemptId || !isReviewedOutcomeRecorded(events, read.step, attemptId)) return unrecorded;
    const mine = events.filter((ev) => "attemptId" in ev && ev.stepId === read.step && ev.attemptId === attemptId);
    if (read.kind === "artefact") {
      const recorded = mine.filter((ev) => ev.type === "artefact_recorded");
      if (recorded.length === 0) return unrecorded;
      for (const ev of recorded) {
        if (ev.type !== "artefact_recorded") continue;
        const bytes = store.readVerifiedArtefact(runId, ev.data.sha256);
        if (!bytes) return unrecorded;
        if (bytes.byteLength > MAX_ARTEFACT_TEXT_BYTES) return { ok: false, failure: "artefact_oversized" };
        inputs.push({
          kind: "artefact", step: read.step, attemptId, artefactId: ev.data.artefactId, sha256: ev.data.sha256,
          text: bytes.toString("utf8"),
        });
      }
    } else if (read.kind === "check") {
      const checks = mine.filter((ev) => ev.type === "check_result");
      if (checks.length === 0) return unrecorded;
      for (const ev of checks) {
        if (ev.type !== "check_result") continue;
        const hash = rowHashBySeq.get(ev.seq);
        if (!hash) return unrecorded;
        inputs.push({
          kind: "check", step: read.step, attemptId, seq: ev.seq, hash, checkId: ev.data.checkId, passed: ev.data.passed,
        });
      }
    } else if (read.kind === "commit") {
      const result = mine.find((ev) => ev.type === "step_result");
      const headSha = result?.type === "step_result" ? result.data.outputs.head_sha : undefined;
      if (!headSha || result?.type !== "step_result") return unrecorded;
      const baseSha = result.data.outputs.base_sha;
      inputs.push({ kind: "commit", step: read.step, attemptId, headSha, ...(baseSha ? { baseSha } : {}) });
    } else {
      const returned = mine.find((ev) => ev.type === "handoff_returned");
      if (returned?.type !== "handoff_returned") return unrecorded;
      inputs.push({
        kind: "verdict", step: read.step, attemptId, choiceKey: returned.data.choiceKey, resolution: returned.data.resolution,
      });
    }
  }
  return { ok: true, inputs };
}

export type FileLineResolver = (commit: string, filePath: string, line: number) => Promise<boolean>;

/** Resolve a file and line at a recorded commit with git, bounded by a timeout. */
export function createGitFileLineResolver(repoRoot: string): FileLineResolver {
  return (commit, filePath, line) =>
    new Promise((resolve) => {
      execFile(
        "git",
        ["-C", repoRoot, "cat-file", "blob", `${commit}:${filePath}`],
        { timeout: FILE_EVIDENCE_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024, encoding: "utf8" },
        (error, stdout) => {
          if (error) return resolve(false);
          // An empty blob has no lines, so even line 1 does not resolve.
          const lineCount = stdout === "" ? 0 : (stdout.endsWith("\n") ? stdout.slice(0, -1) : stdout).split("\n").length;
          resolve(line <= lineCount);
        },
      );
    });
}

/** Every evidence reference must resolve against the attempt's declared, persisted inputs (J4). */
export async function resolveJudgeEvidence(params: {
  store: FlowsStore;
  runId: string;
  evidence: readonly FlowJudgeEvidence[];
  inputs: readonly FlowJudgeInput[];
  resolveFileLine?: FileLineResolver;
}): Promise<boolean> {
  const { store, runId, evidence, inputs, resolveFileLine } = params;
  const rows = new Map(store.getEvents(runId).map((row) => [row.seq, row]));
  for (const ref of evidence) {
    if (ref.kind === "artefact") {
      const declared = inputs.some((input) =>
        input.kind === "artefact" && input.artefactId === ref.artefactId && input.sha256 === ref.sha256);
      if (!declared || !store.readVerifiedArtefact(runId, ref.sha256)) return false;
    } else if (ref.kind === "check") {
      const declared = inputs.some((input) => input.kind === "check" && input.seq === ref.seq && input.hash === ref.hash);
      const row = rows.get(ref.seq);
      if (!declared || !row || row.hash !== ref.hash || row.event_type !== "check_result") return false;
    } else {
      const declared = inputs.some((input) => input.kind === "commit" && input.headSha === ref.commit);
      if (!declared || !resolveFileLine || !(await resolveFileLine(ref.commit, ref.path, ref.line))) return false;
    }
  }
  return true;
}

export type JudgeFailure =
  | "unresolved_profile"
  | "missing_adapter"
  | "inputs_unrecorded"
  | "artefact_oversized"
  | "timeout"
  | "dispatch_error"
  | "missing_response"
  | "malformed"
  | "reason_not_allowed"
  | "low_confidence"
  | "unresolved_evidence"
  | "over_reservation"
  | "interrupted";

export interface JudgeSettlement {
  decision: StepJudgementDecision;
  /** Tokens charged once on the judgement: actual usage, else the reservation. */
  engineTokens: number;
  /** The private judgement.yaml, stored behind a store-minted privateRef (J4). */
  privateDetail: string;
  dispatched: boolean;
  /** Public step status: `ok` for an accepted verdict, `failed` when unsupported, `skipped` at a rule stop. */
  status: "ok" | "failed" | "skipped";
  /** Measured dispatch wall time; 0 when nothing was dispatched or it is unknown. */
  wallTimeMs: number;
}

function renderPrivateJudgement(fields: Record<string, unknown>): string {
  return stringifyYaml({ judgement: fields });
}

/**
 * Run one judge attempt: commit the intent, dispatch once if allowed, validate the verdict
 * and combine it with the rule floor. The caller owns the timeout and cancellation pattern
 * through `dispatch`, and commits the returned settlement to the ledger.
 */
export async function executeJudgeAttempt(params: {
  store: FlowsStore;
  runId: string;
  step: JudgeStep;
  attemptId: string;
  events: readonly FlowEvent[];
  ruleDecision: StepJudgementDecision;
  pin: FlowJudgeProfilePin | null;
  adapter: FlowStepAdapter | undefined;
  dispatch: (adapter: FlowStepAdapter, request: FlowJudgeRequest) => Promise<FlowStepAdapterResult>;
  resolveFileLine?: FileLineResolver;
  onDispatched?: () => void;
}): Promise<JudgeSettlement> {
  const { store, runId, step, attemptId, ruleDecision, pin } = params;
  const reservation = pin?.reserveTokens ?? 0;
  store.commitJudgeIntent({
    runId, stepId: step.id, attemptId, profileId: pin?.profileId ?? null,
    ruleFloor: ruleDecision.final, reservationTokens: reservation,
  });

  let wallTimeMs = 0;
  const settle = (
    contribution: JudgeContribution,
    engineTokens: number,
    dispatched: boolean,
    detail: Record<string, unknown>,
  ): JudgeSettlement => ({
    decision: combineJudgeOutcome(ruleDecision, contribution),
    engineTokens,
    dispatched,
    status: contribution.kind === "verdict" ? "ok" : contribution.kind === "unsupported" ? "failed" : "skipped",
    wallTimeMs,
    privateDetail: renderPrivateJudgement({
      unit: `${runId}/${step.id}/${attemptId}`, profile: pin?.profileId ?? null, ruleFloor: ruleDecision.final, ...detail,
    }),
  });
  const unsupported = (failure: JudgeFailure, engineTokens: number, dispatched: boolean, extra = {}) =>
    settle({ kind: "unsupported" }, engineTokens, dispatched, { failure, ...extra });

  // A hard stop from the rules is final: never spend on a model that cannot lower it.
  if (ruleDecision.final === "stop") return settle({ kind: "skipped" }, 0, false, { skipped: "rule_stop" });
  if (!pin) return unsupported("unresolved_profile", 0, false);
  if (!params.adapter) return unsupported("missing_adapter", 0, false);
  const built = buildJudgeInputs({ store, runId, step, events: params.events });
  if (!built.ok) return unsupported(built.failure, 0, false);
  const { inputs } = built;

  const request: FlowJudgeRequest = {
    profileId: pin.profileId,
    maxTokens: reservation,
    reasonCodes: [...(step.reason_codes ?? [])],
    inputs,
  };
  let result: FlowStepAdapterResult;
  const dispatchStart = Date.now();
  try {
    result = await params.dispatch(params.adapter, request);
  } catch (error) {
    wallTimeMs = Math.max(0, Date.now() - dispatchStart);
    const failure = error instanceof Error && error.name === "StepTimeoutError" ? "timeout" : "dispatch_error";
    return unsupported(failure, reservation, true);
  }
  wallTimeMs = Math.max(0, Date.now() - dispatchStart);
  params.onDispatched?.();

  if (result.kind !== "judge" || result.verdict === undefined || result.verdict === null) {
    return unsupported("missing_response", reservation, true);
  }
  const usage = result.tokensUsed;
  const usageKnown = typeof usage === "number" && Number.isInteger(usage) && usage >= 0;
  if (usageKnown && usage > reservation) return unsupported("over_reservation", reservation, true, { tokensUsed: usage });
  const engineTokens = usageKnown ? usage : reservation;

  const parsed = FlowJudgeVerdictSchema.safeParse(result.verdict);
  if (!parsed.success) return unsupported("malformed", engineTokens, true);
  const verdict = parsed.data;
  const recorded = {
    outcome: verdict.outcome,
    reason: verdict.reason,
    confidence: verdict.confidence,
    evidence: verdict.evidence,
    ...(verdict.stopItem !== undefined ? { stopItem: verdict.stopItem } : {}),
  };
  if (!(step.reason_codes ?? []).includes(verdict.reason.code)) {
    return unsupported("reason_not_allowed", engineTokens, true, { verdict: recorded });
  }
  if (verdict.confidence < FLOW_JUDGE_MIN_CONFIDENCE) {
    return unsupported("low_confidence", engineTokens, true, { verdict: recorded });
  }
  const resolved = await resolveJudgeEvidence({
    store, runId, evidence: verdict.evidence, inputs, resolveFileLine: params.resolveFileLine,
  });
  if (!resolved) return unsupported("unresolved_evidence", engineTokens, true, { verdict: recorded });

  return settle(
    {
      kind: "verdict",
      outcome: verdict.outcome,
      reasonCode: verdict.reason.code,
      ...(verdict.stopItem !== undefined ? { stopItem: verdict.stopItem } : {}),
    },
    engineTokens,
    true,
    { verdict: recorded },
  );
}

/**
 * Settle an intent that survived without a judgement (J6): at least `decide` with
 * `unsupported_judgement`, a recorded `stop` floor preserved, the reservation charged once
 * when a dispatch may have happened, and no second dispatch.
 */
export function recoverJudgeIntent(intent: FlowJudgeIntentRow): JudgeSettlement {
  const floor = intent.rule_floor;
  const ruleDecision: StepJudgementDecision = {
    final: floor,
    ruleHits: floor === "continue" ? ["step_passed"] : ["step_rule_floor"],
    reasonCodes: floor === "continue" ? ["ok"] : ["rule_floor"],
    engineTokens: 0,
    shouldRewind: false,
    shouldRerunCheck: false,
  };
  // A stop floor or an unresolved profile never dispatches, so nothing was spent.
  const mayHaveDispatched = floor !== "stop" && intent.profile_id !== null;
  return {
    decision: combineJudgeOutcome(ruleDecision, floor === "stop" ? { kind: "skipped" } : { kind: "unsupported" }),
    engineTokens: mayHaveDispatched ? intent.reservation_tokens : 0,
    dispatched: false,
    status: floor === "stop" ? "skipped" : "failed",
    wallTimeMs: 0,
    privateDetail: renderPrivateJudgement({
      unit: `${intent.run_id}/${intent.step_id}/${intent.attempt_id}`,
      profile: intent.profile_id,
      ruleFloor: floor,
      failure: "interrupted",
    }),
  };
}
