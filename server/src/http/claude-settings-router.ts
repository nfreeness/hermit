import { Router } from 'express';
import type { Request } from 'express';
import type { ClaudeSettingsScope, ServerErrorCode, ServerMsg } from '@hermit/protocol';
import { listSnapshots } from '../claude/backups.js';
import {
  SettingsConflictError,
  SettingsRejectedError,
  buildSettingsSnapshot,
  mergeSettingsPatch,
  readSettingsFile,
  restoreSettingsSnapshot,
  settingsPath,
  writeSettingsObject,
  writeSettingsText,
} from '../claude/settings.js';
import { invalidateExtensionCache } from '../extensions/cache.js';
import { sendError } from './errors.js';
import { registeredProjectPathAsync } from './paths.js';

interface Deps {
  broadcast: (message: ServerMsg) => void;
  knownProjects: () => Set<string>;
}

/**
 * The four tiers of Claude Code settings.
 *
 * A settings write is code execution, whichever tier it lands in: a `hooks`
 * entry runs on the next turn, and `permissions` can widen what runs without
 * asking. `~/.claude/settings.json` applies to every project and outlives
 * whichever one is open, so it persists; `.claude/settings.json` is silent
 * and survives restarts. Paired devices have the same rights as the owner
 * (one token per device, revocable as a unit), so any paired device can
 * rewrite every tier — revocation, not a per-request check, is the boundary.
 */
