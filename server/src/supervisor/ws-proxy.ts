/**
 * Raw WebSocket upgrade relay from the public listener to the API socket.
 *
 * The upgrade request is forwarded with the original raw headers (after
 * stripping any client-supplied internal peer header and injecting the real
 * peer), and once connected both directions are piped as opaque bytes: the
 * Supervisor never parses frames or re-serializes JSON. Node streams provide
 * bounded backpressure in both directions.
 */
import net from 'node:net';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { isSupervisorHeader, supervisorMetaHeaders } from '../http/auth.js';
import { proxyRequestMeta } from './http-proxy.js';

export interface WsProxyOptions {
  socketPath: string;
  peerAddress?: string;
  connectionId?: string;
}

function rejectUpgrade(socket: Duplex, status: string): void {
  try {
    socket.write(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
  } catch {
    /* ignore */
  }
  socket.destroy();
}

function buildUpgradeRequest(req: IncomingMessage, connectionId?: string, peerAddress?: string): Buffer {
  const lines: string[] = [`${req.method ?? 'GET'} ${req.url ?? '/'} HTTP/1.1`];
  for (let index = 0; index < req.rawHeaders.length; index += 2) {
    const name = req.rawHeaders[index] ?? '';
    const value = req.rawHeaders[index + 1] ?? '';
    if (isSupervisorHeader(name)) continue;
    lines.push(`${name}: ${value}`);
  }
  for (const [name, value] of Object.entries(supervisorMetaHeaders(proxyRequestMeta(req, connectionId, peerAddress)))) {
    lines.push(`${name}: ${value}`);
  }
  return Buffer.from(`${lines.join('\r\n')}\r\n\r\n`, 'latin1');
}

export function proxyUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, options: WsProxyOptions): void {
  const upstream = net.connect({ path: options.socketPath });
  let connected = false;

  upstream.on('connect', () => {
    connected = true;
    const requestHead = buildUpgradeRequest(req, options.connectionId, options.peerAddress);
    upstream.write(requestHead);
    if (head.length > 0) upstream.write(head);
    socket.pipe(upstream);
    upstream.pipe(socket);
  });

  socket.on('error', () => {
    upstream.destroy();
  });
  upstream.on('error', () => {
    if (!connected) rejectUpgrade(socket, '503 Service Unavailable');
    else socket.destroy();
  });
  socket.on('close', () => {
    upstream.destroy();
  });
  upstream.on('close', () => {
    socket.destroy();
  });
}
