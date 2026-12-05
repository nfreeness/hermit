import type {
  CodexMcpRuntimeStatus,
  CodexMcpServerInfo,
  CodexSkillInfo,
  CodexSkillScope,
  SkillRef,
} from '@hermit/protocol';
import { asArray, asObject, stringValue } from '../json-guards.js';

/**
 * Wire mappers for the Codex inventory.
 *
 * The app-server payload is the only shape these functions know; the inventory
 * store caches the result and every page reads that one projection. Keeping the
 * mapping pure means the cache tests never need a runtime.
 */

function skillScopeOf(value: unknown): CodexSkillScope {
  return value === 'user' || value === 'repo' || value === 'system' || value === 'admin' ? value : 'user';
}

export function mapCodexSkills(response: unknown): {
  skills: CodexSkillInfo[];
  errors: { path: string; message: string }[];
} {
  const skills: CodexSkillInfo[] = [];
  const errors: { path: string; message: string }[] = [];
  for (const entry of asArray(asObject(response)?.data)) {
    const item = asObject(entry);
    if (!item) continue;
    for (const error of asArray(item.errors)) {
      const parsed = asObject(error);
      const path = stringValue(parsed?.path);
      if (path) errors.push({ path, message: stringValue(parsed?.message) ?? '技能加载失败' });
    }
    for (const raw of asArray(item.skills)) {
      const skill = asObject(raw);
      const path = stringValue(skill?.path);
      const name = stringValue(skill?.name);
      if (!skill || !path || !name) continue;
      const face = asObject(skill.interface);
      skills.push({
        name,
        displayName: stringValue(face?.displayName),
        description: stringValue(skill.description) ?? '',
        shortDescription: stringValue(face?.shortDescription) ?? stringValue(skill.shortDescription),
        path,
        scope: skillScopeOf(skill.scope),
        enabled: skill.enabled !== false,
        pluginId: stringValue(skill.pluginId),
      });
    }
  }
  // One cwd normally answers once, but a merged view can repeat a skill.
  const seen = new Set<string>();
  return {
    skills: skills.filter((skill) => {
      const key = `${skill.scope}\u0000${skill.path}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }),
    errors,
  };
}

/** The protocol-core projection every page shares. */
export function toSkillRef(skill: CodexSkillInfo): SkillRef {
  return {
    name: skill.name,
    ...(skill.displayName ? { displayName: skill.displayName } : {}),
    path: skill.path,
    scope: skill.scope,
    enabled: skill.enabled,
    userInvocable: true,
    modelInvocable: true,
    ...(skill.description ? { description: skill.description } : {}),
    source: skill.pluginId ?? 'runtime',
  };
}

/** The Codex provider's own row, rebuilt from the shared projection. */
export function toCodexSkillInfo(skill: SkillRef): CodexSkillInfo {
  const scope = skill.scope as CodexSkillScope;
  return {
    name: skill.name,
    displayName: skill.displayName ?? null,
    description: skill.description ?? '',
    shortDescription: null,
    path: skill.path ?? '',
    scope: scope === 'user' || scope === 'repo' || scope === 'system' || scope === 'admin' ? scope : 'user',
    enabled: skill.enabled !== false,
    pluginId: skill.source && skill.source !== 'runtime' ? skill.source : null,
  };
}

/* -------------------------------- MCP ------------------------------------ */

export function mapCodexMcpServers(response: unknown): CodexMcpServerInfo[] {
  const out: CodexMcpServerInfo[] = [];
  for (const raw of asArray(asObject(response)?.data)) {
    const server = asObject(raw);
    const name = stringValue(server?.name);
    if (!server || !name) continue;
    const runtimeStatus = stringValue(server.runtimeStatus);
    out.push({
      name,
      pluginId: stringValue(server.pluginId),
      transport: stringValue(server.httpOrigin) ? 'http' : 'unknown',
      endpoint: stringValue(server.httpOrigin),
      runtimeStatus: isRuntimeStatus(runtimeStatus) ? runtimeStatus : null,
      authStatus: stringValue(server.authStatus),
      tools: Object.keys(asObject(server.tools) ?? {}).sort((a, b) => a.localeCompare(b)),
      toolsError: stringValue(server.toolsError),
      // `disabled` is the runtime's own switch. A server it has not started
      // yet (`null`) is configured and enabled, just not connected.
      enabled: runtimeStatus !== 'disabled',
    });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

function isRuntimeStatus(value: string | null): value is CodexMcpRuntimeStatus {
  return (
    value === 'notStarted' ||
    value === 'starting' ||
    value === 'connected' ||
    value === 'authenticationRequired' ||
    value === 'failed' ||
    value === 'cancelled' ||
    value === 'disabled'
  );
}
