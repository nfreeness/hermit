/**
 * The harness contract: what a runtime declares and what every other module
 * reads. Types only — no adapter behavior and no runtime values live here.
 *
 * Three layers, each with its own owner (docs/decisions/2026-12-01-harness-contract.md):
 * - access contract: what every harness must provide (execute + read back);
 * - capability portrait: the depth and switches a runtime declares below;
 * - adapter: the SDK / app-server / ACP calls, never visible to the UI.
 *
 * A new harness adds one adapter directory and one registry entry. No web
 * module branches on a backend name, and no protocol consumer invents its own
 * shape for skills, input or extension items.
 *
 * Everything here is additive to the existing wire types in `index.ts`;
 * deprecated compatibility names stay until their consumers migrate.
 */

import type {
  AgentBackend,
  AgentInfo,
  BackendFeature,
  CodexMcpServerInfo,
  CodexSkillInfo,
  HookInfo,
  McpServerInfo,
  ModelInfo,
  PermissionMode,
  PluginInfo,
  SkillInfo,
  SlashCommandInfo,
} from './index.js';

/**
 * A runtime id at the protocol boundary. Open on purpose: a new ACP agent must
 * not require a protocol change. Internal assembly keeps `BuiltinRuntime`
 * closed for exhaustive checks; the UI only reads declarations.
 */
export type RuntimeId = string;

/** How a harness talks to its runtime. Purely descriptive for the client. */
export type HarnessAdapter = 'native-sdk' | 'app-server' | 'acp' | 'cli-json';

/** Whether a model can change mid-session or only before the first turn. */
export type ModelSwitch = 'session' | 'draft-only';

/** Whether an effort level can change mid-session, only in a draft, or not at all. */
export type EffortSwitch = 'session' | 'draft-only' | 'none';

/**
 * Depth per face, declared separately (§8 of the contract). Missing faces are
 * not "coming later"; they are what the runtime actually has.
 */
export type InputDepth = 'none' | 'text' | 'commands' | 'skills-native' | 'structured';
export type InventoryDepth = 'none' | 'inventory';
export type ExtensionControlDepth = 'none' | 'control';
export type LiveStatusDepth = 'none' | 'mcp-live' | 'tasks-live';

export interface HarnessDepth {
  input: InputDepth;
  inventory: InventoryDepth;
  control: ExtensionControlDepth;
  live: LiveStatusDepth;
}

/**
 * How the read side gets a session's transcript. Watchers ask this profile
 * instead of a backend name, so a harness with appended title lines and one
 * with first-message titles share one code path.
 */
export interface ReadModelProfile {
  transcript: 'native-jsonl' | 'rollout' | 'hermit-log' | 'replay';
  history: 'native' | 'replay' | 'hermit-log' | 'none';
  title: {
    source: 'appended-line' | 'first-user-message' | 'none';
    /** Line types in an appended line that may change the title or summary. */
    lineTypes?: string[];
  };
  externalSessions: boolean;
  resume: 'native' | 'adapter' | 'none';
  /**
   * The id a message-level fork cuts at. A transcript with a message chain
   * (Claude Code) forks from a chain entry; a rollout without one addresses
   * the runtime's turn id instead. Absent means `chainUuid`.
   */
  forkCut?: 'chainUuid' | 'turnId';
}

/** One runtime's skill-call syntax, as opposed to Hermit's shared rules. */
export interface SkillInputProfile {
  /** Sigil the runtime accepts; null means a skill can only be named in words. */
  sigil: '/' | '$' | '@' | null;
  leadingOnly: boolean;
  multiple: 'all' | 'first' | 'none';
  fidelity: 'native-item' | 'text-token' | 'expanded-body';
}

/** One runtime's file-reference syntax. */
export interface FileInputProfile {
  reference: 'at-path' | 'structured';
  injectsContent: boolean;
  spaces: 'quoted' | 'unsupported';
}

/** How a session reference reaches the running turn. */
export interface SessionInputProfile {
  injection: 'prompt-context' | 'none';
  channel?: string;
}

/**
 * What one runtime accepts as input. The shared rules (`/` = commands and
 * skills, `@` = files and sessions) stay global; everything a runtime differs
 * on lives here and never becomes a global convention.
 */
export interface InputProfile {
  command: 'leading-slash' | 'none';
  skill: SkillInputProfile;
  file: FileInputProfile;
  session: SessionInputProfile;
  /** Native aliases (for example a `$` skill sigil) honored only in this runtime. */
  nativeAliases?: string[];
}

/**
 * The parsed token inside a submitted draft, with its offsets. Produced once
 * at submit; the text stays the truth and `parts` never becomes a second
 * message store on the read side.
 */
export type InputPart =
  | { kind: 'command'; name: string; start: number; end: number }
  | { kind: 'skill'; name: string; path?: string; start: number; end: number }
  | { kind: 'file'; path: string; start: number; end: number }
  | { kind: 'session'; sessionId: string; label: string; start: number; end: number };

