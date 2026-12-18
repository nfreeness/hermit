import { statSync } from 'node:fs';
import path from 'node:path';

/**
 * Cache-key version for Claude's extension scan: mtime+size stamps of the
 * files and directories the scan reads. A settings file edited outside Hermit,
 * a changed plugin manifest or a new skills/commands directory produces a
 * different version, so the extension cache misses inside its TTL instead of
 * serving a stale scan. Only stat metadata is read here; the scan still owns
 * parsing the files.
 */
export interface ClaudeExtensionVersionInput {
  configDir: string;
  home: string;
  /** Project directories the scan covers: registered projects plus cwd. */
  projects: readonly string[];
}

function stamp(target: string): string {
  try {
    const info = statSync(target);
    return `${info.mtimeMs}:${info.size}`;
  } catch {
    return '-';
  }
}

function projectStamps(project: string): string {
  const claudeDir = path.join(project, '.claude');
  return [
    stamp(claudeDir),
    stamp(path.join(claudeDir, 'settings.json')),
    stamp(path.join(claudeDir, 'settings.local.json')),
    stamp(path.join(claudeDir, 'skills')),
    stamp(path.join(claudeDir, 'commands')),
    stamp(path.join(project, '.mcp.json')),
  ].join(',');
}

export function claudeExtensionVersion(input: ClaudeExtensionVersionInput): string {
  const { configDir, home } = input;
  const pluginsDir = path.join(configDir, 'plugins');
  const parts = [
    stamp(path.join(configDir, 'settings.json')),
    stamp(path.join(pluginsDir, 'installed_plugins.json')),
    stamp(pluginsDir),
    stamp(path.join(configDir, 'skills')),
    stamp(path.join(configDir, 'commands')),
    stamp(path.join(home, '.claude.json')),
  ];
  for (const project of [...new Set(input.projects)].sort()) parts.push(projectStamps(project));
  return parts.join('|');
}
