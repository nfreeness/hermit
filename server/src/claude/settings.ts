import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync, statSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { resolveSettings } from '@anthropic-ai/claude-agent-sdk';
import type {
  ClaudeSettingsFile,
  ClaudeSettingsProvenance,
  ClaudeSettingsScope,
  ClaudeSettingsSnapshot,
} from '@hermit/protocol';
import { CLAUDE_CONFIG_DIR } from '../config.js';
import { readSnapshot, snapshotBeforeWrite } from './backups.js';
import { writeFileAtomically } from './fsutil.js';
import { findInvalidKeys } from './settings-probe.js';
import { errorMessage } from '../coded-error.js';

export { findInvalidKeys } from './settings-probe.js';

/**
 * Claude Code settings live in three filesystem tiers that the CLI merges
 * (user < project < local). Hermit edits exactly those files so a change here is
 * visible in `claude` itself — no second configuration format.
 */
export function settingsPath(scope: ClaudeSettingsScope, cwd: string | null): string | null {
  if (scope === 'user') return path.join(CLAUDE_CONFIG_DIR, 'settings.json');
  if (!cwd) return null;
  if (scope === 'project') return path.join(cwd, '.claude', 'settings.json');
  if (scope === 'local') return path.join(cwd, '.claude', 'settings.local.json');
  return null;
}

/** Thrown when the CLI would reject the file, so the write must not happen. */
export class SettingsRejectedError extends Error {
  /** Why the CLI drops the tier, when the resolver can tell us. */
  reason: string;
  constructor(reason: string) {
    super(reason);
    this.reason = reason;
  }
}

/**
 * The CLI reads settings.json as strict JSON: a single `//` comment, a block
 * comment or a trailing comma makes it drop the whole tier without an error.
 * `stripJsonc` exists only so Hermit can still *show* such a file in the raw
 * editor and tell the user what is wrong — it never feeds the effective view.
 */
export function parseJsonc(text: string): { value: unknown; error?: string; relaxed?: boolean } {
  const source = text.trim();
  if (!source) return { value: {} };
  try {
    return { value: JSON.parse(source) };
  } catch {
    /* fall through: the file is not strict JSON, but may still be readable */
  }
  try {
    return { value: JSON.parse(stripJsonc(source)), relaxed: true };
  } catch (error) {
    return { value: {}, error: errorMessage(error) };
  }
}

function stripJsonc(source: string): string {
  let out = '';
  let inString = false;
  let inLineComment = false;
  let inBlockComment = false;
  let escaped = false;
  for (let i = 0; i < source.length; i += 1) {
    const char = source[i];
    const next = source[i + 1];
    if (inLineComment) {
      if (char === '\n') {
        inLineComment = false;
        out += char;
      }
      continue;
    }
    if (inBlockComment) {
      if (char === '*' && next === '/') {
        inBlockComment = false;
        i += 1;
      }
      continue;
    }
    if (inString) {
      out += char;
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      out += char;
      continue;
    }
    if (char === '/' && next === '/') {
      inLineComment = true;
      i += 1;
      continue;
    }
    if (char === '/' && next === '*') {
      inBlockComment = true;
      i += 1;
      continue;
    }
    out += char;
  }
  // Drop trailing commas before a closing brace/bracket.
  return out.replace(/,\s*([}\]])/g, '$1');
}

