// Shared wire types between server and web.

import type { SearchRange } from './search.js';
import type { ContentOrder, Order, StateOrder } from './order.js';
import type { ClientCapability, ServerCapability } from './capabilities.js';
import type {
  RunResyncCancelMsg,
  RunResyncChunkMsg,
  RunResyncCommitMsg,
  RunResyncErrorMsg,
  RunResyncRequestMsg,
  RunResyncStartMsg,
} from './run-resync.js';

export type PermissionMode = 'default' | 'acceptEdits' | 'plan' | 'bypassPermissions' | 'dontAsk' | 'auto';

/**
 * Reasoning effort is the runtime's own vocabulary, not a shared enum: each
 * model catalog lists the levels it accepts (Codex reports `ultra` / `none`
 * for some models, Claude Code has its own five). The wire type is therefore
 * an open token; `EFFORT_LEVELS` remains Claude Code's known set, used for the
 * account-level preference and as a display fallback.
 *
 * `max` is session-only for Claude Code: the CLI never writes it to a settings
 * file, so Hermit keeps it in its own state.
 */
export const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

/**
 * Display order for levels Hermit knows. A runtime's own list order wins where
 * it reports one; this only orders a union assembled from several models and
 * resolves "nearest level" previews. Unknown levels follow in encounter order.
 */
export const EFFORT_LEVEL_ORDER = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const;

export type EffortLevel = string;

const EFFORT_TOKEN_RE = /^[a-z][a-z0-9_-]{0,31}$/;

/** Any runtime effort token; narrowing to one runtime's set is separate. */
export function isEffortLevel(value: unknown): value is EffortLevel {
  return typeof value === 'string' && EFFORT_TOKEN_RE.test(value);
}

/** A level Claude Code's SDK and settings accept. */
export function isKnownEffortLevel(value: unknown): value is (typeof EFFORT_LEVELS)[number] {
  return typeof value === 'string' && (EFFORT_LEVELS as readonly string[]).includes(value);
}

export type NoticeLevel = 'info' | 'success' | 'warning' | 'error';

/**
 * A notice the server worded. The Chinese `text` stays the fallback; the UI
 * translates from this code at render time so a notice still on screen follows
 * a language switch.
 */
export type NoticeCode = 'goal_met' | 'goal_failed';

export type ImageMediaType = 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp';

export interface ImageRef {
  id: string;
  url: string;
  mediaType: ImageMediaType;
  byteLength: number;
  name?: string;
}

export interface ContextUsage {
  usedTokens: number;
  maxTokens: number;
  percentage: number;
  autoCompactThreshold?: number;
  isAutoCompactEnabled?: boolean;
  categories?: { name: string; tokens: number; kind: string }[];
  /** Where this figure came from: live SDK, transcript usage, or /context output. */
  source?: 'sdk' | 'transcript' | 'context-command';
  /** True when maxTokens/usage is inferred from the transcript rather than reported. */
  estimated?: boolean;
  model?: string;
  contextAt?: string;
}

/**
 * One reasoning level a model declares. `id` is sent to the harness as-is;
 * Hermit does not interpret it. `label` is the harness's own display text and
 * is not translated. The list is ordered: the picker shows it in this order.
 */
export interface EffortOption {
  id: string;
  label?: string;
  description?: string;
}

export interface ModelInfo {
  value: string;
  displayName: string;
  description?: string;
  resolvedModel?: string;
  /**
   * Ordered levels this model declares. An empty array means the model has no
   * effort levels; absent means the runtime did not report them.
   */
  efforts?: EffortOption[];
  /** The model's own default level; absent means the first entry of `efforts`. */
  defaultEffort?: string;
  /** @deprecated Use `efforts`; kept for clients that predate it. */
  supportsEffort?: boolean;
  /**
   * @deprecated Use `efforts`; kept for clients that predate it. Levels the CLI
   * reports for this model, filtered to Hermit's known set.
   */
  supportedEffortLevels?: EffortLevel[];
  supportsAdaptiveThinking?: boolean;
  supportsFastMode?: boolean;
  /**
   * Fast mode the runtime resolves when Hermit sends no override (for example
   * a user-level CLI setting). Learned during the warm probe and cached per
   * model; absent means unknown.
   */
  defaultFastMode?: boolean;
  /**
   * Whether this model accepts Ultracode. The init model list does not carry
   * it; Hermit learns it from the runtime's session settings and caches it per
   * model. Absent means unknown, not unsupported.
   */
  supportsUltracode?: boolean;
  supportsAutoMode?: boolean;
}

/** Who executes a command: a server action, the runtime, or the client. */
export type CommandExecution = 'server' | 'runtime' | 'client';

/** Where a runtime allows a command to appear. */
export type CommandAvailability = 'palette' | 'terminal-only' | 'hidden';

export interface SlashCommandInfo {
  name: string;
  /** Other names the CLI accepts for this command (`/review` for `code-review`). */
  aliases?: string[];
  description?: string;
  argumentHint?: string;
  source?: string;
  /** Who executes it; absent means the runtime did not declare it. */
  execution?: CommandExecution;
  /**
   * Where the runtime allows it. `terminal-only` entries never enter the
   * palette; Hermit keeps no hand-written hidden list.
   */
  availability?: CommandAvailability;
  /** The product feature this command depends on; refused without it. */
  requires?: BackendFeature;
}

export interface AgentInfo {
  name: string;
  description?: string;
  source?: string;
}

export type GoalLimit = 'usage' | 'budget';

export interface GoalState {
  condition: string;
  active: boolean;
  /**
   * Only meaningful while `active`: the runtime has paused the goal (or can
   * make no progress on it), so it keeps its condition but starts no turns
   * until resumed. Absent means an active goal is running its loop.
   */
  paused?: boolean;
  met?: boolean;
  /** The goal's check was judged impossible (the native `failed` row). */
  failed?: boolean;
  /** The runtime reports the goal as blocked rather than an ordinary pause. */
  blocked?: boolean;
  /** Runtime-enforced limit keeping the goal from starting turns (Codex). `paused` is also true. */
  limited?: GoalLimit;
  /** Token budget the runtime enforces; absent means no budget. */
  tokenBudget?: number;
  reason?: string;
  iterations?: number;
  tokens?: number;
  durationMs?: number;
  /** `set_at` from the native `active_goal` event (epoch ms). Reset on resume. */
  setAt?: number;
  /** `tokens_at_start` from the native `active_goal` event. */
  tokensAtStart?: number;
}

export interface ProjectInfo {
  id: string;
  path: string;
  name: string;
  sessionCount: number;
  lastActiveAt: string | null;
  /**
   * Every spelling of every folder grouped into this project: the project
   * itself, linked worktrees of the same checkout, and any source merged into
   * it. `path` is always first. Absent or one entry means no multi-folder
   * group; clients treat `[path]` as the fallback. More than one entry does
   * NOT mean a manual merge: symlink, moved, or worktree spellings also land
   * here. Use `mergedSources` for that question.
   */
  paths?: string[];
  /**
   * Every known spelling of the sources merged into this project (the config
   * `from` value plus transcript spellings that resolve to the same folder).
   * Linked worktrees folded into the main checkout are not merge sources.
   * Empty or absent means this project has no sources, so it can still be
   * merged into another project.
   */
  mergedSources?: string[];
  /**
   * Number of distinct folders merged into this project. `mergedSources`
   * repeats a source once per known spelling, so its length is not a project
   * count; use this field for user-facing numbers.
   */
  mergedSourceCount?: number;
  /**
   * Spellings from `paths` whose directory no longer exists. A merged source
   * listed here is shown as missing; a worktree listed here is a historical
   * execution location, not a source the user has to be warned about. The
   * client keeps a new chat's real cwd only while that spelling is on disk.
   */
  missingPaths?: string[];
  /**
   * The directory still exists on disk. A transcript outlives its folder, so a
   * discovered project can be listed with nothing left to start a chat in.
   */
  exists: boolean;
}

/**
 * A one-way, single-level project merge: sessions whose transcript cwd resolves
 * to `from` are shown, counted and searched as `to`. Execution still uses the
 * real cwd. A project can be the source of at most one entry and a source can
 * never also be a target (no chains).
 */
export interface ProjectMerge {
  from: string;
  to: string;
}

/**
 * Which projects the sidebar lists.
 *
 * - `manual`: only projects the user added (or renamed) — the claimed set.
 * - `all`: also every working directory a transcript records, minus the ones
 *   the user removed.
 *
 * Discovery is derived on every read; it is never written back into the
 * claimed list.
 */
export type ProjectVisibility = 'manual' | 'all';

/**
 * The last step of an externally written turn, as the transcript records it.
 * `input` is a small whitelist projection (description, command, path, …), not
 * the raw tool payload: the list is sent on every refresh and cached.
 */
export type SessionActivity =
  | { kind: 'tool'; name: string; input: Record<string, string> }
  | { kind: 'thinking'; text: string }
  | { kind: 'reply'; text: string }
  | {
      kind: 'waiting';
      reason: 'user' | 'model' | 'background' | 'resume';
      /**
       * How far the run got before it started waiting for the model. Only set
       * by the server on `reason: 'model'`; absent means the stage is unknown
       * (an older server, an external writer or a harness that reports none).
       */
      stage?: RunStage;
    };

/**
 * Observable startup progress of a run. Each value states only what Hermit
 * has seen, not what the runtime or model is doing beyond it:
 *
 * - `starting`: the run was accepted; the runtime is not confirmed ready yet.
 * - `preparing`: the prompt has not been handed to the runtime yet and its
 *   pre-delivery preparation is underway (Claude's control handshake/MCP wait
 *   or a ready Codex thread). Real Claude CLI sends `system init` only after
 *   the first prompt, so Claude's `preparing` never waits for init.
 * - `running`: the prompt was handed to the runtime (Claude's input gate is
 *   open / Codex `turn/start` succeeded). It does not mean the model received
 *   or started answering it.
 *
 * Absent means unknown; clients must not treat it as `running`.
 */
export type RunStage = 'starting' | 'preparing' | 'running';

/**
 * 已知的运行时。这是编译期清单，注册表决定当前进程真正驱动哪些运行时；
 * 默认值、提示词绑定和偏好校验都从这里取值，避免同一份后端列表在多处维护。
 */
export const AGENT_BACKENDS = ['claude-code', 'codex'] as const;

/**
 * The agent runtime a conversation runs on. A session is bound to one backend
 * for its whole life: its transcript format, resume semantics and permission
 * model belong to that backend, so switching means starting a new session.
 */
export type AgentBackend = (typeof AGENT_BACKENDS)[number];

export type BuiltinRuntime = AgentBackend;

/**
 * 后端真正用来开关产品入口的能力位。
 *
 * 只有同时满足两件事的能力才在这里出现：UI 或服务端按它决定是否显示、
 * 是否拒绝一个入口；声明它的后端有对应的实现入口。每个能力位的消费点与
 * 实现位置登记在 `server/src/agent/feature-contract.ts`，契约测试会核对
 * 声明与实现，避免清单再次变成没人读的愿望列表。
 *
 * 读侧形状（token、上下文用量、recap、标题）、由运行时能力列表驱动的选择器
 * （模型、推理档、slash 命令、图片）以及事件驱动的界面（提问卡、计划卡、
 * 后台任务）没有入口开关，不声明能力位；它们的契约在协议类型与对应实现里。
 */
export const BACKEND_FEATURES = [
  /**
   * 计划批准由客户端交接：服务端把已批准的计划转成下一回合的提示词，
   * 客户端负责切出计划模式并把提示词作为普通一轮发送。
   */
  'planHandoff',
  'goal', // 目标
  'compact', // 上下文压缩
  'fork', // 分叉
  'editResend', // 编辑重发
  'rename', // 改名
  'delete', // 删除
  'archive', // 归档
  /** 会话在运行时内移到另一个项目工作目录（同一会话 id 与记录）。 */
  'relocate',
  /**
   * 提问卡的「和助手讨论」：拒绝提问时把已选答案一并交回运行时。
   * 不声明的运行时仍能显示提问卡，但拒绝只表示放弃，已选内容不会送达，
   * 所以该行不能出现。
   */
  'questionChat',
  'sideQuestion', // 侧问
  'extensions', // 扩展
] as const;

export type BackendFeature = (typeof BACKEND_FEATURES)[number];

export function isBackendFeature(value: unknown): value is BackendFeature {
  return typeof value === 'string' && (BACKEND_FEATURES as readonly string[]).includes(value);
}

/**
 * A runtime the server can drive, for the backend picker.
 *
 * `available` is about this machine, not the build: a registered backend whose
 * CLI is missing still lists (so an existing conversation of that backend opens
 * and explains itself) but cannot start a new turn.
 *
 * @deprecated The contract target is `RuntimeInfo` in `harness.ts`. This row
 * stays as the `/api/backends` wire name during the compatibility window and
 * gains fields in place; it is not a second backends model.
 */
export interface AgentBackendInfo {
  backend: AgentBackend;
  available: boolean;
  /**
   * The permission modes this runtime can actually run. The composer offers
   * only these; a session keeps its own backend's list for life.
   */
  permissionModes: PermissionMode[];
  /** 这个后端实际具备的产品能力。 */
  features: BackendFeature[];
  /**
   * 这个后端声明的内置系统提示词，按展示顺序；第一个是新会话的默认。
   * 每个 id 的含义由该后端的 prompt 映射决定，客户端只按 id 显示与筛选。
   */
  builtinPromptIds: string[];
  /**
   * What this runtime accepts as input. The client reads the declaration
   * instead of branching on the runtime name; absent means the legacy Claude
   * Code baseline (an older server).
   */
  input?: import('./harness.js').InputProfile;
  /**
   * The id a message-level fork cuts at; absent means `chainUuid`. The client
   * picks the turn id from its own rows for `turnId` runtimes.
   */
  forkCut?: 'chainUuid' | 'turnId';
  /**
   * How this runtime drives a goal. `slash` (absent) runs it as a command in
   * the conversation; `native` keeps the goal in the runtime, which starts
   * the turns itself — the client continues it with `/goal resume` and sends
   * while it runs instead of queueing.
   */
  goalControl?: 'slash' | 'native';
}

export type PromptKind = 'preset' | 'none' | 'custom' | 'append';

export interface SystemPromptInfo {
  id: string;
  kind: PromptKind;
  /** User prompts always have a name; builtins are localized by id. */
  name?: string;
  /** User prompts only: JS string length and UTF-8 byte size. */
  charCount?: number;
  byteSize?: number;
  builtin: boolean;
  updatedAt?: string;
}

export interface SystemPromptDetail extends SystemPromptInfo {
  text: string;
}

export interface SystemPromptsResponse {
  backend: AgentBackend;
  prompts: SystemPromptInfo[];
  /** The user prompt store is unreadable; builtins are still usable. */
  corrupt?: true;
}

export interface SessionPromptSummary {
  id: string;
  kind: PromptKind;
  /** Name captured when the session was created; builtins omit it. */
  name?: string;
}

export type SessionControlForkMode = 'full' | 'last-completed-turn' | 'none';

export interface SessionControlForkPlan {
  mode: SessionControlForkMode;
  /** Opaque token bound to the session, plan facts and cut prefix/full snapshot. */
  token: string;
}

export type SessionBackgroundPhase = 'running' | 'blocked' | 'finished';
export type SessionExternalPhase = 'running' | 'waiting' | 'idle' | 'background';

export type SessionControl =
  | {
      holder: 'background';
      phase: SessionBackgroundPhase;
      /** Always present: running/blocked stop, finished release. */
      action: 'stop' | 'release';
      fork?: SessionControlForkPlan;
      revision: string;
    }
  | {
      holder: 'external';
      phase: SessionExternalPhase;
      fork?: SessionControlForkPlan;
      revision: string;
    };

