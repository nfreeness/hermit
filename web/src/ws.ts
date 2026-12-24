import { useCallback, useEffect, useRef, useState } from 'react';
import type { ClientMsg, ServerMsg } from '@hermit/protocol';
import {
  FRAME_CHUNKS_CAPABILITY,
  SESSION_TAIL_CAPABILITY,
  applyFrameChunkFrame,
  emptyFrameChunkAssembly,
  isFrameChunkMessage,
} from '@hermit/protocol';
import { clientDescriptor, createWsTicket, getToken, refreshDesktopToken, setToken, UnauthorizedError } from './api';
import { clientErrorData, logClientEvent, setClientConnectionId } from './diagnostics/clientLog';
import { isMobileApp, openMobileConnect } from './mobile';
import { TicketGate } from './wsTicket';

const PING_MS = 25_000;
const DEAD_MS = 50_000;
/**
 * A resumed page only probes a socket that has been quiet for a while. A
 * quick tab switch must not tear down a connection that is still healthy.
 */
const RESUME_STALE_MS = 5_000;
/** How long a resumed page waits for a pong before replacing the socket. */
const RESUME_PROBE_MS = 2_500;

type SocketStatus = 'connecting' | 'open' | 'reconnecting' | 'unauthorized';

/** Application close code: the server rotated its token and revoked us. */
export const CLOSE_TOKEN_ROTATED = 4001;
/** This device's own key was revoked: the token is dead, a code is needed. */
export const CLOSE_DEVICE_REVOKED = 4002;
/** The server dropped a slow outbound queue; retryable, resync on reconnect. */
export const CLOSE_OUTBOUND_OVERFLOW = 4003;

/** The chat socket id the server announced in `hello`; absent on older servers. */
let chatConnectionId: string | null = null;

/**
 * @public The chat connection id announced in `hello`, for client-side
 * diagnostics correlation.
 */
export function getChatConnectionId(): string | null {
  return chatConnectionId;
}

/**
 * A rejected WebSocket upgrade is an HTTP 401 the browser hides behind close
 * code 1006. Ask HTTP so a revoked key stops the retry loop instead of
 * reconnecting forever; a network failure keeps the retry alive.
 */
export async function tokenAccepted(): Promise<boolean> {
  const token = getToken();
  if (!token) return false;
  try {
    const response = await fetch('/api/health', {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(2000),
    });
    // Only 401 means the key itself is dead. A 403 is a source/origin refusal:
    // the key may still be perfectly good, so it must not be cleared here. The
    // retry loop is right for it too — the dynamic allow-list refreshes on a
    // timer, so a tailnet that just came back accepts the next attempt.
    return response.status !== 401;
  } catch {
    return true;
  }
}

/**
 * A socket proves the browser is running, not that anyone is looking at it: a
 * locked phone keeps its connection and its timers, and Android throttles
 * background timers rather than stopping them, so the server would otherwise
 * call it "online" forever. Report the page's own visibility, on open and on
 * every change.
 */
export function reportPageVisibility(socket: WebSocket | null): void {
  if (!socket || socket.readyState !== WebSocket.OPEN) return;
  try {
    socket.send(JSON.stringify({ type: 'client_state', visible: document.visibilityState === 'visible' }));
  } catch {
    /* ignore */
  }
}

/**
 * `onAuthFailure` fires when the server closed the socket because our token is
 * no longer valid. Retrying is pointless — the token itself is the problem —
 * so the hook stops until `reconnect()` is called with a fresh one.
 */
