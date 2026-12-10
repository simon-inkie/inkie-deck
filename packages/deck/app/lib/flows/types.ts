/**
 * Pure type definitions and runtime schemas for Deck structured task flows.
 *
 * All types in this file are pure TypeScript representations of flow
 * definitions, execution event envelopes, and replayed run states.
 * No environment, filesystem, or network imports are permitted here.
 */

import { z } from "zod";

export const FlowActorSchema = z.enum(["system", "runner", "agent", "human"]);
export type FlowActor = z.infer<typeof FlowActorSchema>;

// Strict identifiers and hashes
export const FlowIdRegex = /^[a-z0-9_-]{1,64}$/;
export const FlowSha256Regex = /^[a-f0-9]{64}$/;
export const FlowGitShaRegex = /^[a-f0-9]{40}$/;
export const FlowSafeValueRegex = /^[a-z0-9_.-]{1,64}$/;
export const FlowSafePathRegex = /^[A-Za-z0-9._/-]{1,128}$/;
export const FlowPrivateRefRegex = /^priv_[a-f0-9]{32}$/;
export const FlowEffectKeyRegex = /^eff_[a-f0-9]{24}$/;
export const FlowIsoTimestampRegex = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/;
/** Store-minted opaque standing-approval grant ID (slice 6 G1). Never carries caller text. */
export const FlowGrantIdRegex = /^grant_[a-f0-9]{32}$/;
/**
 * Bounded check failure class (slice 6 G10): a check id or hook token, optionally followed by
 * one `:` and a short token, e.g. `test:exit_1` or `repro:repro_failed_on_head`.
 */
export const FlowCheckErrorClassRegex = /^[a-z0-9_]{1,32}(?::[a-z0-9_]{1,48})?$/;

export const FlowIdSchema = z.string().regex(FlowIdRegex, "Must be a valid identifier (/^[a-z0-9_-]{1,64}$/)");
export const FlowSha256Schema = z.string().regex(FlowSha256Regex, "Must be a 64-character hex SHA-256 string");
export const FlowGitShaSchema = z.string().regex(FlowGitShaRegex, "Must be a 40-character hex git SHA string");
export const FlowSafeValueSchema = z.string().regex(FlowSafeValueRegex, "Must be a bounded safe identifier (max 64 chars)");
export const FlowSafePathSchema = z
  .string()
  .regex(FlowSafePathRegex, "Must be a bounded relative path (max 128 chars)")
  .refine((s) => !s.startsWith("/") && !s.includes(".."), "Path must be relative and cannot contain '..'");
/**
 * Repository-relative path cited as judge file evidence. Real repositories hold spaces,
 * Unicode and `$` in paths, so those are allowed; a leading `/`, any `..` segment and
 * NUL or other control characters are refused.
 */
export const FlowRepoPathSchema = z
  .string()
  .min(1)
  .max(1024)
  .refine((s) => !s.startsWith("/"), "Path must be relative")
  .refine((s) => !s.split("/").includes(".."), "Path cannot contain a '..' segment")
  .refine((s) => !/[\u0000-\u001f\u007f]/.test(s), "Path cannot contain control characters");
export const FlowPrivateRefSchema = z.string().regex(FlowPrivateRefRegex, "Must be an opaque CSPRNG private ref (priv_<32 hex>)");
export const FlowEffectKeySchema = z.string().regex(FlowEffectKeyRegex, "Must be a deterministic effect key (eff_<24 hex>)");
export const FlowIsoTimestampSchema = z.string().regex(FlowIsoTimestampRegex, "Must be a strict ISO-8601 UTC timestamp");
export const FlowGrantIdSchema = z.string().regex(FlowGrantIdRegex, "Must be a store-minted grant id (grant_<32 hex>)");
export const FlowCheckErrorClassSchema = z.string().regex(FlowCheckErrorClassRegex, "Must be a bounded check error class");
/** Slice 6 G4: the closed set of outcomes a standing approval may cover in v1. */
export const FLOW_GRANT_OUTCOMES = ["local_commit_ready_for_review"] as const;
export const FlowGrantOutcomeSchema = z.enum(FLOW_GRANT_OUTCOMES);
export type FlowGrantOutcome = z.infer<typeof FlowGrantOutcomeSchema>;
export const FlowBuiltInCheckIdSchema = z.enum([
  "check_exists",
  "check_nonempty",
  "check_unsupported",
  "typecheck",
  "test",
  "lint",
  "leak_scan",
  "build",
  "repro",
]);
export type FlowBuiltInCheckId = z.infer<typeof FlowBuiltInCheckIdSchema>;
export const FlowPublicOutputValueSchema = z
  .enum(["ok", "passed", "failed", "skipped", "approve", "continue", "stop", "yes", "no", "true", "false"])
  .or(FlowSha256Schema);