export interface SessionSummary {
  id: string;
  /**
   * The run that created this session, persisted by Hermit when the runtime
   * adopted the id. Stable across renames, goal updates, restarts and TTL
   * cleanup; absent on sessions Hermit did not create or old servers.
   */
  originRunId?: string;
  projectId: string;
  projectPath: string;
  /**
   * The agent runtime that owns this transcript. Absent means Claude Code: a
   * projection persisted before Hermit could read more than one backend keeps
   * its meaning, and every new record sets it explicitly.
   */
  backend?: AgentBackend;
  title: string;
  createdAt: string | null;
  /**
   * The latest human prompt's time; creation time when the transcript has
   * none. This is the sidebar's "last updated" key. File writes such as a
   * resume's `cost-state`/`mode` rows deliberately do not advance it.
   */
  updatedAt: string;
  messageCount: number;
  model: string | null;
  preferredModel?: string | null;
  /**
   * The effort the CLI was last observed to apply. Absent means Hermit has no
   * observation (external session, old state); `null` means the model sends no
   * effort parameter.
   */
  effort?: string | null;
  /**
   * Hermit's session choice. Absent means this is not a Hermit-managed session
   * or no choice was recorded; `null` means the user chose not to override the
   * CLI.
   */
  preferredEffort?: string | null;
  /** Fast mode the CLI was last observed to apply; absent means unknown. */
  fastMode?: boolean;
  /** Hermit's fast-mode choice; null means no override. */
  preferredFastMode?: boolean | null;
  /** Ultracode the CLI was last observed to apply; absent means unknown. */
  ultracode?: boolean;
  /** Hermit's Ultracode choice; null means no override. */
  preferredUltracode?: boolean | null;
  /**
   * The system prompt fixed when the session was created. Absent for sessions
   * Hermit did not bind (old or external sessions); an explicit "minimal"
   * choice is present with kind `none`.
   */
  systemPrompt?: SessionPromptSummary;
  permissionMode: string | null;
  /**
   * The mode plan is layered on. Only meaningful while `permissionMode` is
   * `plan`; null/absent for a non-plan session or when the transcript never
   * recorded the pre-plan mode.
   */
  planBaseMode?: PermissionMode | null;
  /**
   * This session has used bypass at some point (started with it or switched to
   * it). A plan approval may offer bypass only for such a session, matching the
   * CLI's session-level bypass fact.
   */
  bypassAvailable?: boolean;
  costUsd: number | null;
  size: number;
  /**
   * A turn is being worked on now. A Hermit run paused on background tasks
   * keeps its session open but is not running, exactly as in the CLI.
   */
  running?: boolean;
  /**
   * A turn is still open on this session, whether its writer is generating or
   * blocked on a question/permission prompt. `running` is narrower — a CLI on
   * `waiting` holds the transcript without working — and the transcript fold
   * follows this one, so a turn does not collapse while its writer waits.
   */
  held?: boolean;
  /**
   * Who owns the current turn: a Hermit run, a terminal Claude Code process,
   * another Hermit instance, or an unclassified external process. `external` is
   * the fallback for a registry row whose entrypoint we cannot classify.
   * A real CLI writes `sdk-ts`; one with a controlling terminal is `terminal`.
   */
  runningSource?: 'hermit' | 'external' | 'terminal' | 'desktop';
  /**
   * Who owns an open turn when it is not a Hermit run. `terminal` and
   * `desktop` are interactive writers the user can be reminded about,
   * including an SDK row whose process has a controlling terminal; SDK rows
   * without one stay unset because Hermit cannot distinguish itself from them.
   */
  heldBy?: 'hermit' | 'terminal' | 'desktop';
  /**
   * Live only. A Claude Code background job owns this session; the CLI refuses
   * a plain resume until the job is stopped, so Hermit shows it read-only.
   */
  backgroundOwned?: boolean;
  /**
   * Live only. Unified session ownership: a background job or external writer
   * currently owns the conversation. Never persisted to the read model.
   */
  control?: SessionControl;
  /**
   * Live only. The last step of an external turn while it is open. Phones show
   * it on the second line; it is never persisted as transcript history.
   */
  activity?: SessionActivity;
  /**
   * Live only. The transcript records that the last turn ended (a stop marker
   * or a terminal assistant row). SDK registry rows describe the process, not
   * the turn, so this is what stops them from looking busy forever.
   */
  turnEnded?: boolean;
  /**
   * The id of the last turn on the active branch. A delta compares it against
   * the turn its window ends on: a branch switch (an edited prompt, a rewind)
   * drops that turn from the list, while a normal append keeps it.
   */
  lastTurnId?: string;
  /**
   * Live only. Identifies one continuous stay on a prompt by an interactive
   * external writer (terminal or Claude Desktop). A registry heartbeat does
   * not change it; a new prompt or a resuming process does.
   */
  waitingEpisode?: string;
  /**
   * Live only. A visible window has already shown `waitingEpisode`, so the
   * reminder layer (sidebar dot, Dock badge, title count, notification) stays
   * quiet for this stay. The conversation's own waiting status ignores it.
   */
  waitingAcked?: boolean;
  /** Other terminal branches on the same transcript, besides the selected one. */
  branchCount?: number;
  /**
   * One-line text of the newest user or assistant message on the active
   * branch. Phones show it under the title; a transcript with no message text
   * (only tool calls) leaves it absent.
   */
  preview?: string;
  pinnedAt?: string;
  archivedAt?: string;
  /**
   * Something in this conversation arrived while no Hermit client was looking
   * at it. Present means unread; the server owns this state so every window
   * and device agrees.
   */
  unreadAt?: string;
  /**
   * Content order of the transcript tail at the moment the unread flag was
   * exposed. Clients gate the unread marker on a confirmed tail or skip at or
   * after this order; absent for legacy unread records.
   */
  unreadContentOrder?: ContentOrder;
  /** Clock epoch of `unreadContentOrder` when present. */
  unreadEpoch?: string;
  goal?: GoalState | null;
  context?: ContextUsage | null;
  /**
   * Per-row dynamic state order captured in the same snapshot that merged
   * this row's live fields. Clients use it only as a CAS guard: a list row
   * updates a state observation only when this order is newer.
   */
  stateOrder?: StateOrder;
}

export interface QuestionOption {
  label: string;
  description: string;
  preview?: string;
}

export interface UserQuestion {
  question: string;
  header: string;
  multiSelect: boolean;
  options: QuestionOption[];
}

/**
 * Text a middle-truncated tool result leaves where the omitted span was. The
 * two ends of the result survive, since a failure usually explains itself at
 * the end; readers see the mark rendered as a localized notice.
 */
export const TOOL_RESULT_OMISSION_MARKER = '\n\n⋯\n\n';

export type Block =
  | { kind: 'text'; text: string }
  | {
      kind: 'thinking';
      text: string;
      done?: boolean;
      /**
       * When this block started, on the writer's clock. Hermit runs set it at
       * `content_block_start`; a transcript read has no block timing, so only
       * the live row can show a running duration.
       */
      startedAt?: string;
    }
  | {
      kind: 'tool';
      id: string;
      name: string;
      input: unknown;
      result?: string;
      isError?: boolean;
      running?: boolean;
      /** Images returned by the tool (e.g. Read on a screenshot). */
      images?: ImageRef[];
    };

export type TurnChangeStatus = 'added' | 'modified' | 'deleted' | 'renamed';

/**
 * One file a turn wrote. Counts come from the tool result's own
 * `structuredPatch`, so they are line counts of the edits that ran, not a
 * reconstruction from the working tree (which may have moved on since).
 */
export interface TurnChangeFile {
  /** Relative to the session cwd when the file is inside it. */
  path: string;
  oldPath?: string;
  status: TurnChangeStatus;
  additions: number;
  deletions: number;
  /** How many tool edits were folded into these counts. */
  edits?: number;
  binary?: true;
  /** The CLI saw the file change outside the edit (a concurrent user save). */
  userModified?: true;
}

/**
 * A subagent the turn launched, with the files it wrote. The list is merged
 * across the agent's turns, so one path edited several times appears once.
 */
export interface TurnChangeSubagent {
  agentId: string;
  toolUseId: string;
  files: TurnChangeFile[];
  additions: number;
  deletions: number;
}

/**
 * A known gap in `files`. Bash and MCP tools can write files without a
 * structured patch; the card says so instead of claiming the list is complete.
 */
export type TurnChangePartial = 'opaque-tool' | 'interrupted' | 'binary' | 'diff-too-large';

/** What one turn changed, folded from the tool results it produced. */
export interface TurnChanges {
  turnId: string;
  files: TurnChangeFile[];
  total: number;
  additions: number;
  deletions: number;
  subagents?: TurnChangeSubagent[];
  partial?: TurnChangePartial[];
}

/** One unified-diff hunk; `lines` keep their `' ' | '+' | '-'` prefix. */
export interface TurnDiffHunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: string[];
}

/** The diff of one file as the turn's tool results recorded it. */
export interface TurnFileDiff {
  path: string;
  status: TurnChangeStatus;
  additions: number;
  deletions: number;
  binary?: true;
  /** Number of tool edits folded into this diff. */
  edits: number;
  hunks: TurnDiffHunk[];
  truncated?: true;
}

/**
 * One user prompt and everything that ran for it. Claude Code already knows
 * this: the opening user row carries `promptId` (stable across a compaction)
 * and the turn ends with a `system/turn_duration` row. `id` is the uuid of the
 * opening user row, which is also the client uuid Hermit sent, so live items and
 * transcript items share it.
 */
export interface TurnInfo {
  /**
   * The UI turn id: the id Hermit minted for the prompt (`turnUuid`). Live
   * events and the transcript both name a turn by this id, so the client can
   * merge them without knowing the runtime. A harness whose runtime mints its
   * own turn id aliases it here and keeps the native one in `nativeId`.
   */
  id: string;
  /**
   * The runtime's own turn id when it differs from `id`. Runtime operations
   * that cut or fork at a turn (edit-and-resend, message-level fork) take this
   * id; it is never used for grouping or display.
   */
  nativeId?: string;
  startedAt: string | null;
  endedAt: string | null;
  /** Native `turn_duration.durationMs` when the turn is finished. */
  durationMs?: number;
  /**
   * The user cut this turn short. Claude Code writes a
   * `[Request interrupted by user]` row instead of a normal prompt; the UI
   * turns that into a cancelled turn rather than a user bubble.
   */
  aborted?: boolean;
  /**
   * The writer shut down before the turn finished. Claude Code writes the same
   * interrupt marker as a user stop, flagged `interruptedByShutdown`; the
   * reader did not cancel this turn, so it must not read as cancelled.
   */
  shutdown?: boolean;
  /** `native` = reported by Claude Code; `span` = derived from row timestamps. */
  source: 'native' | 'span';
  /** Files the turn's main agent edited. Absent when it changed nothing. */
  changes?: TurnChanges;
}

/** A desktop plan item, folded from `mcp__ccd_turn__update_plan`. */
export type PlanStatus = 'pending' | 'in_progress' | 'completed';

export interface PlanItem {
  content: string;
  status: PlanStatus;
}

/** The session-level plan as of the end of the turn that produced the card. */
export interface Plan {
  scope: string;
  items: PlanItem[];
  /**
   * The runtime's own plan text when the plan arrived as markdown. The client
   * hands this to plan approval untouched: re-numbering already-numbered steps
   * would send `1. 1. …` to the next turn.
   */
  markdown?: string;
}

/**
 * `mcp__ccd_turn__wrap_up` actions. `label` alone fills the composer; an
 * `action` is a desktop app command Hermit cannot run.
 */
export type WrapUpAction = { label: string; action?: undefined } | { action: string; label?: string };

/**
 * How a runtime labels an assistant message inside a turn. Codex marks a
 * mid-turn progress message `commentary` and only the closing reply
 * `final_answer`; the transcript folds the former with the turn's work.
 * Runtimes that do not distinguish the two leave it unset.
 */
export type AssistantPhase = 'commentary' | 'final_answer';

export interface ItemTruncation {
  /**
   * Server-side bounded detail cut this item to fit the display budget. The
   * item still holds the newest content (middle omitted with the shared
   * omission marker); `originalBytes` is the full serialized size.
   */
  truncated?: true;
  originalBytes?: number;
  previewBytes?: number;
}

export type Item = (
  | {
      kind: 'user';
      id: string;
      text: string;
      timestamp: string | null;
      images?: ImageRef[];
      /** parentUuid of this row; used to resume just before editing this prompt. */
      parentId?: string;
      /**
       * The turn this prompt opened, for a runtime that can only cut at a turn
       * boundary. Only the first user item of a turn carries it: a prompt
       * steered into the same turn cannot be cut without also dropping that
       * turn's earlier input. This is the runtime's native turn id, not the UI
       * `turnId`; a runtime with a message chain leaves it unset and uses
       * `parentId`.
       */
      editTurnId?: string;
      /** The UI turn id this item belongs to (see `TurnInfo.id`). */
      turnId?: string;
      /**
       * Live-only prompt: the runtime consumes it as a control (a native goal
       * condition or `/compact`) and never writes a transcript row, so the
       * live view shows the user's words but the persisted transcript has no
       * counterpart.
       */
      local?: true;
    }
  | {
      kind: 'assistant';
      id: string;
      timestamp: string | null;
      blocks: Block[];
      /** Anthropic message id; live SDK items and transcript rows share it. */
      messageId?: string;
      /**
       * uuid of the last transcript row behind this item. Forking needs a chain
       * entry UUID, not the Anthropic message id; live SDK items have none.
       */
      chainUuid?: string;
      turnId?: string;
      /** The runtime's own label for this message, when it has one. */
      phase?: AssistantPhase;
    }
  | {
      kind: 'notice';
      id: string;
      timestamp: string | null;
      text: string;
      level: NoticeLevel;
      /**
       * Set when the server worded this notice. `text` then stays the fallback
       * and the UI translates from the code at render time, so switching
       * language updates a notice that is still on screen.
       */
      code?: ServerErrorCode | NoticeCode;
      detail?: string;
      turnId?: string;
      /**
       * Client-only row: the server never writes this id, so the timeline has
       * to keep it when the live run that carries it is dropped.
       */
      local?: true;
    }
  | {
      kind: 'compact';
      id: string;
      timestamp: string | null;
      trigger: 'auto' | 'manual';
      preTokens?: number;
      postTokens?: number;
      durationMs?: number;
      summary?: string;
      turnId?: string;
    }
  | {
      kind: 'recap';
      id: string;
      timestamp: string | null;
      text: string;
      turnId?: string;
    }
  | {
      kind: 'plan';
      id: string;
      timestamp: string | null;
      /** Snapshot at the end of the turn; later turns may update the plan. */
      plan: Plan;
      turnId?: string;
    }
  | {
      kind: 'wrap_up';
      id: string;
      timestamp: string | null;
      recap: string;
      ask?: string;
      actions?: WrapUpAction[];
      turnId?: string;
    }
  | {
      kind: 'question';
      id: string;
      timestamp: string | null;
      questions: UserQuestion[];
      answers?: Record<string, string>;
      /** Per-question notes / previews Claude Code stores alongside answers. */
      annotations?: Record<string, { preview?: string; notes?: string }>;
      skipped?: boolean;
      /** The user declined the question (Esc / cancel / Chat about this). */
      rejected?: boolean;
      /** Assistant message / tool_use this question belongs to. */
      messageId?: string;
      toolUseId?: string;
      turnId?: string;
    }
  /**
   * A transcript row Claude Code writes for its own bookkeeping: attachments,
   * queue operations, mode changes, file-history snapshots, cost snapshots…
   * Hermit has no product surface for these, so they are kept verbatim as a
   * single line with the raw JSON behind a disclosure. They are only rendered
   * when the reader turns internal events on.
   */
  | {
      kind: 'internal';
      id: string;
      timestamp: string | null;
      /** Raw `type` from the JSONL row (or `system:<subtype>`). */
      type: string;
      /** Flattened one-line summary. */
      text: string;
      /**
       * Physical row in the transcript. The raw JSON is read from here on
       * demand, so the detail payload carries summaries only.
       */
      line?: number;
      /**
       * Pretty JSON, already truncated by the server. Kept for subagent
       * transcripts, whose rows are read whole with the detail.
       */
      raw?: string;
      turnId?: string;
    }
) &
  ItemTruncation;

export interface SessionDetail {
  summary: SessionSummary;
  items: Item[];
  /** Turns in transcript order; the last one may still be running. */
  turns?: TurnInfo[];
  /**
   * Other terminal branches on the same transcript, newest first. The selected
   * branch is not included; its identity is `summary` + `items`.
   */
  branches?: Branch[];
  /**
   * Background tasks the transcript records, settled ones included. An
   * externally driven session has no event stream here, so these come from the
   * rows the CLI writes: the tool result that started the task and the
   * wake-up row that settled it.
   */
  tasks?: BackgroundTaskInfo[];
  /**
   * The listed tasks come from the session's last known inventory and the
   * runtime could not be asked. Running records are marked `unknown`: they may
   * have ended with the process that owned them.
   */
  tasksStale?: boolean;
  /** True when `tasks` is the full authoritative list (an empty list clears). */
  tasksComplete?: boolean;
  /**
   * `items` starts mid-transcript: older rows exist before it. A paginated
   * read sets this; a full detail leaves it undefined, which reads as false.
   */
  hasMoreBefore?: boolean;
  /** Cursor for the next older page: the id of `items[0]`. */
  before?: string | null;
  /**
   * A compaction seam could not be stitched: Claude Code deleted the rows of an
   * earlier era, so the transcript stops there even though `hasMoreBefore` is
   * false at the top. The client says so instead of implying the conversation
   * started at the first item.
   */
  historyTruncated?: boolean;
  /** The requested page cursor is gone; the caller must reload from the tail. */
  reset?: boolean;
  /**
   * Single content version/cursor contract for detail, tail and delta:
   * `metaVersion`/`contentOrder` identify content, `before`/`after` identify
   * pages, and clients keep one per-session loaded range/read anchor. Views
   * merge by that version; only cold open, switch, explicit reload, around /
   * target jumps, reset or a proven branch switch may replace a window.
   */
  metaVersion?: string;
  /** Immutable content order assigned when the version was registered. */
  contentOrder?: ContentOrder;
  /** Per-response order for dynamic fields only; never used for content CAS. */
  stateOrder?: StateOrder;
  /** True when turns/branches/tasks are complete for this content version. */
  metadataComplete?: boolean;
  /** True when metadata arrays were truncated to the partial budget. */
  metadataPartial?: boolean;
  /** Omitted counts when `metadataPartial` is true. */
  metadataOmitted?: { turns?: number; branches?: number; tasks?: number };
  /** Rows before the cursor that changed in place (tail-first standard page). */
  updatedItems?: Item[];
  /** False when the projection could not prove `updatedItems`; absence is not "no change". */
  updatedItemsComplete?: boolean;
  /** Present only on `bounded=1` responses; deterministic outcome marker. */
  bounded?: BoundedDetail;
}