export function useSocket(onMessage: (message: ServerMsg) => void, onAuthFailure?: () => void) {
  const [status, setStatus] = useState<SocketStatus>('connecting');
  const socketRef = useRef<WebSocket | null>(null);
  const handlerRef = useRef(onMessage);
  handlerRef.current = onMessage;
  const authFailureRef = useRef(onAuthFailure);
  authFailureRef.current = onAuthFailure;
  const connectRef = useRef<(() => void) | null>(null);
  const pingRef = useRef<number | null>(null);
  const lastSeenRef = useRef(Date.now());

  useEffect(() => {
    let disposed = false;
    let revoked = false;
    let retry = 0;
    let retryTimer: number | undefined;
    let openedOnce = false;
    /**
     * Ticket single flight with a deadline: a request hung on a half-open TCP
     * connection is aborted after the timeout and can be superseded from a
     * resume event once it is stale, so reconnects never lock up.
     */
    const ticketGate = new TicketGate({
      onTimeout: () => {
        if (disposed || revoked) return;
        setStatus(openedOnce ? 'reconnecting' : 'connecting');
        schedule();
      },
    });
    /** A health probe started when the page came back to the foreground. */
    let probeTimer: number | undefined;
    /** When the current handshake started; lets a resume replace a stuck one. */
    let connectStartedAt = 0;

    const clearPing = () => {
      if (pingRef.current !== null) {
        window.clearInterval(pingRef.current);
        pingRef.current = null;
      }
    };

    const clearProbe = () => {
      if (probeTimer !== undefined) {
        window.clearTimeout(probeTimer);
        probeTimer = undefined;
      }
    };

    const connect = async (force = false) => {
      if (disposed || revoked) return;
      const existing = socketRef.current;
      // Single flight: an async 1006 probe or a resume can race the retry
      // timer. Never leave two sockets receiving the same broadcasts.
      if (existing && (existing.readyState === WebSocket.OPEN || existing.readyState === WebSocket.CONNECTING)) {
        return;
      }
      // The ticket fetch is also single flight: `pageshow` fires on the first
      // load while the ticket is still in flight, and without this guard a
      // weak link mints a ticket per resume event. `force` supersedes a
      // pending request that is stale or that the caller knows is dead.
      const request = ticketGate.begin(force);
      if (!request) return;
      const generation = request.generation;
      clearProbe();
      connectStartedAt = Date.now();
      setStatus(openedOnce ? 'reconnecting' : 'connecting');
      let ticket: string;
      try {
        ticket = await createWsTicket(request.signal, clientDescriptor());
      } catch (error) {
        const current = ticketGate.isCurrent(generation);
        ticketGate.settle(generation);
        if (!current) return;
        if (disposed || revoked) return;
        logClientEvent('warn', 'ws_ticket_failed', {
          kind: error instanceof UnauthorizedError ? 'unauthorized' : 'network',
        });
        if (error instanceof UnauthorizedError) {
          // The key is the problem; a ticket request cannot fix it.
          revoked = true;
          setToken('');
          setStatus('unauthorized');
          authFailureRef.current?.();
          return;
        }
        setStatus('reconnecting');
        schedule();
        return;
      }
      ticketGate.settle(generation);
      if (!ticketGate.isCurrent(generation)) return;
      if (disposed || revoked) return;
      // A resume probe or another retry may have opened a socket while the
      // ticket was in flight.
      const raced = socketRef.current;
      if (raced && (raced.readyState === WebSocket.OPEN || raced.readyState === WebSocket.CONNECTING)) {
        return;
      }
      const protocol = location.protocol === 'https:' ? 'wss' : 'ws';
      const url = `${protocol}://${location.host}/ws?ticket=${encodeURIComponent(ticket)}&capabilities=${encodeURIComponent(`${FRAME_CHUNKS_CAPABILITY},${SESSION_TAIL_CAPABILITY}`)}`;
      let frameChunkAssembly = emptyFrameChunkAssembly();
      let warnedFrameChunk = false;
      const dropFrameChunk = () => {
        frameChunkAssembly = emptyFrameChunkAssembly();
        if (warnedFrameChunk) return;
        warnedFrameChunk = true;
        console.warn('[ws] dropped invalid frame chunk');
      };
      let socket: WebSocket;
      try {
        socket = new WebSocket(url);
      } catch {
        schedule();
        return;
      }
      socketRef.current = socket;
      lastSeenRef.current = Date.now();
      let socketOpened = false;
      let openLogged = false;
      let pendingOpen: { openedOnce: boolean; attempt: number } | null = null;

      socket.onopen = () => {
        if (disposed || socketRef.current !== socket) return;
        socketOpened = true;
        const wasOpened = openedOnce;
        const openAttempt = retry;
        retry = 0;
        openedOnce = true;
        pendingOpen = { openedOnce: wasOpened, attempt: openAttempt };
        lastSeenRef.current = Date.now();
        setStatus('open');
        reportPageVisibility(socket);
        clearPing();
        pingRef.current = window.setInterval(() => {
          if (socket.readyState !== WebSocket.OPEN) return;
          if (Date.now() - lastSeenRef.current > DEAD_MS) {
            socket.close();
            return;
          }
          try {
            socket.send(JSON.stringify({ type: 'ping', t: Date.now() } satisfies ClientMsg));
          } catch {
            /* ignore */
          }
        }, PING_MS);
      };

      socket.onclose = (event) => {
        const current = socketRef.current === socket;
        if (current) {
          socketRef.current = null;
          // Only the current socket owns the shared ping timer. A socket that
          // reconnect() already replaced must not clear its successor's timer.
          clearPing();
          clearProbe();
        }
        if (disposed) return;
        // A socket that reconnect() already replaced is stale: its close says
        // nothing about the token the new one is using.
        if (!current) return;
        logClientEvent('info', 'ws_closed', {
          code: event.code,
          wasClean: event.wasClean,
          opened: socketOpened,
          retryAttempt: retry,
          reason: event.reason,
        });
        chatConnectionId = null;
        setClientConnectionId('chat', null);
        if (event.code === CLOSE_TOKEN_ROTATED) {
          // The desktop shell already owns the replacement key on disk; a
          // browser has to have it pasted in.
          if (refreshDesktopToken()) {
            setStatus('reconnecting');
            schedule();
            return;
          }
          revoked = true;
          setStatus('unauthorized');
          authFailureRef.current?.();
          return;
        }
        if (event.code === CLOSE_DEVICE_REVOKED) {
          // This device was removed from the owner's list. Its key is dead, so
          // retrying only spins. The app re-pairs natively; a browser scans the
          // QR link again.
          revoked = true;
          setToken('');
          setStatus('unauthorized');
          if (isMobileApp()) openMobileConnect();
          else location.replace('/pair');
          return;
        }
        if (event.code === CLOSE_OUTBOUND_OVERFLOW) {
          // Slow outbound queue; the reconnect handshake restores the live run
          // through `run_resync` instead of replaying a stale event tail.
          setStatus('reconnecting');
          schedule();
          return;
        }
        if (event.code === 1006) {
          // The upgrade may have been rejected with a 401 (a revoked key the
          // close frame never reached, or a key cleared elsewhere). Probe once
          // before scheduling another attempt.
          void tokenAccepted().then((accepted) => {
            if (disposed || revoked || socketRef.current) return;
            if (!accepted) {
              revoked = true;
              setToken('');
              setStatus('unauthorized');
              authFailureRef.current?.();
              return;
            }
            setStatus('reconnecting');
            schedule();
          });
          return;
        }
        setStatus('reconnecting');
        schedule();
      };

      socket.onerror = () => {
        socket.close();
      };

      socket.onmessage = (event) => {
        // A replaced socket can still deliver already-queued frames. They say
        // nothing about the connection that is current now.
        if (socketRef.current !== socket) return;
        lastSeenRef.current = Date.now();
        // Any frame — including the pong to a resume probe — proves the
        // socket is alive; stop waiting to replace it.
        clearProbe();
        let raw: unknown;
        try {
          raw = JSON.parse(event.data as string);
        } catch {
          return;
        }
        let message: ServerMsg;
        if (isFrameChunkMessage(raw)) {
          const applied = applyFrameChunkFrame(frameChunkAssembly, raw);
          if (!applied.ok) {
            dropFrameChunk();
            return;
          }
          frameChunkAssembly = applied.state;
          if (applied.payload === undefined) return;
          try {
            message = JSON.parse(applied.payload) as ServerMsg;
          } catch {
            dropFrameChunk();
            return;
          }
        } else if (typeof raw === 'object' && raw !== null && (raw as { type?: unknown }).type === 'frame_chunk') {
          dropFrameChunk();
          return;
        } else {
          if (!raw || typeof raw !== 'object') return;
          message = raw as ServerMsg;
        }
        if (message.type === 'ping') {
          if (socket.readyState === WebSocket.OPEN) {
            try {
              socket.send(JSON.stringify({ type: 'pong', t: message.t } satisfies ClientMsg));
            } catch {
              /* ignore */
            }
          }
          return;
        }
        if (message.type === 'pong') return;
        if (message.type === 'hello' && typeof message.connectionId === 'string') {
          chatConnectionId = message.connectionId;
          setClientConnectionId('chat', message.connectionId);
          if (!openLogged && pendingOpen) {
            openLogged = true;
            logClientEvent('info', 'ws_open', pendingOpen);
          }
        }
        try {
          handlerRef.current(message);
        } catch (error) {
          logClientEvent('error', 'ws_handler_failed', clientErrorData(error, '[ws] handler failed'));
        }
      };
    };

    const schedule = () => {
      if (disposed || revoked) return;
      // Resume may have connected while an async 1006 probe was still in
      // flight; a second attempt would be a duplicate socket.
      const socket = socketRef.current;
      if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) {
        return;
      }
      if (retryTimer !== undefined) {
        window.clearTimeout(retryTimer);
        retryTimer = undefined;
      }
      // A phone that just regained its tunnel should not wait eight seconds
      // for the next attempt; five is short enough to feel immediate while
      // still backing off on a genuinely unreachable server.
      const delay = Math.min(800 * 2 ** retry, 5_000);
      retry += 1;
      logClientEvent('debug', 'ws_reconnect', { attempt: retry, delayMs: delay });
      retryTimer = window.setTimeout(() => {
        retryTimer = undefined;
        void connect();
      }, delay);
    };

    connectRef.current = () => {
      revoked = false;
      retry = 0;
      if (retryTimer !== undefined) {
        window.clearTimeout(retryTimer);
        retryTimer = undefined;
      }
      // Drop the previous socket before opening another; its close event then
      // finds itself superseded and stays silent.
      const stale = socketRef.current;
      socketRef.current = null;
      try {
        stale?.close();
      } catch {
        /* ignore */
      }
      void connect(true);
    };

    /**
     * A locked phone freezes the page and its timers, and the browser often
     * does not notice that the TCP connection died. When the page comes back,
     * probe now instead of waiting for the next 25s heartbeat or the 50s dead
     * timeout to discover it. If there is no live socket at all, reconnect
     * immediately rather than waiting out the retry timer.
     */
    const resume = () => {
      if (disposed || revoked) return;
      const socket = socketRef.current;
      if (!socket || socket.readyState === WebSocket.CLOSED) {
        if (retryTimer !== undefined) {
          window.clearTimeout(retryTimer);
          retryTimer = undefined;
        }
        retry = 0;
        // A ticket request stuck on a dead connection must not block this
        // resume: once it is stale, abort it and mint a fresh one.
        void connect(ticketGate.isStale());
        return;
      }
      // Let a close already in flight deliver its frame: 4001/4002 carry the
      // token-rotation and device-revoked semantics, and pre-empting them
      // would turn them into a generic 1006 retry.
      if (socket.readyState === WebSocket.CLOSING) return;
      if (socket.readyState === WebSocket.CONNECTING) {
        // A handshake started before the lock can be stuck forever; replace it
        // once it is clearly older than a normal resume.
        if (Date.now() - connectStartedAt >= RESUME_STALE_MS) connectRef.current?.();
        return;
      }
      // A quick tab switch is not a resume: the socket answered recently.
      if (Date.now() - lastSeenRef.current < RESUME_STALE_MS) return;
      if (probeTimer !== undefined) return;
      probeTimer = window.setTimeout(() => {
        probeTimer = undefined;
        if (disposed || revoked || socketRef.current !== socket) return;
        if (socket.readyState !== WebSocket.OPEN) return;
        // No pong: the browser still calls this socket OPEN, but it is dead.
        connectRef.current?.();
      }, RESUME_PROBE_MS);
      try {
        socket.send(JSON.stringify({ type: 'ping', t: Date.now() } satisfies ClientMsg));
      } catch {
        clearProbe();
        connectRef.current?.();
      }
    };

    const onPageResume = () => {
      if (document.visibilityState === 'visible') resume();
    };
    document.addEventListener('visibilitychange', onPageResume);
    window.addEventListener('focus', onPageResume);
    // `online` and `pageshow` are already proof that the page is back; the
    // visibility check would only add a second way to miss the event.
    window.addEventListener('online', resume);
    window.addEventListener('pageshow', resume);
    // Native shells fire this after the app returns to the foreground; the
    // visibility state may still be hidden at that instant, so it calls the
    // probe directly instead of the visibility handler.
    window.addEventListener('hermit:resume', resume);

    void connect();
    return () => {
      disposed = true;
      connectRef.current = null;
      ticketGate.reset();
      clearPing();
      clearProbe();
      document.removeEventListener('visibilitychange', onPageResume);
      window.removeEventListener('focus', onPageResume);
      window.removeEventListener('online', resume);
      window.removeEventListener('pageshow', resume);
      window.removeEventListener('hermit:resume', resume);
      if (retryTimer) window.clearTimeout(retryTimer);
      const socket = socketRef.current;
      socketRef.current = null;
      socket?.close();
    };
  }, []);

  // Locking the phone or switching apps fires this; the settings list on the
  // owner's screen flips between 在线 and 后台 without polling.
  useEffect(() => {
    const report = () => reportPageVisibility(socketRef.current);
    document.addEventListener('visibilitychange', report);
    return () => document.removeEventListener('visibilitychange', report);
  }, []);

  /** Retry now, with whatever token the caller has just stored. */
  const reconnect = useCallback(() => {
    connectRef.current?.();
  }, []);

  const send = useCallback((message: ClientMsg) => {
    const socket = socketRef.current;
    if (socket?.readyState === WebSocket.OPEN) {
      try {
        socket.send(JSON.stringify(message));
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }, []);

  return {
    status,
    connected: status === 'open',
    send,
    reconnect,
  };
}
