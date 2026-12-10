/**
 * ui-actions.server.ts - Server-side UI orchestration seam for Deck Flows Slice 3.
 *
 * Isolates all filesystem, env-root (`FLOWS_PROJECT_ROOT` / `DATA_ROOT`),
 * SQLite planning/approval/execution, and validation calls from app/routes/*.tsx
 * and client components.
 *
 * ASCII only - no em-dashes.
 */

import type {
  FlowLaunchCatalog,
  FlowLaunchCatalogEntry,
  FlowLaunchDraftEntry,
} from "./card-stream.js";
import { computeUnifiedDiff } from "./diff.js";
import { importFlowProgress } from "./importer.server.js";
import {
  FlowNotFoundError,
  FlowValidationError,
  listAvailableFlows,
  loadFlowDefinition,
  loadFlowDraft,
  saveFlowDraft,
  type FlowLibraryOptions,
} from "./library.server.js";
import { collectPlanningDecisions } from "./decisions.js";
import { markDecisionCardAnswered, type InboxBridgeTarget } from "./inbox-bridge.server.js";
import { loadRunState } from "./load-run.server.js";
import YAML from "yaml";
import { mcUser } from "../instance.server.js";
import type { AppLoadContext } from "react-router";
import type { InboxRepository } from "../inbox.server.js";
import {
  consumeVerifiedOperator,
  verifyOperatorRequest,
  type VerifiedOperator,
} from "./operator-identity.server.js";
import { acquireOwnerLock, RunnerLockBusyError } from "./owner.server.js";
import { projectFlowProgress } from "./projection.server.js";
import { FlowRunNotFoundError, InvalidFlowQueryError, listFlowRuns } from "./reader.server.js";
import {
  approveRun,
  planRun,
  runFlow,
  submitHandoffReturn,
  type RunFlowOptions,
  type RunFlowResult,
} from "./runner.server.js";
import {
  FlowGrantConflictError,
  FlowGrantRefusedError,
  openFlowsGrantStore,
  openFlowsStore,
  type FlowGrantRow,
} from "./store.server.js";
import {
  FLOW_GRANT_OUTCOMES,
  FlowGrantIdRegex,
  FlowIdRegex,
  FlowIsoTimestampRegex,
  FlowSha256Regex,
  isStandingApproval,
  type FlowDefinition,
} from "./types.js";
import { validateFlowYaml } from "./validator.js";

export class FlowNotApprovedError extends Error {
  constructor(
    public readonly runId: string,
    public readonly flowHash?: string,
  ) {
    super(`Flow run '${runId}' is not approved for execution.`);
    this.name = "FlowNotApprovedError";
  }
}

export class FlowDuplicateRunError extends Error {
  constructor(
    public readonly projectId: string,
    public readonly runId: string,
  ) {
    super(`Flow run '${runId}' already exists in project '${projectId}'.`);
    this.name = "FlowDuplicateRunError";
  }
}

export class InvalidFlowUiActionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidFlowUiActionError";
  }
}

export class FlowDecisionConflictError extends Error {}

/** Slice 6 G11: a definition the catalogue cannot vouch for under a standing approval. */
export class FlowGrantIneligibleError extends Error {
  constructor(
    public readonly reason: "changed_hash" | "dynamic_children" | "out_of_scope_output" | "not_in_catalogue",
    message?: string,
  ) {
    super(message ?? `Flow definition is not eligible for standing approval (${reason}).`);
    this.name = "FlowGrantIneligibleError";
  }
}

/** Slice 6 G10: a grant-backed run resumes only through a verified, identical start-under-grant retry. */
export class FlowGrantRunRequiresVerifiedStartError extends Error {
  constructor(public readonly runId: string) {
    super(`Flow run '${runId}' runs under a standing approval; resume it with start-under-grant.`);
    this.name = "FlowGrantRunRequiresVerifiedStartError";
  }
}

export interface FlowLaunchCatalogOptions {
  projectRoot?: string;
  dataRoot?: string;
  builtinsDir?: string;
}

export interface PlanFlowFromUiParams {
  projectId: string;
  runId: string;
  flowRef?: string;
  draftYaml?: string;
  draftName?: string;
  baseTemplateRef?: string;
  projectRoot?: string;
  dataRoot?: string;
  builtinsDir?: string;
}

export interface PlanFlowFromUiResult {
  runId: string;
  flowRef: string;
  flowHash: string;
  status: "planned";
  expectedDecisions: string[];
  source: "project" | "library" | "builtin";
  diffFromTemplate?: string;
  warning?: string;
}

