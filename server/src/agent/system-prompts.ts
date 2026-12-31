import { createHash, randomUUID } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import {
  AGENT_BACKENDS,
  type AgentBackend,
  type Preferences,
  type PromptKind,
  type ServerErrorCode,
  type SessionPromptSummary,
  type SystemPromptDetail,
  type SystemPromptInfo,
  type SystemPromptsResponse,
} from '@hermit/protocol';
import { assertCanWritePersistentState, canWritePersistentState } from '../supervisor/writer-gate.js';
import {
  CONFIG_FILE,
  DATA_DIR,
  applyPreferencesPatch,
  getPreferences,
  loadConfig,
  updateConfig,
  withFileLock,
} from '../config.js';
import type { ResolvedPrompt, SessionPromptBinding } from './harness.js';
import {
  allBuiltinPromptIds,
  builtinPromptFor,
  builtinPromptIdForKind,
  builtinPromptsFor,
  defaultBuiltinPromptId,
} from './registry.js';

const RESERVED_MARKER = '__SYSTEM_PROMPT_DYNAMIC_BOUNDARY__';
const MAX_TEXT_BYTES = 64 * 1024;
const MAX_STORE_BYTES = 1024 * 1024;
const MAX_PROMPTS = 200;
const MAX_NAME_LENGTH = 80;
const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const HASH_RE = /^[0-9a-f]{64}$/;

interface StoredPrompt {
  name: string;
  text: string;
  createdAt: string;
  updatedAt: string;
}

interface PromptLibraryFile {
  version: 1;
  prompts: Record<string, StoredPrompt>;
}

