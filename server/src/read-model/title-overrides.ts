/**
 * File keys and in-memory title state shared by the read model and the Codex
 * name overlay.
 *
 * A file key is `${mtimeMs}:${size}`; it is parsed into numbers and compared
 * by mtime first, then size. String comparison would order `:900` after `:1000`
 * and let an older parse overwrite a newer title.
 */
export interface FileKey {
  mtimeMs: number;
  size: number;
}

export function parseFileKey(value: string | null | undefined): FileKey | null {
  if (typeof value !== 'string') return null;
  const separator = value.lastIndexOf(':');
  if (separator <= 0 || separator === value.length - 1) return null;
  const mtimeMs = Number(value.slice(0, separator));
  const size = Number(value.slice(separator + 1));
  if (!Number.isFinite(mtimeMs) || !Number.isFinite(size)) return null;
  return { mtimeMs, size };
}

/** Negative when `a` precedes `b`, positive when it follows, zero when equal. */
export function compareFileKeys(a: FileKey, b: FileKey): number {
  if (a.mtimeMs !== b.mtimeMs) return a.mtimeMs < b.mtimeMs ? -1 : 1;
  if (a.size !== b.size) return a.size < b.size ? -1 : 1;
  return 0;
}

export interface TitleOverride {
  title: string;
  token: number;
  /** Snapshot key at apply time (transcript key or session_index key). */
  baseKey: FileKey | null;
  /** Key attached after the async stat of the written file; null until ready. */
  writeKey: FileKey | null;
  appliedAt: number;
}

export interface TitleWatermark {
  key: FileKey;
  title: string;
}

const transcriptOverrides = new Map<string, TitleOverride>();
const transcriptWatermarks = new Map<string, TitleWatermark>();
const codexOverrides = new Map<string, TitleOverride>();
let nextToken = 1;
export type TitleDomain = 'transcript' | 'codex';

/** TTL timers are keyed by title domain (`transcript` or `codex`) and session. */
const titleTtlTimers = new Map<string, ReturnType<typeof setTimeout>>();

function titleTimerKey(domain: TitleDomain, id: string): string {
  return `${domain}\u0000${id}`;
}

function clearTitleTtlTimer(domain: TitleDomain, id: string): void {
  const key = titleTimerKey(domain, id);
  const timer = titleTtlTimers.get(key);
  if (timer) {
    clearTimeout(timer);
    titleTtlTimers.delete(key);
  }
}

export function clearAllTitleTtlTimers(): void {
  for (const timer of titleTtlTimers.values()) clearTimeout(timer);
  titleTtlTimers.clear();
}

export function scheduleTitleTtlTimer(
  id: string,
  domain: TitleDomain,
  token: number,
  ttlMs: number,
  onExpire: (id: string, domain: TitleDomain, token: number) => void,
): void {
  clearTitleTtlTimer(domain, id);
  const key = titleTimerKey(domain, id);
  const timer = setTimeout(() => {
    titleTtlTimers.delete(key);
    onExpire(id, domain, token);
  }, ttlMs);
  timer.unref?.();
  titleTtlTimers.set(key, timer);
}

/** Test hook: active TTL timer count, optionally scoped to one domain/session. */
export function __titleTtlTimerCountForTests(domain?: TitleDomain, id?: string): number {
  if (!domain) return titleTtlTimers.size;
  if (id === undefined) {
    let count = 0;
    const prefix = `${domain}\u0000`;
    for (const key of titleTtlTimers.keys()) if (key.startsWith(prefix)) count += 1;
    return count;
  }
  return titleTtlTimers.has(titleTimerKey(domain, id)) ? 1 : 0;
}

export function nextTitleToken(): number {
  const token = nextToken;
  nextToken += 1;
  return token;
}

export function getTranscriptTitleOverride(id: string): TitleOverride | undefined {
  return transcriptOverrides.get(id);
}

export function setTranscriptTitleOverride(id: string, override: TitleOverride): void {
  transcriptOverrides.set(id, override);
}

/** Clear only when `token` is absent or still current; returns whether cleared. */
export function clearTranscriptTitleOverride(id: string, token?: number): boolean {
  const current = transcriptOverrides.get(id);
  if (!current) return false;
  if (token !== undefined && current.token !== token) return false;
  transcriptOverrides.delete(id);
  clearTitleTtlTimer('transcript', id);
  return true;
}

export function getTranscriptTitleWatermark(id: string): TitleWatermark | undefined {
  return transcriptWatermarks.get(id);
}

export function setTranscriptTitleWatermark(id: string, watermark: TitleWatermark): void {
  transcriptWatermarks.set(id, watermark);
}

export function getCodexTitleOverride(id: string): TitleOverride | undefined {
  return codexOverrides.get(id);
}

export function setCodexTitleOverride(id: string, override: TitleOverride): void {
  codexOverrides.set(id, override);
}

export function clearCodexTitleOverride(id: string, token?: number): boolean {
  const current = codexOverrides.get(id);
  if (!current) return false;
  if (token !== undefined && current.token !== token) return false;
  codexOverrides.delete(id);
  clearTitleTtlTimer('codex', id);
  return true;
}

/** Remove every title record owned by one session (remove/reset). */
export function clearSessionTitleState(id: string): void {
  transcriptOverrides.delete(id);
  transcriptWatermarks.delete(id);
  codexOverrides.delete(id);
  clearTitleTtlTimer('transcript', id);
  clearTitleTtlTimer('codex', id);
}

/** Clear records on a production projection reset; tokens stay monotonic. */
export function clearAllTitleOverrides(): void {
  transcriptOverrides.clear();
  transcriptWatermarks.clear();
  codexOverrides.clear();
  clearAllTitleTtlTimers();
}

export function resetTitleOverrideStateForTests(): void {
  clearAllTitleOverrides();
  nextToken = 1;
}
