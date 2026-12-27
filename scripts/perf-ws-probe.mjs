/**
 * WebSocket probe helpers for the interactivity gate.
 *
 * The server's Hub sends an application-level `{type:'ping'}` on each
 * heartbeat tick (every 25s) and closes a visible connection whose `lastSeen`
 * exceeds 70s (CONNECTION_TIMEOUT_MS); `touch` runs on any inbound client
 * message or protocol pong. A busy trial's backfill can exceed 70s, so a
 * silent probe socket would be closed mid-trial and counted as a real
 * `wsDisconnects` failure. Keep the connection alive using the server's own
 * protocol:
 * - reply `{type:'pong', t}` to every application-level `{type:'ping'}`;
 * - send `{type:'ping', t}` every 15s as an independent keepalive so a delayed
 *   or missed server tick cannot starve `touch`.
 * Real closes/errors still mark the probe state as closed/erroring; keepalive
 * never suppresses or rewrites a genuine disconnect.
 */

export const WS_KEEPALIVE_INTERVAL_MS = 15_000;
/** Server Hub heartbeat cadence; keepalive interval stays well below it. */
export const WS_SERVER_HEARTBEAT_MS = 25_000;
/** Server drops visible sockets idle for this long (CONNECTION_TIMEOUT_MS). */
export const WS_SERVER_IDLE_TIMEOUT_MS = 70_000;
const WS_OPEN = 1;

/**
 * Track messages/bytes/early close for a probe socket. A close is "early"
 * unless the gate itself started closing the socket.
 */
export function trackWebSocket(ws) {
  const state = { ws, messages: 0, bytes: 0, closedEarly: false, closing: false, open: false, error: null };
  ws.on('message', (raw) => {
    state.messages += 1;
    state.bytes += Buffer.byteLength(raw.toString());
  });
  ws.on('close', () => {
    if (!state.closing) state.closedEarly = true;
  });
  ws.on('error', (error) => {
    if (!state.closing) state.error = error instanceof Error ? error.message : String(error);
  });
  return state;
}

/**
 * Keep a probe WebSocket alive using the server's JSON ping/pong protocol.
 * Returns a stop function; stopping never closes the socket.
 */
export function attachWebSocketKeepalive(ws, { intervalMs = WS_KEEPALIVE_INTERVAL_MS } = {}) {
  const send = (payload) => {
    if (ws.readyState !== WS_OPEN) return false;
    try {
      ws.send(JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  };
  const onMessage = (raw) => {
    let message;
    try {
      message = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (message && typeof message === 'object' && message.type === 'ping') {
      const pong = { type: 'pong' };
      if (typeof message.t === 'number' && Number.isFinite(message.t)) pong.t = message.t;
      send(pong);
    }
  };
  ws.on('message', onMessage);
  let timer = null;
  if (Number.isFinite(intervalMs) && intervalMs > 0) {
    timer = setInterval(() => {
      send({ type: 'ping', t: Date.now() });
    }, intervalMs);
    timer.unref?.();
  }
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    ws.off?.('message', onMessage);
  };
  ws.once?.('close', stop);
  return { stop };
}