export interface ApproveFlowFromUiParams {
  projectId: string;
  runId: string;
  flowHash: string;
  actorId?: string;
  dataRoot?: string;
}

export interface ApproveFlowFromUiResult {
  runId: string;
  flowHash: string;
  actorId: string;
  status: "approved";
}

export interface StartFlowFromUiParams {
  projectId: string;
  runId: string;
  dataRoot?: string;
  stepTimeoutMs?: number;
  workspaceRepoRoot?: string;
  worktreeRoot?: string;
}

function resolveLibraryOpts(opts?: FlowLaunchCatalogOptions): FlowLibraryOptions {
  const rawProjectRoot = opts?.projectRoot ?? process.env["FLOWS_PROJECT_ROOT"];
  const projectRoot = rawProjectRoot?.trim() || undefined;
  return {
    ...(projectRoot ? { projectRoot } : {}),
    // Keep dataRoot undefined unless explicitly passed so library.server.ts
    // reads DATA_ROOT safely when available and tolerates dev worktree defaults.
    ...(opts?.dataRoot !== undefined ? { dataRoot: opts.dataRoot } : {}),
    ...(opts?.builtinsDir !== undefined ? { builtinsDir: opts.builtinsDir } : {}),
  };
}

function assertValidId(value: string | undefined, label: string): string {
  if (typeof value !== "string" || !FlowIdRegex.test(value)) {
    throw new InvalidFlowQueryError(`Invalid ${label}.`);
  }
  return value;
}

export function transferFlowProgress(intent: "project" | "import", project: string, run: string) {
  const projectId = assertValidId(project, "flow project id");
  const runId = assertValidId(run, "flow run id");
  const { projectRoot } = resolveLibraryOpts();
  if (!projectRoot) {
    throw new InvalidFlowUiActionError("Set FLOWS_PROJECT_ROOT to the project checkout.");
  }
  const target = { projectRoot, projectId, runId };
  return intent === "project" ? projectFlowProgress(target) : importFlowProgress(target);
}

/**
 * List available flows (project, library, builtin) and project drafts,
 * returning YAML content without exposing host filesystem paths.
 */
export function listFlowLaunchCatalog(opts?: FlowLaunchCatalogOptions): FlowLaunchCatalog {
  const libOpts = resolveLibraryOpts(opts);
  const listing = listAvailableFlows(libOpts);

  const flows: FlowLaunchCatalogEntry[] = [];
  const flowsByRef = new Map<string, FlowLaunchCatalogEntry>();

  for (const item of listing.flows) {
    const loaded = loadFlowDefinition(item.flowRef, libOpts);
    const entry: FlowLaunchCatalogEntry = {
      flowRef: loaded.flowRef,
      source: loaded.source,
      ...(loaded.flow.title ? { title: loaded.flow.title } : {}),
      hash: loaded.hash,
      yaml: loaded.yaml,
      stepCount: loaded.flow.steps.length,
      hasWorkspace: Boolean(loaded.flow.workspace),
    };
    flows.push(entry);
    flowsByRef.set(entry.flowRef, entry);
  }

  const drafts: FlowLaunchDraftEntry[] = [];
  if (libOpts.projectRoot) {
    for (const draft of listing.drafts) {
      const loadedDraft = loadFlowDraft({
        projectRoot: libOpts.projectRoot,
        draftName: draft.draftName,
      });
      const base = flowsByRef.get(loadedDraft.flow.flow);
      const diffFromTemplate = base
        ? computeUnifiedDiff(
            base.yaml,
            loadedDraft.yaml,
            `${base.source}/${base.flowRef}.yaml`,
            `drafts/${loadedDraft.draftName}.yaml`,
          )
        : undefined;
      drafts.push({
        draftName: loadedDraft.draftName,
        flowRef: loadedDraft.flow.flow,
        source: "draft",
        ...(loadedDraft.flow.title ? { title: loadedDraft.flow.title } : {}),
        hash: loadedDraft.hash,
        yaml: loadedDraft.yaml,
        stepCount: loadedDraft.flow.steps.length,
        ...(diffFromTemplate ? { diffFromTemplate } : {}),
      });
    }
  }

  return { flows, drafts };
}

/**
 * Validate and plan a new run (without approving it).
 * Optionally saves a validated draft when draftYaml is provided.
 */
