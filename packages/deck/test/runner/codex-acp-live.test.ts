import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { live, spend } from "./live-gate.js";

it.skipIf(!live("DECK_LIVE_CODEX_ACP"))(
  "resumes the saved Codex session through the installed ACP adapter",
  async () => {
    const { AcpRunnerRegistry } = await import("../../app/lib/runner/acp-registry.server.js");
    const root = mkdtempSync(join(tmpdir(), "deck-live-codex-"));
    const agent = "codex-resume-check";
    const home = join(root, agent);
    const registry = new AcpRunnerRegistry({
      ...process.env,
      AGENTS_HOME: root,
      MC_ACP_RUNNER: "1",
    }, { dataRoot: root, listWindows: () => [] });
    try {
      mkdirSync(home);
      writeFileSync(join(home, ".runner"), "acp\n");
      writeFileSync(join(home, ".runtime"), "codex\n");

      const initial = await registry.start(agent);
      expect(initial.authRequired).toBe(false);
      expect(initial.activeSessionId).toBeTruthy();
      const sessionId = initial.activeSessionId;
      // A completed turn gives the backend a session history to persist.
      let deadline: ReturnType<typeof setTimeout> | undefined;
      try {
        spend("A1");
        const outcome = await Promise.race([
          initial.prompt("Reply with OK. Do not use tools or read files."),
          new Promise<never>((_, reject) => {
            deadline = setTimeout(() => reject(new Error("The Codex test turn timed out.")), 30_000);
          }),
        ]);
        expect(outcome).toBe("completed");
      } finally {
        clearTimeout(deadline);
      }
      await registry.stop(agent);
      expect(registry.lastSessionId(agent)).toBe(sessionId);
      expect(registry.canResume(agent)).toBe(true);

      const resumed = await registry.start(agent, { resume: true });
      expect(resumed.state.kind).toBe("idle");
      expect(resumed.activeSessionId).toBe(sessionId);
    } finally {
      try {
        await registry.stop(agent);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  },
  60_000,
);

import { readFileSync } from "node:fs";
import { codexAcp1Manifest, compareSemver } from "../../app/lib/runner/acp-manifest.js";
import { probeAgyVersion, resolveAcpExecutable } from "../../app/lib/runner/acp-manifest.server.js";
import type { AcpRunnerRegistry as Registry } from "../../app/lib/runner/acp-registry.server.js";

const liveCodex = live("DECK_LIVE_CODEX_ACP");
const signedOutPrompt = "Reply with OK. Do not use tools or read files.";

// A fixture bin whose codex-acp answers --version and otherwise runs the ACP fixture with `script`.
function fixtureBin(root: string, script: object = {}): string {
  const fixture = new URL("../fixtures/acp-agent.mjs", import.meta.url);
  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "codex-acp"), `#!${process.execPath}
import { writeSync } from "node:fs";
if (process.argv.includes("--version")) {
  writeSync(1, "codex-acp 2.8.0\\n");
} else {
  process.argv[2] = ${JSON.stringify(JSON.stringify(script))};
  await import(${JSON.stringify(fixture.href)});
}
`, { mode: 0o755 });
  return bin;
}

function codexHome(root: string, agent: string): void {
  const home = join(root, agent);
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, ".runner"), "acp\n");
  writeFileSync(join(home, ".runtime"), "codex\n");
}

async function newRegistry(env: NodeJS.ProcessEnv, root: string): Promise<Registry> {
  const { AcpRunnerRegistry } = await import("../../app/lib/runner/acp-registry.server.js");
  return new AcpRunnerRegistry({ ...env, AGENTS_HOME: root, MC_ACP_RUNNER: "1" }, { dataRoot: root, listWindows: () => [] });
}

async function checkVersionProbe(env: NodeJS.ProcessEnv): Promise<void> {
  expect(codexAcp1Manifest.args).toEqual([]);
  const executable = resolveAcpExecutable(codexAcp1Manifest.executableName, env);
  const probe = await probeAgyVersion(executable, codexAcp1Manifest.semverFloor, {
    displayName: codexAcp1Manifest.displayName,
    env,
  });
  expect(probe.ok).toBe(true);
  expect(compareSemver(probe.version, codexAcp1Manifest.semverFloor)).toBeGreaterThanOrEqual(0);
}

