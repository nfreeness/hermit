/**
 * Streaming HTTP proxy from the Supervisor's public listener to the API
 * Unix socket.
 *
 * Request and response bodies are piped byte-for-byte (never buffered or
 * re-serialized); hop-by-hop headers are stripped and the real peer address is
 * injected for the API's shared auth checks after removing any client attempt
 * to set the internal peer header.
 */
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import { isSupervisorHeader, supervisorMetaHeaders } from '../http/auth.js';
import { isPublicHost, publicMode } from '../state/public-access.js';

const HOP_BY_HOP_REQUEST = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

const HOP_BY_HOP_RESPONSE = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

export interface HttpProxyOptions {
  socketPath: string;
  peerAddress?: string;
  connectionId?: string;
}

export interface ProxyRequestMeta {
  peer?: string;
  host?: string;
  origin?: string;
  xff?: string;
  connectionId?: string;
  publicEntry?: boolean;
}

function headerValue(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) return value.join(', ');
  return value;
}

export function proxyRequestMeta(req: IncomingMessage, connectionId?: string, peerAddress?: string): ProxyRequestMeta {
  const host = headerValue(req.headers.host);
  const peer = peerAddress ?? req.socket.remoteAddress;
  return {
    ...(peer ? { peer } : {}),
    ...(host ? { host } : {}),
    ...(typeof req.headers.origin === 'string' ? { origin: req.headers.origin } : {}),
    ...(headerValue(req.headers['x-forwarded-for']) ? { xff: headerValue(req.headers['x-forwarded-for']) } : {}),
    ...(connectionId ? { connectionId } : {}),
    ...(publicMode() && isPublicHost(host) ? { publicEntry: true } : {}),
  };
}

function sendProxyError(res: ServerResponse): void {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  const body = JSON.stringify({ error: '服务暂时不可用', code: 'server_unreachable' });
  res.writeHead(503, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  res.end(body);
}

export function proxyHttpRequest(req: IncomingMessage, res: ServerResponse, options: HttpProxyOptions): void {
  const headers: http.OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(req.headers)) {
    const lower = name.toLowerCase();
    if (value === undefined) continue;
    if (HOP_BY_HOP_REQUEST.has(lower)) continue;
    if (isSupervisorHeader(lower)) continue;
    headers[name] = value;
  }
  Object.assign(headers, supervisorMetaHeaders(proxyRequestMeta(req, options.connectionId, options.peerAddress)));

  let upstreamResponse: IncomingMessage | null = null;
  const upstreamReq = http.request(
    {
      socketPath: options.socketPath,
      method: req.method,
      path: req.url ?? '/',
      headers,
      agent: false,
    },
    (upRes) => {
      upstreamResponse = upRes;
      if (res.destroyed) {
        upRes.destroy();
        return;
      }
      const raw: string[] = [];
      for (let index = 0; index < upRes.rawHeaders.length; index += 2) {
        const name = upRes.rawHeaders[index] ?? '';
        const value = upRes.rawHeaders[index + 1] ?? '';
        if (HOP_BY_HOP_RESPONSE.has(name.toLowerCase())) continue;
        raw.push(name, value);
      }
      res.writeHead(upRes.statusCode ?? 502, upRes.statusMessage, raw);
      upRes.on('error', () => {
        if (!res.destroyed) res.destroy();
      });
      upRes.on('aborted', () => {
        if (!res.destroyed) res.destroy();
      });
      upRes.pipe(res);
    },
  );

  upstreamReq.on('error', () => {
    if (!res.writableEnded) sendProxyError(res);
  });
  req.on('aborted', () => {
    upstreamReq.destroy();
  });
  res.on('close', () => {
    if (!res.writableEnded) {
      upstreamReq.destroy();
      upstreamResponse?.destroy();
    }
  });
  req.pipe(upstreamReq);
}
