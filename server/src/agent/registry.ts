import {
  isBackendFeature,
  isEffortLevel,
  type AgentBackend,
  type AgentBackendInfo,
  type BackendFeature,
  type GoalState,
  type InputProfile,
  type PermissionMode,
  type ProjectInfo,
  type ReadModelProfile,
  type RuntimeInfo,
  type SessionDetail,
  type SessionSummary,
} from '@hermit/protocol';
import type { StartRun, RunHandle, RunOptions, BuiltinPromptDeclaration, CapabilitiesPayload } from './harness.js';
import type { SubagentProvider } from './subagents.js';
import type { GoalTranscriptSnapshot, SessionModeInfo, TranscriptSource } from './transcript.js';
import type { SessionPulse } from './turn-pulse.js';

/**
 * The registry every harness plugs into.
 *
 * A harness owns two things and nothing else: how a turn runs (`StartRun`) and
 * how its conversations are read (`TranscriptSource` plus the file scan the
 * read model indexes). Everything above this file — the run manager, the
 * WebSocket hub, the HTTP API, the sidebar — talks to the registry and never
 * to a backend module directly, so adding a third runtime is one registration.
 *
 * A session belongs to exactly one backend for its whole life. Its transcript
 * format, resume semantics and permission model are that backend's, so
 * "switching engines" is starting a new session, never re-binding an old one.
 */

/** One transcript file a harness found, before it is tagged with its backend. */
export interface ScannedFile {
  file: string;
  id: string;
  mtimeMs: number;
  size: number;
}

/** One transcript file the read model should index, with its owner. */
export interface ScannedTranscript extends ScannedFile {
  backend: AgentBackend;
}

export interface ScanResult {
  files: ScannedFile[];
  /** Directories that exist but could not be listed; not evidence of deletion. */
  unreadableDirs: Set<string>;
  /** This backend's root could be listed at all. */
  readable: boolean;
}

/**
 * Whether a runtime can be started on this machine, and why not.
 *
 * `reason` is server-side diagnosis only: it is logged and kept out of the
 * wire, because user-visible copy is translated on the client.
 */
export interface RuntimeAvailability {
  available: boolean;
  reason?: string;
}

export interface Harness {
  backend: AgentBackend;
  /**
   * 这个后端转录的读取方式。读模型、标题与增量刷新都问这份声明，不问 backend
   * 名：新 harness 只在自己的目录里声明一次，watcher 与解析器不改。
   */
  readModel: ReadModelProfile;
  /**
   * 这个后端实际具备的产品能力。必填：漏声明会让 UI 和服务端以为某个入口
   * 可用，所以注册时就校验存在、无重复、无未知值。
   */
  features: BackendFeature[];
  /**
   * 这个运行时提供的内置系统提示词，按展示顺序；第一个是新会话的默认。
   * 必填：服务端的白名单、默认值与会话摘要都从这里派生，不按 backend 名
   * 分支，新增 harness 只需在自己的目录里声明一次。
   */
  builtinPrompts: BuiltinPromptDeclaration[];
  startRun: StartRun;
  transcript: TranscriptSource;
  /** Enumerate this backend's transcript files. */
  scan(): ScanResult;
  /** Cheap "the root can be listed" check, without enumerating files. */
  rootReadable(): boolean;
  /** Whether this backend has a transcript for the session. */
  hasSession(id: string): boolean;
  /** The file behind a session, for "reveal in file manager". */
  transcriptFile(id: string): string | null;
  /**
   * Read this backend's subagent tree. Absent means the runtime has none:
   * the subagent routes answer empty and the backend does not declare the
   * `subagents` feature.
   */
  subagents?: SubagentProvider;
  /**
   * Whether this machine can start the runtime right now, and why not. 必填：
   * 列表、预热与该运行时的所有入口读同一份事实。同步且廉价——只做 PATH /
   * 文件存在性检查，不 spawn、不联网、不读大文件。
   */
  availability(): RuntimeAvailability;
  /**
   * Read the runtime's model/command list without running a turn, for the
   * picker's first fetch. Absent means the list only arrives from a real turn.
   * The implementation writes the shared capability cache under this backend.
   */
  warmCapabilities?(cwd: string): Promise<CapabilitiesPayload | null>;
  /**
   * The permission modes the runtime can run. Absent means all of them — the
   * Claude Code set, which is what the UI was built around.
   */
  permissionModes?: PermissionMode[];
  /**
   * What this runtime accepts as input. Read by the lowering seam, never by a
   * caller comparing backend names. Absent means the Claude Code baseline.
   */
  input?: InputProfile;
  /**
   * How the runtime drives a goal. `slash` (default) runs it as a command in
   * the conversation; `native` keeps the goal in the runtime and starts its
   * turns itself, so the owning run must stay alive and queued messages must
   * go in immediately instead of waiting for a turn end that never comes.
   */
  goalControl?: 'slash' | 'native';
  /**
   * The runtime accepts a caller-chosen session id when starting a fresh
   * conversation. Absent means a new conversation always gets a runtime-made
   * id, so a Hermit origin record with no runtime session behind it cannot be
   * continued under the same id.
   */
  presetSessionId?: boolean;
  /**
   * Read the goal this runtime currently holds for a session. Absent means the
   * goal only exists as conversation history (the slash baseline), so a
   * refreshed page has nothing to ask for. The HTTP layer calls this
   * declaration instead of importing a backend driver or checking its name.
   */
  readGoal?(sessionId: string): Promise<GoalState | null>;
  /**
   * A fixed effort vocabulary this runtime accepts for every model. Absent
   * means the model catalog is the only truth: the runtime maps or rejects the
   * level itself, so validation stops at a well-formed token.
   */
  effortLevels?: readonly string[];
}