export const FlowRunMetadataSchema = z
  .record(FlowIdSchema, FlowSafeValueSchema)
  .refine((obj) => Object.keys(obj).length <= 16, "Metadata may contain at most 16 entries");

export const FlowRunPlannedDataSchema = z
  .object({
    flowRef: FlowIdSchema,
    flowHash: FlowSha256Schema,
    source: z.enum(["project", "library", "builtin"]),
    expectedDecisions: z.array(FlowIdSchema),
  })
  .strict();

/** The legacy human approval payload, kept byte-for-byte (slice 6 G2). */
export const FlowHumanApprovalDataSchema = z
  .object({
    flowHash: FlowSha256Schema,
    actorId: FlowIdSchema,
  })
  .strict();

/**
 * Slice 6 G2: a run admitted under a standing approval. Emitted by the runner only; `scope` is
 * the opaque store-minted grant id, never free text.
 */
export const FlowStandingApprovalDataSchema = z
  .object({
    flowHash: FlowSha256Schema,
    by: z.literal("standing_approval"),
    scope: FlowGrantIdSchema,
  })
  .strict();

export const FlowApprovedDataSchema = z.union([FlowHumanApprovalDataSchema, FlowStandingApprovalDataSchema]);
export type FlowApprovedData = z.infer<typeof FlowApprovedDataSchema>;
export type FlowStandingApprovalData = z.infer<typeof FlowStandingApprovalDataSchema>;

export function isStandingApproval(data: FlowApprovedData): data is FlowStandingApprovalData {
  return "by" in data && data.by === "standing_approval";
}

export const FlowPreanswerGivenDataSchema = z
  .object({
    stepId: FlowIdSchema,
    choiceKey: FlowIdSchema,
    actorId: FlowIdSchema,
  })
  .strict();

// Major 4 (Round 12): Strict semver-only runnerVersion so callers cannot smuggle private text via version strings.
export const FlowRunnerVersionSchema = z
  .string()
  .regex(/^\d{1,4}\.\d{1,4}\.\d{1,4}(?:-[a-z0-9.]{1,16})?$/);

export const FlowRunStartedDataSchema = z
  .object({
    runnerVersion: FlowRunnerVersionSchema,
    inputIds: z.record(FlowIdSchema, FlowIdSchema),
    budget: z
      .object({
        tokens: z.number().int().nonnegative(),
        steps: z.number().int().nonnegative(),
      })
      .strict(),
  })
  .strict();

export const FlowStepStartedDataSchema = z
  .object({
    occurrence: z.number().int().positive(),
    effectKey: FlowEffectKeySchema,
  })
  .strict();

export const FlowArtefactRecordedDataSchema = z
  .object({
    artefactId: FlowIdSchema,
    sha256: FlowSha256Schema,
    sizeBytes: z.number().int().nonnegative(),
  })
  .strict();

export const FlowCheckResultDataSchema = z
  .object({
    checkId: FlowBuiltInCheckIdSchema,
    targetSha: FlowSha256Schema,
    passed: z.boolean(),
    privateDetailRef: FlowPrivateRefSchema.optional(),
    /** Slice 6 G10: bounded failure class, recorded on failed checks only. */
    errorClass: FlowCheckErrorClassSchema.optional(),
  })
  .strict();

