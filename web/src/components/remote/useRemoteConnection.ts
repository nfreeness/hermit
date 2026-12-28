import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ApiError,
  api,
  getToken,
  onTokenChange,
  type DeviceInfo,
  type PairingCode,
  type RemoteStatus,
} from '../../api';
import { serverNowMs } from '../../state/serverClock';
import { listJoin } from '../../utils/list-join';
import type { ToastNotify } from '../ui/Toast';
import { deviceName } from './device-format';
import { describeReachability, isReachable, onlineCount, originOf, sortDevices } from './connection-state';
import { t } from '@lingui/core/macro';

interface Options {
  /** Bumped by the server's `devices_changed`: pair, rename, revoke, connect. */
  devicesRevision?: number;
  onToast?: ToastNotify;
}

export type PairingPhase = 'idle' | 'live' | 'success' | 'closing';

function reducedMotion(): boolean {
  return typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/** What is safe to paint immediately when the page is opened again. */
interface RemoteSnapshot {
  identityKnown: boolean;
  self: DeviceInfo | null;
  devices: DeviceInfo[] | null;
  devicesForbidden: boolean;
  status: RemoteStatus | null;
}

let remoteCache: { token: string; snapshot: RemoteSnapshot } | null = null;

onTokenChange(() => {
  remoteCache = null;
});

function readRemoteCache(): RemoteSnapshot | null {
  if (!remoteCache || remoteCache.token !== getToken()) return null;
  return remoteCache.snapshot;
}

function writeRemoteCache(token: string, snapshot: RemoteSnapshot): void {
  if (token !== getToken()) return;
  remoteCache = { token, snapshot };
}

/**
 * All remote-page data and actions in one place.
 *
 * The page is split into small cards, but the probes, the pairing countdown and
 * the "a device just appeared" watcher must not be duplicated per card: one
 * sequence guard per request kind lives here, and every card renders a slice.
 */
export function useRemoteConnection({ devicesRevision = 0, onToast }: Options) {
  const [initial] = useState<RemoteSnapshot | null>(readRemoteCache);
  const cacheToken = useRef(getToken());
  const [status, setStatus] = useState<RemoteStatus | null>(initial?.status ?? null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [busy, setBusy] = useState(true);
  const [devices, setDevices] = useState<DeviceInfo[] | null>(initial?.devices ?? null);
  const [devicesError, setDevicesError] = useState<string | null>(null);
  // Key management is local-only; a phone's page says so instead.
  const [devicesForbidden, setDevicesForbidden] = useState(initial?.devicesForbidden ?? false);
  /**
   * Neither branch renders until a read has told us who we are: a phone must
   * not see the owner's pairing card, and an owner must not see the phone's
   * "这台设备" card for a round trip. A previous visit already answered this,
   * so that answer paints immediately and the reads below refresh it.
   */
  const [identityKnown, setIdentityKnown] = useState(initial?.identityKnown ?? false);
  const [self, setSelf] = useState<DeviceInfo | null>(initial?.self ?? null);

  const [pairingOpen, setPairingOpen] = useState(false);
  const [pairing, setPairing] = useState<PairingCode | null>(null);
  const [pairingPhase, setPairingPhase] = useState<PairingPhase>('idle');
  const [pairedDevice, setPairedDevice] = useState<{ id: string; label: string } | null>(null);
  const [pairingBusy, setPairingBusy] = useState(false);
  const [pairingError, setPairingError] = useState<string | null>(null);
  const [remaining, setRemaining] = useState(0);
  const [flashDeviceId, setFlashDeviceId] = useState<string | null>(null);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editLabel, setEditLabel] = useState('');
  const [savingLabel, setSavingLabel] = useState(false);
  const [confirmRevoke, setConfirmRevoke] = useState<DeviceInfo | null>(null);
  const [revoking, setRevoking] = useState(false);

  /** Mint time of the live code; a device created after it is the phone. */
  const pairingWatch = useRef<{ since: string } | null>(null);
  /** The code on screen right now, for the unmount cleanup. */
  const livePairing = useRef<PairingCode | null>(null);
  /** Newest device-list read; older responses are dropped. */
  const devicesRequest = useRef(0);
  /** Newest network probe; a slower, older answer must not win. */
  const statusRequest = useRef(0);
  /**
   * Non-quiet probes still in flight. A quiet poll can advance `statusRequest`
   * while the retry is running, so the retry's `finally` cannot rely on being
   * the newest request to clear the spinner.
   */
  const pendingLoads = useRef(0);
  /** Newest pairing-code mint; a slower, older answer must not win. */
  const pairingRequest = useRef(0);
  /** Latest status, so a quiet probe can decide whether an error is new. */
  const statusRef = useRef<RemoteStatus | null>(initial?.status ?? null);
  /**
   * Read results settle independently; whichever proves the client kind wins.
   * Until both have settled a failure defaults to the owner layout, but only
   * after both, so a phone never flashes the owner's「配对设备」while its 403
   * is still in flight.
   */
  const identityResolved = useRef(initial?.identityKnown ?? false);
  const readsSettled = useRef({
    devices: initial?.identityKnown ?? false,
    self: initial?.identityKnown ?? false,
  });
  /** Whether the pairing dialog is on screen right now. */
  const pairingOpenRef = useRef(false);
  /** False after unmount: a mint that lands then must spend its code at once. */
  const aliveRef = useRef(true);

  useEffect(() => {
    statusRef.current = status;
  }, [status]);

  useEffect(() => {
    writeRemoteCache(cacheToken.current, {
      identityKnown,
      self,
      devices,
      devicesForbidden,
      status,
    });
  }, [identityKnown, self, devices, devicesForbidden, status]);

  const load = useCallback(async (options: { force?: boolean; quiet?: boolean } = {}) => {
    const seq = ++statusRequest.current;
    if (!options.quiet) {
      pendingLoads.current += 1;
      setBusy(true);
      setStatusError(null);
    }
    try {
      const next = await api.remote(options.force);
      if (seq !== statusRequest.current) return;
      setStatus(next);
      // A successful probe clears a previous error even when it was a quiet
      // poll: the state it reports is newer than the failure.
      setStatusError(null);
    } catch (failure) {
      if (seq !== statusRequest.current) return;
      // A quiet poll failing says nothing new: the last proven status is
      // still the best answer, and replacing it with an error would hide a
      // working address behind a transient probe timeout.
      if (options.quiet && statusRef.current !== null) return;
      setStatusError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      // Count rather than compare sequence numbers: a quiet poll that lands
      // first would otherwise leave a discarded retry's spinner running
      // forever. A quiet poll never sets the flag, so it cannot flash the
      // retry control when it finishes.
      if (!options.quiet) {
        pendingLoads.current -= 1;
        if (pendingLoads.current === 0) setBusy(false);
      }
    }
  }, []);

  const settleIdentity = useCallback((kind: 'devices' | 'self') => {
    readsSettled.current[kind] = true;
    if (identityResolved.current) return;
    const settled = readsSettled.current;
    if (!settled.devices || !settled.self) return;
    // Neither read could classify this client. Fall back to the owner layout:
    // its error rows stay actionable, and the server still enforces the
    // owner-only routes. A permanent skeleton would hide the failure instead.
    identityResolved.current = true;
    setIdentityKnown(true);
  }, []);

  const loadDevices = useCallback(async () => {
    // Broadcasts can overlap a slow read: only the newest answer may win, or a
    // stale list (device still present) would overwrite a newer one.
    const seq = ++devicesRequest.current;
    try {
      const result = await api.devices();
      if (seq !== devicesRequest.current) return;
      setDevices(result.devices);
      setDevicesError(null);
      setDevicesForbidden(false);
      identityResolved.current = true;
      setIdentityKnown(true);
    } catch (failure) {
      if (seq !== devicesRequest.current) return;
      if (failure instanceof ApiError && failure.status === 403) {
        // The phone card already explains why; a second red line would repeat it.
        setDevicesForbidden(true);
        setDevicesError(null);
        identityResolved.current = true;
        setIdentityKnown(true);
      } else {
        setDevicesError(failure instanceof Error ? failure.message : String(failure));
      }
    } finally {
      // Even a failed read settles this half: the identity fallback waits for
      // both, and a dropped request is finished by the newer one that won.
      if (seq === devicesRequest.current) settleIdentity('devices');
    }
  }, [settleIdentity]);

  const loadSelf = useCallback(async () => {
    try {
      const result = await api.deviceSelf();
      setSelf(result.device);
      identityResolved.current = true;
      setIdentityKnown(true);
    } catch {
      // The owner key answers `{ device: null }`; a failed read only means the
      // phone card keeps its generic wording. The fallback is decided once the
      // device-list read has also settled.
    } finally {
      settleIdentity('self');
    }
  }, [settleIdentity]);

  useEffect(() => {
    void load();
    void loadDevices();
    void loadSelf();
  }, [load, loadDevices, loadSelf]);

  // The list is live: every pair, rename, revoke, connect and disconnect
  // arrives as one broadcast. No polling, no refresh button.
  const seenRevision = useRef(devicesRevision);
  useEffect(() => {
    if (seenRevision.current === devicesRevision) return;
    seenRevision.current = devicesRevision;
    void loadSelf();
    if (!devicesForbidden) void loadDevices();
  }, [devicesRevision, devicesForbidden, loadDevices, loadSelf]);

  const reach = useMemo(() => describeReachability(status, statusError), [status, statusError]);
  const origin = originOf(reach);
  /** The QR code must name the public entry when there is one: a stale
      `https.available` cache or a loopback override can name another port. */
  const pairingOrigin = status?.funnel.enabled && status.funnel.origin ? status.funnel.origin : origin;
  const phone = devicesForbidden || self !== null;
  const orderedDevices = useMemo(() => (devices ? sortDevices(devices) : null), [devices]);

  /**
   * While the page is visibly blocked or only on HTTP, the fix happens outside
   * Hermit (install Tailscale, run serve). A cached one-shot probe would leave
   * the page claiming "not reachable" after the user fixed it, so re-probe
   * while the page is visible. A secure layout is stable and is not polled.
   */
  useEffect(() => {
    if (!identityKnown || phone) return;
    if (reach.kind !== 'blocked' && reach.kind !== 'insecure' && reach.kind !== 'error') return;
    let cancelled = false;
    const probe = () => {
      if (cancelled || document.visibilityState !== 'visible') return;
      void load({ force: true, quiet: true });
    };
    const timer = window.setInterval(probe, 12_000);
    window.addEventListener('focus', probe);
    document.addEventListener('visibilitychange', probe);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      window.removeEventListener('focus', probe);
      document.removeEventListener('visibilitychange', probe);
    };
  }, [identityKnown, phone, reach.kind, load]);

  // One code at a time; the countdown is what the owner actually watches.
  useEffect(() => {
    if (!pairing) {
      setRemaining(0);
      return;
    }
    const tick = () => {
      const left = Math.max(0, Math.ceil((Date.parse(pairing.expiresAt) - serverNowMs()) / 1000));
      setRemaining(left);
      // The panel stays to say the code expired, but the attempt is over: a
      // device that shows up later did not come from this code.
      if (left === 0) pairingWatch.current = null;
    };
    tick();
    const timer = window.setInterval(tick, 1000);
    return () => window.clearInterval(timer);
  }, [pairing]);

  // The moment the phone finishes pairing, its row appears here — that is the
  // confirmation the owner is waiting for. Hold the dialog briefly on a success
  // mark, then close it and point at the row that just appeared.
  useEffect(() => {
    if (pairingPhase !== 'live' || !pairing || !devices) return;
    const watch = pairingWatch.current;
    if (!watch) return;
    const since = Date.parse(watch.since);
    const added = devices.find((device) => Date.parse(device.createdAt) >= since);
    if (!added) return;
    pairingWatch.current = null;
    // The server consumed the code; clearing on unmount would be a no-op, but
    // dropping this now also keeps the "closed early" path from spending a code.
    livePairing.current = null;
    setPairedDevice({ id: added.id, label: added.label });
    setPairingPhase('success');
    onToast?.(t`已配对“${deviceName(added)}”`);
  }, [devices, pairing, pairingPhase, onToast]);

  useEffect(() => {
    if (pairingPhase !== 'success') return;
    const timer = window.setTimeout(() => setPairingPhase('closing'), reducedMotion() ? 0 : 520);
    return () => window.clearTimeout(timer);
  }, [pairingPhase]);

  useEffect(() => {
    if (pairingPhase !== 'closing') return;
    const timer = window.setTimeout(
      () => {
        setPairingOpen(false);
        pairingOpenRef.current = false;
        setPairing(null);
        setPairingPhase('idle');
        setFlashDeviceId(pairedDevice?.id ?? null);
        setPairedDevice(null);
      },
      reducedMotion() ? 0 : 180,
    );
    return () => window.clearTimeout(timer);
  }, [pairingPhase, pairedDevice]);

  // Point at the new row: the dialog is gone, so the row is the confirmation.
  useEffect(() => {
    if (!flashDeviceId) return;
    const frame = window.requestAnimationFrame(() => {
      const row = document.querySelector<HTMLElement>(`[data-device-id="${CSS.escape(flashDeviceId)}"]`);
      row?.scrollIntoView({
        block: 'center',
        behavior: reducedMotion() ? 'auto' : 'smooth',
      });
    });
    const timer = window.setTimeout(() => setFlashDeviceId(null), 2400);
    return () => {
      window.cancelAnimationFrame(frame);
      window.clearTimeout(timer);
    };
  }, [flashDeviceId]);

  useEffect(() => {
    livePairing.current = pairing;
  }, [pairing]);

  // Leaving the page ends the attempt too: the code must not outlive the panel
  // that showed it. The success path clears `pairing` first, so nothing is
  // cancelled after a pair.
  useEffect(() => {
    // StrictMode mounts, unmounts and mounts again: the body must re-arm this.
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      if (livePairing.current) void api.clearPairingCode().catch(() => {});
    };
  }, []);

  const openPairing = useCallback(async () => {
    if (!isReachable(reach)) {
      // Only reachable from inside an open dialog (the add button is disabled):
      // say why the new code cannot be made instead of ignoring the click.
      setPairingError(t`当前没有可用的访问地址`);
      return;
    }
    pairingOpenRef.current = true;
    setPairingOpen(true);
    setPairingError(null);
    setPairedDevice(null);
    // Reopening with a still-live code keeps that code's watcher armed; only a
    // fresh attempt (or a failed first mint) starts from idle.
    setPairingPhase(pairing ? 'live' : 'idle');
    const seq = ++pairingRequest.current;
    setPairingBusy(true);
    try {
      const code = await api.createPairingCode();
      // Only one code is live server-side, and it is the newest one: an older
      // response arriving late must not put a dead code back on screen.
      if (seq !== pairingRequest.current) return;
      if (!pairingOpenRef.current || !aliveRef.current) {
        // Closed (or unmounted) while the POST was in flight. The close's
        // DELETE may have run before this code existed, so spend it now
        // rather than leave an unseen code live for five minutes.
        void api.clearPairingCode().catch(() => {});
        return;
      }
      // A device row created at or after this instant came from this code.
      pairingWatch.current = { since: code.createdAt };
      // Countdown from the code's own expiry now, not after the first effect
      // run: a paint with remaining=0 would say "已过期" for a fresh code.
      setRemaining(Math.max(0, Math.ceil((Date.parse(code.expiresAt) - serverNowMs()) / 1000)));
      setPairing(code);
      setPairingPhase('live');
    } catch (failure) {
      if (seq !== pairingRequest.current) return;
      // The mint failed, so the server still holds whatever code was already
      // on screen; its watcher stays armed. With no code shown, nothing can
      // arrive for this attempt.
      if (!pairing) pairingWatch.current = null;
      setPairingError(failure instanceof Error ? failure.message : String(failure));
      setPairingPhase(pairing ? 'live' : 'idle');
    } finally {
      if (seq === pairingRequest.current) setPairingBusy(false);
    }
  }, [pairing, reach]);

  /**
   * End this pairing attempt: closing the dialog or letting the code expire
   * disarms the watcher too. Left armed, it would fire for the next device to
   * appear — a code minted in another tab, or one that expired and was used
   * after a re-mint — for a dialog the owner never opened.
   */
  const closePairing = useCallback(() => {
    // The success animation owns the close; a second click must not cancel the
    // confirmation the owner just got.
    if (pairingPhase === 'success' || pairingPhase === 'closing') return;
    pairingOpenRef.current = false;
    pairingWatch.current = null;
    livePairing.current = null;
    setPairingOpen(false);
    setPairing(null);
    setPairedDevice(null);
    setPairingPhase('idle');
    // 收起 means "not pairing after all": spend the code now instead of
    // leaving it usable for its full five minutes. Best effort — the dialog is
    // already closed and an untouched code expires on its own.
    void api.clearPairingCode().catch(() => {});
  }, [pairingPhase]);

  const revoke = async () => {
    if (!confirmRevoke) return;
    setRevoking(true);
    try {
      const result = await api.revokeDevice(confirmRevoke.id);
      setConfirmRevoke(null);
      const parts = [t`已解除与“${deviceName(confirmRevoke)}”的配对`];
      if (result.runs > 0) parts.push(t`停止 ${result.runs} 个运行`);
      if (result.terminals > 0) parts.push(t`关闭 ${result.terminals} 个终端`);
      onToast?.(listJoin(parts));
      void loadDevices();
    } catch (failure) {
      setConfirmRevoke(null);
      onToast?.(failure instanceof Error ? failure.message : String(failure), { tone: 'error' });
    } finally {
      setRevoking(false);
    }
  };

  const startRename = (device: DeviceInfo) => {
    setEditingId(device.id);
    setEditLabel(device.label);
  };

  const saveRename = async () => {
    if (!editingId) return;
    const label = editLabel.trim();
    if (!label) return;
    setSavingLabel(true);
    try {
      await api.renameDevice(editingId, label);
      setEditingId(null);
      void loadDevices();
    } catch (failure) {
      onToast?.(failure instanceof Error ? failure.message : String(failure), { tone: 'error' });
    } finally {
      setSavingLabel(false);
    }
  };

  return {
    status,
    reach,
    origin,
    pairingOrigin,
    port: status?.port ?? 8787,
    busy,
    statusError,
    devices: orderedDevices,
    devicesCount: devices?.length ?? 0,
    devicesOnline: devices ? onlineCount(devices) : 0,
    devicesError,
    identityKnown,
    self,
    phone,
    pairingOpen,
    pairing,
    pairingPhase,
    pairingBusy,
    pairingError,
    remaining,
    pairedDevice,
    flashDeviceId,
    editingId,
    editLabel,
    setEditLabel,
    savingLabel,
    confirmRevoke,
    revoking,
    retry: () => load({ force: true }),
    retryDevices: loadDevices,
    openPairing,
    closePairing,
    startRename,
    cancelRename: () => setEditingId(null),
    saveRename,
    setConfirmRevoke,
    revoke,
  };
}
