import { useEffect, useRef, useState } from 'react';
import type { TermClientMsg, TermServerMsg } from '@hermit/protocol';
import { clientDescriptor, createWsTicket, getToken, setToken, UnauthorizedError } from '../../api';
import { clientErrorData, logClientEvent, setClientConnectionId } from '../../diagnostics/clientLog';
import { getViewId } from '../../state/viewId';
import { CLOSE_DEVICE_REVOKED, CLOSE_TOKEN_ROTATED, reportPageVisibility, tokenAccepted } from '../../ws';

const PING_MS = 25_000;
const DEAD_MS = 50_000;

export type TerminalSocketStatus = 'connecting' | 'open' | 'reconnecting' | 'unauthorized';
type MessageListener = (message: TermServerMsg) => void;
type StatusListener = (status: TerminalSocketStatus) => void;

/**
 * One terminal socket per window, not per mounted panel.
 *
 * The panel unmounts when the app shows Settings or Costs, but the window is
 * still open — and its shells must survive that. The server's owner lease ends
 * when the last socket of the view goes away, so the socket has to outlive the
 * panel. It closes with the page (or on token revocation), which is exactly
 * when the lease should end.
 *
 * Messages that arrive while no panel is mounted are dropped; a remounted
 * panel asks for `terminal_list` and re-attaches, which replays the server's
 * ring buffer.
 */
const listeners = new Set<MessageListener>();
const statusListeners = new Set<StatusListener>();
let socket: WebSocket | null = null;
let status: TerminalSocketStatus = 'connecting';
/** Set once the key is known to be rejected; retrying cannot help. */
let halted = false;
let lastSeenAt = 0;
let pingTimer: number | null = null;
let retryTimer: number | undefined;
let retry = 0;
let openedOnce = false;
/** The terminal socket id the server announced in `hello`; absent on older servers. */
let terminalConnectionId: string | null = null;

/**
 * @public The terminal socket id announced in `hello`, for client-side
 * diagnostics correlation.
 */
export function getTerminalConnectionId(): string | null {
  return terminalConnectionId;
}

function setStatus(next: TerminalSocketStatus): void {
  if (status === next) return;
  status = next;
  for (const listener of statusListeners) listener(next);
}

function halt(): void {
  halted = true;
  setStatus('unauthorized');
}

function clearPing(): void {
  if (pingTimer !== null) {
    window.clearInterval(pingTimer);
    pingTimer = null;
  }
}

function startPing(ws: WebSocket): void {
  clearPing();
  pingTimer = window.setInterval(() => {
    if (ws.readyState !== WebSocket.OPEN) return;
    if (Date.now() - lastSeenAt > DEAD_MS) {
      ws.close();
      return;
    }
    try {
      ws.send(JSON.stringify({ type: 'ping', t: Date.now() } satisfies TermClientMsg));
    } catch {
      /* ignore */
    }
  }, PING_MS);
}

function schedule(): void {
  if (retryTimer) window.clearTimeout(retryTimer);
  const delay = Math.min(800 * 2 ** retry, 8000);
  retry += 1;
  logClientEvent('debug', 'ws_reconnect', { attempt: retry, delayMs: delay, channel: 'terminal' });
  retryTimer = window.setTimeout(() => {
    retryTimer = undefined;
    void connect();
  }, delay);
}

function dispatch(message: TermServerMsg): void {
  for (const listener of listeners) {
    try {
      listener(message);
    } catch (error) {
      logClientEvent('error', 'ws_handler_failed', {
        ...clientErrorData(error, '[term] handler failed'),
        channel: 'terminal',
      });
    }
  }
}