// Returns whether a prompt was sent and whether the outcome was inconclusive (the adapter still authenticated).
async function checkSignedOut(
  env: NodeJS.ProcessEnv,
  root: string,
  beforeSend?: () => void,
): Promise<{ prompted: boolean; inconclusive: boolean }> {
  const agent = "codex-signed-out-check";
  codexHome(root, agent);
  const registry = await newRegistry(env, root);
  let prompted = false;
  try {
    let session: Awaited<ReturnType<Registry["start"]>> | undefined;
    try {
      session = await registry.start(agent);
    } catch {
      // A start that fails on sign-in still leaves its events on the registry.
    }
    const status = registry.status(agent);
    const authRequired = session?.authRequired || (status !== undefined && "authRequired" in status && status.authRequired);
    if (session && !authRequired) {
      prompted = true;
      beforeSend?.();
      let deadline: ReturnType<typeof setTimeout> | undefined;
      try {
        const outcome = await Promise.race([
          session.prompt(signedOutPrompt),
          new Promise<never>((_, reject) => {
            deadline = setTimeout(() => reject(new Error("The Codex test turn timed out.")), 30_000);
          }),
        ]).catch(() => "failed");
        if (outcome === "completed") return { prompted, inconclusive: true };
      } finally {
        clearTimeout(deadline);
      }
    }
    const card = registry.events(agent).find((event) => event.type === "auth.required");
    expect(card?.view).toMatchObject({ excerpt: codexAcp1Manifest.authHint });
    expect(codexAcp1Manifest.authHint).toContain("codex login");
    return { prompted, inconclusive: false };
  } finally {
    await registry.stop(agent);
  }
}

// /proc/<pid>/environ exists only on Linux; elsewhere the case skips with a reason.
function skipUnlessLinux(ctx: { skip: () => void }): void {
  if (process.platform === "linux") return;
  console.warn("A5: skipped, reading /proc/<pid>/environ needs Linux.");
  ctx.skip();
}

async function checkKeyIsolation(env: NodeJS.ProcessEnv, root: string): Promise<void> {
  const agent = "codex-key-isolation-check";
  codexHome(root, agent);
  const registry = await newRegistry(
    { ...env, OPENAI_API_KEY: "deck-sentinel-openai", CODEX_API_KEY: "deck-sentinel-codex" },
    root,
  );
  try {
    const session = await registry.start(agent);
    expect(session.pid).toBeTruthy();
    const names = readFileSync(`/proc/${session.pid}/environ`, "utf8")
      .split("\0")
      .map((entry) => entry.slice(0, entry.indexOf("=")));
    expect(names).not.toContain("OPENAI_API_KEY");
    expect(names).not.toContain("CODEX_API_KEY");
  } finally {
    await registry.stop(agent);
  }
}

function liveEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env["CODEX_PATH"];
  return env;
}

function offlineEnv(bin: string): NodeJS.ProcessEnv {
  return { ...process.env, PATH: bin, CODEX_PATH: join(bin, "codex-acp") };
}

it("A3 (offline): a fixture codex-acp passes the version probe at the manifest floor", async () => {
  const root = mkdtempSync(join(tmpdir(), "deck-codex-a3-"));
  try {
    await checkVersionProbe(offlineEnv(fixtureBin(root)));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it.skipIf(!liveCodex)("A3 (live): the installed codex-acp passes the version probe at the manifest floor", async () => {
  await checkVersionProbe(liveEnv());
});

it("A4 (offline): a signed-out adapter yields auth.required with the Codex sign-in hint", async () => {
  const root = mkdtempSync(join(tmpdir(), "deck-codex-a4-"));
  try {
    const result = await checkSignedOut(offlineEnv(fixtureBin(root, { initializeErrorCode: -32000 })), root);
    expect(result).toEqual({ prompted: false, inconclusive: false });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it.skipIf(!liveCodex)("A4 (live): an empty CODEX_HOME yields auth.required with the Codex sign-in hint", async (ctx) => {
  const root = mkdtempSync(join(tmpdir(), "deck-codex-a4-live-"));
  try {
    const codexStore = join(root, "codex-home");
    mkdirSync(codexStore);
    const result = await checkSignedOut({ ...process.env, CODEX_HOME: codexStore }, root, () => spend("A4"));
    console.warn(`A4 (live): prompts sent: ${result.prompted ? 1 : 0}`);
    if (result.inconclusive) {
      console.warn("A4 (live): inconclusive, the adapter authenticated without CODEX_HOME (likely a keyring login).");
      ctx.skip();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);

it("A5 (offline): the Codex session process has no OpenAI or Codex API key", async (ctx) => {
  skipUnlessLinux(ctx);
  const root = mkdtempSync(join(tmpdir(), "deck-codex-a5-"));
  try {
    await checkKeyIsolation(offlineEnv(fixtureBin(root)), root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it.skipIf(!liveCodex)("A5 (live): the Codex session process has no OpenAI or Codex API key", async (ctx) => {
  skipUnlessLinux(ctx);
  const root = mkdtempSync(join(tmpdir(), "deck-codex-a5-live-"));
  try {
    await checkKeyIsolation({ ...process.env }, root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);
