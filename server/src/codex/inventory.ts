import { statSync } from 'node:fs';
import path from 'node:path';
import type { CodexMcpServerInfo } from '@hermit/protocol';
import { codexBinaryPath, codexCliAvailable } from './binary.js';
import { codexOpsConnection } from './connection.js';
import { codexHome } from './rollout/io.js';
import { mapCodexMcpServers, mapCodexSkills, toSkillRef } from './skills.js';
import { registerInventorySource, invalidateInventory, type InventorySource } from '../agent/inventory.js';
import { asObject, stringValue } from '../json-guards.js';

/**
 * Codex's skill and MCP inventory.
 *
 * This module is the only caller of `skills/list` and `mcpServerStatus/list`;
 * every page and endpoint reads the shared inventory store instead. Skills are
 * the store's first answer; MCP status is its live section and merges later.
 * Both calls borrow the long-lived operations connection, so a read never spawns
 * a process of its own and a page visit with a warm snapshot does not touch the
 * wire.
 *
 * `skills/changed` and `mcpServer/startupStatus/updated` invalidate the store;
 * the store then refreshes behind the last answer. The watched skill roots cover
 * the case where no app-server is running to publish those notices.
 */

const REQUEST_TIMEOUT_MS = 30_000;
const MCP_PAGE_LIMIT = 200;
/** A bound on pagination: the list is a UI surface, not a crawler. */
const MCP_PAGE_MAX = 5;

function fileFingerprint(file: string): string {
  try {
    const stat = statSync(file);
    return `${stat.mtimeMs}:${stat.size}`;
  } catch {
    return 'missing';
  }
}

/** The binary and config root a persisted projection belongs to. */
function codexFingerprint(): string {
  return `${codexBinaryPath()}:${fileFingerprint(codexBinaryPath())}:${codexHome()}`;
}

async function request<T>(method: string, params: unknown): Promise<T> {
  const connection = codexOpsConnection();
  await connection.ensure();
  return connection.request<T>(method, params, REQUEST_TIMEOUT_MS);
}

const codexInventorySource: InventorySource = {
  backend: 'codex',
  fingerprint: codexFingerprint,
  watchPaths(cwd) {
    return [
      path.join(codexHome(), 'skills'),
      ...(cwd ? [path.join(cwd, '.agents', 'skills'), path.join(cwd, '.codex', 'skills')] : []),
    ];
  },
  async read({ cwds, force }) {
    if (!codexCliAvailable()) throw new Error('找不到 Codex CLI，无法读取它的技能清单');
    const mapped = mapCodexSkills(await request('skills/list', { cwds, forceReload: force }));
    return {
      skills: mapped.skills.map(toSkillRef),
      skillErrors: mapped.errors,
      commands: [],
    };
  },
  async readLive() {
    if (!codexCliAvailable()) throw new Error('找不到 Codex CLI，无法读取它的 MCP 状态');
    // Live MCP status is its own read: the skills answer never waits for the
    // runtime's startup status or its pagination.
    const mcpServers = await readMcpServers();
    return { mcpServers, mcpError: null };
  },
};

/** Read every page of the runtime's MCP status; the single call site. */
async function readMcpServers(): Promise<CodexMcpServerInfo[]> {
  const servers: CodexMcpServerInfo[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < MCP_PAGE_MAX; page += 1) {
    const response = await request<Record<string, unknown>>('mcpServerStatus/list', {
      detail: 'toolsAndAuthOnly',
      limit: MCP_PAGE_LIMIT,
      ...(cursor ? { cursor } : {}),
    });
    servers.push(...mapCodexMcpServers(response));
    const next = stringValue(asObject(response)?.nextCursor);
    if (!next) break;
    cursor = next;
  }
  return servers;
}

registerInventorySource(codexInventorySource);

// Notifications from the shared operations connection. This runs without a
// thread, so the connection routes global methods here instead of a run sink.
codexOpsConnection().onGlobalNotification((method) => {
  if (method === 'skills/changed') invalidateInventory('codex', 'skills');
  if (method === 'mcpServer/startupStatus/updated') invalidateInventory('codex', 'mcp');
});