export const FlowStepResultOutputsSchema = z
  .object({
    status: FlowPublicOutputValueSchema.optional(),
    check: FlowPublicOutputValueSchema.optional(),
    result: FlowPublicOutputValueSchema.optional(),
    verdict: FlowPublicOutputValueSchema.optional(),
    choice: FlowIdSchema.optional(),
    ok: FlowPublicOutputValueSchema.optional(),
    output_file: FlowPublicOutputValueSchema.optional(),
    artifact: FlowPublicOutputValueSchema.optional(),
    branch: FlowSafeValueSchema.optional(),
    head_sha: FlowGitShaSchema.optional(),
    base_sha: FlowGitShaSchema.optional(),
    repro_test: FlowSafePathSchema.optional(),
  })
  .strict();

export const FlowStepResultDataSchema = z
  .object({
    outputs: FlowStepResultOutputsSchema,
    tokensUsed: z.number().int().nonnegative(),
    wallTimeMs: z.number().int().nonnegative(),
  })
  .strict();

export const FlowStepFailedDataSchema = z
  .object({
    errorCode: z.enum(["timeout", "execution_error", "budget_exceeded", "check_failed"]),
    privateErrorRef: FlowPrivateRefSchema.optional(),
  })
  .strict();

export const FlowStepOutcomeUnknownDataSchema = z
  .object({
    reasonCode: z.enum(["dispatch_interrupted", "result_unrecorded", "crash_during_execution"]),
  })
  .strict();

export const FlowRuleHitSchema = z.enum([
  "step_passed",
  "check_passed",
  "check_failed",
  "step_timeout",
  "step_failed_recovery",
  "recovery_unknown_outcome",
  "retry_step",
  "stop_rule",
  // 11 v1 rules (step_timeout already included above)
  "loop_count",
  "same_check_repeat",
  "protected_path_touched",
  "dependency_changed",
  "files_changed_over",
  "test_weakened",
  "stale_sha",
  "claimed_output_missing",
  "secret_found",
  "budget_near",
  // Slice 2 scenario & handoff rule hits
  "budget_exceeded",
  "ceiling_reached",
  "ticket_ambiguous",
  "agent_question",
  "merge_conflict",
  "flaky_suspected",
  "review_comment",
  "human_gate",
  "decision_required",
  "handoff_required",
  "step_rule_floor",
  "on_fail_rewind",
  "on_return_rewind",
  "unanswered_expired",
  "decision_dismissed",
  // Slice 6 judge node hits: the model raised the outcome, or the engine floored a failed judgement
  "judge_verdict",
  "unsupported_judgement",
  // Slice 6 standing approval: the grant no longer covers further work
  "grant_invalid",
]);
export type FlowRuleHit = z.infer<typeof FlowRuleHitSchema>;

export const FlowReasonCodeSchema = z.enum([
  "ok",
  "timeout",
  "execution_error",
  "runtime_adapter_missing",
  "budget_exceeded",
  "check_failed",
  "crash_during_execution",
  "dispatch_interrupted",
  "result_unrecorded",
  "retry",
  "halted",
  // Scenarios 1-20 & Slice 2 reason codes
  "loop_exhausted",
  "max_attempts_reached",
  "max_rewinds_reached",
  "same_check_repeat",
  "test_weakened",
  "protected_path_touched",
  "dependency_changed",
  "budget_near",
  "ceiling_reached",
  "ambiguous_ticket",
  "question_to_human",
  "merge_conflict",
  "merge_conflict_out_of_scope",
  "secret_found",
  "flaky_suspected",
  "flaky_repeated",
  "scope_drift",
  "files_changed_over",
  "claimed_output_missing",
  "stale_sha",
  "review_comment",
  "human_gate",
  "decision_required",
  "handoff_required",
  "handoff_returned",
  "handoff_cancelled",
  "decision_answered",
  "decision_dismissed",
  "unanswered_expired",
  "operator_stopped",
  "operator_dropped",
  "on_fail_rewind",
  "on_return_rewind",
  "rule_floor",
  "off_track",
  "other",
  // Slice 6: reserved for the engine when a judge verdict cannot be trusted (never model-authored)
  "unsupported_judgement",
  // Slice 6 standing approval: reserved for the runner when a grant stops covering the run
  "grant_revoked",
  "grant_expired",
]);
export type FlowReasonCode = z.infer<typeof FlowReasonCodeSchema>;

