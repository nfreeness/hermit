import { useCallback, useEffect, useRef, useState } from 'react';
import type { ClientMsg, ServerMsg } from '@hermit/protocol';
import { FRAME_CHUNKS_CAPABILITY, SESSION_TAIL_CAPABILITY } from '@hermit/protocol';
import { clientDescriptor, createWsTicket, getToken, refreshDesktopToken, setToken, UnauthorizedError } from './api';
import { ConnectionController, type ConnectionStatus } from './connectionController';
import { desktopBridge } from './desktop';
import { clientErrorData, logClientEvent, setClientConnectionId } from './diagnostics/clientLog';
import { isMobileApp, openMobileConnect } from './mobile';
import { serverUrl } from './serverBase';
import { refreshServerCapabilitiesAfterHello } from './serverCapabilities';

export { CLOSE_DEVICE_REVOKED, CLOSE_TOKEN_ROTATED, type ConnectionStatus } from './connectionController';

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
    const response = await fetch(serverUrl('/api/health'), {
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
 *
 * `onOffline` fires synchronously when an online connection leaves `online`,
 * before any reconnect attempt or new `hello` can run, so unconfirmed sends
 * are restored in order. `recovering` is true during the transient grace
 * window of a quick resume, so the UI can keep that notice quiet.
 */
export function useSocket(
  onMessage: (message: ServerMsg) => void,
  onAuthFailure?: () => void,
  onOffline?: (recovering: boolean) => void,
  onHello?: (connectionGeneration: number) => void,
) {
  const [status, setStatus] = useState<ConnectionStatus>('connecting');
  const [connectionGen, setConnectionGen] = useState(0);
  const controllerRef = useRef<ConnectionController | null>(null);
  const handlerRef = useRef(onMessage);
  handlerRef.current = onMessage;
  const authFailureRef = useRef(onAuthFailure);
  authFailureRef.current = onAuthFailure;
  const offlineRef = useRef(onOffline);
  offlineRef.current = onOffline;
  const helloRef = useRef(onHello);
  helloRef.current = onHello;

  useEffect(() => {
    let helloCount = 0;
    const controller = new ConnectionController({
      createTicket: (signal) => createWsTicket(signal, clientDescriptor()),
      createSocket: (url) => new WebSocket(url),
      onMessage: (message) => handlerRef.current(message),
      onHello: (connectionGeneration) => {
        helloCount += 1;
        setConnectionGen(connectionGeneration);
        helloRef.current?.(connectionGeneration);
        void refreshServerCapabilitiesAfterHello(helloCount > 1);
      },
      onStatus: (next) => setStatus(next),
      onOffline: (recovering) => offlineRef.current?.(recovering),
      onAuthFailure: () => authFailureRef.current?.(),
      onConnectionId: (connectionId) => {
        chatConnectionId = connectionId;
        setClientConnectionId('chat', connectionId);
      },
      onTokenRevoked: () => setToken(''),
      onDeviceRevoked: () => {
        setToken('');
        if (isMobileApp()) openMobileConnect();
        else location.replace('/pair');
      },
      onHandlerError: (error) => {
        logClientEvent('error', 'ws_handler_failed', clientErrorData(error, '[ws] handler failed'));
      },
      log: logClientEvent,
      isUnauthorizedError: (error) => error instanceof UnauthorizedError,
      tokenAccepted,
      refreshDesktopToken,
      capabilities: `${FRAME_CHUNKS_CAPABILITY},${SESSION_TAIL_CAPABILITY}`,
    });
    controllerRef.current = controller;

    const offKeepaliveTick = desktopBridge?.onKeepaliveTick?.((now) => controller.tick(now));
    desktopBridge?.setConnectionKeepalive?.(true);

    const onPageResume = () => {
      if (document.visibilityState === 'visible') controller.resume('visibility');
    };
    const onFocus = () => {
      if (document.visibilityState === 'visible') controller.resume('focus');
    };
    const onOnline = () => controller.resume('online');
    const onPageshow = () => controller.resume('pageshow');
    const onOffline = () => controller.resume('offline');
    const onNativeResume = () => controller.resume('hermit:resume');
    document.addEventListener('visibilitychange', onPageResume);
    window.addEventListener('focus', onFocus);
    window.addEventListener('online', onOnline);
    window.addEventListener('pageshow', onPageshow);
    window.addEventListener('offline', onOffline);
    // Native shells and the desktop wake bridge both fire this normalised event.
    window.addEventListener('hermit:resume', onNativeResume);

    controller.start();
    return () => {
      document.removeEventListener('visibilitychange', onPageResume);
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('online', onOnline);
      window.removeEventListener('pageshow', onPageshow);
      window.removeEventListener('offline', onOffline);
      window.removeEventListener('hermit:resume', onNativeResume);
      desktopBridge?.setConnectionKeepalive?.(false);
      offKeepaliveTick?.();
      controllerRef.current = null;
      controller.dispose();
    };
  }, []);

  // Locking the phone or switching apps fires this; the settings list on the
  // owner's screen flips between 在线 and 后台 without polling.
  useEffect(() => {
    const report = () => controllerRef.current?.reportVisibility(document.visibilityState === 'visible');
    document.addEventListener('visibilitychange', report);
    return () => document.removeEventListener('visibilitychange', report);
  }, []);

  /** Retry now, with whatever token the caller has just stored. */
  const reconnect = useCallback(() => {
    controllerRef.current?.retryNow('manual');
  }, []);

  const send = useCallback((message: ClientMsg) => {
    return controllerRef.current?.send(message, 'action') ?? false;
  }, []);

  const sendProtocol = useCallback((message: ClientMsg) => {
    return controllerRef.current?.send(message, 'protocol') ?? false;
  }, []);

  return {
    status,
    connected: status === 'online',
    connectionGen,
    send,
    sendProtocol,
    reconnect,
  };
}
