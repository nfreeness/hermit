/**
 * What the permission card may offer, derived from the signals Claude Code
 * sends with a `can_use_tool` ask.
 *
 * The CLI's own TUI builds approve options the same way: a persistent "don't
 * ask again" row exists only when the ask carries suggestions to persist, and
 * an ask that is not classifier-approvable never gets one.
 * `classifier_approvable` is not mapped into the SDK callback, so the visible
 * proxies are:
 *
 * - `decisionReasonType === 'safetyCheck'`: a bypass-immune safety check.
 * - `decisionReasonType === 'subcommandResults'` with reason text: for a
 *   compound command the wire type stays `subcommandResults`; its reason text
 *   is the nested check's warning and prefers a non-approvable check. The CLI
 *   would hide the persistent row whenever any nested reason says so, so
 *   hiding here is the conservative side (this can over-hide an approvable
 *   compound ask; that is a convenience loss, not a safety hole). A nested
 *   `outside_reads_blocked` check suppresses its reason text entirely, so its
 *   code is checked separately.
 * - `decisionReasonCode === 'org_ask_ceiling'`: an organization caps this MCP
 *   tool at "ask", and a persisted rule cannot lift the cap.
 * - An empty suggestion list, or one that only tightens permissions (a deny
 *   rule, an allow-rule removal, a removed directory): there is nothing to
 *   grant, so the CLI offers only "once".
 *
 * Rendering a "本会话总是允许" button without a persisting rule is not just
 * cosmetic: the allow response would carry an empty `updatedPermissions`, so
 * the choice silently degrades to allow-once.
 */

import type { PermissionPersistScope } from '@hermit/protocol';

export interface PermissionAskSignals {
  suggestions?: unknown;
  suppressAlwaysAllowRule?: boolean;
  decisionReason?: string;
  /**
   * The SDK runtime forwards `decision_reason_type` and
   * `decision_reason_code` on the ask, but its published `CanUseTool` options
   * do not declare them yet.
   */
  decisionReasonType?: string;
  decisionReasonCode?: string;
}

export interface PermissionAskMeta {
  canPersistAllow: boolean;
  decisionReason?: string;
  /** Where the suggested rule would live; the card names the choice by it. */
  persistScope?: PermissionPersistScope;
}

export function permissionAskMeta(signals: PermissionAskSignals): PermissionAskMeta {
  const suggestions = Array.isArray(signals.suggestions) ? signals.suggestions : [];
  // Only updates that grant access justify a persistent choice. A suggestion
  // that adds a deny rule or removes a directory is a tightening, not an
  // "always allow"; the CLI does not offer the row for those either.
  const grants = suggestions.filter(grantsAccess);
  const decisionReason = sanitizePermissionReason(signals.decisionReason);
  // A compound command's nested safety check is only visible through its
  // reason text; the wrapper itself carries none.
  const nestedSafety = signals.decisionReasonType === 'subcommandResults' && decisionReason.length > 0;
  const canPersistAllow =
    grants.length > 0 &&
    signals.suppressAlwaysAllowRule !== true &&
    signals.decisionReasonType !== 'safetyCheck' &&
    !nestedSafety &&
    signals.decisionReasonCode !== 'org_ask_ceiling' &&
    signals.decisionReasonCode !== 'outside_reads_blocked';
  const persistScope = canPersistAllow ? scopeOfSuggestions(grants) : undefined;
  return {
    canPersistAllow,
    ...(decisionReason ? { decisionReason } : {}),
    ...(persistScope ? { persistScope } : {}),
  };
}

/**
 * Whether a suggested update grants access. This mirrors the CLI's own
 * tightening filter exactly: an `addRules` for deny, an allow-rule removal and
 * a directory removal only tighten. `replaceRules` counts even when it carries
 * a deny behavior, `setMode` and `addDirectories` count, and so does anything
 * the CLI does not recognize as tightening.
 */