export function planFlowFromUi(params: PlanFlowFromUiParams): PlanFlowFromUiResult {
  const projectId = assertValidId(params.projectId, "flow project id");
  const runId = assertValidId(params.runId, "flow run id");

  if (params.flowRef !== undefined) {
    assertValidId(params.flowRef, "flowRef");
  }
  if (params.draftName !== undefined) {
    assertValidId(params.draftName, "draftName");
  }
  if (params.baseTemplateRef !== undefined) {
    assertValidId(params.baseTemplateRef, "baseTemplateRef");
  }

  const libOpts = resolveLibraryOpts({
    projectRoot: params.projectRoot,
    dataRoot: params.dataRoot,
    builtinsDir: params.builtinsDir,
  });

  let flowYaml: string;
  let source: "project" | "library" | "builtin";
  let diffFromTemplate: string | undefined;
  let draftToSave: Parameters<typeof saveFlowDraft>[0] | undefined;

  if (params.draftYaml !== undefined && params.draftYaml.trim().length > 0) {
    const validation = validateFlowYaml(params.draftYaml);
    if (!validation.valid) {
      throw new FlowValidationError(
        params.draftName ?? params.flowRef ?? "draft",
        validation.errors,
      );
    }

    const resolvedDraftName = params.draftName ?? validation.flow.flow;
    if (libOpts.projectRoot) {
      draftToSave = {
        projectRoot: libOpts.projectRoot,
        draftName: resolvedDraftName,
        yaml: params.draftYaml,
        overwrite: params.draftName !== undefined,
      };
    }
    if (params.baseTemplateRef) {
      const base = loadFlowDefinition(params.baseTemplateRef, libOpts);
      diffFromTemplate = computeUnifiedDiff(
        base.yaml,
        params.draftYaml,
        `${base.source}/${base.flowRef}.yaml`,
        `drafts/${resolvedDraftName}.yaml`,
      );
    }

    flowYaml = params.draftYaml;
    source = "project";
  } else if (params.draftName) {
    if (!libOpts.projectRoot) {
      throw new FlowNotFoundError(params.draftName);
    }
    const draft = loadFlowDraft({
      projectRoot: libOpts.projectRoot,
      draftName: params.draftName,
    });
    flowYaml = draft.yaml;
    source = "project";
    if (params.baseTemplateRef) {
      const base = loadFlowDefinition(params.baseTemplateRef, libOpts);
      diffFromTemplate = computeUnifiedDiff(
        base.yaml,
        draft.yaml,
        `${base.source}/${base.flowRef}.yaml`,
        `drafts/${draft.draftName}.yaml`,
      );
    }
  } else if (params.flowRef) {
    const loaded = loadFlowDefinition(params.flowRef, libOpts);
    flowYaml = loaded.yaml;
    source = loaded.source;
  } else {
    throw new InvalidFlowUiActionError("Select a flow or provide draft YAML.");
  }

  let planned: ReturnType<typeof planRun>;
  try {
    planned = planRun({
      projectId,
      runId,
      flowYaml,
      source,
      dataRoot: params.dataRoot,
    });
  } catch (err) {
    if (err instanceof Error) {
      const code = (err as { code?: string }).code;
      if (
        code === "SQLITE_CONSTRAINT_PRIMARYKEY" ||
        code === "SQLITE_CONSTRAINT" ||
        err.message.includes("UNIQUE constraint failed: flow_runs.run_id")
      ) {
        throw new FlowDuplicateRunError(projectId, runId);
      }
    }
    throw err;
  }

  let warning: string | undefined;
  if (draftToSave) {
    try {
      saveFlowDraft(draftToSave);
    } catch {
      warning = "Run planned, but the draft could not be saved.";
    }
  }

  return {
    runId: planned.runId,
    flowRef: planned.flow.flow,
    flowHash: planned.flowHash,
    status: "planned",
    expectedDecisions: planned.expectedDecisions,
    source,
    ...(diffFromTemplate !== undefined ? { diffFromTemplate } : {}),
    ...(warning ? { warning } : {}),
  };
}

/**
 * Approve a planned run for its exact pinned flow hash.
 */
