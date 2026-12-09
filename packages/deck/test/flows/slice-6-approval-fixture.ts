/**
 * Shared fixture for the slice 6 standing-approval proofs: temporary data, catalogue and inbox
 * roots, a fake out-of-band verifier, a fake runtime probe and synthetic flow definitions.
 * No live agents, providers or external writes.
 */
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { importFlowProgress } from "../../app/lib/flows/importer.server.js";
import { projectFlowProgress } from "../../app/lib/flows/projection.server.js";
import type { InboxBridgeTarget } from "../../app/lib/flows/inbox-bridge.server.js";
import {
  configureOperatorIdentity,
  OperatorVerificationError,
  resetOperatorIdentity,
  verifyOperatorRequest,
  type FlowOperatorOperation,
  type OperatorVerifier,
  type RuntimeCallerVerdict,
  type VerifiedOperator,
} from "../../app/lib/flows/operator-identity.server.js";
import type { FlowStepAdapter, FlowStepAdapterContext } from "../../app/lib/flows/adapter.server.js";
import { createFlowGrantFromUi, grantCreateFields, startFlowUnderGrantFromUi } from "../../app/lib/flows/ui-actions.server.js";
import type { FlowGrantRow } from "../../app/lib/flows/store.server.js";
import { __resetInboxCaches, FileInboxRepository } from "../../app/lib/inbox.server.js";

export const DEFAULT_PROJECT = "grant-project";
export const HOST = "localhost:5174";
export const OPERATOR_ID = "verified-op";

export class FakeVerifier implements OperatorVerifier {
  readonly id = "fake";
  readonly issued = new Map<string, { operation: FlowOperatorOperation; digest: string; code: string }>();
  #n = 0;
  issue({ operation, digest }: { operation: FlowOperatorOperation; digest: string }) {
    this.#n += 1;
    const challengeId = `chl_fake_${this.#n}`;
    this.issued.set(challengeId, { operation, digest, code: `CODE${this.#n}` });
    return { challengeId };
  }
  confirm(p: { operation: FlowOperatorOperation; digest: string; challengeId: string; code: string }) {
    const c = this.issued.get(p.challengeId);
    if (!c || c.operation !== p.operation || c.digest !== p.digest || c.code !== p.code) return false;
    this.issued.delete(p.challengeId);
    return true;
  }
  codeFor(challengeId: string): string {
    return this.issued.get(challengeId)!.code;
  }
}

export interface GrantHarness {
  scratch: string;
  dataRoot: string;
  projectRoot: string;
  builtinsDir: string;
  inboxRoot: string;
  inbox: InboxBridgeTarget;
  repo: FileInboxRepository;
  verifier: FakeVerifier;
  probe: { verdict: RuntimeCallerVerdict };
  catalogue: { projectRoot: string; builtinsDir: string; dataRoot: string };
  cleanup(): void;
}

export function setupGrantHarness(): GrantHarness {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "deck-flows-grant-"));
  const dataRoot = path.join(scratch, "data");
  const projectRoot = path.join(scratch, "project");
  const builtinsDir = path.join(scratch, "builtins");
  const inboxRoot = path.join(scratch, "inbox");
  fs.mkdirSync(path.join(projectRoot, ".deck", "flows"), { recursive: true });
  fs.mkdirSync(builtinsDir, { recursive: true });
  fs.mkdirSync(path.join(inboxRoot, "flows", "inbox"), { recursive: true });
  const prevInboxRoot = process.env["INBOX_ROOT"];
  process.env["INBOX_ROOT"] = inboxRoot;
  __resetInboxCaches();
  const repo = new FileInboxRepository(inboxRoot);
  const verifier = new FakeVerifier();
  const probe = { verdict: "not_runtime" as RuntimeCallerVerdict };
  configureOperatorIdentity({
    confirmGrantCreation: true,
    verifier,
    probe: { classify: () => probe.verdict },
    operatorId: OPERATOR_ID,
  });
  return {
    scratch,
    dataRoot,
    projectRoot,
    builtinsDir,
    inboxRoot,
    inbox: { inboxRoot, agentName: "flows", participantName: "operator", repo },
    repo,
    verifier,
    probe,
    catalogue: { projectRoot, builtinsDir, dataRoot },
    cleanup() {
      resetOperatorIdentity();
      if (prevInboxRoot === undefined) delete process.env["INBOX_ROOT"];
      else process.env["INBOX_ROOT"] = prevInboxRoot;
      __resetInboxCaches();
      fs.rmSync(scratch, { recursive: true, force: true });
    },
  };
}

/** Write a project catalogue definition and return its exact hash. */
export function writeCatalogueFlow(h: GrantHarness, flowRef: string, yaml: string): string {
  fs.writeFileSync(path.join(h.projectRoot, ".deck", "flows", `${flowRef}.yaml`), yaml, "utf8");
  return crypto.createHash("sha256").update(Buffer.from(yaml, "utf8")).digest("hex");
}

