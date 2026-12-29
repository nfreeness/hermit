/**
 * Where the page's server lives.
 *
 * The document origin is the default: browsers, phones and the desktop shell
 * (whose window is served from APP_ORIGIN) all talk to one origin. A shell may
 * instead hand the page a different server origin explicitly:
 *
 * 1. `window.hermitMobile.serverOrigin`: reserved for a future phone shell that
 *    serves the UI locally. Current shells do not provide it, so the optional
 *    field is only read when it exists and is valid.
 * 2. `window.hermitDesktop?.serverOrigin`: local-UI desktop shells provide it
 *    (Vite dev and older shells omit it and stay on `location.origin`).
 * 3. `location.origin`.
 *
 * Only a single-slash root path is joined to the base; absolute URLs,
 * protocol-relative URLs, `blob:`, `data:` and empty strings pass through.
 * An explicit value that is present but not an http(s) origin is reported once
 * and falls back to the document origin.
 */

export type ServerBaseSource = 'mobile' | 'desktop' | 'document';

export interface ServerBase {
  /** Normalized origin without a trailing slash; empty without a document origin. */
  readonly origin: string;
  /** Join a root-relative request path to the server origin. */
  url(path: string): string;
  /** Resolve a server-returned asset URL (attachment, file image, icon, export stream). */
  assetUrl(url: string): string;
  /** Build a WebSocket URL from a root-relative path and query, mapping http(s) to ws(s). */
  wsUrl(pathAndQuery: string): string;
}

export interface ServerBaseInput {
  mobileOrigin?: unknown;
  desktopOrigin?: unknown;
  documentOrigin?: unknown;
}

export interface ServerBaseResolution {
  base: ServerBase;
  source: ServerBaseSource | 'none';
  /** Explicit source whose value was present but invalid; the base fell back to documentOrigin. */
  invalidSource: ServerBaseSource | null;
}

/** Return an http(s) origin without path/query/hash/userinfo, or null for anything else. */
export function normalizeServerOrigin(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || /\s/.test(trimmed) || trimmed.includes('\\')) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password) return null;
  if (parsed.pathname !== '/' || parsed.search || parsed.hash) return null;
  return parsed.origin;
}

function isRootRelative(value: string): boolean {
  return value.startsWith('/') && !value.startsWith('//');
}

function joinRootRelative(origin: string, path: string): string {
  if (!origin || !isRootRelative(path)) return path;
  return `${origin}${path}`;
}

