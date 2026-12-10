/**
 * api.flows.tsx - JSON & write-action seam for Deck Flows.
 *
 * GET /api/flows                  -> { ok: true, projects }
 * GET /api/flows?view=library     -> { ok: true, catalog }
 * GET /api/flows?project=P        -> { ok: true, project: P, runs }
 * GET /api/flows?project=P&run=R  -> { ok: true, stream } or 404
 * POST /api/flows                 -> same-origin guarded plan, approve, preanswer, start, decide, project or import
 * POST grant-create, grant-revoke, start-under-grant (slice 6) -> verified operator only (see
 *   operator-identity.server.ts); a decide on a grant-backed run needs one too
 * Non-GET/HEAD in loader or non-POST in action -> 405 Allow: GET, POST
 *
 * SEAM RULE: no fs imports, no env-root literals in the route.
 * ASCII only - no em-dashes.
 */

import type { Route } from "./+types/api.flows";
import { FlowNotFoundError, FlowValidationError } from "~/lib/flows/library.server";
import {
  FlowPinMismatchError,
  PathConfinementError,
  SymlinkNotAllowedError,
} from "~/lib/flows/load-run.server";
import { RunnerLockBusyError } from "~/lib/flows/owner.server";
import {
  FlowIntegrityError,
  FlowRunNotFoundError,
  InvalidFlowQueryError,
  listFlowProjects,
  listFlowRuns,
  readFlowCardStream,
} from "~/lib/flows/reader.server";
import {
  OperatorVerificationError,
  verifyOperatorRequest,
  type FlowOperatorOperation,
} from "~/lib/flows/operator-identity.server";
import {
  ArtifactVerificationError,
  FlowGrantConflictError,
  FlowGrantRefusedError,
  FlowProjectionError,
  HashChainCorruptionError,
  IllegalFlowTransitionError,
  ImportedFlowReadOnlyError,
  StorePragmaError,
} from "~/lib/flows/store.server";
import {
  approveFlowFromUi,
  createFlowGrantFromUi,
  decideFlowFromUi,
  FlowDecisionConflictError,
  FlowDuplicateRunError,
  FlowGrantIneligibleError,
  FlowGrantRunRequiresVerifiedStartError,
  FlowNotApprovedError,
  grantCreateFields,
  InvalidFlowUiActionError,
  isGrantBackedRun,
  listFlowLaunchCatalog,
  planFlowFromUi,
  revokeFlowGrantFromUi,
  saveFlowPreanswerFromUi,
  startFlowFromUi,
  startFlowUnderGrantFromUi,
  transferFlowProgress,
} from "~/lib/flows/ui-actions.server";
import { requireSameOriginWrite } from "~/lib/request-origin.server";

function json(
  body: unknown,
  status = 200,
  extraHeaders?: Record<string, string>,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "private, no-store",
      ...extraHeaders,
    },
  });
}

function methodNotAllowed(): Response {
  return json(
    { ok: false, error: "Method not allowed." },
    405,
    { Allow: "GET, POST" },
  );
}

function mapErrorResponse(err: unknown, fallbackMessage: string): Response {
  if (err instanceof OperatorVerificationError) {
    return json(
      {
        ok: false,
        error: err.message,
        operatorRefusal: err.reason,
        ...(err.challengeId ? { confirmationRequired: true, challengeId: err.challengeId } : {}),
      },
      403,
    );
  }
  if (err instanceof FlowGrantRefusedError || err instanceof FlowGrantIneligibleError) {
    return json({ ok: false, error: err.message, reason: err.reason }, 409);
  }
  if (err instanceof FlowGrantConflictError) {
    return json({ ok: false, error: "The run ID is already bound to a different grant or run." }, 409);
  }
  if (err instanceof FlowGrantRunRequiresVerifiedStartError) {
    return json({ ok: false, error: "This run is under standing approval; resume it with start-under-grant." }, 409);
  }
  if (err instanceof FlowProjectionError) {
    return json({ ok: false, error: err.message, rejectedLines: err.rejectedLines }, 422);
  }
  if (err instanceof ImportedFlowReadOnlyError) {
    return json({ ok: false, error: err.message }, 409);
  }
  if (err instanceof InvalidFlowQueryError) {
    return json({ ok: false, error: "Invalid flow project or run id." }, 400);
  }
  if (err instanceof InvalidFlowUiActionError) {
    return json({ ok: false, error: err.message }, 400);
  }
  if (err instanceof FlowValidationError) {
    return json(
      {
        ok: false,
        error: "Flow YAML validation failed.",
        details: err.errors.map((e) => ({
          path: e.path,
          code: e.code,
          message: e.message,
        })),
      },
      400,
    );
  }
  if (err instanceof FlowNotApprovedError) {
    return json(
      { ok: false, error: "Flow run must be approved before starting." },
      409,
    );
  }
  if (err instanceof FlowDuplicateRunError) {
    return json({ ok: false, error: "Flow run already exists." }, 409);
  }
  if (err instanceof FlowDecisionConflictError) {
    return json({ ok: false, error: "The decision is no longer open or the choice is invalid." }, 409);
  }
  if (err instanceof RunnerLockBusyError) {
    return json(
      { ok: false, error: "Project flow execution is currently locked by another runner." },
      409,
    );
  }
  if (err instanceof IllegalFlowTransitionError) {
    let error = "Flow transition conflict.";
    if (err.message.includes("already approved")) {
      error = "Flow run is already approved.";
    } else if (err.message.includes("does not match pinned flow_hash")) {
      error = "Flow hash does not match the planned run.";
    } else if (err.message.includes("must be in 'planned' status")) {
      error = "Flow run is not in planned status.";
    }
    return json({ ok: false, error }, 409);
  }
  if (err instanceof FlowRunNotFoundError) {
    return json({ ok: false, error: "Flow run not found." }, 404);
  }
  if (err instanceof FlowNotFoundError) {
    return json({ ok: false, error: "Flow definition not found." }, 404);
  }
  if (
    err instanceof FlowIntegrityError ||
    err instanceof HashChainCorruptionError ||
    err instanceof FlowPinMismatchError ||
    err instanceof StorePragmaError ||
    err instanceof SymlinkNotAllowedError ||
    err instanceof PathConfinementError ||
    err instanceof ArtifactVerificationError
  ) {
    return json(
      { ok: false, error: "Flow ledger failed integrity verification." },
      422,
    );
  }
  return json({ ok: false, error: fallbackMessage }, 500);
}