export function approveFlowFromUi(params: ApproveFlowFromUiParams): ApproveFlowFromUiResult {
  const projectId = assertValidId(params.projectId, "flow project id");
  const runId = assertValidId(params.runId, "flow run id");

  if (typeof params.flowHash !== "string" || params.flowHash.trim().length === 0) {
    throw new InvalidFlowUiActionError("flowHash is required to approve a flow run.");
  }

  const actorId = params.actorId ?? "operator-1";
  assertValidId(actorId, "actorId");

  const runs = listFlowRuns(projectId, { dataRoot: params.dataRoot });
  if (!runs.some((r) => r.runId === runId)) {
    throw new FlowRunNotFoundError(projectId, runId);
  }

  try {
    const approved = approveRun({
      projectId,
      runId,
      flowHash: params.flowHash,
      actorId,
      dataRoot: params.dataRoot,
    });
    return {
      runId: approved.runId,
      flowHash: approved.flowHash,
      actorId: approved.actorId,
      status: "approved",
    };
  } catch (err) {
    if (err instanceof Error && /Flow run .* not found/i.test(err.message)) {
      throw new FlowRunNotFoundError(projectId, runId);
    }
    throw err;
  }
}

export function saveFlowPreanswerFromUi(params: {
  projectId: string;
  runId: string;
  flowHash: string;
  stepId: string;
  choiceKey: string;
  dataRoot?: string;
}) {
  const projectId = assertValidId(params.projectId, "flow project id");
  const runId = assertValidId(params.runId, "flow run id");
  const stepId = assertValidId(params.stepId, "stepId");
  const choiceKey = assertValidId(params.choiceKey, "choiceKey");
  if (!FlowSha256Regex.test(params.flowHash)) {
    throw new InvalidFlowUiActionError("A valid pinned flow hash is required.");
  }
  if (!listFlowRuns(projectId, { dataRoot: params.dataRoot }).some((run) => run.runId === runId)) {
    throw new FlowRunNotFoundError(projectId, runId);
  }

  const lock = acquireOwnerLock(projectId, params.dataRoot);
  try {
    const store = openFlowsStore(projectId, { dataRoot: params.dataRoot, ownerLock: lock });
    try {
      const { seq } = store.recordPreanswer({
        runId, flowHash: params.flowHash, stepId, choiceKey, actorId: "operator-1",
      });
      return { runId, stepId, choiceKey, seq };
    } finally {
      store.close();
    }
  } finally {
    lock.release();
  }
}


// ---------------------------------------------------------------------------
// Slice 6 standing approval (G3, G4, G6, G7, G10, G11)
// ---------------------------------------------------------------------------

/** Output kinds a v1 grant may finish at: a local branch commit ready for review (G4). */
const GRANT_OUTPUT_KINDS: Record<(typeof FLOW_GRANT_OUTCOMES)[number], ReadonlyArray<string | undefined>> = {
  local_commit_ready_for_review: [undefined, "branch_ready"],
};

export interface EligibleGrantDefinition {
  flowRef: string;
  source: "project" | "library" | "builtin";
  hash: string;
  yaml: string;
  flow: FlowDefinition;
}

/**
 * Resolve provenance on the server from the eligible catalogue (G11): the catalogue's current
 * definition for flowRef must exist, hash to `expectedHash`, declare no dynamic children, and
 * finish at an in-scope output. Ledger provenance (`run_planned.source`) is never consulted, and
 * drafts and inline editor YAML are not catalogue entries.
 */
export function resolveEligibleGrantDefinition(
  flowRef: string,
  expectedHash: string,
  opts?: FlowLaunchCatalogOptions,
): EligibleGrantDefinition {
  assertValidId(flowRef, "flowRef");
  const libOpts = resolveLibraryOpts(opts);
  let loaded: ReturnType<typeof loadFlowDefinition>;
  try {
    loaded = loadFlowDefinition(flowRef, libOpts);
  } catch (err) {
    if (err instanceof FlowNotFoundError || err instanceof FlowValidationError) {
      throw new FlowGrantIneligibleError("not_in_catalogue");
    }
    throw err;
  }
  // The run records `flow.flow` as its reference (the store requires it), so a grant start and its
  // Resume retry can re-resolve the same file only when the catalogue name equals the flow name.
  if (loaded.flow.flow !== flowRef) throw new FlowGrantIneligibleError("not_in_catalogue");
  if (loaded.hash !== expectedHash) throw new FlowGrantIneligibleError("changed_hash");
  if (loaded.flow.steps.some((step) => step.type === "flow")) throw new FlowGrantIneligibleError("dynamic_children");
  if (!GRANT_OUTPUT_KINDS.local_commit_ready_for_review.includes(loaded.flow.output?.kind)) {
    throw new FlowGrantIneligibleError("out_of_scope_output");
  }
  return { flowRef: loaded.flowRef, source: loaded.source, hash: loaded.hash, yaml: loaded.yaml, flow: loaded.flow };
}