const harnesses = new Map<AgentBackend, Harness>();

/** Builtin ids travel in URLs and pickers, so they stay in the same alphabet. */
const BUILTIN_PROMPT_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * 注册一个后端。能力声明是契约的一部分，注册时校验，避免运行时才发现
 * 一个入口没有对应的实现。
 */
export function registerHarness(harness: Harness): void {
  if (typeof harness.availability !== 'function') {
    throw new Error(`harness ${harness.backend} must declare availability()`);
  }
  const features = harness.features;
  if (!Array.isArray(features)) {
    throw new Error(`harness ${harness.backend} must declare its features`);
  }
  const seen = new Set<BackendFeature>();
  for (const feature of features) {
    if (!isBackendFeature(feature)) {
      throw new Error(`harness ${harness.backend} declares unknown feature: ${String(feature)}`);
    }
    if (seen.has(feature)) {
      throw new Error(`harness ${harness.backend} declares duplicate feature: ${feature}`);
    }
    seen.add(feature);
  }
  const builtins = harness.builtinPrompts;
  if (!Array.isArray(builtins) || builtins.length === 0) {
    throw new Error(`harness ${harness.backend} must declare its builtin prompts`);
  }
  const seenPrompts = new Set<string>();
  for (const prompt of builtins) {
    if (typeof prompt?.id !== 'string' || !BUILTIN_PROMPT_ID_RE.test(prompt.id)) {
      throw new Error(`harness ${harness.backend} declares an invalid builtin prompt id: ${String(prompt?.id)}`);
    }
    if (prompt.kind !== 'preset' && prompt.kind !== 'none') {
      throw new Error(`harness ${harness.backend} declares an invalid builtin prompt kind: ${String(prompt.kind)}`);
    }
    if (seenPrompts.has(prompt.id)) {
      throw new Error(`harness ${harness.backend} declares duplicate builtin prompt: ${prompt.id}`);
    }
    seenPrompts.add(prompt.id);
  }
  harnesses.set(harness.backend, harness);
}

export function harnessForBackend(backend: AgentBackend | undefined | null): Harness | null {
  if (!backend) return null;
  return harnesses.get(backend) ?? null;
}

/**
 * Legacy reads: a harness registered before the read-model declaration (or a
 * test double that only implements the execute/read/scan faces) reads as Claude
 * Code. New harnesses must declare; this keeps old registrations working
 * during the compatibility window instead of failing their first parse.
 */