/** Reason codes a judge verdict may carry: the closed set minus engine-reserved codes. */
export const FlowJudgeReasonCodeSchema = FlowReasonCodeSchema.exclude(["unsupported_judgement", "grant_revoked", "grant_expired"]);
export type FlowJudgeReasonCode = z.infer<typeof FlowJudgeReasonCodeSchema>;

export const FLOW_JUDGE_MAX_READS = 16;
export const FLOW_JUDGE_MAX_EVIDENCE = 16;
export const FLOW_JUDGE_MAX_REASON_TEXT = 2000;
/** Slice 6 initial acceptance bar: verdicts below this confidence take the unsupported path. */
export const FLOW_JUDGE_MIN_CONFIDENCE = 0.8;

export const FlowJudgeReadKindSchema = z.enum(["artefact", "check", "commit", "verdict"]);
export type FlowJudgeReadKind = z.infer<typeof FlowJudgeReadKindSchema>;

/**
 * Evidence a judge verdict cites. Every reference must resolve against the persisted
 * inputs declared by the judge node's `reads` (J4).
 */
export const FlowJudgeEvidenceSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("artefact"), artefactId: FlowIdSchema, sha256: FlowSha256Schema }).strict(),
  z.object({ kind: z.literal("check"), seq: z.number().int().positive(), hash: FlowSha256Schema }).strict(),
  z
    .object({
      kind: z.literal("file"),
      commit: FlowGitShaSchema,
      path: FlowRepoPathSchema,
      line: z.number().int().positive(),
    })
    .strict(),
]);
export type FlowJudgeEvidence = z.infer<typeof FlowJudgeEvidenceSchema>;

/** The closed verdict a judge node returns (J4, aligned with the separate-node decision). */
export const FlowJudgeVerdictSchema = z
  .object({
    outcome: z.enum(["continue", "notify", "decide", "stop"]),
    reason: z
      .object({
        code: FlowJudgeReasonCodeSchema,
        text: z.string().max(FLOW_JUDGE_MAX_REASON_TEXT).optional(),
      })
      .strict(),
    confidence: z.number().finite().min(0).max(1),
    evidence: z.array(FlowJudgeEvidenceSchema).max(FLOW_JUDGE_MAX_EVIDENCE),
    stopItem: z.number().int().min(1).max(6).optional(),
  })
  .strict();
export type FlowJudgeVerdict = z.infer<typeof FlowJudgeVerdictSchema>;

export const FlowJudgementDataSchema = z
  .object({
    final: z.enum(["continue", "notify", "decide", "stop"]),
    ruleHits: z.array(FlowRuleHitSchema),
    reasonCodes: z.array(FlowReasonCodeSchema),
    engineTokens: z.number().int().nonnegative(),
  })
  .strict();

export const FlowRunReleasedDataSchema = z
  .object({
    epoch: z.number().int().positive(),
  })
  .strict();

export const FlowRunClaimedDataSchema = z
  .object({
    epoch: z.number().int().positive(),
    machine: FlowIdSchema,
  })
  .strict();

export const FlowChildStartedDataSchema = z
  .object({
    childRunId: FlowIdSchema,
    flowHash: FlowSha256Schema,
    budget: z
      .object({
        tokens: z.number().int().nonnegative(),
        steps: z.number().int().nonnegative(),
      })
      .strict(),
  })
  .strict();

