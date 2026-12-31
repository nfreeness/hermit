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
import { SUPERVISOR_PEER_HEADER } from '../http/auth.js';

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
    if (lower === SUPERVISOR_PEER_HEADER) continue;
    headers[name] = value;
  }
  if (options.peerAddress) headers[SUPERVISOR_PEER_HEADER] = options.peerAddress;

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
