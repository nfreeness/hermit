/**
 * The phone's one-time pairing link.
 *
 * The code is 20 bits; the secret is 128 bits and only the QR code carries it.
 * Keeping the parsing pure makes the scan rules testable without a browser.
 */

/** 128 bits, URL-safe, exactly what the server mints. */
const SECRET_PATTERN = /^[A-Za-z0-9_-]{16,64}$/;
const CODE_PATTERN = /^\d{6}$/;

export interface PairLink {
  /** Six digits, or an empty string when the link carries no usable code. */
  code: string;
  /** The public-entry secret, or null when absent or malformed. */
  secret: string | null;
}

export function parsePairSearch(search: string): PairLink {
  const params = new URLSearchParams(search);
  const rawCode = params.get('code') ?? '';
  // Exactly six digits, like the server and the native apps: a link with
  // separators or other characters is a bad QR, not a prefix to clean up.
  const code = CODE_PATTERN.test(rawCode) ? rawCode : '';
  const raw = params.get('k') ?? '';
  // A malformed `k` is treated as absent: the server answers
  // `pair_secret_required` and the page can explain what to do.
  return { code, secret: SECRET_PATTERN.test(raw) ? raw : null };
}

/**
 * The URL a phone scans. `origin` is whatever the panel decided the phone
 * should use (the public entry wins when there is one); the code and secret
 * ride together so the phone never has to type either.
 */
export function pairUrlFor(origin: string | undefined, code: { code: string; secret?: string } | null): string | null {
  if (!origin || !code) return null;
  const base = `${origin.replace(/\/+$/, '')}/pair?code=${encodeURIComponent(code.code)}`;
  return code.secret ? `${base}&k=${encodeURIComponent(code.secret)}` : base;
}

/**
 * A link with a secret is an explicit scan: submit it even when this browser
 * already holds a token, because the user just pointed a camera at a code that
 * is meant to replace it. A bare six-digit code is typed, so an existing key
 * still deserves a click instead of a silent overwrite.
 */
export function shouldAutoSubmit(link: PairLink & { alreadyConnected: boolean }): boolean {
  if (!CODE_PATTERN.test(link.code)) return false;
  return link.secret !== null || !link.alreadyConnected;
}