export const FlowChildFinishedDataSchema = z
  .object({
    childRunId: FlowIdSchema,
    outcome: z.enum(["done", "stopped", "dropped"]),
    headSeq: z.number().int().positive(),
    headHash: FlowSha256Schema,
  })
  .strict();

export const FlowOperatorInputDataSchema = z
  .object({
    attemptId: FlowIdSchema,
    privateRef: FlowPrivateRefSchema.optional(),
  })
  .strict();

export const FlowHandoffSentDataSchema = z
  .object({
    handoffId: FlowIdSchema,
    kind: z.enum(["decision", "handoff"]),
    target: FlowIdSchema,
    reasonCode: FlowReasonCodeSchema,
    optionKeys: z.array(FlowIdSchema).min(1).max(16),
    alwaysDecide: z.boolean().optional(),
    expiresAt: FlowIsoTimestampSchema.optional(),
  })
  .strict();

export const FlowHandoffReturnedDataSchema = z
  .object({
    handoffId: FlowIdSchema,
    choiceKey: FlowIdSchema,
    resolution: z.enum(["answered", "dismissed", "expired"]),
    actorId: FlowIdSchema,
    preanswerSeq: z.number().int().positive().optional(),
  })
  .strict();

export const FlowHandoffCancelledDataSchema = z
  .object({
    handoffId: FlowIdSchema,
    reasonCode: FlowReasonCodeSchema,
  })
  .strict();

export const FlowReturnRejectedDataSchema = z
  .object({
    handoffId: FlowIdSchema,
    attemptedChoiceKey: FlowIdSchema,
    rejectReason: z.enum([
      "duplicate_return",
      "late_return",
      "unknown_handoff",
      "invalid_option",
      "human_required",
    ]),
  })
  .strict();

export const FlowStepRewoundDataSchema = z
  .object({
    fromStepId: FlowIdSchema,
    toStepId: FlowIdSchema,
    rewindNumber: z.number().int().positive(),
    reasonCode: FlowReasonCodeSchema,
  })
  .strict();

export const FlowRunFinishedDataSchema = z
  .object({
    outcome: z.enum(["done", "stopped", "dropped"]),
    reasonCode: z.enum([
      "completed",
      "ceiling_reached",
      "manual_stop",
      "unrecoverable_failure",
      "runtime_adapter_missing",
      "unanswered_expired",
      "decision_dismissed",
      "operator_stopped",
      "operator_dropped",
      "grant_revoked",
      "grant_expired",
    ]),
  })
  .strict();

// Common base event envelope schema (step-level events require stepId & attemptId;
// run-level events strictly FORBID stepId & attemptId to prevent caller private-text smuggling)
const RunLevelEnvelopeSchema = z
  .object({
    v: z.literal(1),
    runId: FlowIdSchema,
    seq: z.number().int().positive(),
    eventId: FlowIdSchema,
    prev: FlowSha256Schema,
    at: FlowIsoTimestampSchema,
    actor: FlowActorSchema,
    privateRef: FlowPrivateRefSchema.optional(),
  })
  .strict();

const StepLevelEnvelopeSchema = RunLevelEnvelopeSchema.extend({
  stepId: FlowIdSchema,
  attemptId: FlowIdSchema,
}).strict();

export const FlowRunPlannedEventSchema = RunLevelEnvelopeSchema.extend({
  type: z.literal("run_planned"),
  data: FlowRunPlannedDataSchema,
}).strict();

export const FlowApprovedEventSchema = RunLevelEnvelopeSchema.extend({
  type: z.literal("flow_approved"),
  data: FlowApprovedDataSchema,
}).strict();

export const FlowPreanswerGivenEventSchema = RunLevelEnvelopeSchema.extend({
  type: z.literal("preanswer_given"),
  data: FlowPreanswerGivenDataSchema,
}).strict();

export const FlowRunStartedEventSchema = RunLevelEnvelopeSchema.extend({
  type: z.literal("run_started"),
  data: FlowRunStartedDataSchema,
}).strict();

export const FlowStepStartedEventSchema = StepLevelEnvelopeSchema.extend({
  type: z.literal("step_started"),
  data: FlowStepStartedDataSchema,
}).strict();