export type SessionTailSkipClass = 'capability' | 'transient' | 'session';

export interface BoundedTruncatedItem {
  itemId: string;
  originalBytes: number;
  previewBytes: number;
}

export interface BoundedDetail {
  outcome: 'bounded' | 'current' | 'transient' | 'hidden' | 'unavailable';
  reason: SessionTailSkipReason;
  detail?: string;
  retryAfterMs?: number;
  truncatedItems?: BoundedTruncatedItem[];
  partialTurn?: boolean;
  hasMoreBefore?: boolean;
  before?: string | null;
  contentOrder?: ContentOrder;
  metaVersion?: string;
  stateOrder: StateOrder;
  epoch: string;
}

export interface BoundedUnavailableResponse {
  code: 'session_detail_unavailable';
  bounded: BoundedDetail;
}

/** A terminal branch that diverged from the selected chain. */
export interface Branch {
  /** The branch's leaf (always a user/assistant row). */
  tipUuid: string;
  /** The selected-chain row it diverged from; for display grouping only. */
  divergenceUuid: string;
  lastAt: string | null;
  preview: string;
  entrypoint: string | null;
  messageCount: number;
}

/**
 * What was written after the client's cursor (`GET /api/sessions/:id?after=`).
 * The transcript mostly grows, so the client appends `items` instead of
 * parsing a whole session again. A compaction is not an exception: every era
 * stays in the transcript, so the view only appends. Only a cursor that no
 * longer exists (a rewind, a branch switch) comes back as `reset`.
 */
export type ExportFormat = 'markdown' | 'html';

/**
 * Result of preparing a server-side export. The server has already compared
 * the active Hermit run's materialized live items with the persisted
 * transcript snapshot; the client decides whether to download now or wait for
 * the transcript to catch up.
 */
export interface ExportPrepareResponse {
  liveGap: boolean;
  liveItems: number;
  transcriptVersion: string | null;
  streamUrl: string;
  filename?: string;
}

export interface SessionDetailDelta {
  summary: SessionSummary;
  /** The cursor this delta continues; null when reset. */
  after: string | null;
  /** Rows from the cursor on, in transcript order (the cursor row is re-sent). */
  items: Item[];
  /**
   * Rows before the cursor that changed in place (the open turn's plan card is
   * rewritten on every `update_plan`). Clients replace by id instead of
   * appending, otherwise a second device keeps the first snapshot.
   */
  updatedItems?: Item[];
  /** The whole turn list, small enough to send each time. */
  turns?: TurnInfo[];
  /**
   * Background tasks of an externally driven session, replaced whole. Settled
   * tasks stay in the list; an empty list means the session has none.
   */
  tasks?: BackgroundTaskInfo[];
  /** Whether those tasks are a stale memory; see `SessionDetail.tasksStale`. */
  tasksStale?: boolean;
  /** True when `tasks` is the full authoritative list (an empty list clears). */
  tasksComplete?: boolean;
  /** Branches of the selected view; the badge follows this without a reload. */
  branches?: Branch[];
  reset?: boolean;
  /** Content version this delta was produced from. */
  metaVersion?: string;
  contentOrder?: ContentOrder;
  stateOrder?: StateOrder;
  metadataComplete?: boolean;
  metadataPartial?: boolean;
  metadataOmitted?: { turns?: number; branches?: number; tasks?: number };
}

/** One visible user-message entry in the read-only session outline. */
export interface OutlineItem {
  /** 0-based position among the whole session's visible user messages. */
  index: number;
  itemId: string;
  turnId?: string;
  /** Plain-text preview already clipped by the server (≤120 code points, ≤280 UTF-8 bytes). */
  preview: string;
  hasImages?: boolean;
}

/**
 * Whole-session outline projection (`GET /api/sessions/:id/outline`).
 * Read-only and independent of the loaded transcript window.
 */
export interface SessionOutlinePage {
  sessionId: string;
  /** Digest of visible user entries on the active branch; independent of `contentOrder`. */
  outlineVersion: string;
  total: number;
  /** This page's entries in ascending transcript order (a contiguous suffix near the tail). */
  items: OutlineItem[];
  /** Opaque cursor for the next older page, or null when this page reached index 0. */
  olderCursor: string | null;
  /** The supplied cursor was invalid or belonged to another version; latest page returned. */
  reset?: true;
}

/**
 * Bounded tail projection carried by `session_tail`. It uses the same
 * converters/overlays as a full detail response, scoped to the newest page.
 */
export interface SessionTailData {
  /** Transcript-derived summary fields; dynamic app-state fields come from the list. */
  summary?: SessionSummary;
  items: Item[];
  turns?: TurnInfo[];
  branches?: Branch[];
  tasks?: BackgroundTaskInfo[];
  tasksStale?: boolean;
  hasMoreBefore?: boolean;
  before?: string | null;
  historyTruncated?: boolean;
  /**
   * Rows before the cursor that changed in place. Absent when
   * `updatedItemsComplete` is false; absence does not mean no change.
   */
  updatedItems?: Item[];
}

export type SessionTurnPhase = 'working' | 'waiting' | 'completed' | 'failed';

export interface SessionTurnState {
  turnId: string;
  phase: SessionTurnPhase;
  /** Actual worked milliseconds (background/waiting time excluded). */
  workedMs: number;
  /** Server time (ms) when `workedMs` was captured. */
  updatedAt: number;
  backgroundRunning?: boolean;
  backgroundComplete?: boolean;
  /** Reserved extension point for runtime-owned state (P2c). */
  runtimeState?: Record<string, unknown>;
}

/**
 * Dynamic tail state for an already-negotiated session watch. It carries the
 * authoritative merged summary/tasks without transcript items or ack/skip
 * control semantics; older clients never receive it. With the
 * `session_state_watch` capability, content versions are optional (latest
 * known) and `turnState`/`stateGap`/`stateStale` may be present; a stale
 * minimal shape may omit summary/tasks.
 */
export interface SessionTailStateMessage {
  type: 'session_tail_state';
  sessionId: string;
  epoch: string;
  metaVersion?: string;
  contentOrder?: ContentOrder;
  stateOrder: StateOrder;
  summary?: SessionSummary;
  tasks?: BackgroundTaskInfo[];
  tasksStale?: boolean;
  tasksComplete: boolean;
  turnState?: SessionTurnState;
  stateGap?: true;
  stateStale?: true;
  /** Reserved extension point for runtime-owned state (P2c). */
  runtimeState?: Record<string, unknown>;
}

export interface SessionStateSnapshot {
  sessionId: string;
  epoch: string;
  stateOrder: StateOrder;
  summary?: SessionSummary;
  tasks?: BackgroundTaskInfo[];
  tasksStale?: boolean;
  tasksComplete: boolean;
  turnState?: SessionTurnState;
  stateGap?: true;
  stateStale?: true;
  metaVersion?: string;
  contentOrder?: ContentOrder;
  unchanged?: true;
  runtimeState?: Record<string, unknown>;
}

/** Shared server/client cap on one `session_state_watch` subscription. */
export const SESSION_STATE_WATCH_MAX = 60;

export type SessionTailSkipReason =
  | 'none'
  | 'budget'
  | 'incomplete'
  | 'uncertified'
  | 'parse-failed'
  | 'timeout'
  | 'oversized'
  | 'hidden';

export interface SessionTailAckEntry {
  id: string;
  status: 'current' | 'sending' | 'skipped';
  metaVersion?: string;
  contentOrder?: ContentOrder;
  stateOrder: StateOrder;
  /** Current content order (or state order when none) used to release gating. */
  releaseOrder: Order;
  reason?: SessionTailSkipReason;
  scope?: SessionTailSkipClass;
  retryAfterMs?: number;
}

export interface SessionWatchKnown {
  id: string;
  metaVersion?: string;
  contentOrder?: ContentOrder;
}

/* ------------------------------ session search --------------------------- */

export type { SearchRange } from './search.js';

/** One matched message inside a conversation. */
export interface SessionSearchHit {
  sessionId: string;
  /** The transcript row the hit came from. Assistant rows are not anchored. */
  itemId: string;
  /** The opening prompt of the turn; the palette prefers it as the jump target. */
  turnId?: string;
  role: 'user' | 'assistant' | 'recap';
  timestamp: string | null;
  snippet: string;
  /** Offsets into `snippet`. */
  ranges: SearchRange[];
}

/** One conversation that matched, with its best content hits. */
export interface SessionSearchGroup {
  session: {
    id: string;
    projectId: string;
    projectPath: string;
    title: string;
    createdAt: string | null;
    updatedAt: string;
    pinnedAt?: string;
    archivedAt?: string;
    /** Search text for this session was truncated at the retention cap. */
    searchTruncated?: boolean;
  };
  /** Offsets into the session title. */
  titleRanges: SearchRange[];
  /** Best hits first; the palette opens `hits[0]`. */
  hits: SessionSearchHit[];
  /** All occurrences in the conversation, even those not returned in `hits`. */
  totalHits: number;
}

export interface SessionSearchIndexStatus {
  /** The first pass over the transcripts has finished. */
  ready: boolean;
  building: boolean;
  indexed: number;
  total: number;
  /** Pass 2 (search text) is still running. */
  textBuilding?: boolean;
  textIndexed?: number;
  textTotal?: number;
  /** Incremental work waiting for a worker. */
  pending?: number;
  /** Indexing is degraded: worker failures, skipped input, or truncated search text. */
  degraded?: boolean;
  builtAt?: string | null;
}

/** `GET /api/index/status`: the same metadata the list response header carries. */
export interface IndexStatus {
  ready: boolean;
  /** Pass 1 (summaries) or a visibility rebuild is running. */
  building: boolean;
  /** Pass 2 (search text) is running. */
  textBuilding: boolean;
  indexed: number;
  total: number;
  textIndexed: number;
  textTotal: number;
  pending: number;
  /** Worker failures, skipped input, or truncated search text are limiting the index. */
  degraded: boolean;
  builtAt: string | null;
}

export interface SessionSearchResponse {
  query: string;
  terms: string[];
  groups: SessionSearchGroup[];
  /** Every matching conversation, before `limit` was applied. */
  totalGroups: number;
  truncated: boolean;
  tookMs: number;
  index: SessionSearchIndexStatus;
}

/**
 * How an agent ended. `stopped` is the CLI's own word for an agent that was
 * cut short (the user stopped it, or the process it ran in went away) — it is
 * not a failure, and it is not a completion. `unknown` says the transcript
 * carries no terminal evidence: the honest answer for an agent left over from
 * an earlier run, never a claim that it is still working.
 */
export type SubagentStatus = 'running' | 'completed' | 'failed' | 'stopped' | 'unknown';

/** Why an agent reached its terminal state, when the evidence can say. */
export type SubagentTerminalReason = 'completed' | 'failed' | 'stopped' | 'interrupted' | 'unknown';

export interface SubagentInfo {
  agentId: string;
  sessionId: string;
  description: string;
  agentType: string;
  status: SubagentStatus;
  terminalReason?: SubagentTerminalReason;
  startedAt: string | null;
  endedAt: string | null;
  durationMs: number | null;
  messageCount: number;
  toolUses: number;
  tokens: number | null;
  toolUseId?: string;
  /** The skill this agent was forked from, for skills launched with `/name`. */
  skillName?: string;
  /**
   * Only the launch record survives: the agent ran before this session was
   * forked or copied, so its transcript is not in this session's directory.
   */
  transcriptMissing?: boolean;
}

export interface SubagentDetail {
  info: SubagentInfo;
  items: Item[];
  /** Turns of the agent transcript, for the same grouping the main chat uses. */
  turns?: TurnInfo[];
}

export interface SubagentEvent {
  agentId?: string;
  toolUseId?: string;
  description?: string;
  agentType?: string;
  /** Set when the agent is a skill launched in the background. */
  skillName?: string;
  status: SubagentStatus;
  timestamp?: string;
}

/**
 * How a background task ended. The values match `SubagentStatus`: `stopped`
 * is a kill or a lost process, not a failure. `unknown` means the transcript
 * still says `running` but no live writer can be proven to own the task — an
 * external process may have outlived it, so calling it running would revive a
 * task from an earlier run.
 */
export type BackgroundTaskStatus = 'running' | 'completed' | 'failed' | 'stopped' | 'unknown';

/**
 * A task the CLI owns (an agent, a background shell, a monitor, a workflow).
 * A run's snapshot keeps settled tasks as history: `status` is the terminal
 * state, and the list is what the tasks panel shows after the work is gone.
 */
export interface BackgroundTaskInfo {
  taskId: string;
  /** CLI task type, such as `local_agent`, `local_bash`, `monitor`. */
  taskType: string;
  description: string;
  /** The command a shell or Monitor task runs, when the launch call named it. */
  command?: string;
  /** Live tasks are `running`; settled tasks keep their terminal state. */
  status: BackgroundTaskStatus;
  /** Why a settled task ended, when the server's evidence can say. */
  terminalReason?: SubagentTerminalReason;
  /** The tool call that started this task, for the transcript's inline entry. */
  toolUseId?: string;
  /**
   * SDK task run id. A resumed task keeps `taskId` and gets a new one; it is
   * how a live record is distinguished from an older settled one.
   */
  runId?: string;
  /** Agent type of a `local_agent` task, when the CLI names one. */
  subagentType?: string;
  /** The subagent that launched this task, when it was not the main thread. */
  parentTaskId?: string;
  /**
   * The CLI asks hosts to keep this task out of activity indicators (watchers,
   * skip-transcript tasks); it still keeps the process, and therefore the run,
   * alive.
   */
  ambient?: boolean;
  startedAt?: string | null;
  endedAt?: string | null;
  durationMs?: number | null;
  /** The CLI's one-line settlement summary. */
  summary?: string;
  /** `task_updated.patch.error`, when the task failed. */
  error?: string;
  exitCode?: number | null;
  /** Token and tool counts reported by `task_notification.usage`. */
  tokens?: number | null;
  toolUses?: number | null;
  /** Latest one-line progress from `task_progress`. */
  progress?: string;
}

/**
 * The readable end of a shell or Monitor task's output. The CLI keeps only
 * the tail; `truncated` says earlier bytes were dropped, and `source` says
 * whether the text came from the live CLI or a retained output file.
 */
export interface TaskOutput {
  output: string;
  totalBytes: number;
  truncated: boolean;
  source: 'live' | 'file';
}

/**
 * One session's task list, read on demand (`GET /api/sessions/:id/tasks`).
 * This is the reconnect read: the live run answers when it still can, and the
 * last known inventory answers otherwise.
 */
export interface TaskInventory {
  tasks: BackgroundTaskInfo[];
  /**
   * The runtime could not be asked. Running records are read as `unknown`;
   * the panel says they may have ended and the runtime is the final word.
   */
  stale: boolean;
  /** When the persisted inventory was last written; null when never. */
  updatedAt?: string | null;
}

export interface DirEntry {
  name: string;
  path: string;
  isGitRepo: boolean;
}

export interface FsListing {
  path: string;
  parent: string | null;
  entries: DirEntry[];
}

/* ------------------------------- files/git ------------------------------- */

export interface FileEntry {
  name: string;
  path: string;
  type: 'dir' | 'file' | 'symlink';
  size?: number;
}

export interface FileListing {
  path: string;
  parent: string | null;
  entries: FileEntry[];
}

export interface FileContent {
  path: string;
  name: string;
  kind: 'text' | 'markdown' | 'image' | 'binary';
  content?: string;
  /** Signed read-only URL for an image; absent when the file is too large to preview. */
  url?: string;
  truncated: boolean;
  size: number;
  mediaType?: string;
}

export interface FileSearchItem {
  /** Path relative to the project root. */
  path: string;
  name: string;
  dir: string;
  /** A directory is offered as a reference too; directories list, not read. */
  kind: 'file' | 'dir';
}

export interface FileSearchResult {
  files: FileSearchItem[];
  truncated: boolean;
}

export interface GitFile {
  path: string;
  status: string;
  staged: boolean;
}

export interface GitStatus {
  isRepo: boolean;
  branch?: string;
  upstream?: string;
  ahead?: number;
  behind?: number;
  files: GitFile[];
  error?: string;
  code?: ServerErrorCode;
  /** git's stderr when the directory is not a repository. */
  detail?: string;
}

export interface GitDiff {
  path: string | null;
  diff: string;
  truncated: boolean;
  error?: string;
}

/* ------------------------------- approvals ------------------------------- */

/**
 * One way to leave plan mode. The server computes these from the session's
 * bypass fact and the CLI settings that disable auto/bypass; the client sends
 * back only `id`, never a mode, so a card cannot widen permissions by itself.
 */