export function browserRequest(
  body: Record<string, unknown> = {},
  headers: Record<string, string> = {},
): Request {
  return new Request(`http://${HOST}/api/flows`, {
    method: "POST",
    headers: {
      host: HOST,
      origin: `http://${HOST}`,
      "sec-fetch-site": "same-origin",
      "content-type": "application/json",
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

/** Project a run's ledger into the (git) project checkout and import it into another data root. */
export function exportAndImport(h: GrantHarness, projectId: string, runId: string, destDataRoot: string): void {
  if (!fs.existsSync(path.join(h.projectRoot, ".git"))) {
    execFileSync("git", ["init", "--quiet", "--initial-branch=main"], { cwd: h.projectRoot, stdio: "ignore" });
  }
  const target = { projectRoot: h.projectRoot, projectId, runId };
  projectFlowProgress({ ...target, dataRoot: h.dataRoot });
  const imported = importFlowProgress({ ...target, dataRoot: destDataRoot });
  if (imported.rejectedLines !== 0) throw new Error(`import rejected ${imported.rejectedLines} lines`);
}

export const loopbackContext = { socketAddress: "127.0.0.1" };

/** Mint a VerifiedOperator the way the route does, answering any out-of-band challenge. */
export function verifiedOperator(h: GrantHarness, operation: FlowOperatorOperation, fields: Record<string, unknown>): VerifiedOperator {
  const verify = (confirmation?: { challengeId: string; code: string }) =>
    verifyOperatorRequest({ request: browserRequest(), context: loopbackContext as never, operation, fields, confirmation });
  try {
    return verify();
  } catch (err) {
    if (err instanceof OperatorVerificationError && err.reason === "confirmation_required" && err.challengeId) {
      return verify({ challengeId: err.challengeId, code: h.verifier.codeFor(err.challengeId) });
    }
    throw err;
  }
}

export function createGrant(
  h: GrantHarness,
  params: {
    projectId: string;
    flowRef: string;
    flowHash: string;
    budget?: { tokens: number; steps: number };
    expiresAt?: string;
    allowedOutcomes?: string[];
    now?: Date;
    dataRoot?: string;
  },
): FlowGrantRow {
  const createParams = {
    projectId: params.projectId,
    flowRef: params.flowRef,
    flowHash: params.flowHash,
    allowedOutcomes: params.allowedOutcomes ?? ["local_commit_ready_for_review"],
    budget: params.budget ?? { tokens: 100_000, steps: 50 },
    ...(params.expiresAt ? { expiresAt: params.expiresAt } : {}),
  };
  const operator = verifiedOperator(h, "grant_create", grantCreateFields(createParams));
  return createFlowGrantFromUi({
    ...createParams, ...h.catalogue, operator,
    ...(params.dataRoot ? { dataRoot: params.dataRoot } : {}),
    ...(params.now ? { now: params.now } : {}),
  });
}

/** A fallback adapter recording each dispatch; `onDispatch` may act mid-attempt. */
export function recordingAdapter(
  calls: string[],
  onDispatch?: (ctx: FlowStepAdapterContext) => void | Promise<void>,
  bytesFor?: (ctx: FlowStepAdapterContext) => Buffer,
): FlowStepAdapter {
  return {
    id: "fixture-agent",
    runtimeKind: "stub",
    async dispatch(ctx) {
      calls.push(ctx.step.id);
      await onDispatch?.(ctx);
      return {
        kind: "agent",
        tokensUsed: 100,
        artifactBytes: bytesFor ? bytesFor(ctx) : Buffer.from(`output of ${ctx.step.id}\n`, "utf8"),
      };
    },
  };
}

export const simpleGrantFlow = (name = "grant-simple", steps = 10, tokens = 5000) => `flow: ${name}
version: 1
output:
  kind: branch_ready
limits:
  budget:
    steps: ${steps}
    tokens: ${tokens}
steps:
  - id: one
    type: agent
    outputs: [draft]
  - id: two
    type: agent
  - id: three
    type: agent
`;

export async function startUnderGrant(
  h: GrantHarness,
  params: { runId: string; grantId: string; flowRef: string; project?: string; dataRoot?: string; inbox?: InboxBridgeTarget; runOptions?: Record<string, unknown> },
) {
  const project = params.project ?? DEFAULT_PROJECT;
  const operator = verifiedOperator(h, "start_under_grant", {
    projectId: project, runId: params.runId, grantId: params.grantId, flowRef: params.flowRef,
  });
  return startFlowUnderGrantFromUi({
    projectId: project,
    runId: params.runId,
    grantId: params.grantId,
    flowRef: params.flowRef,
    operator,
    inbox: params.inbox ?? h.inbox,
    // Generous per-step deadline so a loaded machine does not turn a slow stub step into a stop.
    stepTimeoutMs: 30_000,
    ...h.catalogue,
    ...(params.dataRoot ? { dataRoot: params.dataRoot } : {}),
    ...(params.runOptions ? { runOptions: params.runOptions } : {}),
  });
}