/** One composer submission. Old clients send text only; new ones add parts. */
export interface ComposerDraft {
  /** Canonical token text; still the only truth of what the user wrote. */
  text: string;
  /** Parsed at submit with offsets; absent when the client did not parse. */
  parts?: InputPart[];
}

/**
 * Context a turned submission needs out of band (a session snapshot, an
 * expanded skill body). The adapter decides where it goes according to its
 * `InputProfile`; the user's text is not rewritten by Hermit.
 */
export interface LoweredContext {
  kind: 'session' | 'skill';
  text: string;
  /** Channel the profile names, when the runtime has more than one. */
  channel?: string;
}

export interface LowerInputRequest {
  draft: ComposerDraft;
  runtime: RuntimeInfo;
  cwd: string;
  sessionId?: string | null;
  /** What the composer offered; lowering never invents an entry. */
  commands: CommandInfo[];
  skills: SkillRef[];
  /** Read a referenced session's bounded snapshot; null when unreadable. */
  sessionSnapshot?: (sessionId: string) => Promise<string | null>;
}

export interface LoweredInput {
  /** The text the harness receives; unknown tokens stay exactly as typed. */
  text: string;
  /** Recognized parts after command and skill resolution, offsets kept. */
  parts: InputPart[];
  /** Context the adapter attaches natively; never a second copy of the prompt. */
  context?: LoweredContext[];
  /** Stable reason for a part that cannot be honored natively; never silent. */
  unsupported?: { code: string; message: string };
}

/**
 * Turns one submitted draft into what a harness accepts. The run manager
 * calls this once before the turn starts; each adapter's implementation lives
 * in its own module. Defined only — this stage ships no implementation.
 */
export type LowerInput = (request: LowerInputRequest) => LoweredInput | Promise<LoweredInput>;

/**
 * The protocol-core skill shape. A Claude skill, a Codex skill and a future
 * ACP skill all project to this; management-only fields (override, plugin
 * ownership, scope layer) stay in each extension view.
 */
export interface SkillRef {
  name: string;
  /** Runtime display name when it differs from the invocation name. */
  displayName?: string;
  path?: string;
  /** The runtime's own scope vocabulary (user/project/repo/system/...). */
  scope?: string;
  enabled?: boolean;
  userInvocable?: boolean;
  modelInvocable?: boolean;
  description?: string;
  /** Provenance: `runtime` for a runtime-discovered skill, or a plugin id. */
  source?: string;
}

/** A panel action. The runtime's own declaration of what can be executed. */
export type CommandInfo = SlashCommandInfo;

/**
 * Model, command, skill and agent lists as one runtime reported them for one
 * directory.
 *
 * `backend` is absent on records written before multiple runtimes existed and
 * then means Claude Code; every new record sets it explicitly. `skills` is
 * optional during the same compatibility window: absent means "not reported"
 * (an older cache entry), not "this runtime has none".
 */
export interface Capabilities {
  cwd: string;
  backend?: AgentBackend;
  models: ModelInfo[];
  /** Panel actions, not model instructions; skills live in `skills`. */
  commands: CommandInfo[];
  skills?: SkillRef[];
  agents: AgentInfo[];
  updatedAt: string | null;
}

/**
 * What one runtime declares about itself, for the backend picker and every
 * consumer that would otherwise switch on a backend name.
 *
 * `available` is about this machine, not the build: a registered runtime whose
 * CLI is missing still lists so an existing conversation opens and explains
 * itself, but it cannot start a new turn.
 */
export interface RuntimeInfo {
  id: RuntimeId;
  label: string;
  /** Icon key the client resolves; not a URL and not translated. */
  icon: string;
  available: boolean;
  unavailableReason?: string;
  adapter: HarnessAdapter;
  permissionModes: PermissionMode[];
  features: BackendFeature[];
  /** Empty = no builtin prompt choice; the client hides that group. */
  builtinPromptIds: string[];
  input: InputProfile;
  modelSwitch: ModelSwitch;
  effortSwitch: EffortSwitch;
  /** Read-side facts; absent means the Claude Code native-jsonl default. */
  readModel?: ReadModelProfile;
  /** Per-face depth; absent means execute + native read only. */
  depth?: HarnessDepth;
}

/** Where a module's rows came from. */
export type ExtensionModuleSource = 'runtime' | 'file' | 'mixed';

/** The fields every extension item carries, whatever its kind. */
export interface ExtensionItemBase {
  id: string;
  title: string;
  subtitle?: string;
  enabled?: boolean;
  /**
   * The row's own logo, as a URL the page can put in `<img>`. A provider that
   * ships one locally publishes a capability URL; absent means the page draws
   * its text fallback.
   */
  iconUrl?: string | null;
  /** Dark-mode variant of `iconUrl`; absent means the light one is used. */
  iconUrlDark?: string | null;
  /**
   * The group inside its module this row was read for (a project, a scope).
   * Absent on providers whose module has a single implicit group.
   */
  groupId?: string;
}