export interface PlanApprovalOption {
  id: 'primary' | 'secondary';
  targetMode: PermissionMode;
}

export interface ApprovalRequest {
  id: string;
  runId: string;
  sessionId?: string | null;
  kind: 'plan' | 'goal';
  payload: {
    plan?: string;
    planFilePath?: string;
    allowedPrompts?: unknown[];
    condition?: string;
  };
  /** Plan only: the approve choices, primary first. Empty plan has one. */
  options?: PlanApprovalOption[];
  /** Plan only: the CLI's raw `ExitPlanMode` payload was empty. */
  planEmpty?: boolean;
  toolUseId?: string;
  dialogKind?: string;
  createdAt: string;
}

export type PermissionPersistScope = 'session' | 'project' | 'user';

export interface PendingPermission {
  requestId: string;
  runId: string;
  /** 发起这张卡的运行时；卡片标题与「总是允许」的语义都按它区分。 */
  backend: AgentBackend;
  toolName: string;
  toolUseId: string | null;
  input: unknown;
  title?: string;
  description?: string;
  /** False when the ask carries no rule to persist: hide "always allow". */
  canPersistAllow?: boolean;
  /** Why the ask needs confirmation, in Claude Code's own words. */
  decisionReason?: string;
  /** Where "always allow" would write its rule; names the button. */
  persistScope?: PermissionPersistScope;
}

export interface PendingQuestion {
  requestId: string;
  runId: string;
  toolUseId: string | null;
  questions: UserQuestion[];
}

/* -------------------------------- live runs ------------------------------ */

export interface RunSnapshot {
  runId: string;
  sessionId: string | null;
  cwd: string;
  startedAt: string;
  /**
   * When the turn this run is on now began. It stays put while a message sent
   * mid-turn joins that turn, and moves only when a message sent after the
   * previous turn ended opens a new one.
   */
  turnStartedAt?: string;
  /** Working time the current turn has accumulated, including its open segment. */
  turnActiveMs?: number;
  /**
   * Current UI turn id the server's run view is on (authoritative mirror of
   * the run's active turn). Optional: older servers omit it, and a client then
   * derives the value from the events' own turn ids. With `user_item` and
   * `assistant_started` it lets a late event from an older turn be told apart
   * from a new turn of the same run (event turn id different from this value).
   */
  currentTurnId?: string;
  /** Startup progress. Absent means unknown (older server or no stage reported). */
  stage?: RunStage;
  status: 'running' | 'requires_action' | 'idle';
  /**
   * The turn is over but the run is still open on background work. The model
   * is not working; a new message steers into this run (the CLI's prompt
   * behavior) and the tasks keep running.
   */
  paused?: boolean;
  /**
   * The goal this session is on, as the server last reconciled it. Absent
   * means the server has no record yet and a reconnecting client should fall
   * back to the transcript; `null` is a known cleared goal and must suppress
   * that fallback.
   */
  goal?: GoalState | null;
  /**
   * A slash goal command was dispatched and its result is not confirmed yet.
   * The goal field is omitted while this is true.
   */
  goalPending?: true;
  /**
   * The mode and model the run is on now. A change made while the run was live
   * is only broadcast, never recorded as an event, so a reconnecting client
   * would otherwise rebuild the run from the launch values alone.
   */
  permissionMode?: PermissionMode;
  /** While in plan, the mode the plan is layered on. */
  planBaseMode?: PermissionMode | null;
  model?: string;
  /** The effort this run last applied, for reconnect hydration. */
  effort?: string | null;
  /** Fast mode this run last applied, for reconnect hydration. */
  fastMode?: boolean;
  /** Ultracode this run last applied, for reconnect hydration. */
  ultracode?: boolean;
  /** Whether the runtime currently reports Ultracode can take effect. */
  ultracodeAvailable?: boolean;
  /**
   * The user message this run replaced (edit-and-resend). The client trims
   * the transcript at this row until the new branch is confirmed on disk.
   */
  editFrom?: string;
  /**
   * The replaced row's timestamp. A window that never loaded the row (an old
   * page, a second window) uses it to cut everything written after the edit
   * point on the old branch.
   */
  editFromAt?: string;
  /**
   * The run's opening prompt, when the event log may have evicted it. A long
   * run drops the oldest events; without this the client could rebuild the
   * stream with an answer and no question.
   */
  seedItems?: Item[];
  /**
   * Live state the manager keeps outside the bounded event log. A long run
   * evicts old events, so replaying `events` alone can lose a task, pending
   * card or pause flag; the snapshot carries the current authority so a
   * catch-up never clears state the client already has.
   */
  tasks?: BackgroundTaskInfo[];
  permissions?: PendingPermission[];
  questions?: PendingQuestion[];
  approvals?: ApprovalRequest[];
  costUsd?: number;
  durationMs?: number;
  aborted?: boolean;
  /**
   * Last context usage this run learned. `context_update` is session-scoped,
   * so a window that switches into this run's session after the update needs
   * it here to catch up.
   */
  context?: ContextUsage;
  /** A settled run's failure, carried so a resync replacement keeps it. */
  error?: string;
  errorCode?: ServerErrorCode;
  errorDetail?: string;
  /**
   * Newest suffix of the bounded event log. The log cuts old events at its
   * item limit; a wire `hello` / `run_snapshot` frame may cut further from the
   * head to fit its frame budget, leaving the newest suffix and complete
   * metadata. The full materialized state is fetched with `run_resync`.
   */
  events: ServerMsg[];
  seq: number;
  /**
   * Replay content (`events` head, or `seedItems` when too large) was trimmed
   * or omitted to keep this wire frame within its byte budget; metadata is
   * complete. Absent when nothing was trimmed. Never present on a resync
   * payload, which carries the complete state.
   */
  truncated?: true;
}

export interface Telemetry {
  totalCostUsd: number;
  turns: number;
  durationMs: number;
}

/**
 * Body of `POST /api/sessions/changes`: the current summaries for the requested
 * ids and the ids that no longer exist. `revision` matches the listing's
 * `X-Hermit-Sessions-Revision` header and `sessions_changed.revision`.
 */
export interface SessionChanges {
  revision: number;
  sessions: SessionSummary[];
  removed: string[];
  /** Sidebar project rows at the same revision; keeps new projects visible. */
  projects: ProjectInfo[];
}

/* ------------------------------- rest types ------------------------------ */

export const LOCALES = ['zh-CN', 'en', 'zh-TW'] as const;

export type AppLocale = (typeof LOCALES)[number];

export type ThemeMode = 'system' | 'light' | 'dark';

/**
 * Visual family. Each family owns a complete palette; light/dark are modes of
 * that family, not separate families. Families stay in alphabetical order so
 * the theme picker lists them alphabetically too. Token files under
 * `web/tokens/` must match this list (guarded by a unit test).
 */
export const THEME_FAMILIES = [
  'absolutely',
  'ayu',
  'catppuccin',
  'clay',
  'codex',
  'dracula',
  'everforest',
  'github',
  'graphite',
  'gruvbox',
  'linear',
  'lobster',
  'material',
  'matrix',
  'monokai',
  'night-owl',
  'nord',
  'notion',
  'og',
  'one',
  'oscurange',
  'proof',
  'raycast',
  'rose-pine',
  'sentry',
  'solarized',
  'temple',
  'tokyo-night',
  'vercel',
  'vscode-plus',
  'xcode',
] as const;

export type ThemeFamily = (typeof THEME_FAMILIES)[number];

export function isThemeFamily(value: unknown): value is ThemeFamily {
  return typeof value === 'string' && (THEME_FAMILIES as readonly string[]).includes(value);
}

export interface AppearancePreferences {
  themeFamily: ThemeFamily;
  themeMode: ThemeMode;
  /** Interface text size; 11–16px, default 14. */
  uiFontSize: number;
  /** Code/terminal text size; 8–24px, default 12. */
  codeFontSize: number;
}

/**
 * Canonical appearance limits and defaults.
 *
 * Server, web runtime and the first-paint boot script must agree. The boot
 * script cannot import this module, so a unit test executes it and asserts the
 * literals stay in sync.
 */
export const APPEARANCE_LIMITS = {
  uiFontSize: { min: 11, max: 16, default: 14 },
  codeFontSize: { min: 8, max: 24, default: 12 },
} as const;

export const DEFAULT_APPEARANCE: AppearancePreferences = {
  themeFamily: 'graphite',
  themeMode: 'light',
  uiFontSize: APPEARANCE_LIMITS.uiFontSize.default,
  codeFontSize: APPEARANCE_LIMITS.codeFontSize.default,
};

/**
 * How much room a turn's process takes by default.
 *
 * The level only picks defaults; every level can be folded and opened by hand,
 * and every row's body still opens on click. The three values are one axis —
 * how much process the reader sees before acting:
 *
 * - `concise`: a running turn starts folded to its status line; an opened turn
 *   shows group titles only, with the bodies closed.
 * - `standard`: a running turn starts open with every group body open and
 *   capped, then folds to the digest when the turn finishes.
 * - `detailed`: a running turn starts open with every group body open and
 *   uncapped, and a finished turn stays open; its digest is the manual fold
 *   control.
 *
 * Folding a running turn hides process only, never prose; `foldedReplies`
 * governs a finished turn.
 */
export type TimelineDetail = 'concise' | 'standard' | 'detailed';

/**
 * Which assistant prose stays visible while a finished turn is folded.
 *
 * - `all`: every paragraph stays visible; folding only hides the process rows.
 * - `final`: only the turn's closing answer stays visible; intermediate prose
 *   folds with the process. Opening the turn restores the whole timeline.
 */
export type FoldedReplies = 'all' | 'final';

export interface DisplayPreferences {
  /** Default transcript detail level; see {@link TimelineDetail}. */
  timeline: TimelineDetail;
  /** Prose kept visible in a folded turn; see {@link FoldedReplies}. */
  foldedReplies: FoldedReplies;
  /**
   * Show the transcript rows Claude Code writes for its own bookkeeping
   * (attachments, queue operations, mode changes, file-history snapshots…).
   * Off by default: they are not part of the conversation.
   */
  showInternalEvents: boolean;
  /**
   * Show each runtime's mark before session titles in the sidebar / phone
   * session list. Off collapses the icon column; the hover card still shows
   * the brand mark.
   */
  sidebarRuntimeIcons: boolean;
}

export const DEFAULT_DISPLAY: DisplayPreferences = {
  timeline: 'standard',
  foldedReplies: 'final',
  showInternalEvents: false,
  sidebarRuntimeIcons: true,
};

export interface NotificationPreferences {
  /** A short in-app chime when a turn finishes. */
  sound: boolean;
  /** System (OS / browser) notification. */
  system: boolean;
  /** Claude stopped to ask for permission, an answer or a plan decision. */
  needsReply: boolean;
  /** An external CLI turn finished; a Hermit run uses the same switch. */
  done: boolean;
  /** A turn ended with an error. */
  errors: boolean;
}

export const DEFAULT_NOTIFICATIONS: NotificationPreferences = {
  sound: true,
  system: true,
  needsReply: true,
  done: true,
  errors: true,
};

function clampFont(value: unknown, min: number, max: number, fallback: number): number {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.round(number)));
}

export function normalizeAppearance(value: unknown): AppearancePreferences {
  const raw = (value ?? {}) as Partial<AppearancePreferences>;
  const themeMode: ThemeMode =
    raw.themeMode === 'light' || raw.themeMode === 'dark' || raw.themeMode === 'system'
      ? raw.themeMode
      : DEFAULT_APPEARANCE.themeMode;
  const themeFamily: ThemeFamily = isThemeFamily(raw.themeFamily) ? raw.themeFamily : DEFAULT_APPEARANCE.themeFamily;
  return {
    themeFamily,
    themeMode,
    uiFontSize: clampFont(
      raw.uiFontSize,
      APPEARANCE_LIMITS.uiFontSize.min,
      APPEARANCE_LIMITS.uiFontSize.max,
      DEFAULT_APPEARANCE.uiFontSize,
    ),
    codeFontSize: clampFont(
      raw.codeFontSize,
      APPEARANCE_LIMITS.codeFontSize.min,
      APPEARANCE_LIMITS.codeFontSize.max,
      DEFAULT_APPEARANCE.codeFontSize,
    ),
  };
}

export function normalizeDisplay(value: unknown): DisplayPreferences {
  const raw = (value ?? {}) as Partial<DisplayPreferences> & { compact?: unknown };
  // `compact` was the old two-state fold switch. Keep a reader who had turned
  // it off on the level that still starts expanded, rather than snapping them
  // back to the default.
  const legacyTimeline: TimelineDetail | undefined =
    typeof raw.compact === 'boolean' ? (raw.compact ? 'standard' : 'detailed') : undefined;
  const timeline: TimelineDetail =
    raw.timeline === 'concise' || raw.timeline === 'standard' || raw.timeline === 'detailed'
      ? raw.timeline
      : (legacyTimeline ?? DEFAULT_DISPLAY.timeline);
  return {
    timeline,
    foldedReplies: raw.foldedReplies === 'all' ? 'all' : DEFAULT_DISPLAY.foldedReplies,
    showInternalEvents:
      typeof raw.showInternalEvents === 'boolean' ? raw.showInternalEvents : DEFAULT_DISPLAY.showInternalEvents,
    sidebarRuntimeIcons:
      typeof raw.sidebarRuntimeIcons === 'boolean' ? raw.sidebarRuntimeIcons : DEFAULT_DISPLAY.sidebarRuntimeIcons,
  };
}

export function normalizeNotifications(value: unknown): NotificationPreferences {
  const raw = (value ?? {}) as Partial<NotificationPreferences>;
  return {
    sound: typeof raw.sound === 'boolean' ? raw.sound : DEFAULT_NOTIFICATIONS.sound,
    system: typeof raw.system === 'boolean' ? raw.system : DEFAULT_NOTIFICATIONS.system,
    needsReply: typeof raw.needsReply === 'boolean' ? raw.needsReply : DEFAULT_NOTIFICATIONS.needsReply,
    done: typeof raw.done === 'boolean' ? raw.done : DEFAULT_NOTIFICATIONS.done,
    errors: typeof raw.errors === 'boolean' ? raw.errors : DEFAULT_NOTIFICATIONS.errors,
  };
}

export function normalizeNumberShortcutTarget(value: unknown): NumberShortcutTarget {
  return value === 'tabs' ? 'tabs' : 'chats';
}

/**
 * One keyboard binding. `code` is the W3C `KeyboardEvent.code` (physical key,
 * layout independent); `key` is only a display fallback. Matching uses `code`
 * plus the four modifier flags, so a binding means the same thing on every
 * keyboard layout.
 */
export interface ShortcutBinding {
  code: string;
  key?: string;
  meta: boolean;
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
}

/**
 * The binding for one shortcut. `null` means "explicitly unbound"; only ids
 * the user changed appear in the table, so `undefined` means "use the default".
 *
 * Older clients stored a list of bindings here. The server and the renderer
 * both accept that shape on read and keep the first valid entry, so an
 * existing config keeps working.
 */
export type ShortcutOverride = ShortcutBinding | null;

/**
 * User rebinds, keyed by shortcut id. Only ids the user changed appear here;
 * `null` means "explicitly unbound". The renderer owns the id registry and
 * normalizes stale entries away; the server only validates the shape.
 *
 * A preferences write that includes `shortcuts` replaces the whole table for
 * older clients; new clients send `ShortcutPatch` instead.
 */
export type ShortcutOverrides = Record<string, ShortcutOverride>;

/**
 * An explicit shortcut edit. The legacy `shortcuts` field still replaces the
 * whole table; new clients send this shape instead so one client cannot wipe
 * another platform's bindings.
 *
 * - `set`: set or override the listed ids (`null` means explicitly unbound).
 * - `remove`: drop overrides and fall back to the default binding.
 * - `replaceAll`: replace the whole table (bulk import); `{}` clears it.
 * - `clearAll`: drop every override.
 */
export interface ShortcutPatch {
  set?: ShortcutOverrides;
  remove?: string[];
  replaceAll?: ShortcutOverrides;
  clearAll?: boolean;
}

/**
 * Apply a patch to the table a client currently shows. The server applies the
 * same rule under its config lock; both sides normalize afterwards, so this
 * function only decides which keys survive.
 *
 * `replaceAll` and `clearAll` define the whole table and therefore ignore
 * `remove`; the API rejects that combination instead of letting precedence
 * decide silently.
 */
export function applyShortcutPatch(current: ShortcutOverrides | undefined, patch: ShortcutPatch): ShortcutOverrides {
  if (patch.clearAll) return {};
  if (patch.replaceAll !== undefined) return { ...patch.replaceAll };
  const next: ShortcutOverrides = { ...(current ?? {}) };
  for (const id of patch.remove ?? []) delete next[id];
  return { ...next, ...(patch.set ?? {}) };
}

/** Which surface the primary number keys (⌘1–9 / Ctrl+1–9) drive. */
export type NumberShortcutTarget = 'chats' | 'tabs';

