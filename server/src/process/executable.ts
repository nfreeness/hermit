import { existsSync } from 'node:fs';
import path from 'node:path';

/** Look `name` up on PATH the way a spawn would, honoring the Windows shim. */
function onPath(name: string): string | null {
  const file = process.platform === 'win32' ? `${name}.cmd` : name;
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, file);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/** Whether an explicit value names a file rather than a command. */
function isPathValue(value: string): boolean {
  return value.includes('/') || value.includes('\\');
}

/**
 * Where a runtime CLI actually lives, or null when it cannot be run.
 *
 * An explicit override wins. A value with a path separator must be absolute
 * and exist: spawns run in the connection's cwd, which is not the server's, so
 * a relative path could name different files to this probe and to the child.
 * A bare value is treated as a command name and resolved through PATH, exactly
 * like the spawner will resolve it. Without an override the default name
 * (`claude`, `codex`) is looked up on PATH.
 *
 * Cheap by contract: existence checks only — no spawn, no network, no reads.
 */
export function resolveExecutable(name: string, override?: string | null): string | null {
  if (override) {
    if (isPathValue(override)) {
      if (!path.isAbsolute(override)) return null;
      return existsSync(override) ? override : null;
    }
    return onPath(override);
  }
  return onPath(name);
}

/**
 * Why an explicit override did not resolve, for server-side diagnosis. Says a
 * relative path is unsupported instead of claiming the file is missing.
 */
export function executableMissReason(envName: string, override: string): string {
  if (isPathValue(override) && !path.isAbsolute(override)) {
    return `${envName} 必须是绝对路径或 PATH 中的命令名：${override}`;
  }
  return `${envName} 指向的可执行文件不存在：${override}`;
}