export class PromptStoreError extends Error {
  constructor(
    readonly code: ServerErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'PromptStoreError';
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isPromptKind(value: string): value is PromptKind {
  return value === 'preset' || value === 'none' || value === 'custom' || value === 'append';
}

function isBackend(value: string): value is AgentBackend {
  return (AGENT_BACKENDS as readonly string[]).includes(value);
}

function isSessionId(value: string): boolean {
  return SESSION_ID_RE.test(value) && value !== '.' && value !== '..';
}

function now(): string {
  return new Date().toISOString();
}

function byteLength(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

function sha256(text: string): string {
  return createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');
}

function atomicWrite(file: string, data: string | Buffer): void {
  assertCanWritePersistentState();
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(tmp, data, { mode: 0o600 });
  try {
    renameSync(tmp, file);
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch {
      /* best effort */
    }
    throw error;
  }
}

function validName(value: unknown): string {
  if (typeof value !== 'string') throw new PromptStoreError('system_prompt_name_invalid', '提示词名称无效');
  const name = value.trim();
  if (!name || name.length > MAX_NAME_LENGTH) {
    throw new PromptStoreError('system_prompt_name_invalid', '提示词名称需为 1–80 个字符');
  }
  return name;
}

function validText(value: unknown): string {
  if (typeof value !== 'string') throw new PromptStoreError('system_prompt_text_empty', '提示词内容不能为空');
  if (!value.trim()) throw new PromptStoreError('system_prompt_text_empty', '提示词内容不能为空');
  if (value.includes(RESERVED_MARKER)) {
    throw new PromptStoreError('system_prompt_reserved_marker', '提示词包含保留标记');
  }
  if (byteLength(value) > MAX_TEXT_BYTES) {
    throw new PromptStoreError('system_prompt_too_large', '单条提示词不能超过 64 KiB');
  }
  return value;
}

function infoFor(id: string, prompt: StoredPrompt): SystemPromptInfo {
  return {
    id,
    kind: 'custom',
    name: prompt.name,
    charCount: prompt.text.length,
    byteSize: byteLength(prompt.text),
    builtin: false,
    updatedAt: prompt.updatedAt,
  };
}

function builtinInfo(id: string, kind: PromptKind): SystemPromptInfo {
  return { id, kind, builtin: true };
}

/**
 * 显示会话实际使用的提示词。旧绑定可能记着别的后端；按会话后端的声明归类
 * 内置项，后者没有这种 kind 时显示它自己的默认内置项，避免把 Codex 的运行时
 * 默认显示成 Claude preset。
 */
function bindingSummary(binding: SessionPromptBinding, backend?: AgentBackend): SessionPromptSummary {
  const effective = backend ?? binding.backend;
  if (binding.kind === 'preset' || binding.kind === 'none') {
    const id = builtinPromptIdForKind(effective, binding.kind) ?? binding.kind;
    return { id, kind: binding.kind };
  }
  return {
    id: binding.promptId ?? (binding.textHash ? `blob:${binding.textHash.slice(0, 12)}` : 'custom'),
    kind: binding.kind,
    ...(binding.name ? { name: binding.name } : {}),
  };
}

export class PromptStore {
  readonly promptsFile: string;
  readonly bindingsDir: string;
  readonly blobsDir: string;
  private readonly bindings = new Map<string, SessionPromptBinding>();
  /**
   * Names seen by the last successful directory read. Every binding is written
   * through this store, so an id that is absent here is also absent on disk;
   * keeping the set avoids one `existsSync` per session on every list request.
   */
  private readonly bindingFiles = new Set<string>();
  /** Ids checked since the last directory read and found to have no file. */
  private readonly bindingAbsent = new Set<string>();
  /**
   * A write that failed after the CLI had already created a session. The
   * binding stays in memory so a later read can retry the write instead of
   * silently treating the session as unbound.
   */
  private readonly pendingBindings = new Map<string, SessionPromptBinding>();
  /**
   * The bindings directory itself could not be read. Every session must then
   * report its binding as unavailable rather than as absent: absent means "a
   * legacy conversation with no fixed prompt", and falling through to it would
   * silently change a live conversation's prompt and invalidate its cache.
   * Reads retry the directory once so a transient failure can recover without
   * a restart.
   */
  private bindingLoadError: ServerErrorCode | null = null;

  constructor(dataDir: string = DATA_DIR) {
    this.promptsFile = path.join(dataDir, 'system-prompts.json');
    this.bindingsDir = path.join(dataDir, 'prompt-bindings');
    this.blobsDir = path.join(dataDir, 'prompt-blobs');
    this.loadBindings();
  }

  /* ----------------------------- content library ---------------------------- */

  private readLibrary(strict: boolean): { prompts: Map<string, StoredPrompt>; corrupt: boolean } {
    let raw: string;
    try {
      raw = readFileSync(this.promptsFile, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { prompts: new Map(), corrupt: false };
      if (strict) throw new PromptStoreError('system_prompt_store_corrupt', '无法读取提示词库');
      return { prompts: new Map(), corrupt: true };
    }
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!isRecord(parsed) || parsed.version !== 1 || !isRecord(parsed.prompts)) throw new Error('bad shape');
      const prompts = new Map<string, StoredPrompt>();
      for (const [id, value] of Object.entries(parsed.prompts)) {
        if (!isRecord(value)) throw new Error('bad prompt');
        const name = value.name;
        const text = value.text;
        if (typeof name !== 'string' || typeof text !== 'string') throw new Error('bad prompt');
        if (typeof value.createdAt !== 'string' || typeof value.updatedAt !== 'string') throw new Error('bad prompt');
        prompts.set(id, { name, text, createdAt: value.createdAt, updatedAt: value.updatedAt });
      }
      return { prompts, corrupt: false };
    } catch {
      if (strict) throw new PromptStoreError('system_prompt_store_corrupt', '提示词库已损坏');
      return { prompts: new Map(), corrupt: true };
    }
  }

  list(backend: AgentBackend = 'claude-code'): SystemPromptsResponse {
    if (!isBackend(backend)) backend = 'claude-code';
    const { prompts, corrupt } = this.readLibrary(false);
    const builtins = builtinPromptsFor(backend).map((prompt) => builtinInfo(prompt.id, prompt.kind));
    const user = [...prompts.entries()]
      .map(([id, prompt]) => infoFor(id, prompt))
      .sort((a, b) => (a.name ?? '').localeCompare(b.name ?? ''));
    return { backend, prompts: [...builtins, ...user], ...(corrupt ? { corrupt: true as const } : {}) };
  }

  get(id: string): SystemPromptDetail {
    if (allBuiltinPromptIds().has(id)) throw new PromptStoreError('system_prompt_builtin', '内置提示词没有可编辑正文');
    const { prompts } = this.readLibrary(true);
    const prompt = prompts.get(id);
    if (!prompt) throw new PromptStoreError('system_prompt_unknown', '提示词不存在');
    return { ...infoFor(id, prompt), text: prompt.text };
  }

  async create(input: { name: string; text: string }): Promise<SystemPromptInfo> {
    const name = validName(input.name);
    const text = validText(input.text);
    return withFileLock(this.promptsFile, () => {
      const prompts = this.readLibraryForWrite();
      if (prompts.size >= MAX_PROMPTS) throw new PromptStoreError('system_prompt_limit', '提示词数量已达上限');
      let total = byteLength(text);
      for (const prompt of prompts.values()) total += byteLength(prompt.text);
      if (total > MAX_STORE_BYTES) throw new PromptStoreError('system_prompt_limit', '提示词库总容量已达上限');
      const id = randomUUID();
      const at = now();
      const stored: StoredPrompt = { name, text, createdAt: at, updatedAt: at };
      prompts.set(id, stored);
      this.writeLibrary(prompts);
      return infoFor(id, stored);
    });
  }

  async update(id: string, patch: { name?: string; text?: string }): Promise<SystemPromptInfo> {
    if (allBuiltinPromptIds().has(id)) throw new PromptStoreError('system_prompt_builtin', '内置提示词不可编辑');
    const name = patch.name === undefined ? undefined : validName(patch.name);
    const text = patch.text === undefined ? undefined : validText(patch.text);
    return withFileLock(this.promptsFile, () => {
      const prompts = this.readLibraryForWrite();
      const existing = prompts.get(id);
      if (!existing) throw new PromptStoreError('system_prompt_unknown', '提示词不存在');
      const next: StoredPrompt = {
        name: name ?? existing.name,
        text: text ?? existing.text,
        createdAt: existing.createdAt,
        updatedAt: now(),
      };
      let total = 0;
      for (const [promptId, prompt] of prompts) total += byteLength(promptId === id ? next.text : prompt.text);
      if (total > MAX_STORE_BYTES) throw new PromptStoreError('system_prompt_limit', '提示词库总容量已达上限');
      prompts.set(id, next);
      this.writeLibrary(prompts);
      return infoFor(id, next);
    });
  }

  async delete(id: string): Promise<void> {
    if (allBuiltinPromptIds().has(id)) throw new PromptStoreError('system_prompt_builtin', '内置提示词不可删除');
    await withFileLock(CONFIG_FILE, async () => {
      const config = loadConfig();
      if (AGENT_BACKENDS.some((backend) => config.defaultSystemPromptIds?.[backend] === id)) {
        throw new PromptStoreError('system_prompt_is_default', '这是默认提示词，请先更换默认值');
      }
      await withFileLock(this.promptsFile, () => {
        const prompts = this.readLibraryForWrite();
        if (!prompts.delete(id)) throw new PromptStoreError('system_prompt_unknown', '提示词不存在');
        this.writeLibrary(prompts);
      });
    });
  }

  async updateDefaults(patch: Partial<Record<AgentBackend, string | null>>): Promise<Preferences> {
    await updateConfig(async (config) => {
      const next = { ...(config.defaultSystemPromptIds ?? {}) };
      for (const backend of AGENT_BACKENDS) {
        if (!Object.hasOwn(patch, backend)) continue;
        const id = patch[backend];
        if (id === null) {
          delete next[backend];
          continue;
        }
        if (typeof id !== 'string' || !id) {
          throw new PromptStoreError('system_prompt_unknown', '提示词不存在');
        }
        if (allBuiltinPromptIds().has(id)) {
          // 内置值属于某一个后端：不能把 Claude 的 preset 记成 Codex 的默认。
          if (!builtinPromptFor(id, backend)) {
            throw new PromptStoreError('system_prompt_unknown', '该后端没有这个内置提示词');
          }
          next[backend] = id;
          continue;
        }
        await withFileLock(this.promptsFile, () => {
          const prompts = this.readLibraryForWrite();
          if (!prompts.has(id)) throw new PromptStoreError('system_prompt_unknown', '提示词不存在');
          next[backend] = id;
        });
      }
      applyPreferencesPatch(config, { defaultSystemPromptIds: next });
    });
    return getPreferences();
  }

  private writeLibrary(prompts: Map<string, StoredPrompt>): void {
    const file: PromptLibraryFile = { version: 1, prompts: Object.fromEntries(prompts) };
    const data = `${JSON.stringify(file, null, 2)}\n`;
    try {
      atomicWrite(this.promptsFile, data);
    } catch {
      throw new PromptStoreError('settings_write_failed', '提示词库写入失败');
    }
  }

  /** A write may replace a corrupt file, but only after preserving the original. */
  private readLibraryForWrite(): Map<string, StoredPrompt> {
    try {
      return this.readLibrary(true).prompts;
    } catch (error) {
      if (error instanceof PromptStoreError && error.code === 'system_prompt_store_corrupt') {
        this.backupCorruptStore();
      }
      throw error;
    }
  }

  /** Keep the corrupt original readable when a later fix replaces it. */
  backupCorruptStore(): void {
    if (!existsSync(this.promptsFile)) return;
    try {
      copyFileSync(this.promptsFile, `${this.promptsFile}.corrupt-${Date.now()}`);
    } catch {
      /* best effort */
    }
  }

  /** Writer activation reloads binding directory state from disk. */
  reloadBindingsForWriterActivation(): void {
    this.bindings.clear();
    this.bindingFiles.clear();
    this.bindingAbsent.clear();
    this.pendingBindings.clear();
    this.bindingLoadError = null;
    this.loadBindings();
  }

  /* -------------------------------- bindings -------------------------------- */

  private loadBindings(): void {
    let names: string[];
    try {
      if (canWritePersistentState()) mkdirSync(this.bindingsDir, { recursive: true, mode: 0o700 });
      names = readdirSync(this.bindingsDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT' && !canWritePersistentState()) {
        this.bindingLoadError = null;
        this.bindings.clear();
        this.bindingFiles.clear();
        this.bindingAbsent.clear();
        return;
      }
      // A directory that does not exist yet simply means no session is bound;
      // mkdirSync already creates it, so an error here is real (permissions,
      // I/O, a file in the way). Remember it instead of treating every
      // conversation as unbound, and let a later read retry this method.
      this.bindingLoadError = 'system_prompt_binding_corrupt';
      return;
    }
    this.bindingLoadError = null;
    this.bindings.clear();
    this.bindingFiles.clear();
    this.bindingAbsent.clear();
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const sessionId = name.slice(0, -5);
      if (!isSessionId(sessionId)) continue;
      this.bindingFiles.add(sessionId);
      try {
        this.bindings.set(sessionId, this.parseBindingFile(sessionId));
      } catch {
        // A corrupt file stays visible to readBinding, which re-reads it and
        // reports the real code; it is not cached as a permanent failure.
      }
    }
  }

  private bindingFile(sessionId: string): string {
    return path.join(this.bindingsDir, `${sessionId}.json`);
  }

  private parseBindingFile(sessionId: string): SessionPromptBinding {
    let raw: string;
    try {
      raw = readFileSync(this.bindingFile(sessionId), 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new PromptStoreError('system_prompt_blob_missing', 'binding 不存在');
      }
      throw new PromptStoreError('system_prompt_binding_corrupt', 'binding 读取失败');
    }
    try {
      const value = JSON.parse(raw) as unknown;
      if (!isRecord(value)) throw new Error('bad binding');
      const backend = typeof value.backend === 'string' && isBackend(value.backend) ? value.backend : null;
      const kind = typeof value.kind === 'string' && isPromptKind(value.kind) ? value.kind : null;
      if (!backend || !kind || typeof value.createdAt !== 'string') throw new Error('bad binding');
      if (value.promptId !== undefined && typeof value.promptId !== 'string') throw new Error('bad binding');
      if (value.name !== undefined && typeof value.name !== 'string') throw new Error('bad binding');
      if (value.textHash !== undefined && typeof value.textHash !== 'string') throw new Error('bad binding');
      if ((kind === 'custom' || kind === 'append') && typeof value.textHash !== 'string') {
        throw new PromptStoreError('system_prompt_blob_missing', 'binding 缺少文本 hash');
      }
      return {
        backend,
        kind,
        ...(value.promptId ? { promptId: value.promptId } : {}),
        ...(value.name ? { name: value.name } : {}),
        ...(value.textHash ? { textHash: value.textHash } : {}),
        createdAt: value.createdAt,
      };
    } catch (error) {
      if (error instanceof PromptStoreError) throw error;
      throw new PromptStoreError('system_prompt_binding_corrupt', 'binding 已损坏');
    }
  }

  private readBinding(
    sessionId: string,
    options: { retryPending?: boolean; retryLoad?: boolean } = {},
  ): SessionPromptBinding | undefined {
    // A client-supplied id reaches this through the run/interject path; never
    // let it address a file outside the bindings directory.
    if (!isSessionId(sessionId)) return undefined;
    // A previous write failed while the session was being adopted. Retry it
    // before reading: returning `absent` here would silently replace the
    // prompt the user picked with the CLI minimum. Summary/list reads do not
    // retry, so a broken disk does not turn every list request into a write.
    const pending = this.pendingBindings.get(sessionId);
    if (pending && options.retryPending !== false) this.saveBinding(sessionId, pending);
    const cached = this.bindings.get(sessionId);
    if (cached) return cached;
    if (this.bindingLoadError) {
      if (options.retryLoad === false) {
        throw new PromptStoreError(this.bindingLoadError, 'binding 目录不可读');
      }
      // The directory may have become readable since the last failure. Only a
      // second failure is reported; a successful reload clears the latch.
      this.loadBindings();
      if (this.bindingLoadError) {
        throw new PromptStoreError(this.bindingLoadError, 'binding 目录不可读');
      }
      const reloaded = this.bindings.get(sessionId);
      if (reloaded) return reloaded;
    }
    // The directory read is the fast path. An id seen absent is cached as
    // absent; an unknown id is checked once and then classified, so a list
    // request does not stat every legacy session on every refresh.
    if (this.bindingFiles.has(sessionId)) {
      const binding = this.parseBindingFile(sessionId);
      this.bindings.set(sessionId, binding);
      return binding;
    }
    if (this.bindingAbsent.has(sessionId)) return undefined;
    if (!existsSync(this.bindingFile(sessionId))) {
      this.bindingAbsent.add(sessionId);
      return undefined;
    }
    this.bindingFiles.add(sessionId);
    const binding = this.parseBindingFile(sessionId);
    this.bindings.set(sessionId, binding);
    return binding;
  }

  bindingForSummary(sessionId: string, backend?: AgentBackend): SessionPromptSummary | undefined {
    try {
      // A list request must stay read-only: do not retry a failed write or a
      // failed directory read here. The run path performs those retries.
      const binding = this.readBinding(sessionId, { retryPending: false, retryLoad: false });
      return binding ? bindingSummary(binding, backend) : undefined;
    } catch {
      // readBinding already recorded the exact code (missing blob vs corrupt);
      // the summary simply has no row to show.
      return undefined;
    }
  }

  /**
   * Read a binding for copying. The blob it names must still resolve: a fork
   * that copied metadata only would be created successfully and then fail on
   * its first turn, leaving no clean way back.
   */
  bindingForCopy(sessionId: string): SessionPromptBinding | undefined {
    const binding = this.readBinding(sessionId);
    if (binding) this.resolveBinding(binding);
    return binding;
  }

  saveBinding(sessionId: string, binding: SessionPromptBinding): void {
    if (!isSessionId(sessionId)) {
      throw new PromptStoreError('system_prompt_binding_write_failed', 'session id 非法');
    }
    try {
      atomicWrite(this.bindingFile(sessionId), `${JSON.stringify(binding, null, 2)}\n`);
      this.bindings.set(sessionId, binding);
      this.bindingFiles.add(sessionId);
      this.bindingAbsent.delete(sessionId);
      this.pendingBindings.delete(sessionId);
    } catch {
      // Keep the binding so readBinding can retry it. Throwing without keeping
      // it would leave the session permanently unbound after one disk error.
      this.pendingBindings.set(sessionId, binding);
      throw new PromptStoreError('system_prompt_binding_write_failed', 'binding 写入失败');
    }
  }

  /**
   * Remove a session's binding (and its blob when no other session references
   * it). Used when deleting a session and as the repair path for a corrupt
   * binding; the next run then behaves like a legacy session with no fixed
   * prompt.
   */
  deleteBinding(sessionId: string): void {
    if (!isSessionId(sessionId)) {
      throw new PromptStoreError('system_prompt_binding_write_failed', 'session id 非法');
    }
    const binding =
      this.bindings.get(sessionId) ??
      this.pendingBindings.get(sessionId) ??
      (this.bindingFiles.has(sessionId)
        ? (() => {
            try {
              return this.parseBindingFile(sessionId);
            } catch {
              return undefined;
            }
          })()
        : undefined);
    // Remove the file before changing any cache: if unlink fails, the session
    // must keep the binding it had on disk instead of silently running without
    // a prompt until the next restart resurrects the file.
    try {
      unlinkSync(this.bindingFile(sessionId));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw new PromptStoreError('system_prompt_binding_write_failed', 'binding 删除失败');
      }
    }
    this.bindings.delete(sessionId);
    this.bindingFiles.delete(sessionId);
    this.bindingAbsent.add(sessionId);
    this.pendingBindings.delete(sessionId);
    if (binding?.textHash) this.gcBlob(binding.textHash);
  }