function grantsAccess(item: unknown): boolean {
  if (!item || typeof item !== 'object') return false;
  const update = item as { type?: unknown; behavior?: unknown };
  if (update.type === 'addRules') return update.behavior === 'allow';
  if (update.type === 'removeRules') return update.behavior !== 'allow';
  if (update.type === 'removeDirectories') return false;
  return true;
}

/**
 * Claude Code names its persistent option by where the rule lands ("this
 * session" / "this project" / "always"). A mixed set takes the widest scope;
 * `session` and `cliArg` are not written to disk, so on their own they still
 * name a session-scoped choice.
 */
function scopeOfSuggestions(suggestions: unknown[]): PermissionPersistScope {
  const destinations = new Set<string>();
  for (const item of suggestions) {
    if (!item || typeof item !== 'object') continue;
    const destination = (item as { destination?: unknown }).destination;
    if (typeof destination === 'string') destinations.add(destination);
  }
  if (destinations.has('userSettings')) return 'user';
  if (destinations.has('projectSettings') || destinations.has('localSettings')) return 'project';
  return 'session';
}

const PERSISTENT_DESTINATIONS = new Set(['userSettings', 'projectSettings', 'localSettings']);

/**
 * The CLI records a grant as permanent only when a rule lands on disk. A
 * session- or CLI-scoped update (`session` / `cliArg`) is `user_temporary`,
 * which is also what the CLI infers when the host omits the classification.
 */
export function isPersistentAllow(updates: unknown): boolean {
  if (!Array.isArray(updates)) return false;
  // Only the granting updates decide the label; a tightening update that lands
  // in user settings must not turn a "this session" choice into permanent.
  return updates.filter(grantsAccess).some((item) => {
    if (!item || typeof item !== 'object') return false;
    const destination = (item as { destination?: unknown }).destination;
    return typeof destination === 'string' && PERSISTENT_DESTINATIONS.has(destination);
  });
}

/**
 * The rules to persist for a "remember" answer, or undefined. Both the card
 * and the answer path go through this, so an old client cannot write a rule
 * the ask never offered.
 */
export function persistedAllowUpdates(
  remember: boolean,
  canPersistAllow: boolean,
  suggestions: unknown,
): unknown[] | undefined {
  if (!remember || !canPersistAllow || !Array.isArray(suggestions)) return undefined;
  return suggestions.length > 0 ? suggestions : undefined;
}

const ANSI_ESCAPE = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007]*(?:\u0007|\u001b\\)|\u009d[^\u009c]*\u009c/g;
// An OSC without its terminator swallows the rest of the string; drop it whole
// rather than leave the payload visible. Covers the 7-bit and 8-bit forms.
const DANGLING_OSC = /(?:\u001b\]|\u009d)[\s\S]*$/;
// C0/C1 controls plus every Unicode format character (bidi controls, zero-width
// marks, soft hyphens, tag characters): reason text is untrusted and only for
// display, so none of them may reorder or hide what the user reads. Tabs and
// newlines stay: they are ordinary whitespace.
const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\p{Cf}]/gu;

/** The CLI documents that reason text may carry ANSI escapes; strip them. */
export function sanitizePermissionReason(text: unknown, maxLength = 600): string {
  if (typeof text !== 'string') return '';
  const clean = text
    .replace(ANSI_ESCAPE, '')
    .replace(DANGLING_OSC, '')
    .replace(/\u001b/g, '')
    .replace(CONTROL_CHARS, '')
    .trim();
  const points = Array.from(clean);
  if (points.length <= maxLength) return clean;
  return `${truncateAtGrapheme(clean, maxLength)}…`;
}

/**
 * Cut at a grapheme-cluster boundary. Code-point counting keeps surrogate
 * pairs intact but could still split a combining sequence; a truncated emoji
 * or stacked accent renders as a broken glyph.
 */
function truncateAtGrapheme(text: string, maxLength: number): string {
  const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
  let cut = '';
  let points = 0;
  for (const { segment } of segmenter.segment(text)) {
    const size = Array.from(segment).length;
    if (points + size > maxLength) break;
    cut += segment;
    points += size;
  }
  return cut;
}
