import { Router } from 'express';
import type { ExtensionToggleRequest, ExtensionUninstallRequest, ServerMsg } from '@hermit/protocol';
import type { TranscriptSource } from '../agent/transcript.js';
import {
  readSkillFile,
  scanExtensions,
  scanExtensionsOverview,
  toggleExtension,
  uninstallExtension,
} from './extensions.js';
import { registeredProjectPath } from '../http/paths.js';
import { sendError } from '../http/errors.js';

export function extensionsRouter(deps: {
  broadcast: (message: ServerMsg) => void;
  transcript: TranscriptSource;
}): Router {
  const router = Router();

  const resolveCwd = (raw: unknown): string | null => {
    if (typeof raw !== 'string' || !raw.trim()) return null;
    return registeredProjectPath(raw, () => deps.transcript.knownProjectPaths());
  };

  router.get('/claude-extensions', (req, res) => {
    const cwd = resolveCwd(req.query.cwd);
    if (typeof req.query.cwd === 'string' && req.query.cwd && !cwd) {
      return sendError(res, 400, 'project_not_registered', '项目不在 Hermit 的项目列表中');
    }
    res.json(scanExtensions(cwd));
  });

  // The extension page has one fixed entry: global and built-in rows plus a
  // group per project. It no longer carries a project query.
  router.get('/claude-extensions/overview', (_req, res) => {
    res.json(scanExtensionsOverview());
  });

  router.get('/claude-extensions/skill', (req, res) => {
    const file = typeof req.query.path === 'string' ? req.query.path : '';
    const cwd = resolveCwd(req.query.cwd);
    try {
      res.json(readSkillFile(file, cwd));
    } catch (error) {
      sendError(res, 400, 'skill_read_failed', error instanceof Error ? error.message : '无法读取技能文件');
    }
  });

  router.post('/claude-extensions/toggle', async (req, res) => {
    const body = req.body as Partial<ExtensionToggleRequest>;
    const kind = body.kind;
    if (kind !== 'plugin' && kind !== 'skill' && kind !== 'mcp' && kind !== 'hooks') {
      return sendError(res, 400, 'extension_type_unknown', '未知的扩展类型');
    }
    if (typeof body.id !== 'string' || !body.id.trim()) {
      return sendError(res, 400, 'extension_id_required', '缺少扩展 id');
    }
    const cwd = resolveCwd(body.cwd);
    if (typeof body.cwd === 'string' && body.cwd && !cwd) {
      return sendError(res, 400, 'project_not_registered', '项目不在 Hermit 的项目列表中');
    }
    try {
      const written = await toggleExtension({
        kind,
        id: body.id.trim(),
        enabled: body.enabled === true,
        ...(body.skillOverride === 'off' ||
        body.skillOverride === 'user-invocable-only' ||
        body.skillOverride === 'name-only' ||
        body.skillOverride === 'on'
          ? { skillOverride: body.skillOverride }
          : {}),
        ...(body.scope === 'user' || body.scope === 'project' || body.scope === 'local' || body.scope === 'plugin'
          ? { scope: body.scope }
          : {}),
        ...(body.resetOverride === true ? { resetOverride: true } : {}),
        cwd,
      });
      deps.broadcast({
        type: 'claude_settings_changed',
        scope: written.scope,
        cwd,
        path: written.path,
        version: written.version,
        origin: typeof req.headers['x-hermit-client'] === 'string' ? req.headers['x-hermit-client'] : undefined,
      });
      res.json({ ok: true, extensions: scanExtensions(cwd) });
    } catch (error) {
      sendError(res, 400, 'extension_update_failed', error instanceof Error ? error.message : '无法修改扩展');
    }
  });

  router.post('/claude-extensions/uninstall', async (req, res) => {
    const body = req.body as Partial<ExtensionUninstallRequest>;
    if (typeof body.id !== 'string' || !body.id.trim()) {
      return sendError(res, 400, 'plugin_id_required', '缺少插件 id');
    }
    const cwd = resolveCwd(body.cwd);
    if (typeof body.cwd === 'string' && body.cwd && !cwd) {
      return sendError(res, 400, 'project_not_registered', '项目不在 Hermit 的项目列表中');
    }
    try {
      const written = await uninstallExtension({
        id: body.id.trim(),
        ...(body.installScope === 'user' || body.installScope === 'project' || body.installScope === 'local'
          ? { installScope: body.installScope }
          : {}),
        cwd,
      });
      deps.broadcast({
        type: 'claude_settings_changed',
        scope: written.scope,
        cwd,
        path: written.path,
        version: null,
        origin: typeof req.headers['x-hermit-client'] === 'string' ? req.headers['x-hermit-client'] : undefined,
      });
      res.json({ ok: true, extensions: scanExtensions(cwd) });
    } catch (error) {
      sendError(res, 400, 'plugin_uninstall_failed', error instanceof Error ? error.message : '无法卸载插件');
    }
  });

  return router;
}
