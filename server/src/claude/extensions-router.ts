import { Router } from 'express';
import { AGENT_BACKENDS } from '@hermit/protocol';
import type {
  AgentBackend,
  ExtensionConfigWriteRequest,
  ExtensionReloadRequest,
  ExtensionToggleRequest,
  ExtensionUninstallRequest,
  McpServerConfig,
  ServerMsg,
} from '@hermit/protocol';
import type { TranscriptSource } from '../agent/transcript.js';
import { extensions } from '../extensions/index.js';
import { invalidateInventory, readInventory } from '../agent/inventory.js';
import { invalidateExtensionCache } from '../extensions/cache.js';
import { ExtensionWriteError, type ExtensionProvider } from '../extensions/provider.js';
import { registeredProjectPathAsync } from '../http/paths.js';
import { sendError } from '../http/errors.js';

function parseBackend(raw: unknown): AgentBackend | null {
  // Absent means Claude Code, the baseline every build has. An unknown value
  // is a client bug and must not silently fall back to another runtime.
  if (raw === undefined || raw === null || raw === '') return 'claude-code';
  return typeof raw === 'string' && (AGENT_BACKENDS as readonly string[]).includes(raw) ? (raw as AgentBackend) : null;
}

function messageOf(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

export function extensionsRouter(deps: {
  broadcast: (message: ServerMsg) => void;
  transcript: TranscriptSource;
}): Router {
  const router = Router();

  const resolveCwd = async (raw: unknown): Promise<string | null> => {
    if (typeof raw !== 'string' || !raw.trim()) return null;
    return registeredProjectPathAsync(raw, () => deps.transcript.knownProjectPaths());
  };

  const rejectCwd = async (res: Parameters<typeof sendError>[0], raw: unknown): Promise<boolean> => {
    if (typeof raw !== 'string' || !raw || (await resolveCwd(raw))) return false;
    sendError(res, 400, 'project_not_registered', '项目不在 Hermit 的项目列表中');
    return true;
  };

  const providerFor = (res: Parameters<typeof sendError>[0], raw: unknown): ExtensionProvider | null => {
    const backend = parseBackend(raw);
    if (!backend) {
      sendError(res, 400, 'extension_backend_unknown', '未知的运行时');
      return null;
    }
    const provider = extensions.get(backend);
    if (!provider) {
      sendError(res, 400, 'extension_backend_unknown', '这个运行时没有扩展接口');
      return null;
    }
    return provider;
  };

  const clientOf = (req: { headers: Record<string, unknown> }): string | undefined =>
    typeof req.headers['x-hermit-client'] === 'string' ? req.headers['x-hermit-client'] : undefined;

  /**
   * Claude's settings file keeps its own event; every other runtime's
   * extension write gets the generic event. Both make other clients refetch
   * the settings page and the extension container.
   */
  const notifyExtensionWrite = (
    backend: AgentBackend,
    cwd: string | null,
    origin: string | undefined,
    written?: { scope: 'user' | 'project' | 'local'; path: string; version?: string | null },
  ): void => {
    if (backend === 'claude-code' && written) {
      deps.broadcast({
        type: 'claude_settings_changed',
        scope: written.scope,
        cwd,
        path: written.path,
        version: written.version ?? null,
        ...(origin ? { origin } : {}),
      });
      return;
    }
    deps.broadcast({ type: 'extensions_changed', backend, cwd, ...(origin ? { origin } : {}) });
  };

  /** A toggle re-reads only the section it wrote. */
  const refreshTargetOf = (kind: 'plugin' | 'skill' | 'mcp' | 'hooks'): string =>
    kind === 'plugin' ? 'plugins' : kind === 'skill' ? 'skills' : kind;

  /**
   * A manual refresh bypasses the Claude scan cache and the runtime's inventory;
   * page mount and tab switches never set it. `module` narrows it to the one
   * module the user refreshed, so providers that read independent sections do
   * not re-read the others.
   */
  const wantsRefresh = (req: { query: Record<string, unknown> }): boolean => req.query.refresh === '1';

  const refreshModules = (req: { query: Record<string, unknown> }): readonly string[] | undefined => {
    if (!wantsRefresh(req)) return undefined;
    const module = req.query.module;
    return typeof module === 'string' && module ? [module] : undefined;
  };

  /* --------------------------- provider surface ---------------------------- */

  router.get('/extensions', async (req, res) => {
    const provider = providerFor(res, req.query.backend);
    if (!provider) return;
    if (await rejectCwd(res, req.query.cwd)) return;
    const cwd = await resolveCwd(req.query.cwd);
    try {
      res.json(await provider.list({ cwd, force: wantsRefresh(req), modules: refreshModules(req) }));
    } catch (error) {
      sendError(res, 500, 'extension_unavailable', messageOf(error, '无法读取扩展'));
    }
  });

  router.get('/extensions/overview', async (req, res) => {
    const provider = providerFor(res, req.query.backend);
    if (!provider) return;
    if (await rejectCwd(res, req.query.cwd)) return;
    const cwd = await resolveCwd(req.query.cwd);
    try {
      res.json(
        await provider.list({
          cwd,
          overview: true,
          cwds: [...deps.transcript.knownProjectPaths()],
          force: wantsRefresh(req),
          modules: refreshModules(req),
        }),
      );
    } catch (error) {
      sendError(res, 500, 'extension_unavailable', messageOf(error, '无法读取扩展'));
    }
  });

  router.get('/extensions/config', async (req, res) => {
    const provider = providerFor(res, req.query.backend);
    if (!provider) return;
    if (!provider.config) {
      return sendError(res, 400, 'extension_action_unsupported', '这个运行时没有只读配置视图');
    }
    if (await rejectCwd(res, req.query.cwd)) return;
    const cwd = await resolveCwd(req.query.cwd);
    try {
      // The runtime reads this over its resident operations connection, so
      // there is no process to avoid starting and nothing to cache here.
      res.json(await provider.config({ cwd }));
    } catch (error) {
      sendError(res, 500, 'extension_unavailable', messageOf(error, '无法读取配置'));
    }
  });

  router.get('/extensions/module', async (req, res) => {
    const provider = providerFor(res, req.query.backend);
    if (!provider) return;
    if (!provider.module) {
      return sendError(res, 400, 'extension_action_unsupported', '这个运行时不支持按模块读取');
    }
    const module = typeof req.query.module === 'string' ? req.query.module.trim() : '';
    if (!module) return sendError(res, 400, 'extension_action_unsupported', '缺少模块 id');
    if (await rejectCwd(res, req.query.cwd)) return;
    const cwd = await resolveCwd(req.query.cwd);
    try {
      const view = await provider.module({
        cwd,
        cwds: [...deps.transcript.knownProjectPaths()],
        module,
        force: wantsRefresh(req),
      });
      // Null means the runtime does not implement this module. The page drops
      // the tab instead of drawing an empty shell.
      if (!view) return sendError(res, 400, 'extension_action_unsupported', '这个运行时没有这个扩展模块');
      res.json(view);
    } catch (error) {
      sendError(res, 500, 'extension_unavailable', messageOf(error, '无法读取扩展模块'));
    }
  });

  router.post('/extensions/config/write', async (req, res) => {
    const body = req.body as Partial<ExtensionConfigWriteRequest>;
    const backend = parseBackend(body.backend);
    if (!backend) return sendError(res, 400, 'extension_backend_unknown', '未知的运行时');
    const provider = extensions.get(backend);
    if (!provider) return sendError(res, 400, 'extension_backend_unknown', '这个运行时没有扩展接口');
    if (!provider.configWrite) {
      return sendError(res, 400, 'extension_action_unsupported', '这个运行时的配置是只读的');
    }
    if (
      body.expectedVersion !== undefined &&
      body.expectedVersion !== null &&
      typeof body.expectedVersion !== 'string'
    ) {
      return sendError(res, 400, 'config_value_invalid', '配置版本无效');
    }
    if (await rejectCwd(res, body.cwd)) return;
    const cwd = await resolveCwd(body.cwd);
    try {
      const result = await provider.configWrite({
        backend,
        cwd,
        expectedVersion: typeof body.expectedVersion === 'string' ? body.expectedVersion : null,
        edits: Array.isArray(body.edits) ? body.edits : [],
      });
      // The write changes what the inventory and extension containers show,
      // even when the runtime hot-reloads its threads by itself.
      invalidateInventory(backend);
      invalidateExtensionCache(backend);
      notifyExtensionWrite(backend, cwd, clientOf(req));
      res.json(result);
    } catch (error) {
      if (error instanceof ExtensionWriteError) {
        return sendError(res, error.status, error.code, error.message);
      }
      sendError(res, 400, 'config_write_failed', messageOf(error, '无法写入配置'));
    }
  });

  router.get('/extensions/skill', async (req, res) => {
    const provider = providerFor(res, req.query.backend);
    if (!provider) return;
    if (!provider.readSkill) {
      return sendError(res, 400, 'extension_action_unsupported', '这个运行时不支持预览技能');
    }
    const file = typeof req.query.path === 'string' ? req.query.path : '';
    const cwd = await resolveCwd(req.query.cwd);
    try {
      res.json(await provider.readSkill(file, cwd));
    } catch (error) {
      sendError(res, 400, 'skill_read_failed', messageOf(error, '无法读取技能文件'));
    }
  });

  router.get('/extensions/plugin', async (req, res) => {
    const provider = providerFor(res, req.query.backend);
    if (!provider) return;
    if (!provider.readPlugin) {
      return sendError(res, 400, 'extension_action_unsupported', '这个运行时不支持查看插件详情');
    }
    const id = typeof req.query.id === 'string' ? req.query.id.trim() : '';
    if (!id) return sendError(res, 400, 'plugin_id_required', '缺少插件 id');
    if (await rejectCwd(res, req.query.cwd)) return;
    const cwd = await resolveCwd(req.query.cwd);
    try {
      // The same project set the page's overview reads: a plugin detail and
      // the module rows must come from one installed list.
      res.json(await provider.readPlugin(id, cwd, [...deps.transcript.knownProjectPaths()]));
    } catch (error) {
      sendError(res, 400, 'plugin_read_failed', messageOf(error, '无法读取插件详情'));
    }
  });

  router.post('/extensions/toggle', async (req, res) => {
    const body = req.body as Partial<ExtensionToggleRequest>;
    const backend = parseBackend(body.backend);
    if (!backend) return sendError(res, 400, 'extension_backend_unknown', '未知的运行时');
    const provider = extensions.get(backend);
    if (!provider) return sendError(res, 400, 'extension_backend_unknown', '这个运行时没有扩展接口');
    if (!provider.toggle) return sendError(res, 400, 'extension_action_unsupported', '这个运行时的扩展是只读的');
    const kind = body.kind;
    if (kind !== 'plugin' && kind !== 'skill' && kind !== 'mcp' && kind !== 'hooks') {
      return sendError(res, 400, 'extension_type_unknown', '未知的扩展类型');
    }
    if (typeof body.id !== 'string' || !body.id.trim()) {
      return sendError(res, 400, 'extension_id_required', '缺少扩展 id');
    }
    const cwd = await resolveCwd(body.cwd);
    if (typeof body.cwd === 'string' && body.cwd && !cwd) {
      return sendError(res, 400, 'project_not_registered', '项目不在 Hermit 的项目列表中');
    }
    try {
      const written = await provider.toggle({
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
      invalidateInventory(backend);
      // Every cached scan of this runtime may now be older than the write.
      // The response is a fresh, uncached read so the client does not have to
      // scan again.
      invalidateExtensionCache(backend);
      const cwds = [...deps.transcript.knownProjectPaths()];
      if (backend === 'codex') {
        // A Codex write changes what the inventory can see; refresh the same
        // machine-wide snapshot the page reads, and tell other windows only
        // after it lands. The response below does not wait for it.
        const sections: 'skills' | 'mcp' | 'all' =
          kind === 'plugin' ? 'all' : kind === 'skill' ? 'skills' : kind === 'mcp' ? 'mcp' : 'all';
        const refreshed = readInventory('codex', null, {
          overview: true,
          cwds,
          force: true,
          reason: 'manual',
          sections,
        });
        void refreshed
          .finally(() => notifyExtensionWrite(backend, cwd, clientOf(req), written))
          .catch(() => {
            // The broadcast is best effort; the write already succeeded.
          });
      } else {
        notifyExtensionWrite(backend, cwd, clientOf(req), written);
      }
      res.json({
        ok: true,
        snapshot: await provider.list({
          cwd,
          overview: true,
          cwds,
          force: true,
          modules: [refreshTargetOf(kind)],
        }),
      });
    } catch (error) {
      if (error instanceof ExtensionWriteError) {
        return sendError(res, error.status, error.code, error.message);
      }
      sendError(res, 400, 'extension_update_failed', messageOf(error, '无法修改扩展'));
    }
  });

  router.post('/extensions/uninstall', async (req, res) => {
    const body = req.body as Partial<ExtensionUninstallRequest>;
    const backend = parseBackend(body.backend);
    if (!backend) return sendError(res, 400, 'extension_backend_unknown', '未知的运行时');
    const provider = extensions.get(backend);
    if (!provider) return sendError(res, 400, 'extension_backend_unknown', '这个运行时没有扩展接口');
    if (!provider.uninstall) {
      return sendError(res, 400, 'extension_action_unsupported', '这个运行时不支持卸载插件');
    }
    if (typeof body.id !== 'string' || !body.id.trim()) {
      return sendError(res, 400, 'plugin_id_required', '缺少插件 id');
    }
    const cwd = await resolveCwd(body.cwd);
    if (typeof body.cwd === 'string' && body.cwd && !cwd) {
      return sendError(res, 400, 'project_not_registered', '项目不在 Hermit 的项目列表中');
    }
    try {
      const written = await provider.uninstall({
        id: body.id.trim(),
        ...(body.installScope === 'user' || body.installScope === 'project' || body.installScope === 'local'
          ? { installScope: body.installScope }
          : {}),
        cwd,
      });
      invalidateInventory(backend);
      invalidateExtensionCache(backend);
      notifyExtensionWrite(backend, cwd, clientOf(req), written);
      res.json({ ok: true, snapshot: await provider.list({ cwd, overview: true, force: true }) });
    } catch (error) {
      sendError(res, 400, 'plugin_uninstall_failed', messageOf(error, '无法卸载插件'));
    }
  });

  /**
   * One MCP server's editable definition, read when its dialog opens. The
   * list rows carry only names and booleans, so a command, URL or credential
   * never enters the cached inventory or a broadcast.
   */
  router.get('/extensions/mcp', async (req, res) => {
    const provider = providerFor(res, req.query.backend);
    if (!provider) return;
    if (!provider.readMcpConfig) {
      return sendError(res, 400, 'extension_action_unsupported', '这个运行时不支持编辑 MCP 配置');
    }
    const name = typeof req.query.name === 'string' ? req.query.name.trim() : '';
    if (!name) return sendError(res, 400, 'extension_id_required', '缺少 MCP 服务器名称');
    if (await rejectCwd(res, req.query.cwd)) return;
    const cwd = await resolveCwd(req.query.cwd);
    try {
      res.json(await provider.readMcpConfig({ name, cwd }));
    } catch (error) {
      if (error instanceof ExtensionWriteError) {
        return sendError(res, error.status, error.code, error.message);
      }
      sendError(res, 400, 'extension_unavailable', messageOf(error, '无法读取 MCP 配置'));
    }
  });

  router.post('/extensions/mcp/write', async (req, res) => {
    const body = req.body as { backend?: unknown; cwd?: unknown; name?: unknown; config?: unknown };
    const provider = providerFor(res, body.backend);
    if (!provider) return;
    if (!provider.writeMcp) {
      return sendError(res, 400, 'extension_action_unsupported', '这个运行时不支持编辑 MCP 配置');
    }
    if (typeof body.name !== 'string' || !body.name.trim()) {
      return sendError(res, 400, 'extension_id_required', '缺少 MCP 服务器名称');
    }
    if (!body.config || typeof body.config !== 'object' || Array.isArray(body.config)) {
      return sendError(res, 400, 'config_value_invalid', 'MCP 配置无效');
    }
    if (await rejectCwd(res, body.cwd)) return;
    const cwd = await resolveCwd(body.cwd);
    try {
      const written = await provider.writeMcp({
        backend: provider.id,
        name: body.name.trim(),
        config: body.config as McpServerConfig,
        cwd,
      });
      invalidateInventory(provider.id, 'mcp');
      invalidateExtensionCache(provider.id);
      notifyExtensionWrite(provider.id, cwd, clientOf(req), written);
      res.json({
        ok: true,
        snapshot: await provider.list({
          cwd,
          overview: true,
          cwds: [...deps.transcript.knownProjectPaths()],
          force: true,
          modules: ['mcp'],
        }),
      });
    } catch (error) {
      if (error instanceof ExtensionWriteError) {
        return sendError(res, error.status, error.code, error.message);
      }
      sendError(res, 400, 'config_write_failed', messageOf(error, '无法写入 MCP 配置'));
    }
  });

  router.post('/extensions/mcp/remove', async (req, res) => {
    const body = req.body as { backend?: unknown; cwd?: unknown; name?: unknown };
    const provider = providerFor(res, body.backend);
    if (!provider) return;
    if (!provider.removeMcp) {
      return sendError(res, 400, 'extension_action_unsupported', '这个运行时不支持删除 MCP 配置');
    }
    if (typeof body.name !== 'string' || !body.name.trim()) {
      return sendError(res, 400, 'extension_id_required', '缺少 MCP 服务器名称');
    }
    if (await rejectCwd(res, body.cwd)) return;
    const cwd = await resolveCwd(body.cwd);
    try {
      const written = await provider.removeMcp({
        backend: provider.id,
        name: body.name.trim(),
        cwd,
      });
      invalidateInventory(provider.id, 'mcp');
      invalidateExtensionCache(provider.id);
      notifyExtensionWrite(provider.id, cwd, clientOf(req), written);
      res.json({
        ok: true,
        snapshot: await provider.list({
          cwd,
          overview: true,
          cwds: [...deps.transcript.knownProjectPaths()],
          force: true,
          modules: ['mcp'],
        }),
      });
    } catch (error) {
      if (error instanceof ExtensionWriteError) {
        return sendError(res, error.status, error.code, error.message);
      }
      sendError(res, 400, 'extension_update_failed', messageOf(error, '无法删除 MCP 配置'));
    }
  });

  router.post('/extensions/reload', async (req, res) => {
    const body = req.body as Partial<ExtensionReloadRequest>;
    const backend = parseBackend(body.backend);
    if (!backend) return sendError(res, 400, 'extension_backend_unknown', '未知的运行时');
    const provider = extensions.get(backend);
    if (!provider) return sendError(res, 400, 'extension_backend_unknown', '这个运行时没有扩展接口');
    if (!provider.reloadMcp) {
      return sendError(res, 400, 'extension_action_unsupported', '这个运行时不支持重新加载 MCP');
    }
    const cwd = await resolveCwd(body.cwd);
    if (typeof body.cwd === 'string' && body.cwd && !cwd) {
      return sendError(res, 400, 'project_not_registered', '项目不在 Hermit 的项目列表中');
    }
    try {
      await provider.reloadMcp({ cwd });
      invalidateInventory(backend, 'mcp');
      // The page is the machine-wide overview; answer with that shape so the
      // caller can paint it under the key it asked from.
      res.json({ ok: true, snapshot: await provider.list({ cwd, overview: true, force: true }) });
    } catch (error) {
      sendError(res, 400, 'extension_reload_failed', messageOf(error, '无法重新加载 MCP 配置'));
    }
  });

  return router;
}