/** Project lists follow recency or a saved manual order. */
export type SessionSortMode = 'updated' | 'manual';

/** A user-named sidebar section; `sessionIds` carries membership and order. */
export interface SidebarSection {
  id: string;
  name: string;
  sessionIds: string[];
}

/**
 * Reserved ids in the top-level sidebar order. Section ids are UUIDs, so the
 * `@` prefix cannot collide with a user-created section.
 */
export const SIDEBAR_BLOCK_PINNED = '@pinned';
export const SIDEBAR_BLOCK_PROJECTS = '@projects';

/** One runtime's last created selection, remembered per harness. */
export interface BackendSelection {
  model?: string | null;
  effort?: string | null;
  fastMode?: boolean | null;
  ultracode?: boolean | null;
}

export interface ConfigRecoveryInfo {
  detectedAt: string;
  externalHash: string;
  adoptable: boolean;
  reason: 'external_change' | 'unreadable';
  candidate?: {
    savedAt: string;
    projectCount: number;
    sectionCount: number;
  };
  /** Saved external/orphan backup path, when the backup completed. */
  backupPath?: string;
}

export interface Preferences {
  defaultModel?: string | null;
  lastModel?: string | null;
  /**
   * The runtime the last created conversation used. Missing reads as
   * `claude-code`, matching the single-runtime behavior before per-harness
   * memory existed.
   */
  lastBackend?: AgentBackend;
  /**
   * The model/effort the last created conversation on each runtime used. It
   * records the user's intent at creation time, not the value the runtime
   * reported applying.
   */
  lastSelection?: Partial<Record<AgentBackend, BackendSelection>>;
  /** Pinned runtimes for the picker; at most two, deduplicated. */
  pinnedBackends?: AgentBackend[];
  /**
   * Permission mode the user last picked in the UI. A fresh conversation starts
   * from it, or from `auto` when null (the CLI's built-in starting mode; the
   * server falls back to `default` when settings disable auto). Existing
   * conversations still resolve their own recorded mode.
   * `permissions.defaultMode` in Claude Code settings only seeds sessions that
   * are not given an explicit mode (e.g. a plain `claude` in the terminal).
   */
  lastPermissionMode?: PermissionMode | null;
  /**
   * Effort the user last picked in Hermit. A fresh conversation starts from it;
   * existing conversations keep their own recorded choice. This never writes
   * Claude Code's settings file.
   */
  lastEffort?: EffortLevel | null;
  /** Default system prompt for new conversations, per harness backend. */
  defaultSystemPromptIds?: Partial<Record<AgentBackend, string>>;
  appearance?: AppearancePreferences;
  display?: DisplayPreferences;
  notifications?: NotificationPreferences;
  /** User keyboard rebinds; absent ids keep their defaults. */
  shortcuts?: ShortcutOverrides;
  /**
   * Whether ⌘1–9 (Ctrl+1–9) selects conversations or the right workbench's
   * tabs. The secondary number row does the other one.
   */
  primaryNumberShortcutTarget?: NumberShortcutTarget;
  /** Manual order of project paths in the sidebar (drag to reorder). */
  projectOrder?: string[];
  /** Manual order of pinned session ids in the sidebar (drag to reorder). */
  pinnedOrder?: string[];
  /** Project session ordering mode; sections are always manual. */
  sessionSortMode?: SessionSortMode;
  /**
   * Ranked session ids per project path. Switching back to "updated" keeps the
   * data, so switching to manual again restores the saved order.
   */
  projectSessionOrder?: Record<string, string[]>;
  /** User sections, ordered as displayed; membership is exclusive with pinned. */
  sidebarSections?: SidebarSection[];
  /**
   * Top-level sidebar order: `@pinned`, `@projects`, and custom section ids.
   * Missing ids append in the default order; unknown ids are dropped.
   */
  sidebarBlockOrder?: string[];
  /**
   * Shared order of configurable sidebar destinations, including ones tucked
   * under More. Unknown ids are ignored and missing ones append in registry
   * order, so adding a destination later needs no migration.
   */
  sidebarNavOrder?: string[];
  /**
   * Destination ids hidden from the sidebar and reachable from More. Absent
   * means the registry default (远程连接 tucked under More); `[]` is an explicit
   * all-visible choice.
   */
  sidebarNavHidden?: string[];
  /** Server-maintained snapshot revision; clients discard older snapshots. */
  preferencesRevision?: number;
  /** Server-process identity; a change means a new authoritative source. */
  preferencesEpoch?: string;
  /** Whether discovered projects appear beside the claimed ones. */
  projectVisibility?: ProjectVisibility;
  /**
   * Projects the user removed from the sidebar. A tombstone, not a claim:
   * discovery never resurrects one, and adding the project again clears it.
   */
  hiddenProjects?: string[];
  /** Manual project grouping; written only through the merge endpoints. */
  projectMerges?: ProjectMerge[];
  /**
   * Ephemeral recovery state attached by the server when config.json was
   * changed outside Hermit or became unreadable. Never persisted in config or
   * account preferences; it is only present in server snapshots.
   */
  configRecovery?: ConfigRecoveryInfo;
}

/** Bounds a sidebar layout; a human cannot curate anywhere near this many. */
export const SIDEBAR_LIMITS = {
  sections: 100,
  navItems: 32,
  sectionName: 120,
  sectionSessions: 5000,
  projectOrderKeys: 200,
  projectSessions: 5000,
  totalSessions: 20_000,
} as const;

const DANGEROUS_ORDER_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** Built-in destination order before the user customizes the sidebar. */
export const DEFAULT_SIDEBAR_NAV_ORDER = ['extensions', 'costs', 'remote'] as const;

/** Destinations hidden under More until the user pins them to the sidebar. */
export const DEFAULT_SIDEBAR_NAV_HIDDEN = ['remote'] as const;

function normalizeSidebarNavIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const id = item.trim();
    if (!id || id.length > 64 || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length >= SIDEBAR_LIMITS.navItems) break;
  }
  return out;
}

/** Shared destination order; absent keeps the client registry's default order. */
export function normalizeSidebarNavOrder(value: unknown): string[] {
  return normalizeSidebarNavIds(value);
}

/** Effective hidden destination ids; absent keeps the built-in More default. */
export function normalizeSidebarNavHidden(value: unknown): string[] {
  if (!Array.isArray(value)) return [...DEFAULT_SIDEBAR_NAV_HIDDEN];
  return normalizeSidebarNavIds(value);
}

function uniqueIds(value: unknown, limit: number): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const id = item.trim();
    if (!id || id.length > 200 || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length >= limit) break;
  }
  return out;
}

export function normalizeSessionSortMode(value: unknown): SessionSortMode {
  return value === 'manual' ? 'manual' : 'updated';
}

/** Unknown shapes and dangerous keys never reach the sidebar derivation. */
export function normalizeProjectSessionOrder(value: unknown): Record<string, string[]> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const out: Record<string, string[]> = {};
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    if (Object.keys(out).length >= SIDEBAR_LIMITS.projectOrderKeys) break;
    if (typeof key !== 'string' || !isSafeSidebarKey(key)) continue;
    out[key] = uniqueIds(raw, SIDEBAR_LIMITS.projectSessions);
  }
  return out;
}

export function normalizeSidebarSections(value: unknown): SidebarSection[] {
  if (!Array.isArray(value)) return [];
  const out: SidebarSection[] = [];
  const seen = new Set<string>();
  for (const raw of value) {
    if (out.length >= SIDEBAR_LIMITS.sections) break;
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as Partial<SidebarSection>;
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    if (!id || id.length > 64 || !/^[A-Za-z0-9_-]+$/.test(id) || seen.has(id)) continue;
    const name = typeof item.name === 'string' ? item.name.trim() : '';
    if (!name || name.length > SIDEBAR_LIMITS.sectionName) continue;
    seen.add(id);
    out.push({ id, name, sessionIds: uniqueIds(item.sessionIds, SIDEBAR_LIMITS.sectionSessions) });
  }
  return out;
}

/**
 * A complete, de-duplicated top-level block order. The default keeps the
 * historical layout — 置顶, every custom section in creation order, then 项目 —
 * so upgrading without a stored order never moves anything, and a section
 * created by an older peer lands just above 项目 instead of after it.
 */
export function normalizeSidebarBlockOrder(value: unknown, sections: readonly { id: string }[]): string[] {
  const sectionIds = sections.map((section) => section.id);
  const known = new Set([SIDEBAR_BLOCK_PINNED, SIDEBAR_BLOCK_PROJECTS, ...sectionIds]);
  const out: string[] = [];
  const seen = new Set<string>();
  if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item !== 'string') continue;
      const id = item.trim();
      if (!known.has(id) || seen.has(id)) continue;
      seen.add(id);
      out.push(id);
      if (out.length >= SIDEBAR_LIMITS.sections + 2) break;
    }
  }
  if (!seen.has(SIDEBAR_BLOCK_PINNED)) {
    seen.add(SIDEBAR_BLOCK_PINNED);
    out.unshift(SIDEBAR_BLOCK_PINNED);
  }
  for (const id of sectionIds) {
    if (seen.has(id)) continue;
    seen.add(id);
    const projects = out.indexOf(SIDEBAR_BLOCK_PROJECTS);
    if (projects >= 0) out.splice(projects, 0, id);
    else out.push(id);
  }
  if (!seen.has(SIDEBAR_BLOCK_PROJECTS)) out.push(SIDEBAR_BLOCK_PROJECTS);
  return out;
}

/**
 * Normalize both halves of the sidebar layout under one total budget. Sections
 * are user-curated and win; project ranks fill whatever budget remains.
 */
export function normalizeSidebarLayout(value: { projectSessionOrder?: unknown; sidebarSections?: unknown }): {
  projectSessionOrder: Record<string, string[]>;
  sidebarSections: SidebarSection[];
} {
  const projectSessionOrder = normalizeProjectSessionOrder(value.projectSessionOrder);
  const sidebarSections = normalizeSidebarSections(value.sidebarSections);
  let remaining = SIDEBAR_LIMITS.totalSessions;
  for (const section of sidebarSections) {
    section.sessionIds = section.sessionIds.slice(0, Math.max(0, remaining));
    remaining -= section.sessionIds.length;
  }
  const kept: Record<string, string[]> = {};
  for (const [key, ids] of Object.entries(projectSessionOrder)) {
    if (remaining <= 0) break;
    const next = ids.slice(0, remaining);
    kept[key] = next;
    remaining -= next.length;
  }
  return { projectSessionOrder: kept, sidebarSections };
}

export function countSidebarIds(
  projectSessionOrder: Record<string, string[]>,
  sidebarSections: SidebarSection[],
  pinnedOrder: string[] = [],
): number {
  let total = pinnedOrder.length;
  for (const ids of Object.values(projectSessionOrder)) total += ids.length;
  for (const section of sidebarSections) total += section.sessionIds.length;
  return total;
}

/** Keys that must never be used as a project-order path. */
export function isSafeSidebarKey(key: string): boolean {
  return Boolean(key) && key.length <= 4096 && !DANGEROUS_ORDER_KEYS.has(key) && !(key in Object.prototype);
}

/**
 * Reorder a container while keeping members that are not on screen (pinned,
 * archived, or currently in a section) at their existing positions.
 *
 * `submitted` is the client's intended order. Ids already present are matched
 * to their current slots; ids that are new are inserted before the next
 * existing id in `submitted` (or appended). Inserting is the only operation
 * that moves an invisible member, because it changes the length before it.
 */
export function mergeProjectOrder(current: string[], submitted: string[]): string[] {
  const currentSet = new Set(current);
  const existing: string[] = [];
  const existingSeen = new Set<string>();
  for (const id of submitted) {
    if (!currentSet.has(id) || existingSeen.has(id)) continue;
    existingSeen.add(id);
    existing.push(id);
  }
  const existingSet = new Set(existing);
  const out = [...current];
  const slots: number[] = [];
  out.forEach((id, index) => {
    if (existingSet.has(id)) slots.push(index);
  });
  slots.forEach((slot, index) => {
    out[slot] = existing[index] ?? current[slot]!;
  });

  const groups: { anchor: string | null; ids: string[] }[] = [];
  let pending: string[] = [];
  const pendingSet = new Set<string>();
  for (const id of submitted) {
    if (currentSet.has(id)) {
      if (pending.length > 0) {
        groups.push({ anchor: id, ids: pending });
        pending = [];
        pendingSet.clear();
      }
    } else if (!pendingSet.has(id)) {
      pending.push(id);
      pendingSet.add(id);
    }
  }
  if (pending.length > 0) groups.push({ anchor: null, ids: pending });

  // Insert from right to left so earlier anchors keep their indices.
  for (let index = groups.length - 1; index >= 0; index -= 1) {
    const group = groups[index]!;
    const at = group.anchor ? out.indexOf(group.anchor) : out.length;
    out.splice(at < 0 ? out.length : at, 0, ...group.ids);
  }
  return [...new Set(out)];
}

/**
 * Sections own membership. A submitted id that is no longer a member is a
 * stale client view and must not be resurrected; current-only members keep
 * their slots, and the intersection is reordered.
 */
export function mergeSectionOrder(current: string[], submitted: string[]): string[] {
  const currentSet = new Set(current);
  const ranked: string[] = [];
  const seen = new Set<string>();
  for (const id of submitted) {
    if (!currentSet.has(id) || seen.has(id)) continue;
    seen.add(id);
    ranked.push(id);
  }
  const rankedSet = new Set(ranked);
  const out: string[] = [];
  let cursor = 0;
  for (const id of current) {
    if (rankedSet.has(id)) out.push(ranked[cursor++] ?? id);
    else out.push(id);
  }
  return [...new Set(out)];
}

/** Replace the slots of `nextVisible` inside `full`, leaving other slots alone. */
export function reorderSubsequence(full: string[], nextVisible: string[]): string[] {
  // A member can leave the container while a drag is in flight (another
  // device archived, pinned or moved it). Drop such ids before slotting, or
  // the cursor misaligns and the submitted order loses rows.
  const present = new Set(full);
  const visible = nextVisible.filter((id) => present.has(id));
  const visibleSet = new Set(visible);
  let cursor = 0;
  return full.map((id) => (visibleSet.has(id) ? (visible[cursor++] ?? id) : id));
}

/**
 * One write path for sidebar layout; each command touches one container.
 * Creating a section may carry a session id to place that session in the new
 * section in the same write. Pin state is independent: section moves and
 * removals never change `pinnedAt` or `pinnedOrder`.
 */
export type SidebarCommand =
  | { type: 'set-sort-mode'; mode: SessionSortMode }
  | { type: 'reorder-project-sessions'; projectPath: string; order: string[] }
  | { type: 'restore-project-sort'; projectPath: string; mode: SessionSortMode; order: string[] | null }
  | { type: 'reorder-pinned'; order: string[] }
  | { type: 'reorder-section-sessions'; sectionId: string; order: string[] }
  | { type: 'create-section'; name: string; id?: string; sessionId?: string }
  | { type: 'rename-section'; sectionId: string; name: string }
  | { type: 'delete-section'; sectionId: string }
  | { type: 'reorder-sections'; order: string[] }
  | { type: 'reorder-blocks'; order: string[] }
  | { type: 'set-nav'; order: string[]; hidden: string[] }
  | { type: 'move-session-to-section'; sessionId: string; sectionId: string }
  | { type: 'move-session-to-project'; sessionId: string };

/**
 * The part of `Preferences` that describes a device rather than the account.
 * The server persists these as defaults; each client owns its own copy and
 * only reads the server value when it has never written that field locally.
 */
export type DeviceDefaults = Partial<
  Pick<Preferences, 'appearance' | 'display' | 'notifications' | 'primaryNumberShortcutTarget'>
>;

/** Everything else in `Preferences` is account-scoped and safe to broadcast. */
export type AccountPreferences = Omit<Preferences, keyof DeviceDefaults | 'configRecovery'>;

/**
 * Split a server preference object into the account fields every client
 * follows and the device defaults a client may seed itself from. Pure by
 * design: the web layer is responsible for persisting the device part.
 */
export function splitPreferences(next: Preferences | null): {
  account: AccountPreferences | null;
  device: DeviceDefaults;
} {
  if (!next) return { account: null, device: {} };
  const {
    appearance,
    display,
    notifications,
    primaryNumberShortcutTarget,
    configRecovery: _configRecovery,
    ...account
  } = next;
  const device: DeviceDefaults = {};
  if (appearance !== undefined) device.appearance = appearance;
  if (display !== undefined) device.display = display;
  if (notifications !== undefined) device.notifications = notifications;
  if (primaryNumberShortcutTarget !== undefined) {
    device.primaryNumberShortcutTarget = primaryNumberShortcutTarget;
  }
  return { account, device };
}

/* ---------------------------- Claude Code settings ----------------------- */

/** Filesystem tiers Claude Code merges: user < project < local. */
export type ClaudeSettingsScope = 'user' | 'project' | 'local';