export function claudeSettingsRouter(deps: Deps): Router {
  const router = Router();

  const settingsCwd = async (
    raw: unknown,
  ): Promise<{ cwd: string | null } | { error: string; code: ServerErrorCode }> => {
    if (raw === undefined || raw === null || raw === '') return { cwd: null };
    if (typeof raw !== 'string') {
      return { error: '项目路径必须是字符串', code: 'project_path_invalid' };
    }
    const cwd = await registeredProjectPathAsync(raw, deps.knownProjects);
    if (!cwd) return { error: '请选择一个已添加的项目', code: 'project_required' };
    return { cwd };
  };

  const scopeOf = (raw: unknown): ClaudeSettingsScope | null => {
    return raw === 'user' || raw === 'project' || raw === 'local' ? raw : null;
  };

  /**
   * The tab that performed a settings write, when it identified itself.
   *
   * Broadcasts carry it so the writer can skip its own reload: it already has
   * the new bytes, and re-reading re-runs the resolver — and, for a file the CLI
   * drops, the whole probe — for nothing.
   */
  const originOf = (req: Request): string | null => {
    const header = req.header('x-hermit-client');
    return typeof header === 'string' && header.length > 0 && header.length <= 64 ? header : null;
  };

  /**
   * A settings write can change what the extension provider reports — hooks,
   * enabled plugins and MCP servers all live in these files. Drop the cached
   * claude-code snapshot before telling every window, so a page that ask again
   * inside the TTL does not get the pre-write answer.
   */
  const notifySettingsChanged = (
    req: Request,
    scope: ClaudeSettingsScope,
    cwd: string | null,
    written: { path: string; version: string | null },
  ): void => {
    invalidateExtensionCache('claude-code');
    deps.broadcast({
      type: 'claude_settings_changed',
      scope,
      cwd,
      path: written.path,
      version: written.version,
      origin: originOf(req),
    });
  };

  router.get('/claude-settings', async (req, res) => {
    const resolved = await settingsCwd(req.query.cwd);
    if ('error' in resolved) {
      return sendError(res, 400, resolved.code, resolved.error);
    }
    res.json(await buildSettingsSnapshot(resolved.cwd));
  });

  /** Snapshots Hermit took of one tier before overwriting it, newest first. */
  router.get('/claude-settings/history', async (req, res) => {
    const resolved = await settingsCwd(req.query.cwd);
    if ('error' in resolved) {
      return sendError(res, 400, resolved.code, resolved.error);
    }
    const scope = scopeOf(req.query.scope);
    if (!scope) return sendError(res, 400, 'settings_scope_invalid', '设置范围无效');
    const file = settingsPath(scope, resolved.cwd);
    if (!file) return sendError(res, 400, 'settings_project_required', '项目级设置需要先选择项目');
    res.json({ scope, path: file, snapshots: listSnapshots(file) });
  });

  router.post('/claude-settings/restore', async (req, res) => {
    const resolved = await settingsCwd(req.body?.cwd);
    if ('error' in resolved) {
      return sendError(res, 400, resolved.code, resolved.error);
    }
    const scope = scopeOf(req.body?.scope);
    if (!scope) return sendError(res, 400, 'settings_scope_invalid', '设置范围无效');
    if (scope !== 'user' && !resolved.cwd) {
      return sendError(res, 400, 'settings_project_required', '项目级设置需要先选择项目');
    }
    if (typeof req.body?.id !== 'string') {
      return sendError(res, 400, 'request_malformed', 'id 必须是字符串');
    }
    try {
      // Restoring is an ordinary write: it is version-checked and re-validated
      // by the CLI, so an outdated snapshot fails cleanly instead of landing.
      const written = await restoreSettingsSnapshot(scope, resolved.cwd, req.body.id, req.body?.ifVersion);
      notifySettingsChanged(req, scope, resolved.cwd, written);
      res.json({
        ok: true,
        path: written.path,
        settings: written.value,
        version: written.version,
        unverified: written.unverified,
      });
    } catch (error) {
      if (error instanceof SettingsConflictError) {
        return sendError(res, 409, 'settings_conflict', error.message, {
          expectedVersion: error.expected,
          actualVersion: error.actual,
        });
      }
      if (error instanceof SettingsRejectedError) {
        return sendError(res, 422, 'settings_rejected', error.message);
      }
      sendError(
        res,
        400,
        'settings_restore_failed',
        error instanceof Error ? error.message : '恢复失败',
        error instanceof Error ? { detail: error.message } : undefined,
      );
    }
  });

  router.patch('/claude-settings', async (req, res) => {
    const resolved = await settingsCwd(req.body?.cwd);
    if ('error' in resolved) {
      return sendError(res, 400, resolved.code, resolved.error);
    }
    const scope = scopeOf(req.body?.scope);
    if (!scope) return sendError(res, 400, 'settings_scope_invalid', '设置范围无效');
    if (scope !== 'user' && !resolved.cwd) {
      return sendError(res, 400, 'settings_project_required', '项目级设置需要先选择项目');
    }
    const patch = req.body?.patch ?? {};
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      return sendError(res, 400, 'settings_patch_invalid', '设置内容格式无效');
    }
    // `unset` is sugar for a null leaf, the same shape the CLI uses for removal.
    const unset = Array.isArray(req.body?.unset)
      ? (req.body.unset as unknown[]).filter((item): item is string => typeof item === 'string')
      : [];
    const merged: Record<string, unknown> = { ...(patch as Record<string, unknown>) };
    for (const key of unset) merged[key] = null;
    if (Object.keys(merged).length === 0) {
      return sendError(res, 400, 'settings_empty', '没有要保存的设置');
    }
    const current = readSettingsFile(scope, resolved.cwd);
    if (current.exists && current.error) {
      return sendError(
        res,
        409,
        'settings_file_unparseable',
        `现有设置文件无法解析，先用原始编辑器修复：${current.error}`,
        { detail: current.error },
      );
    }
    // Rewriting a comments/trailing-comma file through the patch path would
    // silently drop those comments, and the CLI ignores the tier anyway.
    if (current.relaxed) {
      return sendError(
        res,
        409,
        'settings_file_relaxed',
        '这个文件含注释或尾逗号，Claude Code 会整份忽略。请先用原始 JSON 编辑器改成标准 JSON',
      );
    }
    const base = current.value;
    const next = mergeSettingsPatch(base, merged);
    if (next === null) return sendError(res, 400, 'settings_patch_invalid', '设置内容格式无效');
    try {
      const written = await writeSettingsObject(scope, resolved.cwd, next, req.body?.ifVersion);
      notifySettingsChanged(req, scope, resolved.cwd, written);
      res.json({
        ok: true,
        path: written.path,
        settings: next,
        version: written.version,
        unverified: written.unverified,
      });
    } catch (error) {
      if (error instanceof SettingsConflictError) {
        // 409 sends the client back to re-read; both versions travel so the UI
        // can say which file moved underneath it.
        return sendError(res, 409, 'settings_conflict', error.message, {
          expectedVersion: error.expected,
          actualVersion: error.actual,
        });
      }
      const rejected = error instanceof SettingsRejectedError;
      sendError(
        res,
        rejected ? 422 : 500,
        rejected ? 'settings_rejected' : 'settings_write_failed',
        error instanceof Error ? error.message : '写入设置失败',
        !rejected && error instanceof Error ? { detail: error.message } : undefined,
      );
    }
  });

  router.put('/claude-settings/file', async (req, res) => {
    const resolved = await settingsCwd(req.body?.cwd);
    if ('error' in resolved) {
      return sendError(res, 400, resolved.code, resolved.error);
    }
    const scope = scopeOf(req.body?.scope);
    if (!scope) return sendError(res, 400, 'settings_scope_invalid', '设置范围无效');
    if (scope !== 'user' && !resolved.cwd) {
      return sendError(res, 400, 'settings_project_required', '项目级设置需要先选择项目');
    }
    if (typeof req.body?.text !== 'string') {
      return sendError(res, 400, 'request_malformed', 'text 必须是字符串');
    }
    try {
      const written = await writeSettingsText(scope, resolved.cwd, req.body.text, req.body?.ifVersion);
      notifySettingsChanged(req, scope, resolved.cwd, written);
      res.json({
        ok: true,
        path: written.path,
        settings: written.value,
        version: written.version,
        unverified: written.unverified,
      });
    } catch (error) {
      if (error instanceof SettingsConflictError) {
        return sendError(res, 409, 'settings_conflict', error.message, {
          expectedVersion: error.expected,
          actualVersion: error.actual,
        });
      }
      const rejected = error instanceof SettingsRejectedError;
      sendError(
        res,
        rejected ? 422 : 400,
        rejected ? 'settings_rejected' : 'settings_write_failed',
        error instanceof Error ? error.message : '写入设置失败',
        !rejected && error instanceof Error ? { detail: error.message } : undefined,
      );
    }
  });

  return router;
}
