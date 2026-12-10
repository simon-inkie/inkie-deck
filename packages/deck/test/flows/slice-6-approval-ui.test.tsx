// @vitest-environment jsdom
/**
 * Slice 6 G2 and G10 stream UI: the recorded standing approval is shown, and Resume for an
 * interrupted grant run posts a start-under-grant retry with the recorded grant and flow.
 */
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FlowCardStream } from "../../app/components/FlowCardStream.js";
import { readFlowCardStream } from "../../app/lib/flows/reader.server.js";
import type { CrashPoint } from "../../app/lib/flows/runner.server.js";
import {
  createGrant,
  DEFAULT_PROJECT as projectId,
  recordingAdapter,
  setupGrantHarness,
  simpleGrantFlow,
  startUnderGrant,
  writeCatalogueFlow,
  type GrantHarness,
} from "./slice-6-approval-fixture.js";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("slice 6 standing approval stream", { timeout: 60_000 }, () => {
  let h: GrantHarness;
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    h = setupGrantHarness();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
    h.cleanup();
  });

  it("shows the standing approval and resumes an interrupted grant run with its recorded grant and flow", async () => {
    const hash = writeCatalogueFlow(h, "grant-simple", simpleGrantFlow());
    const grant = createGrant(h, { projectId, flowRef: "grant-simple", flowHash: hash });
    const crash = (point: CrashPoint) => {
      if (point === "K9_AFTER_JUDGEMENT") throw new Error("interrupted");
    };
    await expect(startUnderGrant(h, { runId: "ui-run", grantId: grant.grantId, flowRef: "grant-simple",
      runOptions: { adapter: recordingAdapter([]), onCrashPoint: crash } })).rejects.toThrow(/interrupted/);
    const stream = readFlowCardStream(projectId, "ui-run", { dataRoot: h.dataRoot })!;
    expect(stream.grantResumable).toBe(true);

    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    await act(async () => root.render(<FlowCardStream stream={{ ...stream, runStatus: "stopped" }} />));
    expect(container.querySelector('[data-testid="flow-standing-approval"]')!.textContent).toContain(grant.grantId);
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="flow-grant-resume"]')!.click());
    const resumeCall = fetchMock.mock.calls.find((call) => String((call as unknown[])[1] && ((call as unknown[])[1] as RequestInit).body).includes("start-under-grant"));
    expect(resumeCall).toBeDefined();
    expect(JSON.parse(String(((resumeCall as unknown[])[1] as RequestInit).body))).toEqual({
      intent: "start-under-grant", projectId, runId: "ui-run", grantId: grant.grantId, flowRef: "grant-simple",
    });
  });

  it("PR fix 5: shows a refused or failed Resume beside the button when there is no active decision", async () => {
    const hash = writeCatalogueFlow(h, "grant-simple", simpleGrantFlow());
    const grant = createGrant(h, { projectId, flowRef: "grant-simple", flowHash: hash });
    const crash = (point: CrashPoint) => {
      if (point === "K9_AFTER_JUDGEMENT") throw new Error("interrupted");
    };
    await expect(startUnderGrant(h, { runId: "ui-err", grantId: grant.grantId, flowRef: "grant-simple",
      runOptions: { adapter: recordingAdapter([]), onCrashPoint: crash } })).rejects.toThrow(/interrupted/);
    const stream = readFlowCardStream(projectId, "ui-err", { dataRoot: h.dataRoot })!;
    expect(stream.activeDecision).toBeFalsy();

    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: false, error: "Grant revoked." }), { status: 409 }));
    vi.stubGlobal("fetch", fetchMock);
    await act(async () => root.render(<FlowCardStream stream={{ ...stream, runStatus: "stopped" }} />));
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="flow-grant-resume"]')!.click());
    expect(container.querySelector('[data-testid="flow-grant-resume-error"]')?.textContent).toBe("Grant revoked.");

    fetchMock.mockImplementation(async () => { throw new TypeError("network down"); });
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="flow-grant-resume"]')!.click());
    expect(container.querySelector('[data-testid="flow-grant-resume-error"]')?.textContent).toBe("Could not resume the run.");
  });
});