const LEGACY_READ_MODEL: ReadModelProfile = {
  transcript: 'native-jsonl',
  history: 'native',
  title: { source: 'appended-line', lineTypes: ['custom-title', 'ai-title'] },
  externalSessions: true,
  resume: 'native',
};

/**
 * The read-side declaration for a session's runtime. Watchers, the index
 * parser and the external-turn tracker read this instead of comparing backend
 * names.
 */
export function readModelProfileFor(backend: AgentBackend | null | undefined): ReadModelProfile {
  return harnessForBackend(backend)?.readModel ?? LEGACY_READ_MODEL;
}

/**
 * The parser projection version per backend. Changing what a backend's index
 * parser outputs bumps only that backend's number; stored projections with a
 * different number are stale and reparse once. The exhaustive Record makes a
 * new harness declare its starting version.
 */
export const PARSER_VERSION: Record<AgentBackend, number> = {
  'claude-code': 2,
  codex: 3,
};

export function parserVersionFor(backend: AgentBackend): number {
  return PARSER_VERSION[backend];
}

export function allHarnesses(): Harness[] {
  return [...harnesses.values()];
}

/** Every mode the product knows; a backend without a list accepts all of them. */
const ALL_PERMISSION_MODES: PermissionMode[] = [
  'default',
  'acceptEdits',
  'plan',
  'bypassPermissions',
  'dontAsk',
  'auto',
];

/**
 * The input contract Claude Code has always had, for a harness registered
 * before the profile existed. New harnesses declare their own.
 */
const CLAUDE_INPUT_PROFILE: InputProfile = {
  command: 'leading-slash',
  skill: { sigil: '/', leadingOnly: true, multiple: 'first', fidelity: 'text-token' },
  file: { reference: 'at-path', injectsContent: true, spaces: 'quoted' },
  session: { injection: 'prompt-context', channel: 'UserPromptSubmit' },
};

/** The input declaration a session's runtime makes. */
function inputProfileFor(backend: AgentBackend | null | undefined): InputProfile {
  return harnessForBackend(backend)?.input ?? CLAUDE_INPUT_PROFILE;
}

/**
 * The declaration as the protocol's `RuntimeInfo`. The lowering seam reads
 * only `input`; the other fields keep the shape honest for a future caller.
 */
export function runtimeInfoFor(backend: AgentBackend): RuntimeInfo {
  const harness = harnessForBackend(backend);
  return {
    id: backend,
    label: backend,
    icon: 'terminal',
    available: harness?.availability().available ?? true,
    adapter: 'native-sdk',
    permissionModes: permissionModesFor(backend),
    features: featuresFor(backend),
    builtinPromptIds: harness?.builtinPrompts.map((prompt) => prompt.id) ?? [],
    input: inputProfileFor(backend),
    modelSwitch: 'session',
    effortSwitch: 'session',
  };
}

/** What the backend picker shows: every registered runtime and its state here. */
export function listBackends(): AgentBackendInfo[] {
  return [...harnesses.values()].map((harness) => ({
    backend: harness.backend,
    available: harness.availability().available,
    permissionModes: harness.permissionModes ?? ALL_PERMISSION_MODES,
    features: [...harness.features],
    builtinPromptIds: harness.builtinPrompts.map((prompt) => prompt.id),
    input: harness.input ?? CLAUDE_INPUT_PROFILE,
    forkCut: harness.readModel?.forkCut ?? 'chainUuid',
    goalControl: harness.goalControl ?? 'slash',
  }));
}

/** The builtin prompts a runtime declares, in display order. */
export function builtinPromptsFor(backend: AgentBackend): BuiltinPromptDeclaration[] {
  return [...(harnessForBackend(backend)?.builtinPrompts ?? [])];
}

/** The id a new draft of this runtime starts from: the first declaration. */
export function defaultBuiltinPromptId(backend: AgentBackend): string | null {
  return builtinPromptsFor(backend)[0]?.id ?? null;
}

