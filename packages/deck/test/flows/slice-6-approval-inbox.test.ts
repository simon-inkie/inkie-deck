/**
 * Slice 6 G11 (review R1-2): an inbox Answer on a grant-run gate card reaches the run through the
 * verified decide path, and a refused answer leaves the card open. Drives the real thread action
 * with a temporary inbox and store; fake verifier and probe only.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { loadRunState } from "../../app/lib/flows/load-run.server.js";
import { readFlowCardStream } from "../../app/lib/flows/reader.server.js";
import type { CrashPoint } from "../../app/lib/flows/runner.server.js";
import { openFlowsGrantStore } from "../../app/lib/flows/store.server.js";
import { decideFlowFromUi, resolveFlowsInboxTarget } from "../../app/lib/flows/ui-actions.server.js";
import { OperatorVerificationError } from "../../app/lib/flows/operator-identity.server.js";
import { mcUser } from "../../app/lib/instance.server.js";
import { action as threadAction } from "~/routes/threads.$agent";
import {
  createGrant,
  DEFAULT_PROJECT as projectId,
  HOST,
  setupGrantHarness,
  simpleGrantFlow,
  startUnderGrant,
  verifiedOperator,
  writeCatalogueFlow,
  type GrantHarness,
} from "./slice-6-approval-fixture.js";

vi.mock("~/lib/tmux.server", async (importOriginal) => ({
  ...await importOriginal<typeof import("~/lib/tmux.server")>(),
  captureTmuxPane: vi.fn(),
  pushMessageToIdleAgent: vi.fn(async () => {}),
  sendKeysToWindow: vi.fn(async () => ({ status: "submitted" })),
  sendNamedKeyToWindow: vi.fn(),
  wakeIdleAgent: vi.fn(async () => {}),
}));

const gatedFlow = simpleGrantFlow("grant-gated").replace("steps:\n", `steps:
  - id: confirm
    type: decision
    title: Confirm the change
    options:
      - key: go
        label: Go
      - key: stop
        label: Stop
        end: stopped
`);

describe("slice 6 grant gate cards answered from the inbox", { timeout: 60_000 }, () => {
  let h: GrantHarness;

  beforeEach(() => {
    h = setupGrantHarness();
    vi.stubEnv("FLOWS_DATA_ROOT", h.dataRoot);
    vi.stubEnv("FLOWS_PROJECT_ROOT", h.projectRoot);
    vi.stubEnv("INBOX_ROOT", h.inboxRoot);
    vi.stubEnv("MC_USER", h.inbox.participantName);
    vi.stubEnv("FLOWS_INBOX_AGENT", h.inbox.agentName);
    vi.stubEnv("HOST", undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    h.cleanup();
  });

  async function post(fields: Record<string, string>, agent = h.inbox.agentName): Promise<{ status: number; body: Record<string, unknown> }> {
    const request = new Request(`http://${HOST}/threads/${agent}`, {
      method: "POST",
      headers: { host: HOST, origin: `http://${HOST}`, "sec-fetch-site": "same-origin" },
      body: new URLSearchParams(fields),
    });
    const result: unknown = await threadAction({
      request, params: { agent }, context: { socketAddress: "127.0.0.1" },
      url: new URL(request.url), pattern: "/threads/:agent",
    } as never).catch((thrown: unknown) => thrown);
    if (result instanceof Response) return { status: result.status, body: (await result.json()) as Record<string, unknown> };
    return { status: 200, body: result as Record<string, unknown> };
  }

  async function gateCard(handoffId: string) {
    const blocks = await h.repo.readBlocks(h.inbox.agentName, h.inbox.participantName);
    return blocks.find((b) => b.card?.decisionId === handoffId)!;
  }

  it("routes an offered-choice Answer through verified decide and clears the card only after settlement", async () => {
    const hash = writeCatalogueFlow(h, "grant-gated", gatedFlow);
    const grant = createGrant(h, { projectId, flowRef: "grant-gated", flowHash: hash });
    await expect(startUnderGrant(h, { runId: "gated", grantId: grant.grantId, flowRef: "grant-gated" }))
      .resolves.toMatchObject({ finalStatus: "waiting_decision" });
    const handoffId = loadRunState(projectId, "gated", { dataRoot: h.dataRoot }).state.activeHandoff!.handoffId;
    const meta = YAML.parse((await gateCard(handoffId)).rawMeta ?? "") as Record<string, unknown>;
    expect(meta).toMatchObject({ "flow-grant": true, "flow-project-id": projectId, "flow-run-id": "gated" });

    // Free text and pushback can never settle a grant gate, and leave the card open.
    expect((await post({ intent: "custom", decisionId: handoffId, text: "sure" })).status).toBe(409);
    expect((await post({ intent: "pushback", decisionId: handoffId, note: "hmm" })).status).toBe(409);
    // A Deck-launched runtime is refused: the card stays open and the run keeps waiting.
    h.probe.verdict = "deck_runtime";
    const refused = await post({ intent: "answer", decisionId: handoffId, answerKey: "go" });
    expect(refused).toMatchObject({ status: 403, body: { operatorRefusal: "deck_runtime" } });
    expect((await gateCard(handoffId)).card?.answered).toBeFalsy();
    expect(loadRunState(projectId, "gated", { dataRoot: h.dataRoot }).state.activeHandoff?.handoffId).toBe(handoffId);
    // A choice the gate does not offer is refused before any write.
    h.probe.verdict = "not_runtime";
    expect((await post({ intent: "answer", decisionId: handoffId, answerKey: "ship-it" })).status).toBe(409);
    expect((await gateCard(handoffId)).card?.answered).toBeFalsy();

    // The verified operator's Answer settles the gate and the run goes on.
    const answered = await post({ intent: "answer", decisionId: handoffId, answerKey: "go" });
    expect(answered).toMatchObject({ status: 200, body: { ok: true } });
    const after = loadRunState(projectId, "gated", { dataRoot: h.dataRoot });
    expect(after.events.filter((e) => e.type === "handoff_returned")).toMatchObject([
      { data: { handoffId, choiceKey: "go", actorId: "verified-op" } },
    ]);
    expect(after.state.status).toBe("finished");
    expect((await gateCard(handoffId)).card?.answered).toBe("go");

    // A replayed Answer for the settled gate is refused, not re-applied.
    expect((await post({ intent: "answer", decisionId: handoffId, answerKey: "go" })).status).toBe(409);
  });

  it("R2-3: an Answer after the gate expired returns 409, keeps the card open and still records the expiry", async () => {
    const yaml = gatedFlow.replace("steps:\n", "on_unanswered:\n  after_hours: 1\n  outcome: stop\nsteps:\n");
    const hash = writeCatalogueFlow(h, "grant-gated", yaml);
    const grant = createGrant(h, { projectId, flowRef: "grant-gated", flowHash: hash });
    await expect(startUnderGrant(h, { runId: "expiring", grantId: grant.grantId, flowRef: "grant-gated" }))
      .resolves.toMatchObject({ finalStatus: "waiting_decision" });
    const active = loadRunState(projectId, "expiring", { dataRoot: h.dataRoot }).state.activeHandoff!;
    expect(active.expiresAt).toBeDefined();

    vi.useFakeTimers({ toFake: ["Date"], now: Date.parse(active.expiresAt!) + 60_000 });
    const late = await post({ intent: "answer", decisionId: active.handoffId, answerKey: "go" });
    expect(late.status).toBe(409);
    expect((await gateCard(active.handoffId)).card?.answered).toBeFalsy();
    const after = loadRunState(projectId, "expiring", { dataRoot: h.dataRoot });
    expect(after.events.some((e) => e.type === "handoff_returned" && e.data.resolution === "answered")).toBe(false);
    expect(after.events.some((e) => e.type === "handoff_returned" && e.data.resolution === "expired")).toBe(true);
    expect(after.state.status).toBe("stopped");
  });

  it("PR fix 2: the flows inbox target uses the Deck participant, including when MC_USER is unset", () => {
    const env = { INBOX_ROOT: h.inboxRoot } as NodeJS.ProcessEnv;
    expect(resolveFlowsInboxTarget(env)!.participantName).toBe(mcUser(env));
    expect(resolveFlowsInboxTarget({ ...env, MC_USER: "someone" })!.participantName).toBe("someone");
  });

  it("PR fix 3: an accepted answer from the stream settles the inbox card; a refusal leaves it open", async () => {
    const hash = writeCatalogueFlow(h, "grant-gated", gatedFlow);
    const grant = createGrant(h, { projectId, flowRef: "grant-gated", flowHash: hash });
    await expect(startUnderGrant(h, { runId: "stream", grantId: grant.grantId, flowRef: "grant-gated" }))
      .resolves.toMatchObject({ finalStatus: "waiting_decision" });
    const handoffId = loadRunState(projectId, "stream", { dataRoot: h.dataRoot }).state.activeHandoff!.handoffId;
    const decide = (operator: unknown) => decideFlowFromUi({
      projectId, runId: "stream", handoffId, choiceKey: "go", dataRoot: h.dataRoot, inbox: h.inbox, operator,
    });

    await expect(decide({ actorId: "operator-1" })).rejects.toBeInstanceOf(OperatorVerificationError);
    expect((await gateCard(handoffId)).card?.answered).toBeFalsy();

    const operator = verifiedOperator(h, "grant_gate_answer", { projectId, runId: "stream", handoffId, choiceKey: "go" });
    await expect(decide(operator)).resolves.toMatchObject({ finalStatus: "finished" });
    expect((await gateCard(handoffId)).card?.answered).toBe("go");
  });

  it("PR fix 4: a grant run interrupted after handoff_sent offers Resume, and the retry delivers the card", async () => {
    const hash = writeCatalogueFlow(h, "grant-gated", gatedFlow);
    const grant = createGrant(h, { projectId, flowRef: "grant-gated", flowHash: hash });
    const crash = (point: CrashPoint) => {
      if (point === "K_AFTER_HANDOFF_SENT") throw new Error("interrupted after handoff_sent");
    };
    await expect(startUnderGrant(h, { runId: "undelivered", grantId: grant.grantId, flowRef: "grant-gated",
      runOptions: { onCrashPoint: crash } })).rejects.toThrow(/after handoff_sent/);
    const handoffId = loadRunState(projectId, "undelivered", { dataRoot: h.dataRoot }).state.activeHandoff!.handoffId;
    expect(await gateCard(handoffId)).toBeUndefined();
    const stream = readFlowCardStream(projectId, "undelivered", { dataRoot: h.dataRoot })!;
    expect(stream.runStatus).toBe("waiting_decision");
    expect(stream.grantResumable).toBe(true);

    // Resume is the existing identical start retry; it writes the missing card once.
    for (let i = 0; i < 2; i++) {
      await expect(startUnderGrant(h, { runId: "undelivered", grantId: grant.grantId, flowRef: "grant-gated" }))
        .resolves.toMatchObject({ finalStatus: "waiting_decision", created: false });
    }
    const blocks = await h.repo.readBlocks(h.inbox.agentName, h.inbox.participantName);
    expect(blocks.filter((b) => b.card?.decisionId === handoffId)).toHaveLength(1);
  });

  it("R2-1: an Answer from a non-default thread settles the card in that thread", async () => {
    const hash = writeCatalogueFlow(h, "grant-gated", gatedFlow);
    const grant = createGrant(h, { projectId, flowRef: "grant-gated", flowHash: hash });
    await expect(startUnderGrant(h, { runId: "elsewhere", grantId: grant.grantId, flowRef: "grant-gated" }))
      .resolves.toMatchObject({ finalStatus: "waiting_decision" });
    const handoffId = loadRunState(projectId, "elsewhere", { dataRoot: h.dataRoot }).state.activeHandoff!.handoffId;
    // The same gate card, sitting in another agent's thread for this participant.
    const file = `${h.inbox.participantName}.md`;
    fs.mkdirSync(path.join(h.inboxRoot, "other", "inbox"), { recursive: true });
    fs.copyFileSync(path.join(h.inboxRoot, h.inbox.agentName, "inbox", file), path.join(h.inboxRoot, "other", "inbox", file));

    const answered = await post({ intent: "answer", decisionId: handoffId, answerKey: "go" }, "other");
    expect(answered).toMatchObject({ status: 200, body: { ok: true } });
    expect(loadRunState(projectId, "elsewhere", { dataRoot: h.dataRoot }).state.status).toBe("finished");
    const other = await h.repo.readBlocks("other", h.inbox.participantName);
    expect(other.find((b) => b.card?.decisionId === handoffId)?.card?.answered).toBe("go");
  });

  it("F2: Resume on a waiting run under a revoked or expired grant is refused and writes nothing", async () => {
    const hash = writeCatalogueFlow(h, "grant-gated", gatedFlow);
    const revoked = createGrant(h, { projectId, flowRef: "grant-gated", flowHash: hash });
    const expiring = createGrant(h, { projectId, flowRef: "grant-gated", flowHash: hash,
      expiresAt: new Date(Date.now() + 60_000).toISOString() });
    for (const [runId, grant] of [["dead-revoked", revoked], ["dead-expired", expiring]] as const) {
      await expect(startUnderGrant(h, { runId, grantId: grant.grantId, flowRef: "grant-gated" }))
        .resolves.toMatchObject({ finalStatus: "waiting_decision" });
    }
    const grants = openFlowsGrantStore(projectId, { dataRoot: h.dataRoot });
    try {
      grants.revokeGrant(revoked.grantId);
    } finally {
      grants.close();
    }
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 120_000 });
    const cards = async () => (await h.repo.readBlocks(h.inbox.agentName, h.inbox.participantName)).length;
    for (const [runId, grant, reason] of [["dead-revoked", revoked, "revoked"], ["dead-expired", expiring, "expired"]] as const) {
      const before = loadRunState(projectId, runId, { dataRoot: h.dataRoot }).events.length;
      const cardsBefore = await cards();
      await expect(startUnderGrant(h, { runId, grantId: grant.grantId, flowRef: "grant-gated" }))
        .rejects.toMatchObject({ reason });
      const after = loadRunState(projectId, runId, { dataRoot: h.dataRoot });
      expect(after.events).toHaveLength(before);
      expect(after.state.status).toBe("waiting_decision");
      expect(await cards()).toBe(cardsBefore);
    }
  });
});
