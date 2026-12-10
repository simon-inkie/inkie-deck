/**
 * Slice 6 Part 2 standing-approval proofs, G1 to G3 and G6 to G8 (SPEC .specs/155-flows-slice-6).
 * G4, G5 and G9 to G11 live in slice-6-approval-gates.test.ts. Synthetic definitions, fake
 * adapters, a fake verifier and probe, temporary stores and inboxes only.
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadRunState } from "../../app/lib/flows/load-run.server.js";
import {
  configureOperatorIdentity,
  consumeVerifiedOperator,
  createLocalConsoleVerifier,
  createProcRuntimeProbe,
  OperatorVerificationError,
  operatorDigest,
} from "../../app/lib/flows/operator-identity.server.js";
import { acquireOwnerLock } from "../../app/lib/flows/owner.server.js";
import { readFlowCardStream } from "../../app/lib/flows/reader.server.js";
import { planAndApproveRun, runFlow, saveJudgeSettings, type CrashPoint } from "../../app/lib/flows/runner.server.js";
import {
  FlowGrantConflictError,
  FlowGrantRefusedError,
  ImportedFlowReadOnlyError,
  openFlowsGrantStore,
  openFlowsStore,
} from "../../app/lib/flows/store.server.js";
import type { FlowEvent } from "../../app/lib/flows/types.js";
import {
  createFlowGrantFromUi,
  FlowGrantRunRequiresVerifiedStartError,
  grantCreateFields,
  startFlowFromUi,
} from "../../app/lib/flows/ui-actions.server.js";
import { action as flowsAction } from "~/routes/api.flows";
import {
  browserRequest,
  createGrant,
  exportAndImport,
  loopbackContext,
  OPERATOR_ID,
  recordingAdapter,
  setupGrantHarness,
  startUnderGrant,
  simpleGrantFlow,
  verifiedOperator,
  writeCatalogueFlow,
  type GrantHarness,
} from "./slice-6-approval-fixture.js";

const projectId = "grant-project";

function events(h: GrantHarness, runId: string, project = projectId): FlowEvent[] {
  return loadRunState(project, runId, { dataRoot: h.dataRoot }).events;
}

async function postAction(body: Record<string, unknown>, headers: Record<string, string> = {}, context: Record<string, unknown> = loopbackContext) {
  const request = browserRequest(body, headers);
  try {
    return await flowsAction({ request, url: new URL(request.url), pattern: "/api/flows", params: {}, context } as never);
  } catch (thrown) {
    if (thrown instanceof Response) return thrown;
    throw thrown;
  }
}

describe("slice 6 standing approval: grants, ledger, identity, start, budget", { timeout: 60_000 }, () => {
  let h: GrantHarness;
  let calls: string[];

  beforeEach(() => {
    h = setupGrantHarness();
    calls = [];
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    h.cleanup();
  });

  // ---------------------------------------------------------------------------
  // G1: grant store across reopen; projection exports only the approval envelope
  // ---------------------------------------------------------------------------
  it("G1: grants persist across reopen, revoke under their own lock, and never enter the export", async () => {
    const hash = writeCatalogueFlow(h, "grant-simple", simpleGrantFlow());
    const grant = createGrant(h, {
      projectId, flowRef: "grant-simple", flowHash: hash, budget: { tokens: 4000, steps: 9 },
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    expect(grant.grantId).toMatch(/^grant_[a-f0-9]{32}$/);

    const reopened = openFlowsGrantStore(projectId, { dataRoot: h.dataRoot });
    try {
      const again = reopened.getGrant(grant.grantId)!;
      expect(again).toMatchObject({
        projectId, flowHash: hash, allowedOutcomes: ["local_commit_ready_for_review"],
        budget: { tokens: 4000, steps: 9 }, revokedAt: null, createdBy: OPERATOR_ID,
      });
      expect(again.expiresAt).toBe(grant.expiresAt);
    } finally {
      reopened.close();
    }

    const res = await startUnderGrant(h, { runId: "g1-run", grantId: grant.grantId, flowRef: "grant-simple",
      runOptions: { adapter: recordingAdapter(calls) } });
    expect(res).toMatchObject({ terminalOutcome: "done", created: true });

    // Export: only the run's approval envelope names the grant; no grant record leaks.
    const store = openFlowsStore(projectId, { dataRoot: h.dataRoot, readonly: true });
    let lines: string[];
    try {
      lines = store.exportProjectionLines("g1-run");
    } finally {
      store.close();
    }
    const approval = lines.map((l) => JSON.parse(l) as FlowEvent).find((e) => e.type === "flow_approved")!;
    expect(approval.data).toEqual({ flowHash: hash, by: "standing_approval", scope: grant.grantId });
    expect(lines.filter((l) => l.includes(grant.grantId))).toHaveLength(1);
    for (const leak of ["local_commit_ready_for_review", grant.expiresAt!, "budget_tokens", "revoked", OPERATOR_ID]) {
      expect(lines.join("\n")).not.toContain(leak);
    }

    // Revocation commits while the run owner lock is held elsewhere (its own short lock).
    const ownerLock = acquireOwnerLock(projectId, h.dataRoot);
    try {
      const grants = openFlowsGrantStore(projectId, { dataRoot: h.dataRoot });
      try {
        expect(grants.revokeGrant(grant.grantId).revokedAt).not.toBeNull();
      } finally {
        grants.close();
      }
    } finally {
      ownerLock.release();
    }
    // A grant-only writer is refused every run mutation.
    const grantsOnly = openFlowsGrantStore(projectId, { dataRoot: h.dataRoot }) as unknown as Record<string, unknown>;
    try {
      expect(grantsOnly["appendEvent"]).toBeUndefined();
    } finally {
      (grantsOnly as unknown as { close(): void }).close();
    }
  });

  // ---------------------------------------------------------------------------
  // G2: strict approval envelope, round trip, read-only import
  // ---------------------------------------------------------------------------
  it("G2: round-trips both approval variants, refuses legacy mutations and free-text scope", async () => {
    const hash = writeCatalogueFlow(h, "grant-simple", simpleGrantFlow());
    const grant = createGrant(h, { projectId, flowRef: "grant-simple", flowHash: hash });
    await startUnderGrant(h, { runId: "g2-grant", grantId: grant.grantId, flowRef: "grant-simple",
      runOptions: { adapter: recordingAdapter(calls) } });
    planAndApproveRun({ projectId, runId: "g2-human", flowYaml: simpleGrantFlow(), dataRoot: h.dataRoot });

    const human = events(h, "g2-human").find((e) => e.type === "flow_approved")!;
    expect(human).toMatchObject({ actor: "human", data: { flowHash: hash, actorId: "operator-1" } });
    const standing = events(h, "g2-grant").find((e) => e.type === "flow_approved")!;
    expect(standing).toMatchObject({ actor: "runner", data: { flowHash: hash, by: "standing_approval", scope: grant.grantId } });

    // Legacy mutations and free-text scope are refused at the append boundary.
    planAndApproveRun({ projectId, runId: "g2-mut", flowYaml: simpleGrantFlow(), dataRoot: h.dataRoot });
    const lock = acquireOwnerLock(projectId, h.dataRoot);
    const store = openFlowsStore(projectId, { dataRoot: h.dataRoot, ownerLock: lock });
    try {
      const base = { v: 1 as const, runId: "g2-plan", eventId: "ev_x", at: new Date().toISOString() };
      store.planRun({ runId: "g2-plan", flowRef: "grant-simple", flowHash: hash, flowYamlBytes: simpleGrantFlow(),
        source: "project", expectedDecisions: [] });
      const head = store.getEvents("g2-plan").at(-1)!;
      const attempt = (actor: "human" | "runner", data: Record<string, unknown>) => () => store.appendEvent({
        ...base, seq: 2, prev: head.hash, actor, type: "flow_approved", data,
      } as FlowEvent);
      expect(attempt("human", { flowHash: hash, actorId: "operator-1", by: "standing_approval" })).toThrow(/schema/);
      expect(attempt("runner", { flowHash: hash, by: "standing_approval", scope: "any grant at all" })).toThrow(/schema/);
      expect(attempt("runner", { flowHash: hash, actorId: "operator-1" })).toThrow(/actor 'human'/);
      expect(attempt("human", { flowHash: hash, by: "standing_approval", scope: grant.grantId })).toThrow(/runner only/);
      // A well-formed standing approval naming no local grant is refused live.
      expect(attempt("runner", { flowHash: hash, by: "standing_approval", scope: `grant_${"a".repeat(32)}` }))
        .toThrow(FlowGrantRefusedError);
    } finally {
      store.close();
      lock.release();
    }

    // Round trip through projection and import into a data root holding no grant: read-only history.
    const dest = path.join(h.scratch, "dest");
    for (const runId of ["g2-grant", "g2-human"]) exportAndImport(h, projectId, runId, dest);
    const imported = readFlowCardStream(projectId, "g2-grant", { dataRoot: dest })!;
    expect(imported.readOnly).toBe(true);
    expect(imported.approval).toEqual({ by: "standing_approval", seq: 2, scope: grant.grantId });
    expect(imported.grantResumable).toBeUndefined();
    const hashes = (dataRoot: string) => {
      const store = openFlowsStore(projectId, { dataRoot, readonly: true });
      try {
        return store.getEvents("g2-grant").map((row) => row.hash);
      } finally {
        store.close();
      }
    };
    expect(hashes(dest)).toEqual(hashes(h.dataRoot));
    expect(hashes(dest)).toHaveLength(events(h, "g2-grant").length);
    expect(readFlowCardStream(projectId, "g2-human", { dataRoot: dest })!.approval).toEqual({ by: "human", seq: 2 });

    // Execution after import is refused on the grant start path, plain Start and the runner,
    // even when the destination holds a live grant for the same definition.
    const localGrant = createGrant(h, { projectId, flowRef: "grant-simple", flowHash: hash, dataRoot: dest });
    calls.length = 0;
    await expect(startUnderGrant(h, { runId: "g2-grant", grantId: localGrant.grantId, flowRef: "grant-simple",
      dataRoot: dest, runOptions: { adapter: recordingAdapter(calls) } })).rejects.toBeInstanceOf(ImportedFlowReadOnlyError);
    await expect(startFlowFromUi({ projectId, runId: "g2-grant", dataRoot: dest })).rejects.toBeInstanceOf(FlowGrantRunRequiresVerifiedStartError);
    await expect(runFlow(projectId, "g2-grant", { dataRoot: dest, inbox: h.inbox,
      adapter: recordingAdapter(calls) })).rejects.toBeInstanceOf(ImportedFlowReadOnlyError);
    expect(calls).toEqual([]);
  });

  // ---------------------------------------------------------------------------
  // G3: verified operator identity and revocation during dispatch
  // ---------------------------------------------------------------------------
  describe("G3: verified operator identity", () => {
    let hash: string;
    const createBody = () => ({
      intent: "grant-create", projectId, flowRef: "grant-simple", flowHash: hash,
      budgetTokens: 3000, budgetSteps: 8, actorId: "mallory",
    });

    beforeEach(() => {
      hash = writeCatalogueFlow(h, "grant-simple", simpleGrantFlow());
      vi.stubEnv("FLOWS_DATA_ROOT", h.dataRoot);
      vi.stubEnv("FLOWS_PROJECT_ROOT", h.projectRoot);
      vi.stubEnv("MC_ALLOWED_HOSTS", "deck.example.invalid");
      vi.stubEnv("HOST", undefined);
    });

    function grantCount(): number {
      const grants = openFlowsGrantStore(projectId, { dataRoot: h.dataRoot });
      try {
        return grants.listGrants().length;
      } finally {
        grants.close();
      }
    }

    it("refuses remote, cross-origin and Deck-launched runtime callers with confirmation on and off", async () => {
      for (const confirm of [true, false]) {
        configureOperatorIdentity({ confirmGrantCreation: confirm });
        const remote = await postAction(createBody(), { host: "deck.example.invalid", origin: "http://deck.example.invalid" },
          { socketAddress: "192.0.2.10" });
        expect(remote.status).toBe(403);
        expect(await remote.json()).toMatchObject({ operatorRefusal: "remote" });
        const forwarded = await postAction(createBody(), { "x-forwarded-for": "192.0.2.10" });
        expect((await forwarded.json()).operatorRefusal).toBe("remote");

        const headerless = await postAction(createBody(), { origin: "", "sec-fetch-site": "" });
        expect(headerless.status).toBe(403);
        const crossSite = await postAction(createBody(), { "sec-fetch-site": "cross-site" });
        expect(crossSite.status).toBe(403);
        const wrongPort = await postAction(createBody(), { origin: "http://localhost:5175" });
        expect(wrongPort.status).toBe(403);

        for (const verdict of ["deck_runtime", "unknown"] as const) {
          h.probe.verdict = verdict;
          const runtime = await postAction(createBody());
          expect(runtime.status).toBe(403);
          expect((await runtime.json()).operatorRefusal).toBe("deck_runtime");
        }
        h.probe.verdict = "not_runtime";
        expect(grantCount()).toBe(0);
      }
    });

    it("needs a per-operation out-of-band code when enabled, and stamps the server identity", async () => {
      const first = await postAction(createBody());
      expect(first.status).toBe(403);
      const challenge = await first.json() as { confirmationRequired: boolean; challengeId: string };
      expect(challenge.confirmationRequired).toBe(true);
      const code = h.verifier.codeFor(challenge.challengeId);
      expect(JSON.stringify(challenge)).not.toContain(code);

      const wrong = await postAction({ ...createBody(), challengeId: challenge.challengeId, confirmationCode: "WRONG" });
      expect((await wrong.json()).operatorRefusal).toBe("confirmation_failed");
      // The code is bound to the exact operation: a different budget cannot reuse it.
      const second = await postAction(createBody());
      const secondChallenge = (await second.json()) as { challengeId: string };
      const rebound = await postAction({ ...createBody(), budgetSteps: 50, challengeId: secondChallenge.challengeId,
        confirmationCode: h.verifier.codeFor(secondChallenge.challengeId) });
      expect((await rebound.json()).operatorRefusal).toBe("confirmation_failed");
      expect(grantCount()).toBe(0);

      const third = await postAction(createBody());
      const thirdChallenge = (await third.json()) as { challengeId: string };
      const ok = await postAction({ ...createBody(), challengeId: thirdChallenge.challengeId,
        confirmationCode: h.verifier.codeFor(thirdChallenge.challengeId) });
      expect(ok.status).toBe(200);
      const { grant } = await ok.json() as { grant: { createdBy: string; budget: unknown } };
      expect(grant.createdBy).toBe(OPERATOR_ID);
      expect(grant.budget).toEqual({ tokens: 3000, steps: 8 });

      // Disabled: the boundary alone admits the same-origin loopback browser.
      configureOperatorIdentity({ confirmGrantCreation: false });
      expect((await postAction(createBody())).status).toBe(200);
      expect(grantCount()).toBe(2);
    });

    it("never treats a caller-supplied actorId or a forged object as a verified operator", () => {
      const params = { projectId, flowRef: "grant-simple", flowHash: hash, allowedOutcomes: ["local_commit_ready_for_review"],
        budget: { tokens: 10, steps: 1 } };
      const forged = { operatorId: "mallory", operation: "grant_create", via: "confirmed" };
      expect(() => createFlowGrantFromUi({ ...params, ...h.catalogue, operator: forged })).toThrow(OperatorVerificationError);
      expect(() => createFlowGrantFromUi({ ...params, ...h.catalogue, operator: { actorId: "operator-1" } }))
        .toThrow(OperatorVerificationError);
      // A real token is single-use and bound to its fields.
      const real = verifiedOperator(h, "grant_create", grantCreateFields(params));
      expect(() => consumeVerifiedOperator(real, "grant_create", grantCreateFields({ ...params, budget: { tokens: 11, steps: 1 } })))
        .toThrow(OperatorVerificationError);
      createFlowGrantFromUi({ ...params, ...h.catalogue, operator: verifiedOperator(h, "grant_create", grantCreateFields(params)) });
      const once = verifiedOperator(h, "grant_revoke", { projectId, grantId: "x" });
      consumeVerifiedOperator(once, "grant_revoke", { projectId, grantId: "x" });
      expect(() => consumeVerifiedOperator(once, "grant_revoke", { projectId, grantId: "x" })).toThrow(OperatorVerificationError);
      expect(grantCount()).toBe(1);
    });

    it("local verifier delivers a single-use code out of band; local probe classifies the peer process", () => {
      const lines: string[] = [];
      const local = createLocalConsoleVerifier({ deliver: (line) => lines.push(line) });
      const digest = operatorDigest("grant_create", { a: 1 });
      const { challengeId } = local.issue({ operation: "grant_create", digest });
      const code = /code ([A-Z2-9]{8})/.exec(lines[0]!)![1]!;
      expect(local.confirm({ operation: "grant_create", digest: operatorDigest("grant_create", { a: 2 }), challengeId, code })).toBe(false);
      expect(local.confirm({ operation: "grant_create", digest, challengeId, code })).toBe(true);
      expect(local.confirm({ operation: "grant_create", digest, challengeId, code })).toBe(false);

    });

    it("local probe attributes only the caller's own socket tuple and fails closed on gaps", () => {
      // Two established connections share client port 0xD431. Row 888 (listed first) is an
      // unrelated connection to another server, owned by plain pid 50; row 777 is the caller's
      // connection to this server (127.0.0.1:0x1092), owned by pid 42 under a Deck runtime (7).
      const proc = path.join(h.scratch, "proc");
      fs.mkdirSync(path.join(proc, "net"), { recursive: true });
      const header = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n";
      const row = (local: string, remote: string, inode: string) =>
        `   0: ${local} ${remote} 01 00000000:00000000 00:00000000 00000000  1000        0 ${inode} 1\n`;
      fs.writeFileSync(path.join(proc, "net", "tcp"), header +
        row("0100007F:D431", "0200007F:01BB", "888") + row("0100007F:D431", "0100007F:1092", "777"));
      const procs: [string, string, string][] = [
        ["50", "1", "PATH=/usr/bin\0"], ["42", "7", "PATH=/usr/bin\0"],
        ["7", "1", "HOME=/home/x\0DECK_PTY_SESSION_ID=abc\0"], ["1", "0", ""],
      ];
      for (const [pid, ppid, env] of procs) {
        fs.mkdirSync(path.join(proc, pid, "fd"), { recursive: true });
        fs.writeFileSync(path.join(proc, pid, "environ"), env);
        fs.writeFileSync(path.join(proc, pid, "stat"), `${pid} (proc ${pid}) S ${ppid} 0 0`);
      }
      fs.symlinkSync("socket:[888]", path.join(proc, "50", "fd", "3"));
      fs.symlinkSync("socket:[777]", path.join(proc, "42", "fd", "5"));
      const probe = createProcRuntimeProbe({ procRoot: proc });
      const req = browserRequest();
      const tuple = { socketAddress: "127.0.0.1", socketPort: 0xd431, socketLocalAddress: "127.0.0.1", socketLocalPort: 0x1092 };
      const classify = (ctx: Record<string, unknown>) => probe.classify(req, ctx as never);

      expect(classify(tuple)).toBe("deck_runtime");
      expect(classify({ ...tuple, socketAddress: "::ffff:127.0.0.1" })).toBe("deck_runtime");
      fs.writeFileSync(path.join(proc, "7", "environ"), "HOME=/home/x\0");
      expect(classify(tuple)).toBe("not_runtime");

      // Incomplete tuples and non-matching endpoints are unknown.
      expect(classify({ socketAddress: "127.0.0.1", socketPort: 0xd431 })).toBe("unknown");
      expect(classify({ ...tuple, socketLocalPort: 0x1093 })).toBe("unknown");
      expect(classify({ ...tuple, socketAddress: "127.0.0.3" })).toBe("unknown");

      // An unreadable ancestor stat, an unparseable one, and an ancestry that never reaches init.
      fs.rmSync(path.join(proc, "7", "stat"));
      expect(classify(tuple)).toBe("unknown");
      fs.writeFileSync(path.join(proc, "7", "stat"), "garbage");
      expect(classify(tuple)).toBe("unknown");
      fs.writeFileSync(path.join(proc, "7", "stat"), "7 (proc 7) S 42 0 0");
      expect(classify(tuple)).toBe("unknown");
      fs.writeFileSync(path.join(proc, "7", "stat"), "7 (proc 7) S 1 0 0");
      expect(classify(tuple)).toBe("not_runtime");

      // A process whose environment is unreadable (EACCES): a verified other-user owner skips only
      // its marker check and the walk continues through its stat (here init, readable to 0); an
      // unreadable same-user or unverifiable process still fails closed.
      if (process.getuid?.() !== 0) {
        const uid = process.getuid!();
        // A foreign unreadable child (for example `sudo curl`) of a marked runtime is still a runtime.
        fs.writeFileSync(path.join(proc, "7", "environ"), "HOME=/home/x\0DECK_PTY_SESSION_ID=abc\0");
        fs.chmodSync(path.join(proc, "42", "environ"), 0o000);
        fs.writeFileSync(path.join(proc, "42", "status"), "Name:\tcurl\nUid:\t0\t0\t0\t0\n");
        expect(createProcRuntimeProbe({ procRoot: proc, serverUid: uid }).classify(req, tuple as never)).toBe("deck_runtime");
        fs.chmodSync(path.join(proc, "42", "environ"), 0o644);
        fs.rmSync(path.join(proc, "42", "status"));
        fs.writeFileSync(path.join(proc, "7", "environ"), "HOME=/home/x\0");
        fs.chmodSync(path.join(proc, "1", "environ"), 0o000);
        fs.writeFileSync(path.join(proc, "1", "status"), "Name:\tinit\nUid:\t0\t0\t0\t0\n");
        expect(createProcRuntimeProbe({ procRoot: proc, serverUid: uid }).classify(req, tuple as never)).toBe("not_runtime");
        fs.writeFileSync(path.join(proc, "1", "status"), `Name:\tinit\nUid:\t${uid}\t${uid}\t${uid}\t${uid}\n`);
        expect(createProcRuntimeProbe({ procRoot: proc, serverUid: uid }).classify(req, tuple as never)).toBe("unknown");
        fs.rmSync(path.join(proc, "1", "status"));
        expect(createProcRuntimeProbe({ procRoot: proc, serverUid: uid }).classify(req, tuple as never)).toBe("unknown");
        fs.chmodSync(path.join(proc, "1", "environ"), 0o644);
      }

      // A socket held by two processes is classified by both; a second unique-tuple row is ambiguous.
      fs.mkdirSync(path.join(proc, "60", "fd"), { recursive: true });
      fs.writeFileSync(path.join(proc, "60", "environ"), "DECK_PTY_SESSION_ID=xyz\0");
      fs.writeFileSync(path.join(proc, "60", "stat"), "60 (proc 60) S 1 0 0");
      fs.symlinkSync("socket:[777]", path.join(proc, "60", "fd", "9"));
      expect(classify(tuple)).toBe("deck_runtime");
      fs.rmSync(path.join(proc, "60"), { recursive: true });
      fs.writeFileSync(path.join(proc, "net", "tcp6"), header +
        row("0000000000000000FFFF00000100007F:D431", "0000000000000000FFFF00000100007F:1092", "999"));
      expect(classify(tuple)).toBe("unknown");
    });

    it("a revocation during dispatch settles the attempt, retains nothing and bars later dispatch", async () => {
      const grant = createGrant(h, { projectId, flowRef: "grant-simple", flowHash: hash });
      const adapter = recordingAdapter(calls, (ctx) => {
        if (ctx.step.id !== "two") return;
        // The runner holds the owner lock for the whole dispatch; the revoke still commits.
        const grants = openFlowsGrantStore(projectId, { dataRoot: h.dataRoot });
        try {
          grants.revokeGrant(grant.grantId);
        } finally {
          grants.close();
        }
      });
      const res = await startUnderGrant(h, { runId: "g3-revoke", grantId: grant.grantId, flowRef: "grant-simple",
        runOptions: { adapter } });
      expect(res).toMatchObject({ finalStatus: "stopped", terminalReason: "grant_revoked" });
      expect(calls).toEqual(["one", "two"]);
      const ev = events(h, "g3-revoke");
      const forTwo = ev.filter((e) => "stepId" in e && e.stepId === "two").map((e) => e.type);
      expect(forTwo).toEqual(["step_started", "step_failed", "judgement"]);
      expect(ev.at(-1)).toMatchObject({ type: "run_finished", data: { outcome: "stopped", reasonCode: "grant_revoked" } });

      // A later identical retry and a revoke through the route both stay inert.
      const retry = await startUnderGrant(h, { runId: "g3-revoke", grantId: grant.grantId, flowRef: "grant-simple",
        runOptions: { adapter } });
      expect(retry).toMatchObject({ created: false, finalStatus: "stopped" });
      expect(calls).toEqual(["one", "two"]);
      const revoke = await postAction({ intent: "grant-revoke", projectId, grantId: grant.grantId });
      expect(revoke.status).toBe(200);
    });
  });

  // ---------------------------------------------------------------------------
  // G6: local same-origin start-under-grant action
  // ---------------------------------------------------------------------------
  it("G6: start-under-grant runs a catalogue definition through the local action; plain Start refuses it", async () => {
    const hash = writeCatalogueFlow(h, "grant-simple", simpleGrantFlow());
    const grant = createGrant(h, { projectId, flowRef: "grant-simple", flowHash: hash });
    vi.stubEnv("FLOWS_DATA_ROOT", h.dataRoot);
    vi.stubEnv("FLOWS_PROJECT_ROOT", h.projectRoot);
    vi.stubEnv("INBOX_ROOT", h.inboxRoot);
    vi.stubEnv("HOST", undefined);

    const body = { intent: "start-under-grant", projectId, runId: "g6-run", grantId: grant.grantId, flowRef: "grant-simple" };
    const remote = await postAction(body, {}, { socketAddress: "192.0.2.10" });
    expect(remote.status).toBe(403);
    const res = await postAction(body);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, runId: "g6-run", created: true, terminalOutcome: "done" });
    expect(events(h, "g6-run")[0]).toMatchObject({ type: "run_planned", data: { flowRef: "grant-simple", flowHash: hash, source: "project" } });

    await expect(startFlowFromUi({ projectId, runId: "g6-run", dataRoot: h.dataRoot }))
      .rejects.toBeInstanceOf(FlowGrantRunRequiresVerifiedStartError);
    const plainStart = await postAction({ intent: "start", projectId, runId: "g6-run" });
    expect(plainStart.status).toBe(409);
  });

  // ---------------------------------------------------------------------------
  // G7: delivery key, duplicate start race, retry after commit before response
  // ---------------------------------------------------------------------------
  it("G7: identical starts resolve to one run; a retry after commit recovers it; conflicting reuse is refused", async () => {
    const hash = writeCatalogueFlow(h, "grant-simple", simpleGrantFlow());
    const grant = createGrant(h, { projectId, flowRef: "grant-simple", flowHash: hash });
    const other = createGrant(h, { projectId, flowRef: "grant-simple", flowHash: hash });

    const raced = await Promise.all([
      startUnderGrant(h, { runId: "g7-race", grantId: grant.grantId, flowRef: "grant-simple", runOptions: { adapter: recordingAdapter(calls) } }),
      startUnderGrant(h, { runId: "g7-race", grantId: grant.grantId, flowRef: "grant-simple", runOptions: { adapter: recordingAdapter(calls) } }),
    ]);
    expect(raced.map((r) => r.runId)).toEqual(["g7-race", "g7-race"]);
    expect(raced.filter((r) => r.created)).toHaveLength(1);
    expect(calls).toEqual(["one", "two", "three"]);

    // Interrupted after the admission commit, before any response: the identical retry resumes it.
    calls.length = 0;
    const crash = (point: CrashPoint) => { if (point === "K1_AFTER_INTENT") throw new Error("interrupted before response"); };
    await expect(startUnderGrant(h, { runId: "g7-retry", grantId: grant.grantId, flowRef: "grant-simple",
      runOptions: { adapter: recordingAdapter(calls), onCrashPoint: crash } })).rejects.toThrow(/interrupted/);
    const retried = await startUnderGrant(h, { runId: "g7-retry", grantId: grant.grantId, flowRef: "grant-simple",
      runOptions: { adapter: recordingAdapter(calls) } });
    expect(retried).toMatchObject({ runId: "g7-retry", created: false });

    const store = openFlowsStore(projectId, { dataRoot: h.dataRoot, readonly: true });
    try {
      expect(store.listRuns().map((r) => r.run_id).sort()).toEqual(["g7-race", "g7-retry"]);
      expect(store.getGrantRun("g7-retry")).toMatchObject({ grantId: grant.grantId, flowHash: hash, approvalSeq: 2 });
    } finally {
      store.close();
    }

    await expect(startUnderGrant(h, { runId: "g7-race", grantId: other.grantId, flowRef: "grant-simple" }))
      .rejects.toBeInstanceOf(FlowGrantConflictError);
    planAndApproveRun({ projectId, runId: "g7-human", flowYaml: simpleGrantFlow(), dataRoot: h.dataRoot });
    await expect(startUnderGrant(h, { runId: "g7-human", grantId: grant.grantId, flowRef: "grant-simple" }))
      .rejects.toBeInstanceOf(FlowGrantConflictError);
  });

  // ---------------------------------------------------------------------------
  // G8: per-run grant ceiling, resume at the ceiling, imported lowered ceiling, J6 reservation
  // ---------------------------------------------------------------------------
  it("G8: each run gets the capped ceiling, a resume at it stops, and an import keeps the recorded budget", async () => {
    const hash = writeCatalogueFlow(h, "grant-simple", simpleGrantFlow());
    const grant = createGrant(h, { projectId, flowRef: "grant-simple", flowHash: hash, budget: { tokens: 100_000, steps: 2 } });

    let judged = 0;
    const crashAfterSecond = (point: CrashPoint) => {
      if (point === "K9_AFTER_JUDGEMENT" && ++judged === 2) throw new Error("interrupted at the ceiling");
    };
    await expect(startUnderGrant(h, { runId: "g8-a", grantId: grant.grantId, flowRef: "grant-simple",
      runOptions: { adapter: recordingAdapter(calls), onCrashPoint: crashAfterSecond } })).rejects.toThrow(/ceiling/);
    expect(calls).toEqual(["one", "two"]);
    const started = events(h, "g8-a").find((e) => e.type === "run_started")!;
    expect(started.data).toMatchObject({ budget: { tokens: 5000, steps: 2 } });

    const resumed = await startUnderGrant(h, { runId: "g8-a", grantId: grant.grantId, flowRef: "grant-simple",
      runOptions: { adapter: recordingAdapter(calls) } });
    expect(resumed).toMatchObject({ finalStatus: "stopped", terminalReason: "ceiling_reached" });
    expect(calls).toEqual(["one", "two"]);

    calls.length = 0;
    const second = await startUnderGrant(h, { runId: "g8-b", grantId: grant.grantId, flowRef: "grant-simple",
      runOptions: { adapter: recordingAdapter(calls) } });
    expect(second).toMatchObject({ terminalReason: "ceiling_reached" });
    expect(calls).toEqual(["one", "two"]);

    const stream = readFlowCardStream(projectId, "g8-a", { dataRoot: h.dataRoot })!;
    expect(stream.budget).toMatchObject({ stepsTotal: 2, tokensTotal: 5000, stepsUsed: 2 });

    // Import with the lowered ceiling and no local grant: replay and stream read the recorded budget.
    const dest = path.join(h.scratch, "dest");
    exportAndImport(h, projectId, "g8-a", dest);
    const importedState = loadRunState(projectId, "g8-a", { dataRoot: dest }).state;
    expect(importedState.budgetCeiling).toEqual({ tokens: 5000, steps: 2 });
    expect(readFlowCardStream(projectId, "g8-a", { dataRoot: dest })!.budget)
      .toMatchObject({ stepsTotal: 2, tokensTotal: 5000, stepsUsed: 2 });
  });

  it("G8: J6 judge reservations are checked against the capped grant ceiling", async () => {
    const judgeFlow = `flow: grant-judged
version: 1
output:
  kind: branch_ready
roles:
  builder:
    runtime: stub
  judge:
    runtime: stub
limits:
  budget:
    steps: 10
    tokens: 5000
steps:
  - id: build
    type: agent
    role: builder
    outputs: [draft]
  - id: judge
    type: agent
    role: judge
    differs_from: [builder]
    reads:
      - step: build
        kind: artefact
    reason_codes: [ok]
`;
    const hash = writeCatalogueFlow(h, "grant-judged", judgeFlow);
    saveJudgeSettings({ projectId, settings: { defaultProfileId: "light", profiles: { light: { reserveTokens: 300 } } },
      dataRoot: h.dataRoot });
    const grant = createGrant(h, { projectId, flowRef: "grant-judged", flowHash: hash, budget: { tokens: 350, steps: 10 } });
    const judgeCalls: string[] = [];
    const res = await startUnderGrant(h, { runId: "g8-judge", grantId: grant.grantId, flowRef: "grant-judged",
      runOptions: {
        adapters: { builder: recordingAdapter(calls), judge: { id: "judge-fixture", runtimeKind: "stub", async dispatch() {
          judgeCalls.push("judge");
          return { kind: "judge", verdict: { outcome: "continue", reason: { code: "ok" }, confidence: 0.9, evidence: [] }, tokensUsed: 10 };
        } } },
      } });
    expect(calls).toEqual(["build"]);
    expect(judgeCalls).toEqual([]);
    expect(res).toMatchObject({ finalStatus: "stopped", terminalReason: "ceiling_reached" });
    // The reservation (300) exceeds the capped remainder (350 - 100), not the pinned one (5000 - 100).
    expect(loadRunState(projectId, "g8-judge", { dataRoot: h.dataRoot }).state.budgetRemaining.tokens).toBe(250);
  });
});
