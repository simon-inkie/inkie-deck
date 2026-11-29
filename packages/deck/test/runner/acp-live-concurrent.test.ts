import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, expect, it } from "vitest";
import { hasCode } from "../../app/lib/runner/lock.server.js";
import { live, spend } from "./live-gate.js";

const TURN_DEADLINE_MS = 30_000;

function withDeadline<T>(work: Promise<T>, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    work,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out.`)), TURN_DEADLINE_MS);
    }),
  ]).finally(() => clearTimeout(timer));
}

function groupIsGone(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return false;
  } catch (err) {
    return hasCode(err, "ESRCH");
  }
}

afterEach(() => {
  const registry = (globalThis as any)[Symbol.for("inkie-deck.acp.registry")];
  if (registry) {
    registry.sessions.clear();
    registry.closing = false;
    registry.recoveryFailed = false;
  }
});

it.skipIf(!live("DECK_LIVE_CODEX_ACP") || !live("DECK_LIVE_AGY_ACP"))(
  "A6 (live smoke): Codex and Antigravity homes run concurrently, cancel and stop independently",
  async () => {
    const { AcpRunnerRegistry } = await import("../../app/lib/runner/acp-registry.server.js");
    const root = mkdtempSync(join(tmpdir(), "deck-live-concurrent-"));
    const agyAgent = "agy-concurrent-check";
    const codexAgent = "codex-concurrent-check";
    const agyHome = join(root, agyAgent);
    const codexHome = join(root, codexAgent);
    const registry = new AcpRunnerRegistry({
      ...process.env,
      AGENTS_HOME: root,
      MC_ACP_RUNNER: "1",
    }, { dataRoot: root, listWindows: () => [] });
    // Every prompt to a real agent counts against the live send cap, including one that throws.
    let sends = 0;
    const send = (session: { prompt(text: string): Promise<string> }, text: string) => {
      spend("A6");
      sends += 1;
      return session.prompt(text);
    };
    try {
      for (const [home, runtime] of [[agyHome, "agy"], [codexHome, "codex"]] as const) {
        mkdirSync(home);
        writeFileSync(join(home, ".runner"), "acp\n");
        writeFileSync(join(home, ".runtime"), `${runtime}\n`);
      }

      const [agy, codex] = await Promise.all([registry.start(agyAgent), registry.start(codexAgent)]);
      const agyPid = agy.pid;
      const codexPid = codex.pid;
      expect(agyPid).toBeGreaterThan(0);
      expect(codexPid).toBeGreaterThan(0);

      const bounded = "Reply with OK. Do not use tools or read files.";
      expect(await withDeadline(send(agy, bounded), "The Antigravity turn")).toBe("completed");
      expect(await withDeadline(send(codex, bounded), "The Codex turn")).toBe("completed");

      const pending = send(codex, "Count slowly from 1 to 200, one number per line. Do not use tools.");
      await delay(1_000);
      expect(await registry.cancel(codexAgent)).toBe(true);
      expect(await withDeadline(pending, "The cancelled Codex turn")).toBe("cancelled");
      expect(registry.status(agyAgent)?.state).toBe("running");

      await registry.stop(codexAgent);
      expect(registry.status(codexAgent)?.state).toBe("stopped");
      expect(registry.status(agyAgent)?.state).toBe("running");
      await registry.shutdown({ permanent: false });
      expect(registry.status(agyAgent)?.state).toBe("stopped");
      expect(registry.status(codexAgent)?.state).toBe("stopped");
      expect(existsSync(join(agyHome, ".runner.lock"))).toBe(false);
      expect(existsSync(join(codexHome, ".runner.lock"))).toBe(false);
      await delay(100);
      expect(groupIsGone(agyPid!)).toBe(true);
      expect(groupIsGone(codexPid!)).toBe(true);
    } finally {
      console.info(`A6 live sends: ${sends}`);
      try {
        await registry.shutdown({ permanent: false });
        await registry.stop(agyAgent);
        await registry.stop(codexAgent);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  },
  120_000,
);