export interface ClaudeSettingsFile {
  scope: ClaudeSettingsScope;
  path: string;
  exists: boolean;
  /** Raw file text, for the raw JSON editor. */
  text: string;
  /** Parsed object (comments/trailing commas tolerated), empty when unreadable. */
  value: Record<string, unknown>;
  /** Parse error of an existing file; the effective view falls back to user settings. */
  error?: string;
  /**
   * The file parses only after stripping comments/trailing commas. The CLI reads
   * strict JSON, so it drops this tier; the editor says so and never writes back
   * through the patch path.
   */
  relaxed?: boolean;
  /**
   * Fingerprint of the file's current bytes. A write that carries a stale
   * version is refused instead of overwriting a concurrent edit.
   */
  version?: string;
  /**
   * Dotted key paths that make Claude Code reject this whole file, found by
   * testing the file's content against the CLI's own resolver in a sandbox.
   * Absent when nothing is wrong, or when the probes hit their budget.
   */
  invalidKeys?: string[];
}

export interface ClaudeSettingsProvenance {
  source: 'user' | 'project' | 'local' | 'flag' | 'managed';
  path?: string;
}

export interface ClaudeSettingsSnapshot {
  /** Registered project the project/local tiers were resolved against. */
  cwd: string | null;
  /** Fully merged settings as the CLI would see them. */
  effective: Record<string, unknown>;
  /** Top-level key -> source that supplied it. */
  provenance: Record<string, ClaudeSettingsProvenance>;
  files: ClaudeSettingsFile[];
  updatedAt: string;
}

export interface AttachmentUpload {
  image: ImageRef;
}

/* ------------------------------- queues ---------------------------------- */

export interface QueuedMessage {
  id: string;
  /** null while the first turn has not produced a session id yet. */
  sessionId: string | null;
  /** Set for draft queues until the session id is known. */
  runId?: string;
  cwd: string;
  text: string;
  imageIds: string[];
  permissionMode: PermissionMode;
  /** Draft plan: the pre-plan base captured with the queued message. */
  planBaseMode?: PermissionMode | null;
  model?: string;
  effort?: string | null;
  fastMode?: boolean | null;
  ultracode?: boolean | null;
  createdAt: string;
  /**
   * The key that queued this message, kept server-side so revoking a device
   * also stops what it queued. Stripped before the state is broadcast.
   */
  deviceId?: string | null;
}

export interface QueueState {
  sessionId: string | null;
  runId?: string;
  items: QueuedMessage[];
  paused: boolean;
}

export interface InterruptedRun {
  sessionId: string;
  reason: 'server_restart';
}

/** Which kind of client window opened a socket; diagnostics only. */
export const WS_CLIENT_APPS = ['desktop', 'web', 'ios', 'android'] as const;
export type WsClientApp = (typeof WS_CLIENT_APPS)[number];

/**
 * Optional description of the client window that minted a WebSocket ticket.
 * `clientId` is the same per-tab id already sent as `X-Hermit-Client`; the
 * fields are diagnostic only and never take part in authorization.
 */
export interface WsClientDescriptor {
  /** `[A-Za-z0-9_-]{1,64}`; invalid values are dropped by the server. */
  clientId?: string;
  app?: WsClientApp;
  appVersion?: string;
}

/* ------------------------------- ws messages ----------------------------- */

export type ClientMsg =
  | {
      type: 'run';
      runId: string;
      sessionId: string | null;
      cwd: string;
      /**
       * Draft only: the runtime this conversation should start on. An
       * existing session ignores it and keeps the backend it was created
       * with. Absent means Claude Code.
       */
      backend?: AgentBackend;
      text: string;
      /**
       * Client-minted uuid for this prompt. It becomes the jsonl user row's
       * `uuid`, so live items and the transcript agree on the turn id.
       */
      uuid?: string;
      permissionMode: PermissionMode;
      /**
       * Draft only: the mode plan is layered on when this first run enters
       * plan. An existing session ignores it and uses the server's stored base.
       */
      planBaseMode?: PermissionMode | null;
      images?: string[];
      model?: string;
      effort?: string | null;
      fastMode?: boolean | null;
      ultracode?: boolean | null;
      /** Draft only: the system prompt chosen for this first run. */
      systemPromptId?: string;
      /**
       * The cut point for an edit-and-resend: the message uuid a runtime with
       * a message chain resumes before, or the turn id a runtime without one
       * truncates before.
       */
      resumeSessionAt?: string;
      /**
       * The user message this prompt replaces. Only meaningful with
       * `resumeSessionAt` and a known session; it lets every client trim the
       * old branch immediately, before the CLI stamps the new leaf.
       */
      editFrom?: string;
      /** The replaced row's timestamp, for windows without that row loaded. */
      editFromAt?: string;
      /**
       * Parsed at submit by a client that knows the tokens; absent means the
       * server parses the canonical text. Never a second copy of the message.
       */
      parts?: import('./harness.js').InputPart[];
    }
  | {
      type: 'side_question';
      requestId: string;
      sessionId: string;
      cwd: string;
      text: string;
    }
  | {
      type: 'permission_answer';
      requestId: string;
      allow: boolean;
      remember?: boolean;
      message?: string;
    }
  | {
      type: 'question_answer';
      requestId: string;
      /** question text -> answer; multi-select answers are comma-separated */
      answers: Record<string, string> | null;
      annotations?: Record<string, { preview?: string; notes?: string }>;
    }
  /**
   * Decline an AskUserQuestion instead of answering it. `chat` is Claude
   * Code's "Chat about this": the tool call is denied, but the partial
   * answers and notes ride along so the model can pick the topic up.
   */
  | {
      type: 'question_reject';
      requestId: string;
      /** `chat` = Chat about this; omitted = plain cancel. */
      kind?: 'chat';
      answers?: Record<string, string> | null;
      annotations?: Record<string, { preview?: string; notes?: string }>;
    }
  | {
      type: 'approval_answer';
      approvalId: string;
      approved: boolean;
      message?: string;
      /** Plan only: which server-offered target the user picked. */
      optionId?: string;
    }
  | { type: 'set_permission_mode'; runId: string; permissionMode: PermissionMode }
  /**
   * Session-level mode choice. The server routes it to the live run when one
   * exists and otherwise persists it; the client never needs to guess.
   */
  | { type: 'set_session_mode'; sessionId: string; permissionMode: PermissionMode }
  /**
   * Leave plan mode. `sessionId` or `runId` is required; the server computes
   * the target from the session's bypass fact and CLI availability.
   */
  | { type: 'exit_plan'; sessionId?: string; runId?: string }
  | { type: 'set_model'; runId: string; model: string }
  | { type: 'set_effort'; runId: string; effort: string | null }
  | { type: 'set_fast_mode'; runId: string; fastMode: boolean | null }
  | { type: 'set_ultracode'; runId: string; ultracode: boolean | null }
  | {
      type: 'refresh_capabilities';
      runId?: string;
      cwd: string;
      /** Whose list to re-read; absent means Claude Code. */
      backend?: AgentBackend;
    }
  | {
      type: 'abort';
      runId: string;
      /**
       * Stop the whole run the hard way (close stdin, abort the process).
       * Without it the CLI gets an interrupt: the current turn ends, while
       * background tasks it started keep running, as in the terminal.
       */
      hard?: boolean;
    }
  | {
      type: 'stop_task';
      runId: string;
      /** A task id from the run's `background_tasks`. */
      taskId: string;
    }
  | {
      type: 'interject';
      clientId: string;
      sessionId: string | null;
      runId?: string;
      cwd: string;
      text: string;
      images?: string[];
      permissionMode: PermissionMode;
      /** Draft only: the pre-plan base carried by a first-turn plan send. */
      planBaseMode?: PermissionMode | null;
      model?: string;
      effort?: string | null;
      fastMode?: boolean | null;
      ultracode?: boolean | null;
      /** Draft only, and only when the server can no longer find the run. */
      systemPromptId?: string;
      /**
       * The two ways to send while a turn runs. `now` is Claude Code's send
       * now: the in-flight request is cut and this message opens the next turn
       * at once, in the same process. `queue` waits for the running turn to
       * finish and then runs on its own, the way a queued prompt does.
       */
      mode: 'now' | 'queue';
      /** Parsed tokens, like a run's `parts`; absent means parse the text. */
      parts?: import('./harness.js').InputPart[];
    }
  | { type: 'queue_edit'; sessionId: string | null; runId?: string; itemId: string; text: string }
  | { type: 'queue_remove'; sessionId: string | null; runId?: string; itemId: string }
  | {
      type: 'queue_send_now';
      sessionId: string | null;
      runId?: string;
      itemId?: string;
    }
  | { type: 'queue_resume'; sessionId: string | null; runId?: string }
  | { type: 'queue_clear'; sessionId: string | null; runId?: string }
  /**
   * Whether the page is in the foreground. A socket says the browser is still
   * running, not that anyone is looking: a locked phone keeps its timers and
   * its connection, and the device list must not call that "online".
   */
  | {
      type: 'client_state';
      visible: boolean;
      /**
       * The conversation this page has on screen, or null when it is not
       * reading one. With `view_subscription`, a visible page keeps reporting
       * its conversation while unfocused so live content stays subscribed;
       * older clients/negotiations report it only while focused. Absent from
       * older clients, which only report visibility.
       */
      sessionId?: string | null;
      /**
       * Whether this visible page currently has the user's attention (focus).
       * Only read intent — unread/attention coverage — depends on it; content
       * subscription follows `visible` and `sessionId`. Absent means true so
       * older clients keep their semantics. The new split is negotiated via
       * `view_subscription`; without it `sessionId` stays focus-gated.
       */
      focused?: boolean;
      /**
       * Opt into session-scoped streaming frames. The server only forwards
       * high-frequency run/session updates while this page is viewing that
       * session (or started the run itself) and catches the page up with a
       * `run_snapshot` when it starts viewing another live session. Absent
       * from older clients, which keep receiving every frame.
       */
      viewingOnly?: boolean;
      /**
       * Protocol capabilities this client understands. Older clients omit the
       * field; the server then keeps the legacy disconnect-only overflow path.
       */
      capabilities?: ClientCapability[];
    }
  /**
   * Subscribe the connection to bounded tail projections of listed sessions.
   * `known` carries the client's current version so the server can answer
   * `current` without resending unchanged content. `acceptMetadataPartial`
   * explicitly opts into frames whose metadata arrays were truncated; older
   * clients never set it and receive complete metadata or a skip.
   */
  | {
      type: 'session_watch';
      ids: string[];
      known?: SessionWatchKnown[];
      acceptMetadataPartial?: boolean;
      limit?: number;
      maxBytes?: number;
    }
  /**
   * Subscribe the connection to the independent session state plane. Sent
   * only after the server advertises `session_state_watch`; the server answers
   * with `session_state_watch_ack` (capped at SESSION_STATE_WATCH_MAX) and
   * `session_tail_state` frames. `known` carries the client's latest stateOrder
   * per session for ordering only.
   */
  | {
      type: 'session_state_watch';
      ids: string[];
      known?: Array<{ id: string; stateOrder: StateOrder }>;
      max?: number;
    }
  | RunResyncRequestMsg
  | RunResyncCancelMsg
  | { type: 'ping'; t?: number }
  | { type: 'pong'; t?: number };

