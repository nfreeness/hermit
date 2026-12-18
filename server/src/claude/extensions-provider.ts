import type {
  ClaudeExtensionsSnapshot,
  ExtensionActions,
  ExtensionModule,
  ExtensionToggleRequest,
  ExtensionUninstallRequest,
} from '@hermit/protocol';
import {
  readSkillFile,
  scanExtensions,
  scanExtensionsOverview,
  toggleExtension,
  uninstallExtension,
} from '../claude/extensions.js';
import { CLAUDE_CONFIG_DIR, HOME } from '../config.js';
import { cachedExtensionList } from '../extensions/cache.js';
import { claudeExtensionVersion } from './extension-version.js';
import {
  overviewProjectionContext,
  readExtensionProjection,
  writeExtensionProjection,
} from '../extensions/projection.js';
import { claudeModuleViews } from '../extensions/views.js';
import type { ExtensionListContext, ExtensionProvider, ExtensionWriteOutcome } from '../extensions/provider.js';
import { listProjects } from './store.js';

/**
 * Claude Code's extension surface, behind the provider contract.
 *
 * The scan itself still lives in `claude/extensions.ts`; this adapter only
 * declares what that surface has and wraps it in the shared envelope. Moving
 * the data semantics would have changed behavior, and the goal here is one
 * contract, not a second reader.
 *
 * The scan reads files rather than starting a runtime, but it still walks the
 * same files for the page, the composer and every switch of runtime or
 * project. A short per-window cache in front of it keeps a mount from repeating
 * a scan the server answered a moment ago; writes and manual refreshes bypass
 * it.
 */

const MODULES: ExtensionModule[] = ['plugins', 'skills', 'hooks', 'mcp'];

const ACTIONS: ExtensionActions = {
  toggle: true,
  uninstall: true,
  readSkill: true,
  reloadMcp: false,
};

function readSnapshot({ cwd, overview }: ExtensionListContext): ClaudeExtensionsSnapshot {
  const claude = overview ? scanExtensionsOverview() : scanExtensions(cwd ?? null);
  // `scanExtensions` has no project groups; the page's fixed entry always asks
  // for the overview, so both forms land in the same field.
  const overviewView = 'projects' in claude ? claude : { ...claude, projects: [] };
  return {
    backend: 'claude-code',
    available: true,
    unavailableReason: null,
    readOnly: false,
    notes: [],
    modules: MODULES,
    moduleViews: claudeModuleViews(overviewView),
    actions: ACTIONS,
    generatedAt: claude.generatedAt,
    timeZone: claude.timeZone,
    claude: overviewView,
    codex: null,
  };
}

/**
 * The identity a persisted container belongs to. Claude's extension scan reads
 * files rather than a binary, so the config root and home are the fingerprint;
 * callers still refresh behind the painted projection.
 */
function claudeExtensionFingerprint(): string {
  return `${CLAUDE_CONFIG_DIR}\u0000${HOME}`;
}

function loadSnapshot(context: ExtensionListContext): Promise<ClaudeExtensionsSnapshot> {
  const snapshot = readSnapshot(context);
  writeExtensionProjection('claude-code', context, claudeExtensionFingerprint(), snapshot);
  return Promise.resolve(snapshot);
}

export const claudeExtensionProvider: ExtensionProvider = {
  id: 'claude-code',
  // Claude Code's files are readable whether or not the CLI is on PATH; the
  // extension page has never required a running runtime for that.
  available: () => true,

  list(context: ExtensionListContext): Promise<ClaudeExtensionsSnapshot> {
    // The overview is machine-wide: its key follows the canonical projects the
    // scan walks, not every merge alias the current session set happens to
    // contain, and it does not change with the conversation's cwd.
    const projectPaths = listProjects().map((project) => project.path);
    const scope = overviewProjectionContext(context, projectPaths);
    // A changed settings/plugin/skill source misses the cache even inside its
    // TTL, so an edit made outside Hermit shows up on the next read.
    const version = claudeExtensionVersion({
      configDir: CLAUDE_CONFIG_DIR,
      home: HOME,
      projects: scope.overview === true || !context.cwd ? projectPaths : [...projectPaths, context.cwd],
    });
    const cacheContext: ExtensionListContext = { ...scope, version };
    return cachedExtensionList<ClaudeExtensionsSnapshot>(
      'claude-code',
      cacheContext,
      () => loadSnapshot(cacheContext),
      {
        // A cold start paints the last container while this scan refreshes it.
        seed: () =>
          readExtensionProjection<ClaudeExtensionsSnapshot>('claude-code', cacheContext, claudeExtensionFingerprint()),
      },
    );
  },

  toggle(request: ExtensionToggleRequest): Promise<ExtensionWriteOutcome> {
    return toggleExtension(request);
  },

  uninstall(request: ExtensionUninstallRequest): Promise<ExtensionWriteOutcome> {
    return uninstallExtension(request);
  },

  readSkill(file: string, cwd: string | null) {
    return readSkillFile(file, cwd);
  },
};
