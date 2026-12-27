export interface TrackedWebSocket {
  readonly readyState?: number;
  on(event: string, listener: (...args: unknown[]) => void): void;
  send(data: string): void;
  off?(event: string, listener: (...args: unknown[]) => void): void;
  once?(event: string, listener: (...args: unknown[]) => void): void;
}

export interface WebSocketProbeState {
  ws: TrackedWebSocket;
  messages: number;
  bytes: number;
  closedEarly: boolean;
  closing: boolean;
  open: boolean;
  error: string | null;
  keepalive?: { stop: () => void };
}

export const WS_KEEPALIVE_INTERVAL_MS: number;
export const WS_SERVER_HEARTBEAT_MS: number;
export const WS_SERVER_IDLE_TIMEOUT_MS: number;

export function trackWebSocket(ws: TrackedWebSocket): WebSocketProbeState;
export function attachWebSocketKeepalive(ws: TrackedWebSocket, options?: { intervalMs?: number }): { stop: () => void };