export interface CreateFlowGrantParams {
  projectId: string;
  flowRef: string;
  flowHash: string;
  allowedOutcomes: string[];
  budget: { tokens: number; steps: number };
  expiresAt?: string;
}

/** The exact fields a grant-creation confirmation is bound to. */
export function grantCreateFields(params: CreateFlowGrantParams): Record<string, unknown> {
  return {
    projectId: params.projectId,
    flowRef: params.flowRef,
    flowHash: params.flowHash,
    allowedOutcomes: [...params.allowedOutcomes].sort(),
    budget: { tokens: params.budget.tokens, steps: params.budget.steps },
    expiresAt: params.expiresAt ?? null,
  };
}

export function createFlowGrantFromUi(
  params: CreateFlowGrantParams & FlowLaunchCatalogOptions & { operator: VerifiedOperator | unknown; now?: Date },
): FlowGrantRow {
  const projectId = assertValidId(params.projectId, "flow project id");
  assertValidId(params.flowRef, "flowRef");
  if (!FlowSha256Regex.test(params.flowHash)) throw new InvalidFlowUiActionError("A valid flow hash is required.");
  if (params.expiresAt !== undefined && !FlowIsoTimestampRegex.test(params.expiresAt)) {
    throw new InvalidFlowUiActionError("Grant expiry must be a strict ISO timestamp.");
  }
  const operator = consumeVerifiedOperator(params.operator, "grant_create", grantCreateFields(params));
  const eligible = resolveEligibleGrantDefinition(params.flowRef, params.flowHash, params);
  const grants = openFlowsGrantStore(projectId, { dataRoot: params.dataRoot });
  try {
    return grants.createGrant({
      flowHash: eligible.hash,
      allowedOutcomes: params.allowedOutcomes,
      budget: params.budget,
      ...(params.expiresAt !== undefined ? { expiresAt: params.expiresAt } : {}),
      createdBy: operator.operatorId,
      ...(params.now ? { now: params.now } : {}),
    });
  } finally {
    grants.close();
  }
}

export function revokeFlowGrantFromUi(params: {
  projectId: string;
  grantId: string;
  operator: VerifiedOperator | unknown;
  dataRoot?: string;
}): FlowGrantRow {
  const projectId = assertValidId(params.projectId, "flow project id");
  if (!FlowGrantIdRegex.test(params.grantId)) throw new InvalidFlowUiActionError("Invalid grant id.");
  consumeVerifiedOperator(params.operator, "grant_revoke", { projectId, grantId: params.grantId });
  const grants = openFlowsGrantStore(projectId, { dataRoot: params.dataRoot });
  try {
    return grants.revokeGrant(params.grantId);
  } finally {
    grants.close();
  }
}

/** Flows inbox target from the environment (G9): INBOX_ROOT, FLOWS_INBOX_AGENT and MC_USER. */
export function resolveFlowsInboxTarget(env: NodeJS.ProcessEnv = process.env): InboxBridgeTarget | undefined {
  const inboxRoot = env["INBOX_ROOT"]?.trim();
  if (!inboxRoot) return undefined;
  const agentName = env["FLOWS_INBOX_AGENT"]?.trim() || "flows";
  // The same participant the Deck thread view reads and answers as, so the card lands in its file.
  const participantName = mcUser(env);
  return { inboxRoot, agentName, participantName };
}

function readGrantBinding(projectId: string, runId: string, dataRoot?: string) {
  let store: ReturnType<typeof openFlowsStore> | undefined;
  try {
    store = openFlowsStore(projectId, { dataRoot, readonly: true });
  } catch {
    return null;
  }
  try {
    return store.getGrantRun(runId);
  } finally {
    store.close();
  }
}

/** True when the run's ledger records a standing approval (works for imported history too). */
export function isGrantBackedRun(projectId: string, runId: string, dataRoot?: string): boolean {
  assertValidId(projectId, "flow project id");
  assertValidId(runId, "flow run id");
  if (!listFlowRuns(projectId, { dataRoot }).some((r) => r.runId === runId)) return false;
  const loaded = loadRunState(projectId, runId, { dataRoot });
  return loaded.events.some((ev) => ev.type === "flow_approved" && isStandingApproval(ev.data));
}