  /** Drop a blob no remaining binding references. */
  private gcBlob(hash: string): void {
    // Only a canonical content hash can name a file under blobsDir. A binding
    // restored from an untrusted file must not turn deletion into an unlink of
    // an arbitrary path.
    if (!HASH_RE.test(hash)) return;
    // Without a complete directory scan we cannot prove the blob is unused.
    // Leaking a file is safe; deleting prompt text still referenced by another
    // session is not.
    if (this.bindingLoadError) return;
    // A binding whose write failed lives only here until the next read retries
    // it; deleting the blob now would make that retry write a dangling binding.
    for (const pending of this.pendingBindings.values()) {
      if (pending.textHash === hash) return;
    }
    for (const sessionId of this.bindingFiles) {
      let binding: SessionPromptBinding | undefined;
      try {
        binding = this.bindings.get(sessionId) ?? this.parseBindingFile(sessionId);
      } catch {
        // An unreadable binding may reference this blob; treat it as a
        // reference and leave the file for a later cleanup.
        return;
      }
      if (binding?.textHash === hash) return;
    }
    try {
      unlinkSync(path.join(this.blobsDir, `${hash}.txt`));
    } catch {
      /* best effort: a missing blob is already the desired state */
    }
  }

  copyBinding(fromSessionId: string, toSessionId: string, binding?: SessionPromptBinding): void {
    const source = binding ?? this.bindingForCopy(fromSessionId);
    if (!source) return;
    this.saveBinding(toSessionId, source);
  }