export type ServerMsg =
  | {
      type: 'hello';
      tokenRequired: boolean;
      revision: number;
      runs: RunSnapshot[];
      approvals: ApprovalRequest[];
      questions: PendingQuestion[];
      telemetry: Telemetry;
      /**
       * 缓存过的模型列表，键是 `` `${backend}|${cwd}` ``（与网页端
       * `capabilityKey` 同形）。模型列表属于运行时 + 目录，不能按目录压平：
       * 同一项目里 Claude Code 与 Codex 的模型不是同一份。
       */
      models: Record<string, ModelInfo[]>;
      preferences?: Preferences;
      queues?: QueueState[];
      interrupted?: InterruptedRun[];
      /**
       * Sessions on a transcript-readable runtime whose latest goal command
       * is still pending, including runs already cleaned up.
       */
      goalPending?: string[];
      /**
       * The app's clock. Every timestamp on the wire is UTC ISO; these two let
       * a client in another zone render the server's days and times instead of
       * its own, and compute "x minutes left" without trusting a local clock.
       */
      serverTime?: string;
      timeZone?: string;
      /** Protocol capabilities the server supports (new clients negotiate resync). */
      capabilities?: ServerCapability[];
      /**
       * Protocol epoch of this server; absent from 0.2.4 servers and read as 1.
       * Only present when the server enables protocol v2.
       */
      protocolEpoch?: number;
      /** Per-connection id for log correlation; absent from older servers. */
      connectionId?: string;
      /** Clock epoch of this server instance; absent from older servers. */
      orderEpoch?: string;
    }
  | { type: 'session_tail_ack'; epoch: string; batch: { index: number; total: number }; entries: SessionTailAckEntry[] }
  | {
      type: 'session_tail';
      sessionId: string;
      epoch: string;
      metaVersion: string;
      contentOrder: ContentOrder;
      stateOrder: StateOrder;
      metadataComplete: boolean;
      metadataPartial?: boolean;
      metadataOmitted?: { turns?: number; branches?: number; tasks?: number };
      updatedItemsComplete: boolean;
      tail: SessionTailData;
    }
  | SessionTailStateMessage
  | {
      /**
       * Capability/mode signal: this session uses the legacy detail path in
       * this epoch, not evidence that its content changed. With a loaded
       * window the client only clears confirmation state and keeps its window,
       * scroll position and loaded pages.
       */
      type: 'session_tail_skip';
      sessionId: string;
      epoch: string;
      reason: SessionTailSkipReason;
      detail?: string;
      metaVersion?: string;
      contentOrder?: ContentOrder;
      stateOrder: StateOrder;
      releaseOrder: Order;
      /** Client-actionable skip class; absent on old servers (client maps reason). */
      scope?: SessionTailSkipClass;
      /** Suggested retry delay for transient skips. */
      retryAfterMs?: number;
    }
  | { type: 'session_state_watch_ack'; subscribed: string[]; truncated: string[] }
  | RunResyncStartMsg
  | RunResyncChunkMsg
  | RunResyncCommitMsg
  | RunResyncErrorMsg
  | { type: 'session_started'; runId: string; sessionId: string }
  /**
   * Catch-up for a client that opted into session-scoped frames: the live runs
   * of the session it just started viewing. Replaces the client's view of
   * those runs, preserving records it started locally.
   */
  | { type: 'run_snapshot'; runs: RunSnapshot[] }
  | { type: 'system_prompts_update'; prompts: SystemPromptInfo[] }
  | {
      type: 'user_item';
      runId: string;
      item: Extract<Item, { kind: 'user' }>;
      /**
       * When the item's turn began. The UI clock starts here, not at the run's
       * start: a message sent after the previous turn ended opens a turn of
       * its own inside the same run.
       */
      turnStartedAt?: string;
      /**
       * Working time the turn had accumulated when the message arrived. It is
       * zero for a message that opens a turn; for one that joins a turn still
       * working it includes the segment that is open right now, so the client
       * can keep counting without losing the part that already ran.
       */
      turnActiveMs?: number;
      /**
       * Current UI turn id the server is on after applying this event. Optional
       * for older servers; absent clients derive it from `item.turnId`. An
       * event whose own `item.turnId` differs from this value is a late or
       * duplicate frame from an older turn: it is kept as a row of its own
       * turn and does not reset the current turn's clock, pause or blocks.
       */
      currentTurnId?: string;
    }
  | {
      type: 'assistant_started';
      runId: string;
      itemId: string;
      timestamp: string | null;
      /** Turn the item belongs to; mirrors `Item.turnId` on the transcript. */
      turnId?: string;
      /**
       * Current UI turn id the server is on after applying this event. Optional
       * for older servers; absent clients derive it from `turnId`. Differs
       * from `turnId` only for a late frame of an older turn.
       */
      currentTurnId?: string;
      /** Mirrors `Item.phase` for a runtime that labels assistant messages. */
      phase?: AssistantPhase;
      /**
       * Working time the turn has accumulated up to this event, including the
       * activity segment that is open now; the client re-bases its clock here.
       */
      turnActiveMs?: number;
    }
  | {
      type: 'block_started';
      runId: string;
      itemId: string;
      blockId: string;
      block: Block;
    }
  | {
      type: 'block_delta';
      runId: string;
      itemId: string;
      blockId: string;
      channel: 'text' | 'thinking';
      text: string;
    }
  | {
      type: 'tool_input';
      runId: string;
      itemId: string;
      blockId: string;
      input: unknown;
    }
  | {
      type: 'tool_result';
      runId: string;
      itemId: string;
      blockId: string;
      result: string;
      isError: boolean;
      images?: ImageRef[];
    }
  | {
      type: 'permission_request';
      runId: string;
      requestId: string;
      /**
       * 由 run-manager 按会话后端补齐；harness 自己发事件时可以省略。
       * 客户端收到的永远是已填充的值。
       */
      backend?: AgentBackend;
      toolName: string;
      toolUseId: string | null;
      input: unknown;
      title?: string;
      description?: string;
      canPersistAllow?: boolean;
      decisionReason?: string;
      persistScope?: PermissionPersistScope;
    }
  | {
      type: 'permission_resolved';
      requestId: string;
      allow: boolean;
      runId?: string;
    }
  | {
      type: 'question_request';
      runId: string;
      requestId: string;
      toolUseId: string | null;
      questions: UserQuestion[];
    }
  | {
      type: 'question_resolved';
      requestId: string;
      runId?: string;
      /** Answers and annotations the user submitted, for the optimistic card. */
      answers?: Record<string, string> | null;
      annotations?: Record<string, { preview?: string; notes?: string }>;
      /** The user declined the question instead of answering it. */
      rejected?: boolean;
    }
  | { type: 'approval_request'; runId: string; approvals: ApprovalRequest[] }
  | { type: 'approval_resolved'; approvalId: string; runId: string; approved: boolean }
  | {
      type: 'notice';
      runId: string;
      item: Extract<Item, { kind: 'notice' }>;
    }
  | {
      type: 'session_init';
      runId: string;
      sessionId: string;
      model?: string;
      permissionMode?: string;
      cwd: string;
      commands?: SlashCommandInfo[];
    }
  | {
      type: 'run_status';
      runId: string;
      sessionId: string | null;
      state: 'idle' | 'running' | 'requires_action';
      permissionMode?: PermissionMode;
      /** Present while the run is in plan; the mode the plan is layered on. */
      planBaseMode?: PermissionMode | null;
      model?: string;
      queuedCount?: number;
      /** Present while this run is the edit that replaced another prompt. */
      editFrom?: string;
      /** The replaced row's timestamp, for windows without that row loaded. */
      editFromAt?: string;
      /** Startup progress; absent means unknown or cleared (pause/end). */
      stage?: RunStage;
    }
  | {
      /**
       * The session's stored mode changed while no live run could carry it
       * (idle switch, plan approval at run teardown, another window's write).
       */
      type: 'session_mode';
      sessionId: string;
      permissionMode: PermissionMode;
      planBaseMode?: PermissionMode | null;
    }
  | {
      type: 'effort_update';
      runId: string;
      sessionId: string | null;
      /**
       * What the CLI will send on its next request. `undefined` means Hermit
       * could not read it; `null` means the model sends no effort parameter.
       */
      effort?: string | null;
      /** Fast mode the runtime last applied; absent means unread. */
      fastMode?: boolean;
      /** Whether the runtime reports Ultracode is available for the current model. */
      ultracodeAvailable?: boolean;
      /** Ultracode the runtime last applied; absent means unread. */
      ultracode?: boolean;
      /** Filled in by the run manager; runners only report observed values. */
      preferredEffort?: string | null;
      preferredFastMode?: boolean | null;
      preferredUltracode?: boolean | null;
    }
  | { type: 'queue_state'; state: QueueState }
  | {
      type: 'queue_ack';
      clientId: string;
      itemId?: string;
      runId?: string;
      /** Target conversation when the ack fails and the client may repair it. */
      sessionId?: string;
      error?: string;
      code?: ServerErrorCode;
      detail?: string;
    }
  | { type: 'run_interrupted'; sessionId: string; reason: 'server_restart' }
  | {
      /**
       * An interactive external CLI (terminal or Claude Desktop) finished a
       * turn or is blocked on a prompt. Hermit's own runs use `turn_end` and
       * the permission/question events instead.
       */
      type: 'session_attention';
      sessionId: string;
      kind: 'done' | 'needs-reply';
      reason: 'external-turn-end' | 'external-waiting';
      /** Stable across duplicate evaluations; clients use it as the toast key. */
      key: string;
      durationMs?: number;
      waitKind?: 'input' | 'approval';
      /** One-line preview of the last assistant reply, for notification bodies. */
      preview?: string;
    }
  | { type: 'goal_update'; sessionId: string; goal: GoalState | null }
  | {
      /**
       * Authoritative goal state for a session. Three states:
       * - pending:true, hasGoal:false — a goal command is in flight;
       * - pending:false, hasGoal:true — `goal` (object or null) is known;
       * - pending:false, hasGoal:false — no authoritative value yet.
       * Every hasGoal:true frame is followed by a matching goal_update.
       */
      type: 'goal_state';
      sessionId: string;
      pending: boolean;
      hasGoal: boolean;
      goal?: GoalState | null;
    }
  | {
      /**
       * Lightweight current-step summary of a live run, derived by the server
       * so background sessions still get a second line without streaming their
       * items to every window. `null` means the session has no live run.
       */
      type: 'session_activity';
      sessionId: string;
      activity: SessionActivity | null;
    }
  | { type: 'context_update'; sessionId: string; usage: ContextUsage }
  | { type: 'side_started'; requestId: string; sessionId: string }
  | { type: 'side_delta'; requestId: string; text: string }
  | {
      type: 'side_done';
      requestId: string;
      sessionId: string;
      text?: string;
      error?: string;
      code?: ServerErrorCode;
      detail?: string;
      aborted?: boolean;
    }
  | { type: 'subagent_event'; sessionId: string; event: SubagentEvent }
  | {
      /**
       * Every task this run has seen, settled ones included. Level state, not
       * an edge: every message replaces the reader's list. `status` tells live
       * tasks from history, so a settled task is not dropped from the panel.
       */
      type: 'background_tasks';
      runId: string;
      sessionId: string | null;
      tasks: BackgroundTaskInfo[];
    }
  | {
      type: 'commands_update';
      /** 产出这份命令表的运行时。 */
      backend: AgentBackend;
      cwd: string;
      commands: SlashCommandInfo[];
    }
  | {
      type: 'models_update';
      /** 产出这份模型表的运行时。 */
      backend: AgentBackend;
      cwd: string;
      models: ModelInfo[];
    }
  | { type: 'local_output'; runId: string; sessionId: string | null; command?: string; output: string }
  | {
      type: 'turn_end';
      runId: string;
      sessionId: string | null;
      costUsd?: number;
      durationMs?: number;
      usage?: unknown;
      error?: string;
      /**
       * Code for failures Hermit itself words. A failure whose text came from
       * the CLI stays raw: model/CLI output is not translated.
       */
      errorCode?: ServerErrorCode;
      detail?: string;
      /** One-line preview of the last assistant reply, for notification bodies. */
      preview?: string;
      aborted?: boolean;
    }
  | {
      /**
       * The turn's reply is finished, but the CLI still owns background work
       * (agents, shells, monitors) and will wake this session when it settles.
       * The run — and its process — stay open; this is not the run's end.
       */
      type: 'turn_pause';
      runId: string;
      sessionId: string | null;
      /** Live background tasks the session is waiting on. */
      backgroundTasks: number;
      costUsd?: number;
      /** The paused turn was cut by the user, not finished normally. */
      aborted?: boolean;
      /** Working time the turn had accumulated when it paused. */
      turnActiveMs?: number;
    }
  | {
      type: 'error';
      runId?: string;
      requestId?: string;
      /**
       * The conversation this error belongs to, when it is not tied to a run
       * the client started (for example a queued message that failed to
       * start). Lets the client offer a session-scoped repair action.
       */
      sessionId?: string;
      message: string;
      /** Stable code; `message` is the fallback for logs and unknown codes. */
      code?: ServerErrorCode;
      /** Dynamic part of the message, kept for detail-aware translations. */
      detail?: string;
      /**
       * The run this error carries was never accepted (bad cwd, unknown
       * session, busy session, …). The client drops the run it optimistically
       * created and puts the text back in the composer; without the flag it
       * would stay "running" forever.
       */
      rejected?: boolean;
    }
  | { type: 'run_removed'; runId: string; sessionId: string | null }
  /**
   * `ids` non-empty iff transcript content changed for those sessions (parse
   * or tail result changed, file removed). List/runtime/title/registry/config/
   * visibility changes carry `ids: []` and refresh the list only; they must
   * not rebuild a loaded transcript window. Clients use the same single
   * content version (`contentOrder`/`metaVersion`) and cursor (`before`,
   * `after`, local range boundaries) for delta merge; subscriptions and
   * resyncs update dynamic state and the tail only, never drop loaded history.
   */
  | { type: 'sessions_changed'; revision: number; ids: string[] }
  /**
   * A subagent transcript under `<session>/subagents/` changed. The parent
   * jsonl is untouched, so this is not `sessions_changed`: listeners only
   * refetch the session's agent list.
   */
  | { type: 'subagents_changed'; sessionId: string }
  /**
   * A paired device appeared, was renamed or revoked, or its socket opened or
   * closed. The payload is deliberately empty: the settings page refetches
   * `/api/devices`, and a paired device that is not allowed to list devices
   * learns nothing from the event itself.
   */
  | { type: 'devices_changed' }
  | { type: 'preferences_changed'; preferences: Preferences }
  | {
      type: 'claude_settings_changed';
      scope: ClaudeSettingsScope;
      cwd: string | null;
      path: string;
      /** Version of the bytes just written; a client holding it can skip the refetch. */
      version?: string | null;
      /** Client that performed the write, when the server can identify it. */
      origin?: string | null;
    }
  /**
   * A runtime wrote extension or settings state through Hermit (a skill
   * switch, a structured config write). Clients refresh the settings page and
   * the extension container; Claude's own settings-file notification stays
   * `claude_settings_changed`.
   */
  | {
      type: 'extensions_changed';
      backend: AgentBackend;
      cwd: string | null;
      /** Client that performed the write, when the server can identify it. */
      origin?: string | null;
    }
  | { type: 'session_deleted'; sessionId: string }
  | { type: 'ping'; t?: number }
  | { type: 'pong'; t?: number };

/* ------------------------------- terminal -------------------------------- */

export interface TerminalInfo {
  terminalId: string;
  cwd: string;
  title?: string;
  cols: number;
  rows: number;
  running: boolean;
  createdAt: string;
}

export type TermClientMsg =
  | {
      type: 'terminal_create';
      terminalId: string;
      cwd: string;
      cols: number;
      rows: number;
      title?: string;
    }
  | { type: 'terminal_attach'; terminalId: string }
  | { type: 'terminal_input'; terminalId: string; data: string }
  | { type: 'terminal_resize'; terminalId: string; cols: number; rows: number }
  | { type: 'terminal_detach'; terminalId: string }
  | { type: 'terminal_terminate'; terminalId: string }
  | { type: 'terminal_restart'; terminalId: string; cols: number; rows: number }
  | { type: 'terminal_list' }
  /** Same foreground signal as the chat socket: both belong to one page. */
  | { type: 'client_state'; visible: boolean }
  | { type: 'ping'; t?: number }
  | { type: 'pong'; t?: number };

/**
 * Stable reason for an error the UI shows. The server still sends the Chinese
 * human message as a fallback: logs, older clients and any code the client does
 * not know yet keep rendering it unchanged.
 */
export type ServerErrorCode =
  // Requests and sessions.
  | 'project_required'
  | 'project_not_registered'
  | 'project_missing'
  | 'project_path_invalid'
  | 'project_merge_invalid'
  | 'project_merge_chain'
  | 'project_merge_limit'
  | 'project_merge_source_unknown'
  | 'project_merge_target_unknown'
  | 'project_merged'
  | 'session_missing'
  | 'transcript_pool_unavailable'
  | 'transcript_pool_busy'
  | 'transcript_job_canceled'
  | 'transcript_job_failed'
  | 'transcript_changed'
  | 'transcript_read_failed'
  | 'session_detail_unavailable'
  | 'session_item_too_large'
  | 'session_state_unavailable'
  | 'export_format_invalid'
  | 'export_failed'
  | 'session_title_required'
  | 'session_running'
  | 'session_busy'
  /** A Claude Code background job owns the session; kept for old clients only. */
  | 'session_background_owned'
  /** A write was blocked by an active background/external session control. */
  | 'session_controlled'
  /** Occupancy could not be confirmed; retryable (HTTP 503 + Retry-After). */
  | 'session_state_unknown'
  /** No completed turn can be safely forked. */
  | 'session_fork_unavailable'
  /** The control state or fork plan/token changed; refresh and retry. */
  | 'session_fork_changed'
  /** The background job set or its state changed since the request. */
  | 'session_job_state_changed'
  /** Releasing a background job was blocked by uncommitted changes. */
  | 'session_background_dirty'
  /** A background job action failed or its result is uncertain. */
  | 'session_background_action_failed'
  /** A side question owns the session; the caller must wait for it. */
  | 'session_side_question_busy'
  /** A native relocation is moving the session; wait for it to finish. */
  | 'session_relocating'
  | 'edit_confirming'
  | 'edit_confirm_failed'
  | 'session_project_missing'
  | 'session_stop_timeout'
  | 'session_terminal_busy'
  | 'waiting_episode_invalid'
  | 'session_fork_failed'
  | 'session_rename_failed'
  | 'session_delete_failed'
  | 'session_relocate_running'
  | 'session_relocate_same_project'
  | 'session_relocate_failed'
  /** The session belongs to a runtime that has no native rename/fork/delete/relocate yet. */
  | 'session_backend_unsupported'
  | 'session_archived'
  | 'section_missing'
  | 'section_limit'
  | 'section_duplicate'
  | 'section_name_required'
  | 'section_order_invalid'
  | 'sidebar_limit'
  | 'run_not_active'
  | 'run_exists'
  /** The run was stopped because its spool hit the hard resource ceiling. */
  | 'run_resource_limit'
  | 'run_id_invalid'
  | 'queue_missing'
  | 'queue_start_failed'
  | 'queue_empty'
  | 'queued_message_expired'
  | 'queued_message_required'
  | 'message_required'
  | 'question_required'
  | 'question_expired'
  | 'permission_request_expired'
  | 'approval_expired'
  | 'approval_option_invalid'
  | 'permission_mode_unknown'
  | 'permission_mode_disabled'
  | 'permission_mode_not_applied'
  | 'permission_mode_persist_failed'
  | 'exit_plan_not_in_plan'
  | 'model_required'
  | 'effort_level_unknown'
  | 'effort_state_unknown'
  | 'fast_mode_state_unknown'
  | 'ultracode_state_unknown'
  | 'fast_mode_invalid'
  | 'ultracode_invalid'
  | 'models_need_turn'
  | 'task_id_invalid'
  | 'task_ended'
  | 'task_stop_failed'
  /** The session's runtime has no way to stop this task. */
  | 'task_stop_unsupported'
  | 'attachments_limit'
  | 'attachment_ref_invalid'
  | 'attachment_missing'
  | 'extension_icon_missing'
  // Runs that ended without a result the client can display as-is.
  | 'execution_failed'
  | 'turn_no_reply'
  | 'compact_failed'
  | 'process_ended'
  /** A settled background task owed a wake-up turn that never came. */
  | 'wake_timeout'
  | 'run_crashed'
  // HTTP-level failures.
  | 'body_empty'
  | 'request_too_large'
  | 'request_malformed'
  | 'internal_error'
  | 'unauthorized'
  /** The desktop shell's local-UI proxy could not reach the server process. */
  | 'server_unreachable'
  | 'remote_probe_failed'
  | 'upload_too_large'
  | 'upload_failed'
  | 'image_empty'
  | 'image_too_large'
  | 'image_type_unsupported'
  | 'local_only'
  /** Stopping the local service requires a loopback request with the owner token in the header. */
  | 'local_owner_required'
  /** Stopping the local service while work is active requires `{ confirm: true }`. */
  | 'server_busy'
  /** The server is already draining and refuses new work; retry by waiting for it to exit. */
  | 'server_draining'
  | 'devices_unavailable'
  | 'devices_load_failed'
  | 'device_info_load_failed'
  | 'device_rename_failed'
  | 'device_revoke_failed'
  | 'device_save_failed'
  | 'device_missing'
  | 'device_name_required'
  | 'device_limit'
  | 'pairing_revoke_forbidden'
  | 'pair_code_invalid'
  | 'pair_secret_required'
  | 'local_token_not_revocable'
  | 'token_env_managed'
  | 'file_outside_project'
  | 'path_forbidden'
  | 'dir_missing'
  | 'not_directory'
  | 'dir_unreadable'
  | 'dir_read_failed'
  | 'file_missing'
  | 'file_ambiguous'
  | 'file_search_busy'
  | 'file_unreadable'
  | 'open_failed'
  | 'diff_missing'
  | 'not_file'
  | 'not_git_repo'
  | 'settings_scope_invalid'
  | 'settings_project_required'
  | 'settings_patch_invalid'
  | 'settings_empty'
  | 'settings_write_failed'
  | 'settings_restore_failed'
  | 'settings_file_relaxed'
  | 'settings_file_unparseable'
  | 'settings_conflict'
  | 'settings_rejected'
  | 'extension_type_unknown'
  | 'extension_id_required'
  | 'extension_backend_unknown'
  /** The runtime's extension provider does not implement this action. */
  | 'extension_action_unsupported'
  | 'extension_unavailable'
  | 'extension_reload_failed'
  | 'plugin_id_required'
  | 'skill_read_failed'
  | 'plugin_read_failed'
  | 'extension_update_failed'
  | 'plugin_uninstall_failed'
  /** The config file changed after the settings page read it; nothing was written. */
  | 'config_version_conflict'
  /** One edit was not a writable scalar key or a supported value type. */
  | 'config_value_invalid'
  | 'config_write_failed'
  | 'costs_range_required'
  | 'costs_source_invalid'
  | 'costs_unavailable'
  | 'costs_summary_unavailable'
  | 'costs_patch_required'
  | 'usage_unavailable'
  | 'side_question_busy'
  | 'side_question_failed'
  /** A side question did not settle in time; its session lock was released. */
  | 'side_question_timeout'
  /** 会话运行时不声明侧问能力。 */
  | 'side_question_unsupported'
  /** 运行时不声明编辑重发 / 按消息续写能力。 */
  | 'edit_resend_unsupported'
  /** 运行时的截断请求被拒绝：切点已不存在或历史格式不允许。 */
  | 'edit_resend_failed'
  /** 运行时不声明上下文压缩能力。 */
  | 'compact_unsupported'
  /** 运行时不声明目标能力。 */
  | 'goal_unsupported'
  /** 目标命令缺少条件：空 `/goal` 在发送边界被拒绝，不能发给模型或 CLI。 */
  | 'goal_condition_missing'
  /** 原生目标的条件是文字，图片不会被运行时消费。 */
  | 'goal_attachments_unsupported'
  /** 原生目标的条件是文字，会话引用不会被运行时消费。 */
  | 'goal_session_reference_unsupported'
  /** 原生目标的自动回合还在运行，压缩会切断它；先暂停目标再压缩。 */
  | 'goal_compact_busy'
  /** 目标已达到 token 预算上限，无法继续；清除目标后重新创建。 */
  | 'goal_budget_limited'
  /** 目标受使用额度限制，暂时无法继续。 */
  | 'goal_usage_limited'
  /** 目标处于受阻状态，运行时没有恢复它。 */
  | 'goal_blocked'
  /** 目标未能恢复为进行中状态。 */
  | 'goal_resume_refused'
  | 'subagent_missing'
  | 'output_missing'
  | 'row_missing'
  // Run startup.
  /** Waiting for the runtime to start or become ready timed out; retry. */
  | 'runtime_start_timeout'
  /** The runtime could not be started or no usable connection was available. */
  | 'runtime_start_failed'
  // System prompts.
  | 'system_prompt_unknown'
  | 'system_prompt_builtin'
  | 'system_prompt_is_default'
  | 'system_prompt_too_large'
  | 'system_prompt_limit'
  | 'system_prompt_name_invalid'
  | 'system_prompt_text_empty'
  | 'system_prompt_reserved_marker'
  | 'system_prompt_store_corrupt'
  | 'system_prompt_blob_write_failed'
  | 'system_prompt_blob_missing'
  | 'system_prompt_blob_corrupt'
  | 'system_prompt_binding_write_failed'
  | 'system_prompt_binding_corrupt'
  | 'config_recovery_pending'
  | 'config_recovery_stale'
  | 'config_not_adoptable'
  | 'config_backup_unavailable'
  | 'config_revision_limit_reached';

