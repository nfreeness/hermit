import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import {
  cacheControlFor,
  contentSecurityPolicy,
  contentTypeFor,
  isPathInside,
  planAppRequest,
  securityHeaders,
  shellDelivery,
  type UiPathPlan,
} from '@hermit/web-shell';

/**
 * The desktop shell's bundled UI (`Resources/ui`, or `web/dist` in an
 * unpackaged local-UI run). It is served in-window from the server origin
 * (`APP_ORIGIN`) so the page keeps its same-origin API, WebSocket and storage
 * behavior; the real server's own `web/dist` is only for browsers and phones.
 */
export interface UiBundle {
  dir: string;
  realDir: string;
  indexHtml: string;
  shellCsp: string;
  plainCsp: string;
}

export type UiBundleInspection =
  | { ok: true; bundle: UiBundle }
  | { ok: false; dir: string; problem: 'missing' | 'invalid'; reason: string };

const inspectionFailure = (dir: string, problem: 'missing' | 'invalid', reason: string): UiBundleInspection => ({
  ok: false,
  dir,
  problem,
  reason,
});

/** Reject missing or damaged UI bundles before a window is ever created. */
export function inspectUiBundle(dir: string): UiBundleInspection {
  const resolved = path.resolve(dir);
  if (!existsSync(resolved)) return inspectionFailure(resolved, 'missing', 'ui_dir_missing');
  try {
    if (!statSync(resolved).isDirectory()) return inspectionFailure(resolved, 'missing', 'ui_dir_not_directory');
  } catch {
    return inspectionFailure(resolved, 'missing', 'ui_dir_unreadable');
  }
  const indexFile = path.join(resolved, 'index.html');
  if (!existsSync(indexFile)) return inspectionFailure(resolved, 'missing', 'index_missing');
  let indexHtml: string;
  try {
    indexHtml = readFileSync(indexFile, 'utf8');
  } catch {
    return inspectionFailure(resolved, 'invalid', 'index_unreadable');
  }
  if (!indexHtml.trim()) return inspectionFailure(resolved, 'invalid', 'index_empty');
  const assetsDir = path.join(resolved, 'assets');
  let assetEntries: string[];
  try {
    if (!statSync(assetsDir).isDirectory()) return inspectionFailure(resolved, 'invalid', 'assets_missing');
    assetEntries = readdirSync(assetsDir);
  } catch {
    return inspectionFailure(resolved, 'invalid', 'assets_missing');
  }
  if (assetEntries.length === 0) return inspectionFailure(resolved, 'invalid', 'assets_empty');
  let realDir: string;
  try {
    realDir = realpathSync(resolved);
  } catch {
    return inspectionFailure(resolved, 'invalid', 'dir_unreadable');
  }
  return {
    ok: true,
    bundle: {
      dir: resolved,
      realDir,
      indexHtml,
      // The desktop window always gets the plain shell: the dev wordmark and
      // DEV_CSP belong to the server's dev-supervisor UI only.
      shellCsp: shellDelivery(indexHtml, { dev: false }).csp,
      plainCsp: contentSecurityPolicy(),
    },
  };
}

export interface ServingModeOptions {
  packaged: boolean;
  env?: NodeJS.ProcessEnv;
}

export interface ServingMode {
  mode: 'vite' | 'local';
  viteUrl: string;
}

/**
 * Vite dev is only ever an unpackaged shell with `HERMIT_DESKTOP_URL` set.
 * The packaged app ignores the variable and always serves its bundled UI.
 */
export function servingModeFor(options: ServingModeOptions): ServingMode {
  const env = options.env ?? process.env;
  const raw = (env.HERMIT_DESKTOP_URL ?? '').trim();
  if (!options.packaged && raw) return { mode: 'vite', viteUrl: raw };
  return { mode: 'local', viteUrl: '' };
}

export interface UiDirectoryOptions {
  packaged: boolean;
  appPath: string;
  resourcesPath: string;
  env?: NodeJS.ProcessEnv;
}

/**
 * Packaged: fixed `Resources/ui` (no environment override — the trusted page
 * source must not be redirectable at runtime). Unpackaged local-UI mode:
 * `HERMIT_DESKTOP_UI_DIR`, else the repository's built `web/dist`.
 */
export function resolveUiDirectory(options: UiDirectoryOptions): string {
  if (options.packaged) return path.join(options.resourcesPath, 'ui');
  const env = options.env ?? process.env;
  const override = (env.HERMIT_DESKTOP_UI_DIR ?? '').trim();
  if (override) return path.resolve(override);
  return path.resolve(options.appPath, '..', 'web', 'dist');
}

export type ProxyFetch = (request: Request, init: { bypassCustomProtocolHandlers: boolean }) => Promise<Response>;

export const PROXY_FETCH_OPTIONS = { bypassCustomProtocolHandlers: true } as const;

/**
 * Hand a renderer request to the real server. `bypassCustomProtocolHandlers`
 * is essential: without it the same `http` handler would intercept its own
 * outbound fetch and recurse.
 */
export function fetchProxied(fetchImpl: ProxyFetch, request: Request): Promise<Response> {
  return fetchImpl(request, PROXY_FETCH_OPTIONS);
}

export type UiLogScalar = string | number | boolean;
export type UiLogEvent = (event: string, data: Record<string, UiLogScalar>) => void;

export interface UiHandlerOptions {
  bundle: UiBundle;
  appOrigin: string;
  fetch: ProxyFetch;
  log: UiLogEvent;
  now?: () => number;
  failureThrottleMs?: number;
}

const MAX_LOGGED_PATH = 300;