export interface StartFlowUnderGrantParams extends FlowLaunchCatalogOptions {
  projectId: string;
  runId: string;
  grantId: string;
  flowRef: string;
  operator: VerifiedOperator | unknown;
  inbox?: InboxBridgeTarget;
  stepTimeoutMs?: number;
  workspaceRepoRoot?: string;
  worktreeRoot?: string;
  /** Server-side callers only (fixtures): extra runner options such as adapters or a clock. */
  runOptions?: Omit<RunFlowOptions, "dataRoot" | "inbox">;
}

export type StartFlowUnderGrantResult = RunFlowResult & { created: boolean; grantId: string } |
  { runId: string; grantId: string; created: false; inProgress: true };

/**
 * Local start-under-grant action (G6, G7). The stable project and run ID is the delivery key: an
 * identical retry returns the same run (and resumes it, recovering pending notice delivery); a
 * conflicting reuse is refused. Eligibility is re-resolved from the catalogue every time (G11).
 */
export async function startFlowUnderGrantFromUi(params: StartFlowUnderGrantParams): Promise<StartFlowUnderGrantResult> {
  const projectId = assertValidId(params.projectId, "flow project id");
  const runId = assertValidId(params.runId, "flow run id");
  const flowRef = assertValidId(params.flowRef, "flowRef");
  if (!FlowGrantIdRegex.test(params.grantId)) throw new InvalidFlowUiActionError("Invalid grant id.");
  const grantId = params.grantId;
  consumeVerifiedOperator(params.operator, "start_under_grant", { projectId, runId, grantId, flowRef });
  const inbox = params.inbox ?? resolveFlowsInboxTarget();
  if (!inbox) throw new InvalidFlowUiActionError("A run under standing approval needs the flows inbox (set INBOX_ROOT).");

  const grantStore = openFlowsGrantStore(projectId, { dataRoot: params.dataRoot });
  let grant: FlowGrantRow | null;
  try {
    grant = grantStore.getGrant(grantId);
  } finally {
    grantStore.close();
  }
  if (!grant) throw new FlowGrantRefusedError("unknown_grant");
  const eligible = resolveEligibleGrantDefinition(flowRef, grant.flowHash, params);

  let created = false;
  const existing = readGrantBinding(projectId, runId, params.dataRoot);
  if (existing) {
    if (existing.grantId !== grantId || existing.flowHash !== eligible.hash) {
      throw new FlowGrantConflictError(runId, `Run '${runId}' is already bound to a different grant or pin`);
    }
  } else {
    const lock = acquireOwnerLock(projectId, params.dataRoot);
    try {
      const store = openFlowsStore(projectId, { dataRoot: params.dataRoot, ownerLock: lock });
      try {
        store.assertExecutableRun(runId);
        created = store.admitGrantRun({
          runId,
          grantId,
          flowRef: eligible.flow.flow,
          flowHash: eligible.hash,
          flowYamlBytes: eligible.yaml,
          source: eligible.source,
          expectedDecisions: collectPlanningDecisions(eligible.flow).map((d) => d.stepId),
          ...(params.runOptions?.now ? { at: params.runOptions.now().toISOString() } : {}),
        }).created;
      } finally {
        store.close();
      }
    } finally {
      lock.release();
    }
  }

  try {
    const result = await runFlow(projectId, runId, {
      ...(params.runOptions ?? {}),
      ...(params.dataRoot !== undefined ? { dataRoot: params.dataRoot } : {}),
      ...(params.stepTimeoutMs !== undefined ? { stepTimeoutMs: params.stepTimeoutMs } : {}),
      ...(params.workspaceRepoRoot ? { workspaceRepoRoot: params.workspaceRepoRoot } : {}),
      ...(params.worktreeRoot ? { worktreeRoot: params.worktreeRoot } : {}),
      inbox,
    });
    return { ...result, created, grantId };
  } catch (err) {
    // An identical retry racing the live runner returns the same run rather than an error.
    if (!created && err instanceof RunnerLockBusyError) return { runId, grantId, created: false, inProgress: true };
    throw err;
  }
}

/**
 * Start or resume an approved run. Rejects unapproved ("planned") runs with FlowNotApprovedError.
 */