function optionalString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function optionalRawString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  return value.trim().length > 0 ? value : undefined;
}

function optionalCount(value: unknown): number | undefined {
  if (typeof value === "number") return value;
  if (typeof value === "string" && /^\d{1,12}$/.test(value.trim())) return Number(value.trim());
  return undefined;
}

function optionalList(value: unknown): string[] | undefined {
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === "string");
  const raw = optionalString(value);
  return raw ? raw.split(",").map((v) => v.trim()).filter(Boolean) : undefined;
}

function readConfirmation(body: Record<string, unknown>): { challengeId: string; code: string } | undefined {
  const challengeId = optionalString(body["challengeId"]);
  const code = optionalString(body["confirmationCode"]);
  return challengeId && code ? { challengeId, code } : undefined;
}

async function readActionBody(request: Request): Promise<Record<string, unknown> | null> {
  const contentType = request.headers.get("content-type")?.toLowerCase() ?? "";
  if (contentType.includes("application/json")) {
    const parsed = await request.json().catch(() => null);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    return parsed as Record<string, unknown>;
  }
  if (
    contentType.includes("multipart/form-data") ||
    contentType.includes("application/x-www-form-urlencoded")
  ) {
    const form = await request.formData().catch(() => null);
    if (!form) return null;
    const out: Record<string, unknown> = {};
    for (const [k, v] of form.entries()) {
      if (typeof v === "string") {
        out[k] = v;
      }
    }
    return out;
  }

  const rawText = await request.text().catch(() => "");
  if (!rawText.trim()) return {};
  try {
    const parsed = JSON.parse(rawText);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    const params = new URLSearchParams(rawText);
    const out: Record<string, unknown> = {};
    for (const [k, v] of params.entries()) {
      out[k] = v;
    }
    return Object.keys(out).length > 0 ? out : null;
  }
}

export async function loader({ request }: Route.LoaderArgs) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return methodNotAllowed();
  }

  const url = new URL(request.url);
  const view = url.searchParams.get("view");
  const project = url.searchParams.get("project");
  const run = url.searchParams.get("run");

  try {
    if (view !== null) {
      if (view !== "library") {
        return json({ ok: false, error: "Invalid flow view parameter." }, 400);
      }
      const catalog = listFlowLaunchCatalog();
      return json({ ok: true, catalog });
    }

    if (project === null && run === null) {
      const projects = listFlowProjects();
      return json({ ok: true, projects });
    }

    if (project === null) {
      return json({ ok: false, error: "Invalid flow project or run id." }, 400);
    }

    if (run === null) {
      const runs = listFlowRuns(project);
      return json({ ok: true, project, runs });
    }

    const stream = readFlowCardStream(project, run);
    if (!stream) {
      return json({ ok: false, error: "Flow run not found." }, 404);
    }
    return json({ ok: true, stream });
  } catch (err) {
    return mapErrorResponse(err, "Could not read flow stream.");
  }
}

