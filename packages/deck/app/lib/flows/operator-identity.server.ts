/**
 * operator-identity.server.ts - Verified operator seam for Deck Flows standing approval (slice 6 G3).
 *
 * Grant creation and revocation, start-under-grant, and answers to grant-run gates are refused
 * unless verifyOperatorRequest mints a VerifiedOperator for that exact operation. Nothing a
 * caller sends is proof of a person: a body `actorId`, a loopback socket and a same-origin
 * header are each necessary at most, never sufficient. The stamped identity is server-owned.
 *
 * The boundary below ALWAYS holds, whether or not same-user confirmation is enabled:
 * - remote callers (any non-loopback socket, or any request carrying forwarding headers),
 * - cross-origin callers (no Origin, Sec-Fetch-Site other than same-origin, or a foreign Host),
 * - Deck-launched runtimes (a probe maps the loopback peer to its process; unknown fails closed).
 *
 * Same-user confirmation (on by default; DECK_FLOWS_GRANT_CONFIRMATION=0 turns it off) adds a
 * per-operation out-of-band code for grant creation: the code is bound to a digest of the exact
 * operation, single-use and short-lived, and is delivered outside the HTTP response (the local
 * verifier writes it to the Deck server's console). Turning it off accepts the same-user OS shell
 * limit: any process running as the operator's OS user can forge browser headers from loopback
 * and read the operator's files, so without the out-of-band code such a process that escapes the
 * runtime probe could create a grant. That limit is outside the flows threat model (see
 * store.server.ts) and is the reason confirmation is on by default.
 *
 * ASCII only - no em-dashes.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { AppLoadContext } from "react-router";
import { canWriteFromRequest, isDirectLoopback } from "../request-origin.server.js";
import { FlowIdRegex } from "./types.js";

export type FlowOperatorOperation = "grant_create" | "grant_revoke" | "start_under_grant" | "grant_gate_answer";

export type OperatorRefusal =
  | "remote"
  | "cross_origin"
  | "deck_runtime"
  | "confirmation_required"
  | "confirmation_failed"
  | "not_verified";

export class OperatorVerificationError extends Error {
  constructor(
    public readonly reason: OperatorRefusal,
    public readonly challengeId?: string,
  ) {
    super(
      reason === "confirmation_required"
        ? "Confirm this operation with the code shown on the Deck server console."
        : `A verified operator is required (${reason}).`,
    );
    this.name = "OperatorVerificationError";
  }
}

/** Out-of-band, per-operation confirmation. Implementations must never return the code to the caller. */
export interface OperatorVerifier {
  readonly id: string;
  issue(params: { operation: FlowOperatorOperation; digest: string }): { challengeId: string };
  confirm(params: { operation: FlowOperatorOperation; digest: string; challengeId: string; code: string }): boolean;
}

export type RuntimeCallerVerdict = "deck_runtime" | "not_runtime" | "unknown";

/** Classifies the process on the other end of a loopback request. */
export interface RuntimeCallerProbe {
  classify(request: Request, context: AppLoadContext | undefined): RuntimeCallerVerdict;
}

export interface OperatorIdentityConfig {
  /** Per-operation out-of-band confirmation for grant creation (default on). */
  confirmGrantCreation: boolean;
  verifier: OperatorVerifier;
  probe: RuntimeCallerProbe;
  /** Server-owned identity stamped on verified actions; never taken from the request. */
  operatorId: string;
}

export interface VerifiedOperator {
  readonly operatorId: string;
  readonly operation: FlowOperatorOperation;
  readonly via: "confirmed" | "boundary";
}

const VERIFIED_TTL_MS = 60_000;
const minted = new WeakMap<VerifiedOperator, { digest: string; expiresAt: number; used: boolean }>();

/** Environment markers Deck sets on runtimes it launches. */
export const DECK_RUNTIME_ENV_MARKERS = ["DECK_PTY_SESSION_ID"] as const;

let activeConfig: OperatorIdentityConfig | undefined;

function defaultConfig(): OperatorIdentityConfig {
  return {
    confirmGrantCreation: process.env["DECK_FLOWS_GRANT_CONFIRMATION"] !== "0",
    verifier: createLocalConsoleVerifier(),
    probe: createProcRuntimeProbe(),
    operatorId: "operator-1",
  };
}

export function getOperatorIdentityConfig(): OperatorIdentityConfig {
  activeConfig ??= defaultConfig();
  return activeConfig;
}

