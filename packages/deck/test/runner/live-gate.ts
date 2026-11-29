import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const SEND_CAP = 12;

// A live case runs only when its flag is "1" and never under CI.
export function live(flag: string): boolean {
  return process.env[flag] === "1" && !process.env["CI"];
}

// Counts one live send against the cap, throwing before the send once the cap is reached. Delete the ledger to reset it.
export function spend(label: string, ledger = join(homedir(), ".cache", "deck-live-sends")): void {
  let used = 0;
  try {
    used = readFileSync(ledger, "utf8").split("\n").filter((line) => line.trim() !== "").length;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  if (used >= SEND_CAP) {
    throw new Error(`Live send cap of ${SEND_CAP} reached (${used} recorded in ${ledger}); delete the file to reset.`);
  }
  mkdirSync(dirname(ledger), { recursive: true });
  appendFileSync(ledger, `${new Date().toISOString()} ${label}\n`);
}