  /* -------------------------------- resolve --------------------------------- */

  private resolveBinding(binding: SessionPromptBinding): ResolvedPrompt {
    if (binding.kind === 'preset') return { kind: 'preset' };
    if (binding.kind === 'none') return { kind: 'none' };
    const hash = binding.textHash;
    if (!hash) throw new PromptStoreError('system_prompt_blob_missing', '缺少提示词文本');
    if (!HASH_RE.test(hash)) throw new PromptStoreError('system_prompt_blob_corrupt', '提示词 hash 非法');
    const file = path.join(this.blobsDir, `${hash}.txt`);
    let raw: Buffer;
    try {
      raw = readFileSync(file);
    } catch {
      throw new PromptStoreError('system_prompt_blob_missing', '提示词文本不存在');
    }
    if (sha256(raw.toString('utf8')) !== hash) {
      throw new PromptStoreError('system_prompt_blob_corrupt', '提示词文本已损坏');
    }
    const text = raw.toString('utf8');
    return binding.kind === 'append' ? { kind: 'append', text } : { kind: 'custom', text };
  }

  private writeBlob(text: string): string {
    const hash = sha256(text);
    const file = path.join(this.blobsDir, `${hash}.txt`);
    const bytes = Buffer.from(text, 'utf8');
    try {
      if (existsSync(file)) {
        const existing = readFileSync(file);
        if (sha256(existing.toString('utf8')) === hash) return hash;
        atomicWrite(file, bytes);
        return hash;
      }
      atomicWrite(file, bytes);
      return hash;
    } catch {
      throw new PromptStoreError('system_prompt_blob_write_failed', '提示词文本写入失败');
    }
  }