async function connect(): Promise<void> {
  if (socket || halted) return;
  setStatus(openedOnce ? 'reconnecting' : 'connecting');
  let ticket: string;
  try {
    ticket = await createWsTicket(undefined, clientDescriptor());
  } catch (error) {
    if (halted) return;
    logClientEvent('warn', 'ws_ticket_failed', {
      kind: error instanceof UnauthorizedError ? 'unauthorized' : 'network',
      channel: 'terminal',
    });
    if (error instanceof UnauthorizedError) {
      setToken('');
      halt();
      return;
    }
    setStatus('reconnecting');
    schedule();
    return;
  }
  if (socket || halted) return;
  const protocol = location.protocol === 'https:' ? 'wss' : 'ws';
  const query = new URLSearchParams({ view: getViewId(), ticket });
  const url = `${protocol}://${location.host}/ws/term?${query.toString()}`;
  let ws: WebSocket;
  try {
    ws = new WebSocket(url);
  } catch {
    schedule();
    return;
  }
  socket = ws;
  lastSeenAt = Date.now();
  let socketOpened = false;
  let openLogged = false;
  let pendingOpen: { openedOnce: boolean; attempt: number; channel: 'terminal' } | null = null;

  ws.onopen = () => {
    if (socket !== ws) return;
    socketOpened = true;
    const wasOpened = openedOnce;
    const openAttempt = retry;
    retry = 0;
    openedOnce = true;
    pendingOpen = { openedOnce: wasOpened, attempt: openAttempt, channel: 'terminal' };
    lastSeenAt = Date.now();
    setStatus('open');
    reportPageVisibility(ws);
    startPing(ws);
  };

  ws.onclose = (event) => {
    if (socket !== ws) return;
    socket = null;
    clearPing();
    logClientEvent('info', 'ws_closed', {
      code: event.code,
      wasClean: event.wasClean,
      opened: socketOpened,
      retryAttempt: retry,
      reason: event.reason,
      channel: 'terminal',
    });
    terminalConnectionId = null;
    setClientConnectionId('terminal', null);
    if (event.code === CLOSE_TOKEN_ROTATED) {
      halt();
      return;
    }
    if (event.code === CLOSE_DEVICE_REVOKED) {
      // The key was revoked; the pairing page is the only way back in.
      setToken('');
      halt();
      location.replace('/pair');
      return;
    }
    // The chat socket owns the token gate, not this panel: on 4001 it shows
    // the gate without clearing the token (the server rotated it, and only a
    // fresh paste helps), on 4002 it clears the token and redirects to /pair.
    // Here both codes just stop the retry loop. A rejected upgrade is
    // invisible to WebSocket (close code 1006), so a 1006 asks HTTP before
    // deciding whether to retry.
    if (event.code === 1006) {
      void tokenAccepted().then((accepted) => {
        if (socket || halted) return;
        if (!accepted) {
          halt();
          return;
        }
        setStatus('reconnecting');
        schedule();
      });
      return;
    }
    if (!getToken()) {
      halt();
      return;
    }
    setStatus('reconnecting');
    schedule();
  };

  ws.onerror = () => ws.close();

  ws.onmessage = (event) => {
    lastSeenAt = Date.now();
    let message: TermServerMsg;
    try {
      message = JSON.parse(event.data as string) as TermServerMsg;
    } catch {
      return;
    }
    if (message.type === 'ping') {
      if (ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(JSON.stringify({ type: 'pong', t: message.t } satisfies TermClientMsg));
        } catch {
          /* ignore */
        }
      }
      return;
    }
    if (message.type === 'pong') return;
    if (message.type === 'hello' && typeof message.connectionId === 'string') {
      terminalConnectionId = message.connectionId;
      setClientConnectionId('terminal', message.connectionId);
      if (!openLogged && pendingOpen) {
        openLogged = true;
        logClientEvent('info', 'ws_open', pendingOpen);
      }
    }
    dispatch(message);
  };
}

let resumeProbeTimer: number | undefined;

/**
 * Native shells fire `hermit:resume` when the app returns to the foreground.
 * The chat socket has its own stale check; this one keeps the terminal from
 * waiting for the next 25s ping when the process was frozen in the background.
 */
function onForegroundResume(): void {
  if (halted) return;
  if (!socket) {
    void connect();
    return;
  }
  if (socket.readyState !== WebSocket.OPEN) return;
  const seen = lastSeenAt;
  try {
    socket.send(JSON.stringify({ type: 'ping', t: Date.now() } satisfies TermClientMsg));
  } catch {
    socket.close();
    return;
  }
  if (resumeProbeTimer !== undefined) window.clearTimeout(resumeProbeTimer);
  resumeProbeTimer = window.setTimeout(() => {
    resumeProbeTimer = undefined;
    if (socket && lastSeenAt === seen) socket.close();
  }, 5000);
}

if (typeof window !== 'undefined') {
  window.addEventListener('hermit:resume', onForegroundResume);
}

export function sendTermMessage(message: TermClientMsg): boolean {
  if (socket?.readyState === WebSocket.OPEN) {
    try {
      socket.send(JSON.stringify(message));
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

export function useTerminalSocket(onMessage: (message: TermServerMsg) => void, enabled = true) {
  const [state, setState] = useState<TerminalSocketStatus>(status);
  const handlerRef = useRef(onMessage);
  handlerRef.current = onMessage;

  useEffect(() => {
    const listener: MessageListener = (message) => handlerRef.current(message);
    const onStatus: StatusListener = (next) => setState(next);
    listeners.add(listener);
    statusListeners.add(onStatus);
    setState(status);
    return () => {
      listeners.delete(listener);
      statusListeners.delete(onStatus);
    };
  }, []);

  // A surface that has never shown a terminal (the phone shell before its
  // workbench opens) does not need a second WebSocket on the first screen.
  // Once connected the socket stays for the window's lifetime, like desktop.
  useEffect(() => {
    if (enabled) void connect();
  }, [enabled]);

  useEffect(() => {
    const report = () => reportPageVisibility(socket);
    document.addEventListener('visibilitychange', report);
    return () => document.removeEventListener('visibilitychange', report);
  }, []);

  return {
    status: state,
    connected: state === 'open',
    send: sendTermMessage,
  };
}
