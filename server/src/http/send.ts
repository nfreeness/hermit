import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import type { Request, Response } from 'express';

const gzipAsync = promisify(gzip);
/** Below this, framing costs more than the bytes it saves. */
const GZIP_MIN_BYTES = 1024;

/**
 * Send a JSON body with a weak ETag and gzip. A transcript or a full session
 * list is large and mostly unchanged between requests, so both matter: the
 * client revalidates with `If-None-Match` (Express answers 304 on its own once
 * the header is set) and only transfers what actually changed.
 */
export async function sendJson(req: Request, res: Response, payload: unknown): Promise<void> {
  const body = JSON.stringify(payload);
  res.setHeader('ETag', `W/"${createHash('sha1').update(body).digest('base64url')}"`);
  res.vary('Accept-Encoding');
  if (req.fresh) {
    res.status(304).end();
    return;
  }
  const acceptsGzip = /\bgzip\b/.test(String(req.headers['accept-encoding'] ?? ''));
  if (acceptsGzip && body.length >= GZIP_MIN_BYTES) {
    try {
      const compressed = await gzipAsync(Buffer.from(body));
      res.setHeader('Content-Encoding', 'gzip');
      res.type('json').send(compressed);
      return;
    } catch {
      // Fall through to the plain body rather than fail the request.
    }
  }
  res.type('json').send(body);
}