  private userPrompt(id: string): StoredPrompt {
    const { prompts } = this.readLibrary(true);
    const prompt = prompts.get(id);
    if (!prompt) throw new PromptStoreError('system_prompt_unknown', '提示词不存在');
    return prompt;
  }

  bindingForRun(input: {
    sessionId: string | null;
    explicit?: SessionPromptBinding;
    draftSystemPromptId?: string;
    backend?: AgentBackend;
  }): {
    resolved: ResolvedPrompt;
    binding?: SessionPromptBinding;
    source: 'explicit' | 'session' | 'draft' | 'default' | 'absent';
  } {
    if (input.explicit) {
      return { resolved: this.resolveBinding(input.explicit), binding: input.explicit, source: 'explicit' };
    }

    if (input.sessionId) {
      const binding = this.readBinding(input.sessionId);
      if (!binding) return { resolved: { kind: 'none' }, source: 'absent' };
      // A binding is fixed when the session starts, including the backend it
      // was resolved for. An old Codex session may carry a `claude-code` row
      // from before prompts were backend-aware; reading it is still safe:
      // preset resolves to the runtime's own instructions on Codex, and a
      // custom/append text is backend-neutral.
      return { resolved: this.resolveBinding(binding), binding, source: 'session' };
    }

    const backend = input.backend ?? 'claude-code';
    const requested = input.draftSystemPromptId;
    let id = requested;
    let source: 'draft' | 'default' = 'draft';
    if (!id) {
      id = getPreferences().defaultSystemPromptIds?.[backend] ?? defaultBuiltinPromptId(backend) ?? 'none';
      source = 'default';
    }
    const built = this.bindingForId(id, requested !== undefined, backend);
    return { resolved: built.resolved, binding: built.binding, source };
  }

