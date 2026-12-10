#!/usr/bin/env node
/**
 * licence-gate: fail CI while the LICENSE copyright holder is a placeholder.
 *
 * The licence is Apache-2.0. The gate fails if the LICENSE file is missing, is
 * not the Apache text, or still carries the placeholder in place of a real
 * copyright holder.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const LICENSE_PATH = path.join(REPO_ROOT, "LICENSE");
const PLACEHOLDER = "COMPANY-REGISTERED-NAME-PLACEHOLDER";

if (!fs.existsSync(LICENSE_PATH)) {
  console.error("licence-gate: LICENSE is missing from the repository root.");
  process.exit(1);
}

const text = fs.readFileSync(LICENSE_PATH, "utf8");

if (!text.includes("Apache License")) {
  console.error("licence-gate: LICENSE does not appear to be the Apache-2.0 text.");
  process.exit(1);
}

if (text.includes(PLACEHOLDER)) {
  console.error(
    [
      "licence-gate: the LICENSE copyright holder is still the placeholder.",
      "",
      "Needed: replace the token " + PLACEHOLDER + " in LICENSE with the",
      "name of the copyright holder.",
      "",
      "This failure is deliberate: the legal detail must block the pipeline",
      "rather than sit in a TODO, because it becomes very expensive to",
      "correct after the first external contribution.",
    ].join("\n"),
  );
  process.exit(1);
}

console.log("licence-gate: LICENSE has a real copyright holder.");