export interface PluginExtensionItem extends ExtensionItemBase {
  kind: 'plugin';
  /** `plugin@marketplace`, the key a toggle writes. */
  pluginId?: string;
  version?: string | null;
  /**
   * The provider's own plugin row: installs, source and component counts. A
   * generic UI renders the base fields; a module page that knows the kind may
   * read this. Absent means the provider does not publish it.
   */
  detail?: PluginInfo;
}

export interface SkillExtensionItem extends ExtensionItemBase {
  kind: 'skill';
  /** The same skill the composer and command panel read. */
  skill: SkillRef;
  /**
   * The provider's management row (override, plugin ownership, display
   * metadata). The base `skill` stays the only protocol-core shape.
   */
  detail?: SkillInfo | CodexSkillInfo;
}

export interface HookExtensionItem extends ExtensionItemBase {
  kind: 'hook';
  event?: string;
  matcher?: string | null;
  /** The provider's hook row, for scope and plugin labels. */
  detail?: HookInfo;
}

export interface McpExtensionItem extends ExtensionItemBase {
  kind: 'mcp';
  transport?: string;
  runtimeStatus?: string | null;
  /** Endpoint and tool catalog when the provider reports them. */
  endpoint?: string | null;
  tools?: string[];
  /** Scope token the row was rendered from (`user`, `project`, `plugin`, …). */
  scope?: string;
  /** The provider's own MCP row; carries controls and richer status. */
  detail?: McpServerInfo | CodexMcpServerInfo;
}

/**
 * A provider's kind Hermit has no specific shape for. `kind` stays a stable
 * discriminant so the client can render it instead of falling back to `any`;
 * `providerKind` keeps the provider's own token for diagnostics and later
 * mapping.
 */
export interface GenericExtensionItem extends ExtensionItemBase {
  kind: 'generic';
  providerKind?: string;
  status?: string;
}

/**
 * Known kinds get their own shape; unknown kinds use the generic fallback.
 * `items: unknown[]` is deliberately not part of this contract.
 */
export type ExtensionItem =
  | PluginExtensionItem
  | SkillExtensionItem
  | HookExtensionItem
  | McpExtensionItem
  | GenericExtensionItem;

/** Whether an action applies to one row or to the module as a whole. */
export type ExtensionActionTarget = 'item' | 'module';

/**
 * One entry a provider declares. An undeclared entry is not rendered and a
 * call for it is refused; read-only is a declared state, not an empty action.
 */
export interface ExtensionAction {
  /** `toggle`, `uninstall`, `read-skill`, `reload-mcp`, or a provider id. */
  id: string;
  target: ExtensionActionTarget;
  /** The product feature the entry depends on; refused when absent. */
  requires?: BackendFeature;
  /** The provider's own label; known ids get Hermit's copy instead. */
  label?: string;
  /** The action writes provider state, so only a user action may trigger it. */
  writes?: boolean;
}

/**
 * One group of rows inside a module: a project, a range of scopes, or the
 * module's single implicit group. Providers name groups so a machine-wide view
 * (the extension page) can render project sections without the client
 * branching on a runtime.
 *
 * `label` is the provider's display text. The client translates the stable
 * tokens (`global`, `plugin`, `managed`, `scope:user`, …) and renders any other
 * label (a project name) as given.
 */
export interface ExtensionModuleGroup {
  id: string;
  label: string;
  /** Project a write from this group targets; null or absent is the global layer. */
  path?: string | null;
  /** Rows here are definitions only; a write belongs to another group. */
  readOnly?: boolean;
  /** The module-wide switch effective in this group, when the provider has one. */
  switch?: {
    enabled: boolean;
    /** Settings layer that supplied the value; null means the runtime default. */
    scope: string | null;
    canReset?: boolean;
  };
}

/**
 * One row-level read failure inside a module. The module still answers with
 * the rows it could read, but the page says which files could not be loaded
 * instead of presenting an incomplete list as complete.
 */
export interface ExtensionModuleIssue {
  /** The file or row the provider could not read, when it has a path. */
  path?: string;
  message: string;
}

/**
 * One provider-neutral module of the extension page. The page and the command
 * panel share one inventory; only their filters differ.
 *
 * `stale` and `error` are first-class results: a failed refresh keeps the last
 * snapshot on screen instead of blanking the page. They are per module, so a
 * failed MCP read does not mark the skill list stale. `issues` carries
 * per-row failures that did not blank the whole module.
 */
export interface ExtensionModuleView {
  /** `plugins` / `skills` / `mcp` / `hooks` or a provider's own id. */
  id: string;
  label: string;
  kind: string;
  items: ExtensionItem[];
  actions: ExtensionAction[];
  source: ExtensionModuleSource;
  generatedAt: string;
  stale?: boolean;
  error?: { code: string; message: string };
  /** Individual rows that failed while the rest of the module was readable. */
  issues?: ExtensionModuleIssue[];
  /** The groups rows belong to; absent means one implicit group. */
  groups?: ExtensionModuleGroup[];
  /**
   * The module was declared before its rows were read. The page asks for this
   * module on its own when it is first shown, so a slow surface never delays
   * the first paint of the others.
   */
  lazy?: boolean;
}