  private bindingForId(
    id: string,
    explicit: boolean,
    backend: AgentBackend = 'claude-code',
  ): { resolved: ResolvedPrompt; binding: SessionPromptBinding } {
    const at = now();
    const builtin = builtinPromptFor(id, backend);
    if (builtin) {
      return {
        resolved: builtin.kind === 'preset' ? { kind: 'preset' } : { kind: 'none' },
        binding: { backend, kind: builtin.kind, createdAt: at },
      };
    }
    // A builtin of another runtime is not a library prompt: the run boundary
    // validates `(id, backend)` and must not silently resolve it here.
    if (allBuiltinPromptIds().has(id)) {
      throw new PromptStoreError('system_prompt_unknown', '该后端没有这个内置提示词');
    }
    let prompt: StoredPrompt;
    try {
      prompt = this.userPrompt(id);
    } catch (error) {
      // A draft's configured default is not an explicit choice. If the library
      // is corrupt or the prompt no longer exists, start from the backend's
      // own builtin instead of failing the first message; an explicit pick
      // still reports the real error.
      if (
        !explicit &&
        error instanceof PromptStoreError &&
        (error.code === 'system_prompt_store_corrupt' || error.code === 'system_prompt_unknown')
      ) {
        return this.bindingForId(defaultBuiltinPromptId(backend) ?? 'none', true, backend);
      }
      throw error;
    }
    const textHash = this.writeBlob(prompt.text);
    return {
      resolved: { kind: 'custom', text: prompt.text },
      binding: {
        backend,
        kind: 'custom',
        promptId: id,
        name: prompt.name,
        textHash,
        createdAt: at,
      },
    };
  }

  /* ----------------------------- misc helpers ------------------------------- */

  /** Test/dev helper: drop the in-memory cache so a file read is exercised. */
  clearMemory(): void {
    this.bindings.clear();
    this.bindingFiles.clear();
    this.bindingAbsent.clear();
    this.pendingBindings.clear();
    this.bindingLoadError = null;
    this.loadBindings();
  }
}