/**
 * The declared id that sends like `kind`. A runtime without a declaration of
 * that kind (a legacy preset binding on a runtime with no preset) shows its
 * default builtin instead.
 */
export function builtinPromptIdForKind(backend: AgentBackend, kind: 'preset' | 'none'): string | null {
  const prompts = builtinPromptsFor(backend);
  return prompts.find((prompt) => prompt.kind === kind)?.id ?? prompts[0]?.id ?? null;
}

/** The declaration this runtime makes for `id`, or null when it names none. */
export function builtinPromptFor(id: string, backend: AgentBackend): BuiltinPromptDeclaration | null {
  return builtinPromptsFor(backend).find((prompt) => prompt.id === id) ?? null;
}

/**
 * Every builtin id any registered harness declares. Server-side validation
 * uses this merged set: a builtin id is a reserved name even when it belongs
 * to a runtime other than the one being written.
 */
export function allBuiltinPromptIds(): Set<string> {
  const ids = new Set<string>();
  for (const harness of harnesses.values()) {
    for (const prompt of harness.builtinPrompts) ids.add(prompt.id);
  }
  return ids;
}

/** The modes a session's runtime accepts, for validation at the run boundary. */
export function permissionModesFor(backend: AgentBackend): PermissionMode[] {
  const harness = harnessForBackend(backend);
  return harness?.permissionModes ?? ALL_PERMISSION_MODES;
}

/**
 * Whether a level is well-formed and acceptable for this runtime. A runtime
 * that declares a vocabulary only takes its own levels (Claude Code); one
 * without a declaration (Codex) takes any wire token and lets its model
 * catalog decide. `null` always means "do not override".
 */
export function effortAllowedForBackend(backend: AgentBackend, effort: string | null | undefined): boolean {
  if (effort === null || effort === undefined) return true;
  if (!isEffortLevel(effort)) return false;
  const declared = harnessForBackend(backend)?.effortLevels;
  return !declared || declared.includes(effort);
}

/**
 * 后端声明的产品能力，供服务端校验与后续 UI 使用。
 * 未注册的后端没有可声明的事实，返回空表。
 */
export function featuresFor(backend: AgentBackend): BackendFeature[] {
  return [...(harnessForBackend(backend)?.features ?? [])];
}

export function supportsFeature(backend: AgentBackend, feature: BackendFeature): boolean {
  return harnessForBackend(backend)?.features.includes(feature) ?? false;
}

/**
 * Which backend a session belongs to.
 *
 * Hermit records the backend when it creates a session and that record is
 * authoritative — it exists before the first transcript row does. Without it
 * (an external session, or a server that has not seen the record) the
 * transcript decides. Ids are UUIDs on every backend, so probing is the only
 * safe rule.
 */
let recordedBackendOf: (id: string) => AgentBackend | null | undefined = () => undefined;

/** Installed by the server so the registry can read `~/.hermit-ai` state. */
export function setRecordedBackendSource(source: (id: string) => AgentBackend | null | undefined): void {
  recordedBackendOf = source;
}

function harnessForSession(id: string, recorded?: AgentBackend | null): Harness | null {
  const known = harnessForBackend(recorded ?? recordedBackendOf(id));
  if (known) return known;
  for (const harness of harnesses.values()) {
    if (harness.hasSession(id)) return harness;
  }
  return null;
}

export function backendOfSession(id: string, recorded?: AgentBackend | null): AgentBackend | null {
  return harnessForSession(id, recorded)?.backend ?? null;
}

/**
 * The subagent reader for a session's backend. Null means the runtime has no
 * subagent model (or the session is unknown); callers answer with an empty
 * list rather than a backend-specific fallback.
 */
export function subagentProviderForSession(id: string, recorded?: AgentBackend | null): SubagentProvider | null {
  return harnessForSession(id, recorded)?.subagents ?? null;
}

/** Every transcript file, across backends, plus which roots were listable. */
interface TranscriptScan {
  files: ScannedTranscript[];
  unreadableDirs: Set<string>;
  readable: boolean;
  readableBackends: Set<AgentBackend>;
}

