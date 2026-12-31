/**
 * Security state computed once by the Supervisor and shared with the API over
 * the authenticated internal IPC channel: public-entry/public-mode state, the
 * dynamic + configured Origin allow-list, allowed ports and this machine's
 * addresses. The API answers auth checks from this snapshot only, so health,
 * stop and forwarded requests cannot disagree about who is allowed.
 */
import {
  applyAuthSecurityOverlay,
  clearAuthSecurityOverlay,
  snapshotAuthSecurity,
  type AuthSecuritySnapshot,
} from '../http/auth.js';
import { applyPublicAccessSnapshot, snapshotPublicAccess, type PublicAccessSnapshot } from '../state/public-access.js';

export interface SecurityStateSnapshot {
  version: number;
  updatedAt: string;
  publicAccess: PublicAccessSnapshot;
  auth: AuthSecuritySnapshot;
}

export interface SecurityStateMessage {
  type: 'security.state';
  snapshot: SecurityStateSnapshot;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown, maxItems = 512): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= maxItems &&
    value.every((entry) => typeof entry === 'string' && entry.length <= 512)
  );
}

export function isSecurityStateSnapshot(raw: unknown): raw is SecurityStateSnapshot {
  if (!isRecord(raw)) return false;
  if (typeof raw.version !== 'number' || !Number.isInteger(raw.version) || raw.version < 1) return false;
  if (typeof raw.updatedAt !== 'string' || raw.updatedAt.length === 0 || raw.updatedAt.length > 64) return false;
  const publicAccess = raw.publicAccess;
  if (!isRecord(publicAccess)) return false;
  if (!isStringArray(publicAccess.funnelOrigins)) return false;
  if (!isStringArray(publicAccess.publicOrigins)) return false;
  if (!isStringArray(publicAccess.publicHosts)) return false;
  if (typeof publicAccess.secretRequired !== 'boolean') return false;
  if (typeof publicAccess.probeOk !== 'boolean') return false;
  const auth = raw.auth;
  if (!isRecord(auth)) return false;
  if (!isStringArray(auth.dynamicOrigins)) return false;
  if (!isStringArray(auth.configuredOrigins)) return false;
  if (!isStringArray(auth.allowedHostnames)) return false;
  if (!isStringArray(auth.allowedPorts)) return false;
  if (!isStringArray(auth.ownAddresses)) return false;
  return true;
}

export function isSecurityStateMessage(raw: unknown): raw is SecurityStateMessage {
  return isRecord(raw) && raw.type === 'security.state' && isSecurityStateSnapshot(raw.snapshot);
}

/** Build a snapshot from the Supervisor's live public-access + auth state. */
export function buildSecurityStateSnapshot(version: number): SecurityStateSnapshot {
  return {
    version,
    updatedAt: new Date().toISOString(),
    publicAccess: snapshotPublicAccess(),
    auth: snapshotAuthSecurity(),
  };
}

/** Install a Supervisor snapshot into the API's public-access and auth modules. */
export function applySecurityStateSnapshot(snapshot: SecurityStateSnapshot): void {
  applyPublicAccessSnapshot(snapshot.publicAccess);
  applyAuthSecurityOverlay(snapshot.auth);
}

/** Test-only: drop the overlay so the API/legacy process uses live probing again. */
export function clearSecurityStateForTests(): void {
  clearAuthSecurityOverlay();
}