export async function startFlowFromUi(params: StartFlowFromUiParams): Promise<RunFlowResult> {
  const projectId = assertValidId(params.projectId, "flow project id");
  const runId = assertValidId(params.runId, "flow run id");

  const runs = listFlowRuns(projectId, { dataRoot: params.dataRoot });
  if (!runs.some((r) => r.runId === runId)) {
    throw new FlowRunNotFoundError(projectId, runId);
  }

  const loaded = loadRunState(projectId, runId, { dataRoot: params.dataRoot });
  const isApproved = loaded.events.some(
    (ev) => ev.type === "flow_approved" && ev.data.flowHash === loaded.run.flow_hash,
  );
  if (loaded.state.status === "planned" || !isApproved) {
    throw new FlowNotApprovedError(runId, loaded.run.flow_hash);
  }
  // Slice 6 G3 and G10: plain Start never runs a grant-backed run; that needs a verified operator.
  if (loaded.events.some((ev) => ev.type === "flow_approved" && isStandingApproval(ev.data))) {
    throw new FlowGrantRunRequiresVerifiedStartError(runId);
  }

  return await runFlow(projectId, runId, {
    ...(params.dataRoot !== undefined ? { dataRoot: params.dataRoot } : {}),
    ...(params.stepTimeoutMs !== undefined ? { stepTimeoutMs: params.stepTimeoutMs } : {}),
    ...(params.workspaceRepoRoot ? { workspaceRepoRoot: params.workspaceRepoRoot } : {}),
    ...(params.worktreeRoot ? { worktreeRoot: params.worktreeRoot } : {}),
  });
}

export async function decideFlowFromUi(
  params: StartFlowFromUiParams & {
    handoffId: string;
    choiceKey: string;
    /** Slice 6 G3, G5 and G11: required to answer a gate on a grant-backed run. */
    operator?: VerifiedOperator | unknown;
    inbox?: InboxBridgeTarget;
    /**
     * The inbox card the answer was given on (an inbox Answer), which may sit in any thread.
     * Without it the gate's card in the flows inbox target is marked (an answer from the stream).
     */
    answeredCard?: { repo: InboxRepository; agentName: string; participantName: string; decisionId: string };
    runOptions?: Omit<RunFlowOptions, "dataRoot" | "inbox">;
  },
): Promise<RunFlowResult> {
  const projectId = assertValidId(params.projectId, "flow project id");
  const runId = assertValidId(params.runId, "flow run id");
  const handoffId = assertValidId(params.handoffId, "handoffId");
  const choiceKey = assertValidId(params.choiceKey, "choiceKey");
  if (!listFlowRuns(projectId, { dataRoot: params.dataRoot }).some((r) => r.runId === runId)) {
    throw new FlowRunNotFoundError(projectId, runId);
  }

  // Slice 6: an answer to a grant-run gate needs a verified operator, whose server-owned identity
  // is stamped; the decide path's default `operator-1` stamp proves no person.
  // submitHandoffReturn consumes the operator for the exact gate answer and stamps its identity.
  const grantRun = isGrantBackedRun(projectId, runId, params.dataRoot);
  const result = submitHandoffReturn({
    projectId, runId, handoffId, choiceKey, dataRoot: params.dataRoot,
    actor: "human", actorId: "operator-1",
    ...(grantRun ? { operator: params.operator } : {}),
  });
  if (!result.accepted && !result.activeHandoffExpired) {
    throw new FlowDecisionConflictError();
  }
  if (grantRun) {
    const inbox = params.inbox ?? resolveFlowsInboxTarget();
    if (!inbox) throw new InvalidFlowUiActionError("A run under standing approval needs the flows inbox (set INBOX_ROOT).");
    // An accepted answer settles the gate's inbox card once, so it does not stay open in the inbox
    // after the stream (or the inbox itself) answered it. Never on a refusal. A failed card write
    // does not hold back the run; it is reported after the run step returns.
    let cardError: unknown;
    if (result.accepted) {
      try {
        const card = params.answeredCard;
        const cardTarget: InboxBridgeTarget = card
          ? { inboxRoot: inbox.inboxRoot, agentName: card.agentName, participantName: card.participantName, repo: card.repo }
          : inbox;
        await markDecisionCardAnswered(cardTarget, handoffId, choiceKey, card?.decisionId);
      } catch (err) {
        cardError = err;
      }
    }
    const resumed = await runFlow(projectId, runId, {
      ...(params.runOptions ?? {}),
      ...(params.dataRoot !== undefined ? { dataRoot: params.dataRoot } : {}),
      ...(params.stepTimeoutMs !== undefined ? { stepTimeoutMs: params.stepTimeoutMs } : {}),
      ...(params.workspaceRepoRoot ? { workspaceRepoRoot: params.workspaceRepoRoot } : {}),
      ...(params.worktreeRoot ? { worktreeRoot: params.worktreeRoot } : {}),
      inbox,
    });
    if (cardError !== undefined) throw cardError;
    return resumed;
  }
  return startFlowFromUi(params);
}

