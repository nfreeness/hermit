import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { audit, createSourceThrottle } from './audit.js';
import { publicMode } from './public-access.js';

/**
 * One-time pairing codes.
 *
 * The bootstrap secret has to be short enough to type on a phone, which means
 * low entropy (6 digits ≈ 20 bits). Everything else is shaped around that:
 * five minutes, one code at a time, one use, a hard attempt cap per code and a
 * rate limit per source. A code lives in memory only — a restart invalidates
 * it, which is the right failure.
 */
const TTL_MS = 5 * 60 * 1000;
const CODE_PATTERN = /^\d{6}$/;
/** 128 bits, URL-safe: it rides in a QR code, not in a typed field. */
const SECRET_PATTERN = /^[A-Za-z0-9_-]{16,64}$/;

/** Wrong guesses that kill the code outright, however fast they arrive. */
const MAX_ATTEMPTS = 10;
/** Attempts allowed per source address, over a sliding window. */
const WINDOW_MS = 60_000;
const MAX_PER_WINDOW = 10;
const MAX_TRACKED_SOURCES = 200;

interface PendingCode {
  code: string;
  secret: string;
  expiresAt: number;
  attempts: number;
}

let pending: PendingCode | null = null;
const sourceAttempts = new Map<string, number[]>();

interface PairingCode {
  code: string;
  /**
   * A second factor that only the QR code carries. When the instance is
   * reachable from the public internet, 20 bits of code alone is not enough:
   * anyone can guess it, and every wrong guess from any address would kill the
   * owner's code. The secret cannot be brute-forced, and failing it does not
   * touch the code's attempt counter.
   */
  secret: string;
  /** Grouped for reading: `123 456`. */
  formatted: string;
  /**
   * When the code was minted, server clock. The settings page uses it to tell
   * which device row came from this code, without racing a device-list read.
   */
  createdAt: string;
  expiresAt: string;
}

type PairingResult = { ok: true } | { ok: false; reason: 'invalid' | 'throttled' };

/** Six digits, grouped for reading; the wire form is always `123456`. */
export function formatPairingCode(code: string): string {
  return `${code.slice(0, 3)} ${code.slice(3)}`;
}

/** True while a code alone must not be accepted (public entry is live). */
export function pairingRequiresSecret(): boolean {
  return publicMode();
}

/** A new code replaces the old one: at most one is ever live. */
export function createPairingCode(): PairingCode {
  const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
  const secret = randomBytes(16).toString('base64url');
  const now = Date.now();
  const expiresAt = now + TTL_MS;
  pending = { code, secret, expiresAt, attempts: 0 };
  return {
    code,
    secret,
    formatted: formatPairingCode(code),
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(expiresAt).toISOString(),
  };
}

export function clearPairingCode(): void {
  pending = null;
}

function throttled(source: string | null | undefined): boolean {
  const key = source ?? 'unknown';
  const now = Date.now();
  const recent = (sourceAttempts.get(key) ?? []).filter((at) => now - at < WINDOW_MS);
  // Re-insert on every touch so the eviction below drops the least recently
  // used source. Otherwise a flood of one-off addresses evicts the owner's
  // entry and hands them a fresh window.
  sourceAttempts.delete(key);
  if (recent.length >= MAX_PER_WINDOW) {
    sourceAttempts.set(key, recent);
    return true;
  }
  recent.push(now);
  sourceAttempts.set(key, recent);
  if (sourceAttempts.size > MAX_TRACKED_SOURCES) {
    const oldest = sourceAttempts.keys().next().value;
    if (oldest) sourceAttempts.delete(oldest);
  }
  return false;
}

function sameCode(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Hash both sides: the secret is longer, but the same length leak applies. */
function sameSecret(left: string, right: string): boolean {
  const a = createHash('sha256').update(left).digest();
  const b = createHash('sha256').update(right).digest();
  return timingSafeEqual(a, b);
}

/**
 * One audit line per source per minute. A failed pairing is not a security
 * event worth a line each: an unauthenticated caller could otherwise rotate
 * the 2MB audit log and push out the entries that matter.
 */
const FAILURE_LOG_MS = 60_000;
const throttleFailure = createSourceThrottle('pair.failed', FAILURE_LOG_MS);

function noteFailure(source: string | null | undefined, reason: string): void {
  throttleFailure(source, { reason });
}

/**
 * Wrong or missing secrets share the failure bucket's one-minute window. A
 * correct secret must always proceed, but a public caller can otherwise write
 * one audit line per second and rotate the 2MB log out from under the owner.
 */
const throttleSecretFailure = createSourceThrottle('pair.secret_failed', FAILURE_LOG_MS);

export function noteSecretFailure(source: string | null | undefined, reason: string): void {
  throttleSecretFailure(source, { reason });
}

/**
 * Check a code. Success consumes it by default; a wrong guess counts against
 * both the code and the source. Every failure is reported the same way.
 *
 * `consume: false` exists for the one caller that has more work to do before
 * the code is spent (creating the device record). That work is asynchronous,
 * so the route holds a single-flight latch between the check and
 * `consumePairingCode()`; if saving fails, the owner can retry the same code
 * instead of minting a new one.
 */
export function verifyPairingCode(
  raw: unknown,
  source: string | null | undefined,
  options: { consume?: boolean; secret?: unknown; requireSecret?: boolean } = {},
): PairingResult {
  const code = typeof raw === 'string' ? raw.replace(/\s+/g, '') : '';
  if (!pending || Date.now() > pending.expiresAt) {
    pending = null;
    noteFailure(source, 'invalid');
    return { ok: false, reason: 'invalid' };
  }

  // The secret is checked before the code and never charges it. Otherwise a
  // stranger who cannot guess the secret would still kill the owner's code by
  // sending ten wrong 6-digit guesses from anywhere on the internet.
  if (options.requireSecret) {
    const secret = options.secret;
    if (typeof secret !== 'string' || !secret) {
      noteSecretFailure(source, 'missing');
      return { ok: false, reason: 'invalid' };
    }
    if (!SECRET_PATTERN.test(secret)) {
      noteSecretFailure(source, 'malformed');
      return { ok: false, reason: 'invalid' };
    }
    if (!sameSecret(secret, pending.secret)) {
      noteSecretFailure(source, 'wrong');
      return { ok: false, reason: 'invalid' };
    }
  }

  // Malformed input is not a guess: it can never match, so it must not burn
  // the code's attempts either. Otherwise ten junk requests from anyone on the
  // tailnet would cancel the code the owner is looking at.
  if (!CODE_PATTERN.test(code)) {
    noteFailure(source, 'malformed');
    return { ok: false, reason: 'invalid' };
  }

  // Charge the source only for a well-formed guess: that is the only request
  // that can brute-force 20 bits. Charging junk too would let a stranger on
  // the same address lock the owner out of their own code by fat-fingering or
  // by flooding — and the owner's correct code would then read "expired".
  if (throttled(source)) {
    noteFailure(source, 'throttled');
    return { ok: false, reason: 'throttled' };
  }

  if (!sameCode(code, pending.code)) {
    pending.attempts += 1;
    if (pending.attempts >= MAX_ATTEMPTS) {
      pending = null;
      // A state change, always worth a line.
      audit('pair.failed', { address: source ?? null, reason: 'exhausted' });
    } else {
      noteFailure(source, 'wrong');
    }
    return { ok: false, reason: 'invalid' };
  }

  if (options.consume !== false) pending = null;
  return { ok: true };
}

/** Spend the code that `verifyPairingCode(..., { consume: false })` accepted. */
export function consumePairingCode(): void {
  pending = null;
}
