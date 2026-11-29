import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { live, spend } from "./live-gate.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

function ledgerWith(lines: number): { root: string; ledger: string } {
  const root = mkdtempSync(join(tmpdir(), "deck-live-gate-"));
  const ledger = join(root, "sends");
  writeFileSync(ledger, Array.from({ length: lines }, (_, i) => `t${i} x\n`).join(""));
  return { root, ledger };
}

it("A6 (offline): spend refuses before the send once the ledger holds 12 sends", () => {
  const { root, ledger } = ledgerWith(12);
  try {
    const session = { prompt: vi.fn() };
    expect(() => {
      spend("x", ledger);
      session.prompt("p");
    }).toThrow(/cap of 12/);
    expect(session.prompt).not.toHaveBeenCalled();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("A6 (offline): spend records a send and returns below the cap", () => {
  const { root, ledger } = ledgerWith(11);
  try {
    spend("x", ledger);
    expect(readFileSync(ledger, "utf8").trim().split("\n")).toHaveLength(12);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("A6 (offline): live is false under CI even with the flag set", () => {
  vi.stubEnv("DECK_LIVE_CODEX_ACP", "1");
  vi.stubEnv("CI", "true");
  expect(live("DECK_LIVE_CODEX_ACP")).toBe(false);
  vi.stubEnv("CI", "");
  expect(live("DECK_LIVE_CODEX_ACP")).toBe(true);
});
