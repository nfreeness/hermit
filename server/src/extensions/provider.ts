import type {
  AgentBackend,
  ExtensionConfigSnapshot,
  ExtensionConfigWriteRequest,
  ExtensionConfigWriteResult,
  ExtensionModuleView,
  ExtensionToggleRequest,
  ExtensionUninstallRequest,
  ExtensionsSnapshot,
  McpServerConfig,
  McpServerRemoveRequest,
  McpServerWriteRequest,
  PluginDetailView,
  ServerErrorCode,
  SkillContent,
} from '@hermit/protocol';

/**
 * The harness-level extension surface.
 *
 * Each runtime publishes its own extensions; nothing above this contract knows
 * which files that runtime reads or which RPC it calls. A provider states what
 * it really has: `modules` hides surfaces the runtime does not implement, and
 * `actions` decides which controls the page may render. An action a provider
 * does not implement is refused, never faked.
 */
export interface ExtensionListContext {
  cwd: string | null;
  /**
   * The page's fixed entry: every project in one scan. Providers that only
   * answer for a directory can ignore it and use `cwd`.
   */
  overview?: boolean;
  /**
   * A manual refresh: bypass the last snapshot and wait for a fresh read.
   * Page mount and tab switches never set it.
   */
  force?: boolean;
  /**
   * Every registered project directory for an overview read. The provider
   * passes the set to its inventory source; a per-directory read ignores it.
   */
  cwds?: readonly string[];
  /**
   * Modules a manual refresh targets. Absent means every module; a provider
   * whose runtime reads sections independently re-reads only these. Page
   * mount, TTL and tab switches never set it.
   */
  modules?: readonly string[];
  /**
   * Source snapshot/version for cache keying (for example settings file mtimes
   * or an inventory revision). A changed version is a cache miss even inside
   * the TTL.
   */
  version?: string;
}

/** What a successful write reports back, so the caller can broadcast it. */
export interface ExtensionWriteOutcome {
  scope: 'user' | 'project' | 'local';
  path: string;
  /** Written file version, when the action replaces a file. */
  version?: string | null;
}

/**
 * A write the provider refused on purpose. The router maps `code` to the HTTP
 * response and the client's translated text; the message is a fallback only.
 */
export class ExtensionWriteError extends Error {
  readonly code: ServerErrorCode;
  readonly status: number;

  constructor(code: ServerErrorCode, message: string, status = 400) {
    super(message);
    this.name = 'ExtensionWriteError';
    this.code = code;
    this.status = status;
  }
}

export interface ExtensionProvider {
  /** The runtime this provider belongs to. One provider per backend. */
  readonly id: AgentBackend;
  /** Whether the runtime can answer on this machine right now. */
  available(): boolean | Promise<boolean>;
  list(context: ExtensionListContext): Promise<ExtensionsSnapshot>;
  /** Edit one switch. Absent means the runtime does not expose this write. */
  toggle?(request: ExtensionToggleRequest): Promise<ExtensionWriteOutcome>;
  /** Remove an installed plugin. Absent means the runtime does not allow it. */
  uninstall?(request: ExtensionUninstallRequest): Promise<ExtensionWriteOutcome>;
  /** Read a skill's Markdown for the preview dialog. */
  readSkill?(file: string, cwd: string | null): Promise<SkillContent> | SkillContent;
  /**
   * Read one plugin's detail on demand. The project list is the same set the
   * page's overview read covers, so both see the same installed plugins.
   */
  readPlugin?(id: string, cwd: string | null, cwds: readonly string[]): Promise<PluginDetailView> | PluginDetailView;
  /**
   * Re-read the runtime's MCP configuration, without writing any file. This is
   * the only write-ish action a read-only provider may offer.
   */
  reloadMcp?(context: { cwd: string | null }): Promise<void>;
  /**
   * One MCP server's editable definition, read on demand when its dialog
   * opens. Absent means the runtime does not expose structured MCP editing.
   */
  readMcpConfig?(request: { name: string; cwd: string | null }): Promise<McpServerConfig>;
  /** Replace one existing MCP server; never creates one. */
  writeMcp?(request: McpServerWriteRequest): Promise<ExtensionWriteOutcome>;
  /** Remove one existing MCP server from the writable user config. */
  removeMcp?(request: McpServerRemoveRequest): Promise<ExtensionWriteOutcome>;
  /** Read-only configuration view, for the settings surface. */
  config?(context: { cwd: string | null }): Promise<ExtensionConfigSnapshot>;
  /**
   * Write structured settings. Absent means the runtime's config surface is
   * read-only; the request is refused instead of being simulated.
   */
  configWrite?(request: ExtensionConfigWriteRequest): Promise<ExtensionConfigWriteResult>;
  /**
   * Read one module's rows on demand. The container may declare a module with
   * `lazy: true`; the page asks for it when the tab is first shown. Null means
   * the runtime does not implement this module at all.
   */
  module?(context: {
    cwd: string | null;
    cwds: readonly string[];
    module: string;
    force: boolean;
  }): Promise<ExtensionModuleView | null>;
}