export async function action({ request, context }: Route.ActionArgs) {
  if (request.method !== "POST") {
    return methodNotAllowed();
  }

  requireSameOriginWrite(request, context);

  const body = await readActionBody(request);
  if (!body) {
    return json({ ok: false, error: "Invalid flow action payload." }, 400);
  }

  const intent = optionalString(body["intent"]);
  if (intent !== "plan" && intent !== "approve" && intent !== "preanswer" && intent !== "start" && intent !== "decide" &&
      intent !== "project" && intent !== "import" && intent !== "grant-create" && intent !== "grant-revoke" &&
      intent !== "start-under-grant") {
    return json(
      { ok: false, error: "Unsupported flow action intent." },
      400,
    );
  }

  const projectId = optionalString(body["projectId"]);
  // Slice 6 G3: the identity is minted from the request by the server; body actorId is ignored.
  const verify = (operation: FlowOperatorOperation, fields: Record<string, unknown>) =>
    verifyOperatorRequest({ request, context, operation, fields, confirmation: readConfirmation(body) });

  if (intent === "grant-create" || intent === "grant-revoke") {
    if (!projectId) return json({ ok: false, error: "projectId is required." }, 400);
    try {
      if (intent === "grant-revoke") {
        const grantId = optionalString(body["grantId"]) ?? "";
        const operator = verify("grant_revoke", { projectId, grantId });
        return json({ ok: true, grant: revokeFlowGrantFromUi({ projectId, grantId, operator }) });
      }
      const flowRef = optionalString(body["flowRef"]);
      const flowHash = optionalString(body["flowHash"]);
      const tokens = optionalCount(body["budgetTokens"]);
      const steps = optionalCount(body["budgetSteps"]);
      const allowedOutcomes = optionalList(body["allowedOutcomes"]) ?? ["local_commit_ready_for_review"];
      const expiresAt = optionalString(body["expiresAt"]);
      if (!flowRef || !flowHash || tokens === undefined || steps === undefined) {
        return json({ ok: false, error: "flowRef, flowHash, budgetTokens and budgetSteps are required." }, 400);
      }
      const params = {
        projectId, flowRef, flowHash, allowedOutcomes, budget: { tokens, steps },
        ...(expiresAt ? { expiresAt } : {}),
      };
      const operator = verify("grant_create", grantCreateFields(params));
      return json({ ok: true, grant: createFlowGrantFromUi({ ...params, operator }) });
    } catch (err) {
      return mapErrorResponse(err, "Could not process grant action.");
    }
  }

  const runId = optionalString(body["runId"]);
  if (!projectId || !runId) {
    return json({ ok: false, error: "projectId and runId are required." }, 400);
  }

  try {
    if (intent === "project" || intent === "import") {
      return json({ ok: true, ...transferFlowProgress(intent, projectId, runId) });
    }
    if (intent === "plan") {
      const result = planFlowFromUi({
        projectId,
        runId,
        flowRef: optionalString(body["flowRef"]),
        draftYaml: optionalRawString(body["draftYaml"]),
        draftName: optionalString(body["draftName"]),
        baseTemplateRef: optionalString(body["baseTemplateRef"]),
      });
      return json({ ok: true, ...result });
    }

    if (intent === "approve") {
      const flowHash = optionalString(body["flowHash"]) ?? "";
      const actorId = optionalString(body["actorId"]);
      const result = approveFlowFromUi({
        projectId,
        runId,
        flowHash,
        ...(actorId ? { actorId } : {}),
      });
      return json({ ok: true, ...result });
    }

    if (intent === "start-under-grant") {
      const grantId = optionalString(body["grantId"]);
      const flowRef = optionalString(body["flowRef"]);
      if (!grantId || !flowRef) {
        return json({ ok: false, error: "grantId and flowRef are required." }, 400);
      }
      const operator = verify("start_under_grant", { projectId, runId, grantId, flowRef });
      const result = await startFlowUnderGrantFromUi({ projectId, runId, grantId, flowRef, operator });
      return json({ ok: true, ...result });
    }

    if (intent === "decide") {
      const handoffId = optionalString(body["handoffId"]);
      const choiceKey = optionalString(body["choiceKey"]);
      if (!handoffId || !choiceKey) {
        return json({ ok: false, error: "handoffId and choiceKey are required." }, 400);
      }
      // Slice 6 G5 and G11: an answer to a grant-run gate needs a verified operator.
      const operator = isGrantBackedRun(projectId, runId)
        ? verify("grant_gate_answer", { projectId, runId, handoffId, choiceKey })
        : undefined;
      const result = await decideFlowFromUi({ projectId, runId, handoffId, choiceKey, ...(operator ? { operator } : {}) });
      return json({ ok: true, ...result, stream: readFlowCardStream(projectId, runId) });
    }

    if (intent === "preanswer") {
      const flowHash = optionalString(body["flowHash"]);
      const stepId = optionalString(body["stepId"]);
      const choiceKey = optionalString(body["choiceKey"]);
      if (!flowHash || !stepId || !choiceKey) {
        return json({ ok: false, error: "flowHash, stepId and choiceKey are required." }, 400);
      }
      const result = saveFlowPreanswerFromUi({ projectId, runId, flowHash, stepId, choiceKey });
      return json({ ok: true, ...result });
    }

    const result = await startFlowFromUi({ projectId, runId });
    return json({ ok: true, ...result });
  } catch (err) {
    return mapErrorResponse(err, "Could not process flow action.");
  }
}