export const FlowArtefactRecordedEventSchema = StepLevelEnvelopeSchema.extend({
  type: z.literal("artefact_recorded"),
  data: FlowArtefactRecordedDataSchema,
}).strict();

export const FlowCheckResultEventSchema = StepLevelEnvelopeSchema.extend({
  type: z.literal("check_result"),
  data: FlowCheckResultDataSchema,
}).strict();

export const FlowStepResultEventSchema = StepLevelEnvelopeSchema.extend({
  type: z.literal("step_result"),
  data: FlowStepResultDataSchema,
}).strict();

export const FlowStepFailedEventSchema = StepLevelEnvelopeSchema.extend({
  type: z.literal("step_failed"),
  data: FlowStepFailedDataSchema,
}).strict();

export const FlowStepOutcomeUnknownEventSchema = StepLevelEnvelopeSchema.extend({
  type: z.literal("step_outcome_unknown"),
  data: FlowStepOutcomeUnknownDataSchema,
}).strict();

export const FlowJudgementEventSchema = StepLevelEnvelopeSchema.extend({
  type: z.literal("judgement"),
  data: FlowJudgementDataSchema,
}).strict();

export const FlowHandoffSentEventSchema = StepLevelEnvelopeSchema.extend({
  type: z.literal("handoff_sent"),
  data: FlowHandoffSentDataSchema,
}).strict();

export const FlowHandoffReturnedEventSchema = StepLevelEnvelopeSchema.extend({
  type: z.literal("handoff_returned"),
  data: FlowHandoffReturnedDataSchema,
}).strict();

export const FlowHandoffCancelledEventSchema = StepLevelEnvelopeSchema.extend({
  type: z.literal("handoff_cancelled"),
  data: FlowHandoffCancelledDataSchema,
}).strict();

export const FlowReturnRejectedEventSchema = StepLevelEnvelopeSchema.extend({
  type: z.literal("return_rejected"),
  data: FlowReturnRejectedDataSchema,
}).strict();

export const FlowStepRewoundEventSchema = StepLevelEnvelopeSchema.extend({
  type: z.literal("step_rewound"),
  data: FlowStepRewoundDataSchema,
}).strict();

export const FlowRunReleasedEventSchema = RunLevelEnvelopeSchema.extend({
  type: z.literal("run_released"),
  data: FlowRunReleasedDataSchema,
}).strict();

export const FlowRunClaimedEventSchema = RunLevelEnvelopeSchema.extend({
  type: z.literal("run_claimed"),
  data: FlowRunClaimedDataSchema,
}).strict();

export const FlowChildStartedEventSchema = RunLevelEnvelopeSchema.extend({
  type: z.literal("child_started"),
  data: FlowChildStartedDataSchema,
}).strict();

export const FlowChildFinishedEventSchema = RunLevelEnvelopeSchema.extend({
  type: z.literal("child_finished"),
  data: FlowChildFinishedDataSchema,
}).strict();

export const FlowOperatorInputEventSchema = RunLevelEnvelopeSchema.extend({
  type: z.literal("operator_input"),
  data: FlowOperatorInputDataSchema,
}).strict();

export const FlowRunFinishedEventSchema = RunLevelEnvelopeSchema.extend({
  type: z.literal("run_finished"),
  data: FlowRunFinishedDataSchema,
}).strict();

export const FlowEventSchema = z.discriminatedUnion("type", [
  FlowRunPlannedEventSchema,
  FlowApprovedEventSchema,
  FlowPreanswerGivenEventSchema,
  FlowRunStartedEventSchema,
  FlowStepStartedEventSchema,
  FlowArtefactRecordedEventSchema,
  FlowCheckResultEventSchema,
  FlowStepResultEventSchema,
  FlowStepFailedEventSchema,
  FlowStepOutcomeUnknownEventSchema,
  FlowJudgementEventSchema,
  FlowHandoffSentEventSchema,
  FlowHandoffReturnedEventSchema,
  FlowHandoffCancelledEventSchema,
  FlowReturnRejectedEventSchema,
  FlowStepRewoundEventSchema,
  FlowRunReleasedEventSchema,
  FlowRunClaimedEventSchema,
  FlowChildStartedEventSchema,
  FlowChildFinishedEventSchema,
  FlowOperatorInputEventSchema,
  FlowRunFinishedEventSchema,
]);