/** Swap the verifier, probe or confirmation setting (server configuration and tests). */
export function configureOperatorIdentity(overrides: Partial<OperatorIdentityConfig>): void {
  const next = { ...getOperatorIdentityConfig(), ...overrides };
  if (!FlowIdRegex.test(next.operatorId)) throw new Error("operatorId must be a bounded identifier");
  activeConfig = next;
}

export function resetOperatorIdentity(): void {
  activeConfig = undefined;
}

function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const rec = value as Record<string, unknown>;
  return `{${Object.keys(rec).sort().filter((k) => rec[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${canonical(rec[k])}`).join(",")}}`;
}

/** Digest of the exact operation a verification is bound to (operation kind plus its fields). */
export function operatorDigest(operation: FlowOperatorOperation, fields: Record<string, unknown>): string {
  return crypto.createHash("sha256").update(canonical({ operation, fields })).digest("hex");
}

/**
 * The boundary that holds regardless of the confirmation setting. Returns the refusal, or null.
 */
export function classifyOperatorRequest(
  request: Request,
  context: AppLoadContext | undefined,
  probe: RuntimeCallerProbe,
): OperatorRefusal | null {
  if (!isDirectLoopback(request, context as AppLoadContext)) return "remote";
  const origin = request.headers.get("origin");
  const site = request.headers.get("sec-fetch-site");
  if (origin === null || site !== "same-origin" || !canWriteFromRequest(request, context as AppLoadContext)) {
    return "cross_origin";
  }
  if (probe.classify(request, context) !== "not_runtime") return "deck_runtime";
  return null;
}

/**
 * Verify the operator for one exact operation. Throws OperatorVerificationError on refusal. For
 * grant creation with confirmation enabled, a call without a confirmation issues a challenge
 * (reason `confirmation_required`, carrying the challenge ID) and the code goes out of band.
 */
export function verifyOperatorRequest(params: {
  request: Request;
  context: AppLoadContext | undefined;
  operation: FlowOperatorOperation;
  fields: Record<string, unknown>;
  confirmation?: { challengeId: string; code: string };
}): VerifiedOperator {
  const config = getOperatorIdentityConfig();
  const refusal = classifyOperatorRequest(params.request, params.context, config.probe);
  if (refusal) throw new OperatorVerificationError(refusal);

  const digest = operatorDigest(params.operation, params.fields);
  let via: VerifiedOperator["via"] = "boundary";
  if (params.operation === "grant_create" && config.confirmGrantCreation) {
    if (!params.confirmation) {
      const { challengeId } = config.verifier.issue({ operation: params.operation, digest });
      throw new OperatorVerificationError("confirmation_required", challengeId);
    }
    const ok = config.verifier.confirm({
      operation: params.operation,
      digest,
      challengeId: params.confirmation.challengeId,
      code: params.confirmation.code,
    });
    if (!ok) throw new OperatorVerificationError("confirmation_failed");
    via = "confirmed";
  }

  const operator: VerifiedOperator = Object.freeze({ operatorId: config.operatorId, operation: params.operation, via });
  minted.set(operator, { digest, expiresAt: Date.now() + VERIFIED_TTL_MS, used: false });
  return operator;
}

/**
 * Consume a VerifiedOperator for one exact operation. Only objects minted above pass; a forged
 * object, a body actorId or a token minted for another operation or other fields is refused.
 */
export function consumeVerifiedOperator(
  operator: unknown,
  operation: FlowOperatorOperation,
  fields: Record<string, unknown>,
): VerifiedOperator {
  const meta = operator && typeof operator === "object" ? minted.get(operator as VerifiedOperator) : undefined;
  const verified = operator as VerifiedOperator;
  if (!meta || meta.used || Date.now() > meta.expiresAt || verified.operation !== operation ||
      meta.digest !== operatorDigest(operation, fields)) {
    throw new OperatorVerificationError("not_verified");
  }
  meta.used = true;
  return verified;
}

/**
 * Local out-of-band verifier: writes a short single-use code for the exact operation digest to the
 * Deck server's console (stderr by default), never into the HTTP response.
 */
export function createLocalConsoleVerifier(options?: {
  deliver?: (line: string) => void;
  ttlMs?: number;
  maxAttempts?: number;
}): OperatorVerifier {
  const deliver = options?.deliver ?? ((line: string) => { process.stderr.write(`${line}\n`); });
  const ttlMs = options?.ttlMs ?? 5 * 60_000;
  const maxAttempts = options?.maxAttempts ?? 5;
  const challenges = new Map<string, {
    operation: FlowOperatorOperation; digest: string; codeHash: Buffer; expiresAt: number; attempts: number;
  }>();
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const hashCode = (code: string) => crypto.createHash("sha256").update(code.trim().toUpperCase()).digest();
  return {
    id: "local-console",
    issue({ operation, digest }) {
      const now = Date.now();
      for (const [id, c] of challenges) if (c.expiresAt <= now) challenges.delete(id);
      const challengeId = `chl_${crypto.randomBytes(12).toString("hex")}`;
      const bytes = crypto.randomBytes(8);
      const code = Array.from(bytes, (b) => alphabet[b % alphabet.length]).join("");
      challenges.set(challengeId, { operation, digest, codeHash: hashCode(code), expiresAt: now + ttlMs, attempts: 0 });
      deliver(`[deck flows] confirm ${operation} ${digest.slice(0, 12)} with code ${code} (challenge ${challengeId})`);
      return { challengeId };
    },
    confirm({ operation, digest, challengeId, code }) {
      const c = challenges.get(challengeId);
      if (!c) return false;
      c.attempts += 1;
      if (c.expiresAt <= Date.now() || c.attempts > maxAttempts || c.operation !== operation || c.digest !== digest) {
        if (c.expiresAt <= Date.now() || c.attempts > maxAttempts) challenges.delete(challengeId);
        return false;
      }
      const ok = crypto.timingSafeEqual(c.codeHash, hashCode(String(code)));
      if (ok) challenges.delete(challengeId);
      return ok;
    },
  };
}

function readProc(file: string): string | undefined {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

function validPort(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 65535;
}

/** Normalise an IP address to a comparable form: dotted IPv4, or eight expanded IPv6 groups. */
function normaliseAddress(raw: string): string | undefined {
  let addr = raw.trim().toLowerCase();
  if (addr.startsWith("::ffff:") && addr.includes(".")) addr = addr.slice("::ffff:".length);
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(addr)) return addr;
  if (!/^[0-9a-f:]+$/.test(addr)) return undefined;
  const halves = addr.split("::");
  if (halves.length > 2) return undefined;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
  const groups = [...head, ...Array<string>(Math.max(fill, 0)).fill("0"), ...tail];
  if (groups.length !== 8 || groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return undefined;
  const expanded = groups.map((g) => g.padStart(4, "0"));
  // An IPv4-mapped IPv6 address compares as its IPv4 form.
  if (expanded.slice(0, 5).every((g) => g === "0000") && expanded[5] === "ffff") {
    const n = parseInt(expanded[6]! + expanded[7]!, 16);
    return [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join(".");
  }
  return expanded.join(":");
}

/** Decode a /proc/net/tcp{,6} `ADDR:PORT` column (host byte order words) to address and port. */
function decodeProcEndpoint(col: string | undefined): { address: string; port: number } | undefined {
  const [hex, portHex] = (col ?? "").split(":");
  if (!hex || !portHex || !/^[0-9A-Fa-f]+$/.test(hex) || !/^[0-9A-Fa-f]{4}$/.test(portHex)) return undefined;
  const port = parseInt(portHex, 16);
  const bytes: number[] = [];
  if (hex.length !== 8 && hex.length !== 32) return undefined;
  for (let w = 0; w < hex.length; w += 8) {
    const word = hex.slice(w, w + 8);
    for (let i = 6; i >= 0; i -= 2) bytes.push(parseInt(word.slice(i, i + 2), 16));
  }
  const text = bytes.length === 4
    ? bytes.join(".")
    : Array.from({ length: 8 }, (_, i) => ((bytes[2 * i]! << 8) | bytes[2 * i + 1]!).toString(16)).join(":");
  const address = normaliseAddress(text);
  return address ? { address, port } : undefined;
}

/**
 * Local Linux probe: find the caller's own socket in /proc/net/tcp{,6} by the complete accepted
 * tuple (the caller's address and port as the row's local endpoint, the server's address and
 * port as its remote endpoint), find every process holding that socket, and walk each one's
 * ancestry for a Deck runtime environment marker. Any gap (missing tuple, no /proc, no unique
 * socket, no owner, an unreadable or unparseable ancestor, or an ancestry walk that does not
 * reach init) is `unknown`, which the boundary refuses.
 */
export function createProcRuntimeProbe(options?: {
  procRoot?: string;
  markers?: readonly string[];
  /** The server's own uid (defaults to the process uid); only same-user processes can be runtimes. */
  serverUid?: number;
}): RuntimeCallerProbe {
  const procRoot = options?.procRoot ?? "/proc";
  const markers = options?.markers ?? DECK_RUNTIME_ENV_MARKERS;
  const serverUid = options?.serverUid ?? process.getuid?.();

  /** The real uid from /proc/<pid>/status (readable for every process), or undefined. */
  const ownerUid = (pid: string): number | undefined => {
    const status = readProc(path.join(procRoot, pid, "status"));
    const match = status ? /^Uid:\s+(\d+)/m.exec(status) : null;
    return match ? Number(match[1]) : undefined;
  };

  const classifyPid = (start: string): RuntimeCallerVerdict => {
    let pid = start;
    for (let depth = 0; depth < 64; depth++) {
      const environ = readProc(path.join(procRoot, pid, "environ"));
      if (environ === undefined) {
        // A process owned by another user (a privileged session manager, or a `sudo` child of a
        // runtime) has an unreadable environment. Deck launches runtimes as the server's own user,
        // so a verified foreign owner cannot carry the marker itself: skip only its marker check
        // and keep walking, so a marked ancestor above it is still found. An unreadable same-user
        // or unverifiable process fails closed.
        const uid = ownerUid(pid);
        if (serverUid === undefined || uid === undefined || uid === serverUid) return "unknown";
      } else if (environ.split("\0").some((entry) => markers.some((m) => entry.startsWith(`${m}=`)))) {
        return "deck_runtime";
      }
      const stat = readProc(path.join(procRoot, pid, "stat"));
      const close = stat?.lastIndexOf(")") ?? -1;
      const parent = stat && close >= 0 ? stat.slice(close + 2).split(" ")[1] : undefined;
      if (!parent || !/^\d+$/.test(parent)) return "unknown";
      if (parent === "0") return "not_runtime";
      pid = parent;
    }
    return "unknown";
  };

  return {
    classify(_request, context) {
      const ctx = context as Record<string, unknown> | undefined;
      const peerPort = ctx?.["socketPort"];
      const localPort = ctx?.["socketLocalPort"];
      const peerAddress = typeof ctx?.["socketAddress"] === "string" ? normaliseAddress(ctx["socketAddress"]) : undefined;
      const localAddress = typeof ctx?.["socketLocalAddress"] === "string" ? normaliseAddress(ctx["socketLocalAddress"]) : undefined;
      if (!validPort(peerPort) || !validPort(localPort) || !peerAddress || !localAddress) return "unknown";

      const inodes = new Set<string>();
      for (const table of ["net/tcp", "net/tcp6"]) {
        const text = readProc(path.join(procRoot, table));
        if (!text) continue;
        for (const line of text.split("\n").slice(1)) {
          const cols = line.trim().split(/\s+/);
          if (cols.length < 10 || cols[3] !== "01" || !cols[9] || cols[9] === "0") continue;
          const own = decodeProcEndpoint(cols[1]);
          const other = decodeProcEndpoint(cols[2]);
          if (own?.port === peerPort && own.address === peerAddress && other?.port === localPort && other.address === localAddress) {
            inodes.add(cols[9]);
          }
        }
      }
      if (inodes.size !== 1) return "unknown";
      const target = `socket:[${[...inodes][0]}]`;

      let pids: string[];
      try {
        pids = fs.readdirSync(procRoot).filter((name) => /^\d+$/.test(name));
      } catch {
        return "unknown";
      }
      const owners = pids.filter((pid) => {
        let fds: string[];
        try {
          fds = fs.readdirSync(path.join(procRoot, pid, "fd"));
        } catch {
          return false;
        }
        return fds.some((fd) => {
          try {
            return fs.readlinkSync(path.join(procRoot, pid, "fd", fd)) === target;
          } catch {
            return false;
          }
        });
      });
      if (owners.length === 0) return "unknown";
      // A socket shared across processes (for example after fork) is classified by every holder.
      let verdict: RuntimeCallerVerdict = "not_runtime";
      for (const owner of owners) {
        const v = classifyPid(owner);
        if (v === "deck_runtime") return v;
        if (v === "unknown") verdict = "unknown";
      }
      return verdict;
    },
  };
}