function errorCode(error: unknown): string {
  if (error && typeof error === 'object') {
    const record = error as { name?: unknown; code?: unknown; message?: unknown };
    if (typeof record.code === 'string' && record.code) return record.code;
    // Chromium's net.fetch reports `net::ERR_*` only in the message; keep that
    // stable token and never log the rest of the message or any URL.
    if (typeof record.message === 'string') {
      const netMatch = /^net::(ERR_[A-Z0-9_]+)/.exec(record.message);
      if (netMatch?.[1]) return `net::${netMatch[1]}`;
    }
    if (typeof record.name === 'string' && record.name && record.name !== 'Error') return record.name;
  }
  return typeof error === 'string' && error ? error.slice(0, 60) : 'fetch_failed';
}

/**
 * Build the `protocol.handle('http')` callback. The handler serves only
 * `appOrigin`'s bundled UI; API/WS paths and every non-GET/HEAD request are
 * forwarded unchanged to the server, and other origins pass through as well.
 */
export function createUiRequestHandler(options: UiHandlerOptions): (request: Request) => Promise<Response> {
  const { bundle, appOrigin, fetch: fetchImpl, log } = options;
  const now = options.now ?? Date.now;
  const throttleMs = options.failureThrottleMs ?? 5_000;
  const lastFailureAt = new Map<string, number>();

  const logRequestFailure = (pathname: string, status: number, reason: string): void => {
    const safePath = pathname.slice(0, MAX_LOGGED_PATH);
    const key = `${status}:${safePath}`;
    const at = now();
    const previous = lastFailureAt.get(key);
    if (previous !== undefined && at - previous < throttleMs) return;
    if (lastFailureAt.size > 200) lastFailureAt.clear();
    lastFailureAt.set(key, at);
    log('ui_request_failed', { path: safePath, status, reason });
  };

  const plain = (status: number, text: string): Response =>
    new Response(text, {
      status,
      headers: {
        ...securityHeaders(bundle.plainCsp),
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
      },
    });

  const htmlResponse = (html: string, method: string): Response => {
    const body = new TextEncoder().encode(html);
    return new Response(method === 'HEAD' ? null : body, {
      status: 200,
      headers: {
        ...securityHeaders(bundle.shellCsp),
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': String(body.byteLength),
        'Cache-Control': 'no-cache',
      },
    });
  };

  const serveLocalFile = (plan: Extract<UiPathPlan, { action: 'file' }>, method: string): Response => {
    const candidate = path.resolve(bundle.realDir, ...plan.relativePath.split('/'));
    if (!isPathInside(bundle.realDir, candidate)) {
      logRequestFailure(`/${plan.relativePath}`, 404, 'outside_root');
      return plain(404, 'Not Found');
    }
    let realFile: string;
    try {
      realFile = realpathSync(candidate);
    } catch {
      logRequestFailure(`/${plan.relativePath}`, 404, 'not_found');
      return plain(404, 'Not Found');
    }
    if (!isPathInside(bundle.realDir, realFile)) {
      logRequestFailure(`/${plan.relativePath}`, 404, 'outside_root');
      return plain(404, 'Not Found');
    }
    let stat;
    try {
      stat = statSync(realFile);
    } catch {
      logRequestFailure(`/${plan.relativePath}`, 404, 'unreadable');
      return plain(404, 'Not Found');
    }
    if (!stat.isFile()) {
      logRequestFailure(`/${plan.relativePath}`, 404, 'not_a_file');
      return plain(404, 'Not Found');
    }
    let body: Uint8Array<ArrayBuffer>;
    try {
      body = Uint8Array.from(readFileSync(realFile));
    } catch {
      logRequestFailure(`/${plan.relativePath}`, 404, 'unreadable');
      return plain(404, 'Not Found');
    }
    const isHtml = plan.extension === '.html' || plan.extension === '.htm';
    const headers: Record<string, string> = {
      ...securityHeaders(isHtml ? bundle.shellCsp : bundle.plainCsp),
      'Content-Type': contentTypeFor(plan.relativePath),
      'Content-Length': String(body.byteLength),
      'Cache-Control': cacheControlFor(plan.category, plan.extension),
    };
    return new Response(method === 'HEAD' ? null : body, { status: 200, headers });
  };

  const proxy = async (request: Request, url: URL): Promise<Response> => {
    try {
      return await fetchProxied(fetchImpl, request);
    } catch (error) {
      log('server_proxy_failed', {
        method: request.method,
        path: url.pathname.slice(0, MAX_LOGGED_PATH),
        error: errorCode(error),
      });
      return new Response(JSON.stringify({ error: '无法连接 Hermit 服务，请稍后重试', code: 'server_unreachable' }), {
        status: 502,
        headers: {
          ...securityHeaders(bundle.plainCsp),
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
        },
      });
    }
  };

  return async (request: Request): Promise<Response> => {
    let url: URL;
    try {
      url = new URL(request.url);
    } catch {
      return plain(400, 'Bad Request');
    }
    if (url.origin !== appOrigin) {
      try {
        return await fetchProxied(fetchImpl, request);
      } catch {
        // Never log an external URL or its query.
        return plain(502, 'Bad Gateway');
      }
    }
    const plan = planAppRequest(request.method, url.pathname);
    if (plan.action === 'reject') {
      logRequestFailure(url.pathname, plan.status, plan.reason);
      return plain(plan.status, plan.status === 400 ? 'Bad Request' : 'Not Found');
    }
    if (plan.action === 'proxy') return proxy(request, url);
    if (plan.action === 'index') return htmlResponse(bundle.indexHtml, request.method);
    return serveLocalFile(plan, request.method);
  };
}