export type FlowEvent = z.infer<typeof FlowEventSchema>;
export type FlowEventType = FlowEvent["type"];

export type FlowRunPlannedEvent = z.infer<typeof FlowRunPlannedEventSchema>;
export type FlowApprovedEvent = z.infer<typeof FlowApprovedEventSchema>;
export type FlowPreanswerGivenEvent = z.infer<typeof FlowPreanswerGivenEventSchema>;
export type FlowRunStartedEvent = z.infer<typeof FlowRunStartedEventSchema>;
export type FlowStepStartedEvent = z.infer<typeof FlowStepStartedEventSchema>;
export type FlowArtefactRecordedEvent = z.infer<typeof FlowArtefactRecordedEventSchema>;
export type FlowCheckResultEvent = z.infer<typeof FlowCheckResultEventSchema>;
export type FlowStepResultEvent = z.infer<typeof FlowStepResultEventSchema>;
export type FlowStepFailedEvent = z.infer<typeof FlowStepFailedEventSchema>;
export type FlowStepOutcomeUnknownEvent = z.infer<typeof FlowStepOutcomeUnknownEventSchema>;
export type FlowJudgementEvent = z.infer<typeof FlowJudgementEventSchema>;
export type FlowHandoffSentEvent = z.infer<typeof FlowHandoffSentEventSchema>;
export type FlowHandoffReturnedEvent = z.infer<typeof FlowHandoffReturnedEventSchema>;
export type FlowHandoffCancelledEvent = z.infer<typeof FlowHandoffCancelledEventSchema>;
export type FlowReturnRejectedEvent = z.infer<typeof FlowReturnRejectedEventSchema>;
export type FlowStepRewoundEvent = z.infer<typeof FlowStepRewoundEventSchema>;
export type FlowRunReleasedEvent = z.infer<typeof FlowRunReleasedEventSchema>;
export type FlowRunClaimedEvent = z.infer<typeof FlowRunClaimedEventSchema>;
export type FlowChildStartedEvent = z.infer<typeof FlowChildStartedEventSchema>;
export type FlowChildFinishedEvent = z.infer<typeof FlowChildFinishedEventSchema>;
export type FlowOperatorInputEvent = z.infer<typeof FlowOperatorInputEventSchema>;
export type FlowRunFinishedEvent = z.infer<typeof FlowRunFinishedEventSchema>;

export interface FlowLimits {
  max_attempts?: number;
  max_rewinds?: number;
  same_check_fail_limit?: number;
  step_timeout_min?: number;
  budget?: { tokens: number; steps: number };
}

export interface FlowOption {
  key: string;
  label?: string;
  goto?: string;
  end?: "done" | "stopped" | "dropped";
  note?: string;
}

export interface FlowRuleEntry {
  [ruleName: string]: "continue" | "notify" | "decide" | "stop";
}

export interface BaseStep {
  id: string;
  title?: string;
  rules?: FlowRuleEntry[];
}

export interface FlowJudgeReadRef {
  step: string;
  kind: FlowJudgeReadKind;
}

export interface AgentStep extends BaseStep {
  type: "agent";
  role?: string;
  prompt?: string;
  outputs?: string[];
  /** Judge nodes only (`role: judge`): roles the judge must be independent of. */
  differs_from?: string[];
  /** Judge nodes only: the persisted inputs the judge may read. */
  reads?: FlowJudgeReadRef[];
  /** Judge nodes only: the closed subset of reason codes a verdict may use. */
  reason_codes?: FlowJudgeReasonCode[];
  /** Judge nodes only: configured model profile ID overriding the project default. */
  model?: string;
}