/**
 * The JSON body of a non-2xx HTTP response.
 *
 * `error` is the server's Chinese fallback; `detail` carries the dynamic part
 * (a parse error, a filesystem message, a CLI subtype) so a translated
 * sentence can keep it instead of replacing the whole message.
 */
export interface ApiErrorBody {
  error: string;
  code?: ServerErrorCode;
  detail?: string;
  [key: string]: unknown;
}

/* ------------------------------- logging --------------------------------- */

/**
 * The server's structured log. A line is `ts` + `level` + `msg`, the identity
 * fields it inherited (`runId`, `sessionId`, `backend`, `turnId`, `requestId`)
 * and optional per-event `data`. Credentials never reach this shape: the
 * server redacts before serializing.
 */
export const SERVER_LOG_LEVELS = ['debug', 'info', 'warn', 'error'] as const;

export type ServerLogLevel = (typeof SERVER_LOG_LEVELS)[number];

export type ServerLogValue = string | number | boolean | null | ServerLogValue[] | { [key: string]: ServerLogValue };

/** The three log files the diagnostics reader can query. */
export const SERVER_LOG_SOURCES = ['server', 'client', 'desktop'] as const;

export type ServerLogSource = (typeof SERVER_LOG_SOURCES)[number];

export interface ServerLogEntry {
  /** ISO timestamp written when the line was produced. */
  ts: string;
  level: ServerLogLevel;
  msg: string;
  bindings: Record<string, ServerLogValue>;
  data?: Record<string, ServerLogValue>;
  /** Which source file the entry came from. */
  source?: ServerLogSource;
}

/** `GET /api/diagnostics/logs`: newest first, already filtered by the server. */
export interface ServerLogsResponse {
  entries: ServerLogEntry[];
  /** The effective limit, after the server's cap. */
  limit: number;
  /** The log source that was read. */
  source: ServerLogSource;
  /** True when the read budget or file cap stopped the scan early. */
  truncated?: boolean;
  /** Opaque cursor for the next (older) page; pass back as `?cursor=`. */
  nextCursor?: string;
}

/**
 * Client-reported events accepted by `POST /api/diagnostics/client-log`.
 * The level is fixed per event so a client cannot promote a debug line past
 * the server's `client` module threshold.
 */
export const CLIENT_LOG_EVENT_LEVELS = {
  uncaught_error: 'error',
  unhandled_rejection: 'error',
  console_error: 'warn',
  console_warn: 'debug',
  ws_open: 'info',
  ws_closed: 'info',
  ws_ticket_failed: 'warn',
  ws_reconnect: 'debug',
  ws_status: 'info',
  ws_resync_rejected: 'warn',
  ws_handler_failed: 'error',
  delivery_disconnected: 'info',
  draft_promoted: 'info',
  draft_rollback: 'info',
  draft_unconfirmed: 'warn',
  draft_recheck: 'info',
  draft_abandoned: 'info',
  session_open_failed: 'warn',
  session_open_offline: 'warn',
  older_prefetch_stopped: 'info',
  session_restore_stopped: 'info',
  session_content_gap: 'warn',
  session_restore_degraded: 'warn',
  outline_fetch_failed: 'warn',
  outline_jump_stopped: 'info',
  server_base_invalid: 'warn',
  server_meta_invalid: 'warn',
  server_capability_missing: 'warn',
  conn_reconcile: 'info',
  conn_attempt_replaced: 'info',
  conn_notice: 'info',
  session_tail_skip: 'warn',
  session_bounded_unverified: 'warn',
  session_state_gap: 'warn',
  state_watch_truncated: 'info',
} as const satisfies Record<string, ServerLogLevel>;

export type ClientLogMsg = keyof typeof CLIENT_LOG_EVENT_LEVELS;

/** Flat scalar values a client event may carry. */
export type ClientLogDataValue = string | number | boolean | null;

export interface ClientLogEvent {
  msg: ClientLogMsg;
  /** Fixed per msg; validated against `CLIENT_LOG_EVENT_LEVELS`. */
  level?: ServerLogLevel;
  /** Client wall clock at capture time (ISO 8601); stored as `data.clientTs`. */
  ts?: string;
  /** Socket id from `hello`, promoted to bindings on the server. */
  connectionId?: string;
  /** Session currently shown, promoted to bindings on the server. */
  sessionId?: string;
  data?: Record<string, ClientLogDataValue>;
}

export interface ClientLogRequest {
  client: WsClientDescriptor;
  events: ClientLogEvent[];
}

export interface ClientLogResponse {
  accepted: number;
  dropped: number;
}

export const MAX_CLIENT_LOG_EVENTS = 32;
export const MAX_CLIENT_LOG_BATCH_BYTES = 64 * 1024;
export const MAX_CLIENT_LOG_EVENT_BYTES = 4 * 1024;
export const MAX_CLIENT_LOG_DATA_KEYS = 12;
export const MAX_CLIENT_LOG_STRING = 1000;
export const MAX_CLIENT_LOG_STACK = 2000;
export const MAX_CLIENT_LOG_LABEL = 200;

/** Data keys a client event may carry; anything else drops the event. */
export const CLIENT_LOG_DATA_KEYS = [
  'label',
  'name',
  'code',
  'message',
  'stack',
  'source',
  'line',
  'col',
  'openedOnce',
  'attempt',
  'channel',
  'wasClean',
  'opened',
  'retryAttempt',
  'reason',
  'result',
  'suppressed',
  'kind',
  'delayMs',
  'previous',
  'status',
  'runIds',
  'draft',
  'restoredToComposer',
  'pages',
  'rows',
  'budgetPages',
  'budgetRows',
  'usedAround',
  'capability',
] as const;

export type ClientLogDataKey = (typeof CLIENT_LOG_DATA_KEYS)[number];

/**
 * Modules whose log level can be configured in the server and client logs.
 * The desktop shell is a separate process with its own parser; it is not a
 * server scope and cannot be overridden through the diagnostics API.
 */
export const LOG_SCOPES = [
  'server',
  'ws',
  'http',
  'run',
  'terminal',
  'state',
  'costs',
  'read-model',
  'client',
] as const;

export const MAX_LOG_LEVEL_DIRECTIVES = 32;

export interface LogLevelState {
  default: ServerLogLevel;
  modules: Record<string, ServerLogLevel>;
}

export type LogLevelSource = 'env' | 'file' | 'default';

export interface LogLevelBase extends LogLevelState {
  source: LogLevelSource;
}

export interface LogLevelOverride {
  default?: ServerLogLevel;
  modules: Record<string, ServerLogLevel>;
  expiresAt: string;
}

export interface LogLevelStatus {
  base: LogLevelBase;
  override: LogLevelOverride | null;
  effective: LogLevelState;
}

export interface DiagnosticsSources {
  server: boolean;
  client: boolean;
  desktop: boolean;
}

export interface DiagnosticsStatus {
  logLevel: LogLevelStatus;
  logDir: string;
  canControl: boolean;
  sources: DiagnosticsSources;
}

export interface SetLogLevelRequest {
  mode: 'diagnostic' | 'base';
  ttlSeconds?: number;
  default?: ServerLogLevel;
  modules?: Record<string, ServerLogLevel>;
}

export interface ParsedLogLevelSpec {
  config: LogLevelState;
  warnings: string[];
}

function isServerLogLevelValue(value: string): value is ServerLogLevel {
  return (SERVER_LOG_LEVELS as readonly string[]).includes(value);
}

function clipLogWarning(text: string): string {
  return text.length > 200 ? text.slice(0, 200) : text;
}

/**
 * Parse `level` / `module=level` directives, comma separated and
 * case-insensitive. Invalid modules or levels and directives past the cap are
 * ignored and reported in `warnings`; with nothing valid the built-in default
 * remains.
 */
export function parseLogLevelSpec(raw: string): ParsedLogLevelSpec {
  const config: LogLevelState = { default: 'info', modules: {} };
  const warnings: string[] = [];
  let counted = 0;
  let dropped = 0;
  for (const part of raw.split(',')) {
    const directive = part.trim();
    if (!directive) continue;
    if (counted >= MAX_LOG_LEVEL_DIRECTIVES) {
      dropped += 1;
      continue;
    }
    counted += 1;
    const shown = clipLogWarning(directive);
    const equals = directive.indexOf('=');
    if (equals < 0) {
      const level = directive.toLowerCase();
      if (isServerLogLevelValue(level)) config.default = level;
      else warnings.push(clipLogWarning(`忽略日志指令 "${shown}"：无效级别`));
      continue;
    }
    const scope = directive.slice(0, equals).trim().toLowerCase();
    const level = directive
      .slice(equals + 1)
      .trim()
      .toLowerCase();
    if (!(LOG_SCOPES as readonly string[]).includes(scope)) {
      warnings.push(clipLogWarning(`忽略日志指令 "${shown}"：未知模块`));
      continue;
    }
    if (!isServerLogLevelValue(level)) {
      warnings.push(clipLogWarning(`忽略日志指令 "${shown}"：无效级别`));
      continue;
    }
    config.modules[scope] = level;
  }
  if (dropped > 0) {
    warnings.push(clipLogWarning(`日志指令超过 ${MAX_LOG_LEVEL_DIRECTIVES} 条，忽略其余 ${dropped} 条`));
  }
  return { config, warnings };
}

/** Programmatic reason for a terminal error; the message is for display. */
export type TermErrorCode =
  | 'terminal_forbidden'
  | 'terminal_missing'
  | 'terminal_limit'
  | 'terminal_limit_window'
  | 'terminal_exists'
  | 'terminal_id_invalid'
  | 'terminal_not_attached'
  | 'terminal_start_failed'
  | 'terminal_server_closing'
  | 'input_too_large'
  | 'terminal_unavailable';

export type TermServerMsg =
  /** Terminals owned by this window; another window's list never appears. */
  | { type: 'hello'; terminals: TerminalInfo[]; connectionId?: string }
  /** Only sent to the owning window. */
  | { type: 'terminal_created'; terminal: TerminalInfo }
  | { type: 'terminal_attached'; terminal: TerminalInfo; data: string }
  | { type: 'terminal_data'; terminalId: string; data: string }
  | { type: 'terminal_exit'; terminalId: string; exitCode: number | null; signal?: number | null }
  /** The owning window's terminals only. */
  | { type: 'terminal_list'; terminals: TerminalInfo[] }
  | { type: 'terminal_removed'; terminalId: string }
  | { type: 'error'; message: string; requestId?: string; code?: TermErrorCode; detail?: string }
  | { type: 'ping'; t?: number }
  | { type: 'pong'; t?: number };

/* ------------------------------- costs ----------------------------------- */

export type {
  CostCoverage,
  CostDayPoint,
  CostHourlyTokens,
  CostModelBreakdown,
  CostPeriod,
  CostPeriodKind,
  CostPricingInfo,
  CostPricingOverride,
  CostProjectSummary,
  CostProviderRoute,
  CostSessionSummary,
  CostSessionSort,
  CostSortOrder,
  CostSourceInfo,
  CostSourceSummary,
  CostStatus,
  CostSummary,
  CostTokens,
  CostToolUsage,
  CostWindow,
} from './costs.js';

/* ----------------------------- plan usage -------------------------------- */

export type {
  BillingMode,
  PlanUsageErrorCode,
  PlanUsageExtra,
  PlanUsageRow,
  PlanUsageSnapshot,
} from './plan-usage.js';

/* ------------------------------ harness contract ------------------------- */

/*
 * The harness contract lives in `harness.ts`; re-exported here so every
 * consumer keeps importing from `@hermit/protocol`. Type-only: this file gains
 * no runtime dependency on the contract module.
 */
export type {
  Capabilities,
  CommandInfo,
  ComposerDraft,
  EffortSwitch,
  ExtensionAction,
  ExtensionActionTarget,
  ExtensionControlDepth,
  ExtensionItem,
  ExtensionItemBase,
  ExtensionModuleGroup,
  ExtensionModuleIssue,
  ExtensionModuleSource,
  ExtensionModuleView,
  FileInputProfile,
  GenericExtensionItem,
  HarnessAdapter,
  HarnessDepth,
  HookExtensionItem,
  InputDepth,
  InputPart,
  InputProfile,
  InventoryDepth,
  LiveStatusDepth,
  LoweredContext,
  LoweredInput,
  LowerInput,
  LowerInputRequest,
  McpExtensionItem,
  ModelSwitch,
  PluginExtensionItem,
  ReadModelProfile,
  RuntimeId,
  RuntimeInfo,
  SessionInputProfile,
  SkillExtensionItem,
  SkillInputProfile,
  SkillRef,
} from './harness.js';

/* ----------------------------- extensions -------------------------------- */

export * from './frame-chunks.js';
export * from './capabilities.js';
export * from './order.js';
export * from './run-resync.js';
export { EXTENSION_MODULE_ORDER } from './extensions.js';
export { MCP_REDACTED_VALUE } from './extensions.js';
export type {
  ClaudeExtensions,
  ClaudeExtensionsOverview,
  ClaudeExtensionsSnapshot,
  CodexConfigEntry,
  CodexConfigField,
  CodexConfigFieldType,
  CodexConfigLayer,
  CodexConfigView,
  CodexExtensionsSnapshot,
  CodexExtensionsView,
  CodexMcpRuntimeStatus,
  CodexMcpServerInfo,
  CodexSkillInfo,
  CodexSkillScope,
  ExtensionActions,
  ExtensionConfigEdit,
  ExtensionConfigSnapshot,
  ExtensionConfigWriteRequest,
  ExtensionConfigWriteResult,
  ExtensionModule,
  ExtensionMutationResult,
  ExtensionProjectOverview,
  ExtensionProviderNote,
  ExtensionReloadRequest,
  ExtensionScope,
  ExtensionSettingsFiles,
  ExtensionsSnapshot,
  ExtensionToggleRequest,
  ExtensionToggleResult,
  ExtensionUninstallRequest,
  ExtensionUninstallResult,
  HookInfo,
  McpConfigEntry,
  McpServerConfig,
  McpServerInfo,
  McpServerRemoveRequest,
  McpServerWriteRequest,
  McpTransport,
  PluginComponents,
  PluginDetailHook,
  PluginDetailSkill,
  PluginDetailView,
  PluginInfo,
  PluginInstall,
  PluginSource,
  SkillContent,
  SkillInfo,
  SkillOverride,
} from './extensions.js';