function readFile(scope: ClaudeSettingsScope, cwd: string | null): ClaudeSettingsFile {
  const file = settingsPath(scope, cwd);
  if (!file) {
    return { scope, path: '', exists: false, text: '', value: {} };
  }
  if (!existsSync(file)) return { scope, path: file, exists: false, text: '', value: {} };
  try {
    const text = readFileSync(file, 'utf8');
    const parsed = parseJsonc(text);
    const isObject = parsed.value !== null && typeof parsed.value === 'object' && !Array.isArray(parsed.value);
    // A settings file holding an array, a scalar or `null` is not something the
    // CLI reads as settings. Reporting `value: {}` for it would let the patch
    // path merge onto an empty object and overwrite the original content.
    const shapeError =
      !isObject && !parsed.error
        ? `设置文件必须是一个 JSON 对象，当前是${
            parsed.value === null ? ' null' : Array.isArray(parsed.value) ? '数组' : '标量'
          }`
        : undefined;
    const value = isObject ? (parsed.value as Record<string, unknown>) : {};
    const error = parsed.error ?? shapeError;
    return {
      scope,
      path: file,
      exists: true,
      text,
      value,
      version: versionOf(text),
      ...(error ? { error } : {}),
      ...(parsed.relaxed ? { relaxed: true } : {}),
    };
  } catch (error) {
    return {
      scope,
      path: file,
      exists: true,
      text: '',
      value: {},
      error: errorMessage(error),
    };
  }
}

/**
 * A fingerprint of the file's current bytes, handed to the client so a write can
 * be refused when the file changed underneath it. Content-based rather than an
 * mtime, because two writers can land in the same filesystem timestamp tick.
 */
function versionOf(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 16);
}