export function scanTranscripts(): TranscriptScan {
  const files: ScannedTranscript[] = [];
  const unreadableDirs = new Set<string>();
  const readableBackends = new Set<AgentBackend>();
  for (const harness of harnesses.values()) {
    const scan = harness.scan();
    if (scan.readable) readableBackends.add(harness.backend);
    for (const file of scan.files) files.push({ ...file, backend: harness.backend });
    for (const dir of scan.unreadableDirs) unreadableDirs.add(dir);
  }
  return { files, unreadableDirs, readable: readableBackends.size > 0, readableBackends };
}

export function findTranscriptFile(id: string, recorded?: AgentBackend | null): string | null {
  return harnessForSession(id, recorded)?.transcriptFile(id) ?? null;
}

/**
 * Read a session's turn pulse from the harness that owns it.
 *
 * The external-turn tracker needs the same turn boundary the session's own
 * parser produces, but it cannot know which format the file is in. The
 * registry answers that question once, so the tracker stays backend-neutral.
 */
export async function readPulseForSession(id: string, recorded?: AgentBackend | null): Promise<SessionPulse | null> {
  const readPulse = harnessForSession(id, recorded)?.transcript.readPulse;
  return readPulse ? readPulse(id) : null;
}

/**
 * Start one turn on the backend the run is bound to. The run manager is
 * constructed with this and never imports a backend runner itself.
 */
export function startRunFor(options: RunOptions): RunHandle {
  const harness = harnessForBackend(options.backend);
  if (!harness) throw new Error(`unknown agent backend: ${options.backend}`);
  return harness.startRun(options);
}

/* --------------------------- composite transcript -------------------------- */

type TranscriptPortSpy = (method: string, args: readonly unknown[]) => void;
let transcriptPortSpy: TranscriptPortSpy | null = null;

/**
 * Test-only parser spy hook for calls through the composite registry port:
 * HTTP native actions, the WebSocket hub and server callbacks that do not go
 * through an injected API dependency. Production leaves this null.
 */
export function __setTranscriptPortSpyForTests(spy: TranscriptPortSpy | null): void {
  transcriptPortSpy = spy;
}

function spyTranscriptPort(method: string, args: readonly unknown[]): void {
  transcriptPortSpy?.(method, args);
}

function mergeProjects(all: ProjectInfo[]): ProjectInfo[] {
  // Two backends can describe the same directories. A project is the folder,
  // not the backend: counts add up, the newest activity wins, and a project is
  // present only while at least one harness lists it.
  const byId = new Map<string, ProjectInfo>();
  for (const project of all) {
    const current = byId.get(project.id);
    if (!current) {
      byId.set(project.id, { ...project });
      continue;
    }
    current.sessionCount += project.sessionCount;
    if (project.lastActiveAt && (!current.lastActiveAt || project.lastActiveAt > current.lastActiveAt)) {
      current.lastActiveAt = project.lastActiveAt;
    }
    const paths = new Set([...(current.paths ?? [current.path]), ...(project.paths ?? [project.path])]);
    if (paths.size > 1) current.paths = [...paths];
  }
  return [...byId.values()].sort((a, b) => {
    const at = a.lastActiveAt ?? '';
    const bt = b.lastActiveAt ?? '';
    if (at !== bt) return bt.localeCompare(at);
    return a.name.localeCompare(b.name);
  });
}

/**
 * The read side of every backend as one `TranscriptSource`. Callers that only
 * need "a conversation" (the API, the hub, the desktop shell) use this; code
 * that is deliberately backend-specific (fork points, jsonl row helpers) keeps
 * importing its own module.
 */