function toWebSocketUrl(url: string): string {
  if (/^https:\/\//i.test(url)) return `wss://${url.slice(8)}`;
  if (/^http:\/\//i.test(url)) return `ws://${url.slice(7)}`;
  return url;
}

function buildWebSocketUrl(origin: string, pathAndQuery: string): string {
  if (isRootRelative(pathAndQuery)) {
    if (!origin) return pathAndQuery;
    const wsOrigin = origin.startsWith('https:') ? `wss:${origin.slice(6)}` : `ws:${origin.slice(5)}`;
    return `${wsOrigin}${pathAndQuery}`;
  }
  return toWebSocketUrl(pathAndQuery);
}

/** Pure base factory; an invalid or empty origin yields a pass-through base. */
export function createServerBase(origin: string): ServerBase {
  const base = normalizeServerOrigin(origin) ?? '';
  return {
    origin: base,
    url: (path) => joinRootRelative(base, path),
    assetUrl: (url) => joinRootRelative(base, url),
    wsUrl: (pathAndQuery) => buildWebSocketUrl(base, pathAndQuery),
  };
}

type Candidate = { kind: 'absent' } | { kind: 'valid'; origin: string } | { kind: 'invalid' };

function classifyCandidate(value: unknown): Candidate {
  if (value === undefined || value === null) return { kind: 'absent' };
  if (typeof value === 'string') {
    if (!value.trim()) return { kind: 'absent' };
    const origin = normalizeServerOrigin(value);
    return origin ? { kind: 'valid', origin } : { kind: 'invalid' };
  }
  return { kind: 'invalid' };
}

function documentBase(value: unknown): { base: ServerBase; invalid: boolean } {
  const candidate = classifyCandidate(value);
  if (candidate.kind === 'valid') {
    const base = createServerBase(candidate.origin);
    // Same-origin browser assets (images, downloads) keep root-relative URLs:
    // the document already resolves them against the server origin.
    return { base: { ...base, assetUrl: (url) => url }, invalid: false };
  }
  return { base: createServerBase(''), invalid: candidate.kind === 'invalid' };
}

/** Pure resolution used by the singleton and by tests. */
export function resolveServerBase(input: ServerBaseInput = {}): ServerBaseResolution {
  for (const [source, value] of [
    ['mobile', input.mobileOrigin],
    ['desktop', input.desktopOrigin],
  ] as const) {
    const candidate = classifyCandidate(value);
    if (candidate.kind === 'valid') {
      return { base: createServerBase(candidate.origin), source, invalidSource: null };
    }
    if (candidate.kind === 'invalid') {
      const fallback = documentBase(input.documentOrigin);
      return { base: fallback.base, source: fallback.base.origin ? 'document' : 'none', invalidSource: source };
    }
  }
  const fallback = documentBase(input.documentOrigin);
  return {
    base: fallback.base,
    source: fallback.base.origin ? 'document' : 'none',
    invalidSource: fallback.invalid ? 'document' : null,
  };
}

type InvalidReporter = (source: ServerBaseSource) => void;

let invalidReporter: InvalidReporter | null = null;
const pendingInvalid = new Set<ServerBaseSource>();
let activeBase: ServerBase | null = null;

function emitInvalid(source: ServerBaseSource): void {
  if (invalidReporter) invalidReporter(source);
  else pendingInvalid.add(source);
}

/** Wire invalid-base reporting to the client diagnostics log once at startup. */
export function setServerBaseInvalidReporter(reporter: InvalidReporter): void {
  invalidReporter = reporter;
  for (const source of pendingInvalid) reporter(source);
  pendingInvalid.clear();
}

function readWindowInput(): ServerBaseInput {
  if (typeof window === 'undefined') {
    const locationOrigin = typeof location !== 'undefined' ? (location as { origin?: unknown }).origin : undefined;
    return { documentOrigin: locationOrigin };
  }
  const host = window as unknown as {
    location?: { origin?: unknown };
    hermitMobile?: { serverOrigin?: unknown };
    hermitDesktop?: { serverOrigin?: unknown };
  };
  const locationOrigin =
    host.location?.origin ?? (typeof location !== 'undefined' ? (location as { origin?: unknown }).origin : undefined);
  return {
    mobileOrigin: host.hermitMobile?.serverOrigin,
    desktopOrigin: host.hermitDesktop?.serverOrigin,
    documentOrigin: locationOrigin,
  };
}

function current(): ServerBase {
  if (activeBase) return activeBase;
  const resolution = resolveServerBase(readWindowInput());
  activeBase = resolution.base;
  if (resolution.invalidSource) emitInvalid(resolution.invalidSource);
  return activeBase;
}

export function serverUrl(path: string): string {
  return current().url(path);
}

export function serverAssetUrl(url: string): string {
  return current().assetUrl(url);
}

export function serverWsUrl(pathAndQuery: string): string {
  return current().wsUrl(pathAndQuery);
}

export function serverOrigin(): string {
  return current().origin;
}

/** Test hook: replace the cached base without re-reading the window. */
export function setServerBaseForTests(origin: string | null): void {
  activeBase = origin === null ? null : createServerBase(origin);
}

/** Test hook: clear the cached base, pending reports and reporter. */
export function resetServerBaseForTests(): void {
  activeBase = null;
  pendingInvalid.clear();
  invalidReporter = null;
}