/** The current on-disk version of a tier, or null when the file is absent. */
export function settingsFileVersion(scope: ClaudeSettingsScope, cwd: string | null): string | null {
  const file = settingsPath(scope, cwd);
  if (!file || !existsSync(file)) return null;
  try {
    return versionOf(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** Raised when the caller's version no longer matches the file on disk. */
export class SettingsConflictError extends Error {
  /** Version the client was looking at, and the one the file has now. */
  expected: string | null;
  actual: string | null;
  constructor(expected: string | null, actual: string | null) {
    super('设置文件已被其他窗口或外部编辑器修改，请重新加载后再改');
    this.expected = expected;
    this.actual = actual;
  }
}

/**
 * Refuses a write whose base version is stale. An absent file is represented as
 * `null` on both sides, so "create the file" and "the file vanished" are still
 * distinguishable from a plain mismatch.
 */
function assertVersion(scope: ClaudeSettingsScope, cwd: string | null, expected: unknown): void {
  if (expected === undefined) return;
  const wanted = typeof expected === 'string' ? expected : null;
  const actual = settingsFileVersion(scope, cwd);
  if (wanted !== actual) throw new SettingsConflictError(wanted, actual);
}

export function readSettingsFile(scope: ClaudeSettingsScope, cwd: string | null): ClaudeSettingsFile {
  return readFile(scope, cwd);
}

export function readSettingsObject(
  scope: ClaudeSettingsScope,
  cwd: string | null,
): { value: Record<string, unknown>; error?: string; relaxed?: boolean } {
  const file = readFile(scope, cwd);
  if (file.error) return { value: {}, error: file.error };
  return { value: file.value, ...(file.relaxed ? { relaxed: true } : {}) };
}

export interface PermissionModeAvailability {
  autoDisabled: boolean;
  bypassDisabled: boolean;
}

/**
 * Which plan-exit targets Claude Code will accept. This is a read-only mirror
 * of the two settings that remove a target; the CLI still enforces them. A
 * tier that does not parse as strict JSON is dropped by the CLI, so it must not
 * contribute a disable here either. Restrictions only tighten: one tier
 * disabling a mode cannot be re-enabled by a later tier.
 */
export function readPermissionModeAvailability(cwd: string | null): PermissionModeAvailability {
  const scopes: ClaudeSettingsScope[] = cwd ? ['user', 'project', 'local'] : ['user'];
  let autoDisabled = false;
  let bypassDisabled = false;
  for (const scope of scopes) {
    const { value, error, relaxed } = readSettingsObject(scope, cwd);
    if (error || relaxed) continue;
    const permissions =
      value.permissions && typeof value.permissions === 'object'
        ? (value.permissions as Record<string, unknown>)
        : null;
    if (value.disableAutoMode === 'disable' || permissions?.disableAutoMode === 'disable') autoDisabled = true;
    if (permissions?.disableBypassPermissionsMode === 'disable') bypassDisabled = true;
  }
  return { autoDisabled, bypassDisabled };
}

function settingSourcesFor(cwd: string | null): ClaudeSettingsScope[] {
  return cwd ? ['user', 'project', 'local'] : ['user'];
}

/**
 * What the CLI's own merge engine says about the file we just wrote.
 *
 * `accepted` — the tier is listed in `sources`.
 * `ignored`  — the tier is missing, but it loads once a known-good key is
 *              added: its own keys are simply not honored at this level
 *              (managed-only settings such as `deniedModels`).
 * `invalid`  — the tier is missing and the probe named the offending keys.
 * `unknown`  — the tier is missing and the probe could not tell why: the budget
 *              ran out, or the rejection only appears when several keys are
 *              combined and no single subtree carries it. This must not be
 *              treated as accepted — the CLI drops the whole file either way.
 */
type TierVerdict = 'accepted' | 'ignored' | 'invalid' | 'unknown';

async function tierVerdict(scope: ClaudeSettingsScope, cwd: string | null): Promise<TierVerdict> {
  const resolved = await resolveSettings({
    ...(cwd ? { cwd } : {}),
    settingSources: settingSourcesFor(cwd),
  });
  if (resolved.sources.some((source) => source.source === scope)) return 'accepted';
  // The tier may be absent because it is ignored rather than invalid: the
  // diagnosis returns no keys for a file that loads once a known-good key is
  // added. `null` means nothing could be concluded.
  const value = readFile(scope, cwd).value;
  if (Object.keys(value).length === 0) return 'invalid';
  const invalid = await findInvalidKeys(scope, value).catch(() => null);
  if (invalid === null) return 'unknown';
  return invalid.length === 0 ? 'ignored' : 'invalid';
}

/**
 * Diagnosis results, keyed by the exact bytes of the tier that was probed.
 *
 * A broken file can cost up to `PROBE_BUDGET` resolver calls, and every write
 * broadcasts a reload to every connected client — without this cache the same
 * broken file would be re-probed once per client per write. The version is a
 * content hash, so an unchanged file always hits and nothing can go stale.
 */
const diagnosisCache = new Map<string, string[]>();

/** How many diagnosed files to remember; the edits that matter are the recent ones. */
const DIAGNOSIS_CACHE_LIMIT = 32;

async function invalidKeysFor(file: ClaudeSettingsFile): Promise<string[] | null> {
  const key = `${file.scope}:${file.path}:${file.version ?? ''}`;
  const cached = diagnosisCache.get(key);
  if (cached) return cached;
  const found = await findInvalidKeys(file.scope, file.value).catch(() => null);
  if (found === null) return null;
  diagnosisCache.delete(key);
  diagnosisCache.set(key, found);
  if (diagnosisCache.size > DIAGNOSIS_CACHE_LIMIT) {
    const oldest = diagnosisCache.keys().next();
    if (!oldest.done) diagnosisCache.delete(oldest.value);
  }
  return found;
}

export async function buildSettingsSnapshot(cwd: string | null): Promise<ClaudeSettingsSnapshot> {
  const files = [readFile('user', cwd), ...(cwd ? [readFile('project', cwd), readFile('local', cwd)] : [])];
  let effective: Record<string, unknown> = {};
  let provenance: Record<string, ClaudeSettingsProvenance> = {};
  let acceptedScopes: Set<ClaudeSettingsScope> | null = null;
  try {
    const resolved = await resolveSettings({
      ...(cwd ? { cwd } : {}),
      settingSources: settingSourcesFor(cwd),
    });
    effective = (resolved.effective ?? {}) as Record<string, unknown>;
    provenance = resolved.provenance as Record<string, ClaudeSettingsProvenance>;
    acceptedScopes = new Set(resolved.sources.map((source) => source.source as ClaudeSettingsScope));
  } catch {
    // Falling back to the user file keeps the editor usable on machines where
    // the SDK cannot resolve the cascade.
    effective = readSettingsObject('user', cwd).value;
  }
  if (acceptedScopes) {
    for (const file of files) {
      // A tier the resolver did not list is one the CLI has dropped. An empty
      // object never appears there either, and has nothing to diagnose.
      if (
        !file.exists ||
        file.error ||
        file.relaxed ||
        Object.keys(file.value).length === 0 ||
        acceptedScopes.has(file.scope)
      ) {
        continue;
      }
      const invalidKeys = await invalidKeysFor(file);
      if (invalidKeys && invalidKeys.length > 0) file.invalidKeys = invalidKeys;
    }
  }
  return {
    cwd,
    effective,
    provenance,
    files,
    updatedAt: new Date().toISOString(),
  };
}

/** Keys that would let a dotted path walk out of the settings object. */
const FORBIDDEN_SEGMENTS = new Set(['__proto__', 'prototype', 'constructor']);

/**
 * Patch keys use dotted paths (`permissions.defaultMode`, `sandbox.enabled`) so
 * one control can change a nested value without replacing the whole object the
 * CLI wrote. A `null` value deletes the key, which is how a settings tier says
 * "inherit from the lower precedence file".
 */
export function mergeSettingsPatch(
  base: Record<string, unknown>,
  patch: Record<string, unknown>,
): Record<string, unknown> | null {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return null;
  const next = structuredClone(base) as Record<string, unknown>;
  for (const [rawKey, value] of Object.entries(patch)) {
    const parts = rawKey.split('.').filter(Boolean);
    if (parts.length === 0) continue;
    if (parts.some((part) => FORBIDDEN_SEGMENTS.has(part))) continue;
    setByPath(next, parts, value);
  }
  return next;
}

function setByPath(root: Record<string, unknown>, parts: string[], value: unknown): void {
  const removing = value === null || value === undefined;
  const trail: Record<string, unknown>[] = [root];
  let cursor: Record<string, unknown> = root;
  for (let i = 0; i < parts.length - 1; i += 1) {
    const key = parts[i];
    const child = cursor[key];
    if (!child || typeof child !== 'object' || Array.isArray(child)) {
      if (removing) return;
      const fresh: Record<string, unknown> = {};
      cursor[key] = fresh;
      cursor = fresh;
    } else {
      cursor = child as Record<string, unknown>;
    }
    trail.push(cursor);
  }
  const leaf = parts[parts.length - 1];
  if (removing) {
    delete cursor[leaf];
    // Drop only the containers this deletion emptied. Objects the CLI wrote for
    // its own reasons (`permissions: {}`, `hooks: {}`) are left alone.
    for (let i = trail.length - 1; i > 0; i -= 1) {
      if (Object.keys(trail[i]).length > 0) break;
      delete trail[i - 1][parts[i - 1]];
    }
  } else {
    cursor[leaf] = value;
  }
}

/** Follows a symlinked settings file so dotfile-managed configs stay linked. */
export function writeTarget(file: string): string {
  try {
    return lstatSync(file).isSymbolicLink() ? realpathSync(file) : file;
  } catch {
    // Missing file or dangling link: writing through would lose the link's
    // target, so replace the link path itself.
    return file;
  }
}

interface WriteResult {
  path: string;
  /**
   * Set when the CLI's merge engine could not be consulted at all. The client
   * words the warning: the server should not bake in a Chinese sentence.
   */
  unverified?: boolean;
  /** Version of the bytes just written, so the client can edit on top of them. */
  version: string | null;
}

/**
 * Replaces one settings file with an object. Unknown keys are preserved by the
 * caller (it edits a copy of the parsed file), so writing never prunes a key
 * this UI does not know about.
 *
 * The written file is validated with the CLI's own resolver before the call
 * returns. A tier the CLI would silently drop is rolled back and reported, since
 * one bad value otherwise disables every permission rule in that file.
 */
export async function writeSettingsObject(
  scope: ClaudeSettingsScope,
  cwd: string | null,
  value: Record<string, unknown>,
  expectedVersion?: unknown,
): Promise<WriteResult> {
  const file = settingsPath(scope, cwd);
  if (!file) throw new Error(scope === 'user' ? '无法定位用户设置文件' : '需要先选择一个项目');
  const target = writeTarget(file);
  const mode = scope === 'user' ? 0o600 : existsSync(target) ? statSync(target).mode & 0o777 : 0o644;
  // Checked as close to the write as possible, so a competing write that landed
  // while the caller was editing is the one case this refuses.
  assertVersion(scope, cwd, expectedVersion);
  const previous = existsSync(target) ? readFileSync(target, 'utf8') : null;
  const nextText = JSON.stringify(value, null, 2) + '\n';
  writeFileAtomically(target, nextText, mode);
  const version = versionOf(nextText);

  // An empty object is never listed in `sources`, so there is nothing to verify.
  if (Object.keys(value).length === 0) {
    snapshotBeforeWrite(file, scope, previous, nextText);
    return { path: file, version };
  }

  let verdict: TierVerdict;
  try {
    verdict = await tierVerdict(scope, cwd);
  } catch {
    snapshotBeforeWrite(file, scope, previous, nextText);
    return {
      path: file,
      version,
      unverified: true,
    };
  }
  if (verdict === 'accepted' || verdict === 'ignored') {
    // Only after the CLI accepts the write: a rejected change was rolled back,
    // so there is nothing to undo and a snapshot would just be noise.
    snapshotBeforeWrite(file, scope, previous, nextText);
    return { path: file, version };
  }

  if (previous === null) {
    try {
      unlinkSync(target);
    } catch {
      /* best effort rollback */
    }
  } else {
    writeFileAtomically(target, previous, mode);
  }
  throw new SettingsRejectedError(
    verdict === 'unknown'
      ? 'Claude Code 会丢弃这个文件里的全部设置，但没能定位到具体是哪些键。请打开原始 JSON 检查，改动已撤销'
      : 'Claude Code 会丢弃这个文件里的全部设置（某个键的类型或取值不合法），改动已撤销',
  );
}

/** Writes raw editor text after validating it as strict JSON. */
export async function writeSettingsText(
  scope: ClaudeSettingsScope,
  cwd: string | null,
  text: string,
  expectedVersion?: unknown,
): Promise<WriteResult & { value: Record<string, unknown> }> {
  const trimmed = text.trim();
  let parsed: unknown = {};
  if (trimmed) {
    try {
      parsed = JSON.parse(trimmed);
    } catch (error) {
      throw new Error(
        `JSON 解析失败：${errorMessage(error)}。Claude Code 只接受标准 JSON，注释与尾逗号会让整个文件失效。`,
      );
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('设置文件必须是一个 JSON 对象');
  }
  const value = parsed as Record<string, unknown>;
  const written = await writeSettingsObject(scope, cwd, value, expectedVersion);
  return { ...written, value };
}

/**
 * Puts a snapshot's text back on disk.
 *
 * Restoring goes through the same write path as any other edit, so an old
 * snapshot that a newer CLI schema no longer accepts is refused and the file is
 * left exactly as it was. That is the honest outcome: a snapshot is a record of
 * the past, not a guarantee it is still valid.
 */
export async function restoreSettingsSnapshot(
  scope: ClaudeSettingsScope,
  cwd: string | null,
  id: string,
  expectedVersion?: unknown,
): Promise<WriteResult & { value: Record<string, unknown> }> {
  const file = settingsPath(scope, cwd);
  if (!file) throw new Error(scope === 'user' ? '无法定位用户设置文件' : '需要先选择一个项目');
  const text = readSnapshot(file, id);
  if (text === null) throw new Error('找不到这个历史版本');
  // Parsed as strict JSON because that is what the CLI reads; a snapshot written
  // by an older Hermit is still strict, so this only guards a corrupted file.
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error('这个历史版本不是合法 JSON，无法恢复');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('这个历史版本不是 JSON 对象，无法恢复');
  }
  return writeSettingsText(scope, cwd, text, expectedVersion);
}