/** The metadata of a grant-run gate card, or null when the card is not one. */
export async function readGrantGateCardMeta(
  repo: InboxRepository,
  agentName: string,
  participantName: string,
  decisionId: string,
): Promise<Record<string, unknown> | null> {
  const blocks = await repo.readBlocks(agentName, participantName);
  const block = [...blocks].reverse().find((b) => b.card?.decisionId === decisionId);
  if (!block) return null;
  try {
    const parsed: unknown = YAML.parse(block.rawMeta ?? "");
    const meta = parsed !== null && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
    return meta["flow-grant"] === true ? meta : null;
  } catch {
    return null;
  }
}

/**
 * Slice 6 G11 (R1-2): an inbox Answer on a grant-run gate card. The card is only a route: its
 * project, run, handoff and head are checked against the ledger, the caller must be a verified
 * operator (G3), and the answer is settled through the verified decide path. The card is marked
 * answered only after that settlement is durable, so a refused or failed answer leaves it open.
 * Returns null when the card is not a grant gate card (the ordinary file answer applies).
 */
export async function answerGrantGateCardFromInbox(params: {
  request: Request;
  context: AppLoadContext | undefined;
  repo: InboxRepository;
  agentName: string;
  participantName: string;
  decisionId: string;
  choiceKey: string;
  dataRoot?: string;
  inbox?: InboxBridgeTarget;
  runOptions?: Omit<RunFlowOptions, "dataRoot" | "inbox">;
}): Promise<null | { settled: true; projectId: string; runId: string }> {
  const meta = await readGrantGateCardMeta(params.repo, params.agentName, params.participantName, params.decisionId);
  if (!meta) return null;

  const projectId = assertValidId(String(meta["flow-project-id"] ?? ""), "flow project id");
  const runId = assertValidId(String(meta["flow-run-id"] ?? ""), "flow run id");
  const handoffId = assertValidId(String(meta["flow-handoff-id"] ?? params.decisionId), "handoffId");
  const choiceKey = assertValidId(params.choiceKey, "choiceKey");
  const headSeq = Number(meta["flow-head-seq"]);
  const headHash = String(meta["flow-head-hash"] ?? "");
  if (!isGrantBackedRun(projectId, runId, params.dataRoot)) throw new FlowDecisionConflictError();

  // Head binding: the card must name the live ledger position it was emitted at, and the gate
  // it names must still be the open one offering this choice.
  const store = openFlowsStore(projectId, { dataRoot: params.dataRoot, readonly: true });
  let headMatches = false;
  try {
    headMatches = Number.isInteger(headSeq) && store.getEvents(runId).some((row) => row.seq === headSeq && row.hash === headHash);
  } finally {
    store.close();
  }
  const active = loadRunState(projectId, runId, { dataRoot: params.dataRoot }).state.activeHandoff;
  if (!headMatches || active?.handoffId !== handoffId || !active.optionKeys.includes(choiceKey)) {
    throw new FlowDecisionConflictError();
  }

  const operator = verifyOperatorRequest({
    request: params.request,
    context: params.context,
    operation: "grant_gate_answer",
    fields: { projectId, runId, handoffId, choiceKey },
  });
  await decideFlowFromUi({
    projectId, runId, handoffId, choiceKey, operator,
    // Settle the card in the thread it was answered in; the run's notices keep the flows target.
    answeredCard: { repo: params.repo, agentName: params.agentName, participantName: params.participantName,
      decisionId: params.decisionId },
    ...(params.dataRoot !== undefined ? { dataRoot: params.dataRoot } : {}),
    ...(params.inbox ? { inbox: params.inbox } : {}),
    ...(params.runOptions ? { runOptions: params.runOptions } : {}),
  });
  // R2-3: decide also resumes the run when the choice was not accepted (an expired gate), so its
  // expiry handling is recorded; only an answer that actually settled this gate clears the card.
  const settledAnswer = loadRunState(projectId, runId, { dataRoot: params.dataRoot }).events.some((e) =>
    e.type === "handoff_returned" && e.data.handoffId === handoffId
    && e.data.resolution === "answered" && e.data.choiceKey === choiceKey);
  // The accepted decide above already marked the gate's card answered.
  if (!settledAnswer) throw new FlowDecisionConflictError();
  return { settled: true, projectId, runId };
}