export const transcripts: TranscriptSource = {
  listSessions(): SessionSummary[] {
    spyTranscriptPort('listSessions', []);
    const sessions: SessionSummary[] = [];
    for (const harness of harnesses.values()) sessions.push(...harness.transcript.listSessions());
    sessions.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return sessions;
  },
  listedSummary(id: string): SessionSummary | null {
    spyTranscriptPort('listedSummary', [id]);
    for (const harness of harnesses.values()) {
      const listed = harness.transcript.listedSummary;
      if (!listed) continue;
      const summary = listed(id);
      if (summary) return summary;
    }
    for (const harness of harnesses.values()) {
      if (harness.transcript.listedSummary) continue;
      const summary = harness.transcript.listSessions().find((session) => session.id === id);
      if (summary) return summary;
    }
    return null;
  },
  getSession(id: string): SessionDetail | null {
    spyTranscriptPort('getSession', [id]);
    return harnessForSession(id)?.transcript.getSession(id) ?? null;
  },
  hasSession(id: string): boolean {
    spyTranscriptPort('hasSession', [id]);
    const harness = harnessForSession(id);
    return harness ? harness.hasSession(id) : false;
  },
  transcriptFile(id: string): string | null {
    spyTranscriptPort('transcriptFile', [id]);
    return findTranscriptFile(id);
  },
  listProjects(): ProjectInfo[] {
    spyTranscriptPort('listProjects', []);
    return mergeProjects(allHarnesses().flatMap((harness) => harness.transcript.listProjects()));
  },
  async listProjectsAsync(): Promise<ProjectInfo[]> {
    spyTranscriptPort('listProjectsAsync', []);
    const lists = await Promise.all(
      allHarnesses().map((harness) =>
        harness.transcript.listProjectsAsync
          ? harness.transcript.listProjectsAsync()
          : Promise.resolve(harness.transcript.listProjects()),
      ),
    );
    return mergeProjects(lists.flat());
  },
  sessionsForProject(projectPath: string): SessionSummary[] {
    spyTranscriptPort('sessionsForProject', [projectPath]);
    return allHarnesses().flatMap((harness) => harness.transcript.sessionsForProject(projectPath));
  },
  async sessionsForProjectAsync(projectPath: string): Promise<SessionSummary[]> {
    spyTranscriptPort('sessionsForProjectAsync', [projectPath]);
    const lists = await Promise.all(
      allHarnesses().map((harness) =>
        harness.transcript.sessionsForProjectAsync
          ? harness.transcript.sessionsForProjectAsync(projectPath)
          : Promise.resolve(harness.transcript.sessionsForProject(projectPath)),
      ),
    );
    return lists.flat();
  },
  projectIdFor(projectPath: string): string {
    spyTranscriptPort('projectIdFor', [projectPath]);
    // Project ids encode the directory, not the backend, so any harness's
    // implementation answers for all of them.
    const harness = allHarnesses()[0];
    if (!harness) throw new Error('no harness registered');
    return harness.transcript.projectIdFor(projectPath);
  },
  projectPathFromId(id: string): string | null {
    spyTranscriptPort('projectPathFromId', [id]);
    const harness = allHarnesses()[0];
    return harness ? harness.transcript.projectPathFromId(id) : null;
  },
  knownProjectPaths(): Set<string> {
    spyTranscriptPort('knownProjectPaths', []);
    const out = new Set<string>();
    for (const harness of harnesses.values()) {
      for (const projectPath of harness.transcript.knownProjectPaths()) out.add(projectPath);
    }
    return out;
  },
  async readGoal(id: string): Promise<GoalState | null | undefined> {
    spyTranscriptPort('readGoal', [id]);
    return harnessForSession(id)?.transcript.readGoal(id);
  },
  readGoalTranscript(id: string): GoalTranscriptSnapshot | undefined {
    spyTranscriptPort('readGoalTranscript', [id]);
    return harnessForSession(id)?.transcript.readGoalTranscript?.(id);
  },
  async readSessionPermissionMode(id: string): Promise<PermissionMode | null> {
    spyTranscriptPort('readSessionPermissionMode', [id]);
    return (await harnessForSession(id)?.transcript.readSessionPermissionMode(id)) ?? null;
  },
  readSessionModeInfo(id: string): SessionModeInfo | null {
    spyTranscriptPort('readSessionModeInfo', [id]);
    return harnessForSession(id)?.transcript.readSessionModeInfo(id) ?? null;
  },
  readPulse(id: string): Promise<SessionPulse | null> {
    spyTranscriptPort('readPulse', [id]);
    return readPulseForSession(id);
  },
};