export interface CheckStep extends BaseStep {
  type: "check";
  against?: string;
  run?: string[];
  repro?: {
    test: { from: string };
    fail_on?: string;
    pass_on?: string;
  };
  on_fail?: { goto: string };
}

export interface HandoffStep extends BaseStep {
  type: "handoff";
  to?: string;
  returns?: Record<string, string[]>;
  on_return?: Record<string, { goto: string }>;
}

export interface DecisionStep extends BaseStep {
  type: "decision";
  always?: "decide";
  options: FlowOption[];
}

export interface SubflowStep extends BaseStep {
  type: "flow";
  flow: string;
}

export type FlowStep = AgentStep | CheckStep | HandoffStep | DecisionStep | SubflowStep;

export interface FlowDefinition {
  flow: string;
  version: 1;
  title?: string;
  trigger?: { kind: string };
  output?: { kind: string };
  inputs?: Record<string, { kind: string; required?: boolean }>;
  workspace?: { kind: string; base?: string };
  roles?: Record<string, { runtime: string; differs_from?: string }>;
  limits?: FlowLimits;
  protected_paths?: string[];
  on_unanswered?: { after_hours: number; outcome: "continue" | "notify" | "decide" | "stop" };
  steps: FlowStep[];
}

export interface AttemptState {
  occurrence: number;
  status: "pending" | "running" | "passed" | "failed" | "unknown";
  tokensUsed: number;
  wallTimeMs: number;
  outputs: Record<string, string>;
  lastJudgement?: {
    final: "continue" | "notify" | "decide" | "stop";
    reasonCodes: string[];
  };
}

export interface StepState {
  occurrence: number;
  status: "pending" | "running" | "passed" | "failed" | "unknown";
  outputs: Record<string, string>;
  lastJudgement?: {
    final: "continue" | "notify" | "decide" | "stop";
    reasonCodes: string[];
  };
  attempts: Record<string, AttemptState>;
}

export interface ActiveHandoffState {
  handoffId: string;
  stepId: string;
  attemptId: string;
  kind: "decision" | "handoff";
  target: string;
  reasonCode: FlowReasonCode;
  optionKeys: string[];
  alwaysDecide: boolean;
  expiresAt?: string;
}

export interface LastRewindState {
  fromStepId: string;
  toStepId: string;
  rewindNumber: number;
  reasonCode: FlowReasonCode;
}

export interface FlowRunState {
  runId: string;
  status:
    | "planned"
    | "approved"
    | "running"
    | "waiting_decision"
    | "finished"
    | "stopped"
    | "corrupted";
  currentStepId: string | null;
  currentAttemptId: string | null;
  activeDecision: {
    stepId: string;
    reasonCode: string;
    options: FlowOption[];
  } | null;
  activeHandoff: ActiveHandoffState | null;
  preanswers?: Record<string, {
    saved: { choiceKey: string; seq: number };
    applied?: { choiceKey: string; preanswerSeq: number };
  }>;
  closedHandoffIds: string[];
  rewindsUsed: number;
  lastRewind: LastRewindState | null;
  nextStepId: string | null;
  stepStates: Record<string, StepState>;
  budgetUsed: { tokens: number; steps: number };
  budgetRemaining: { tokens: number; steps: number };
  /** Slice 6 G8: the ceiling in force, read from run_started once recorded (pinned before). */
  budgetCeiling?: { tokens: number; steps: number };
  /** Slice 6 G2: the recorded approval, displayed read-only (no local grant needed). */
  approval?: { by: "human" | "standing_approval"; seq: number; scope?: string } | null;
  recordedArtefacts: Record<string, { sha256: string; sizeBytes: number; stepId?: string }>;
  runPlanned: {
    flowRef: string;
    flowHash: string;
    source: "project" | "library" | "builtin";
    expectedDecisions: string[];
  } | null;
  terminalOutcome: "done" | "stopped" | "dropped" | null;
  terminalReason: string | null;
}
