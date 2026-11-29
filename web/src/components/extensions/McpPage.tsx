import type { ExtensionScope, ExtensionToggleRequest, McpServerInfo, McpTransport, PluginInfo } from '@hermit/protocol';
import { Switch } from '../ui/Switch';
import { Tip } from '../ui/Tooltip';
import { ServerIcon } from '../Icons';
import { t } from '@lingui/core/macro';
import {
  ExtEmpty,
  ExtPageScaffold,
  ExtSectionHead,
  Tag,
  mcpEndpoint,
  mcpKey,
  mcpSourceLabel,
  mcpState,
  requestKey,
  type ExtPageContext,
} from './shared';

function transportLabel(transport: McpTransport): string {
  return transport === 'unknown' ? t`未知` : transport;
}

function matches(server: McpServerInfo, needle: string, plugins: PluginInfo[]): boolean {
  return (
    !needle ||
    server.name.toLowerCase().includes(needle) ||
    (server.command ?? '').toLowerCase().includes(needle) ||
    (server.url ?? '').toLowerCase().includes(needle) ||
    mcpSourceLabel(server, plugins).toLowerCase().includes(needle)
  );
}

function McpCard({
  server,
  plugins,
  targetPath,
  readOnly,
  pending,
  onToggle,
}: {
  server: McpServerInfo;
  plugins: PluginInfo[];
  /** Project whose state this card edits; null in the read-only global list. */
  targetPath: string | null;
  readOnly: boolean;
  pending: ReadonlySet<string>;
  onToggle: (request: ExtensionToggleRequest, cwd: string | null) => void;
}) {
  const managed = server.scope === 'managed';
  const disabledByPlugin = server.disabledBy === 'project-disabled';
  const pendingApproval = server.disabledBy === 'approval-pending';
  const scope: Exclude<ExtensionScope, 'managed'> | null = server.scope === 'managed' ? null : server.scope;
  const key = requestKey('mcp', server.name, scope, targetPath);
  const state = mcpState(server);
  const endpoint = mcpEndpoint(server);

  return (
    <article className={`ext-mcp-card${server.enabled && !readOnly ? '' : ' is-off'}`}>
      <div className="ext-mcp-head">
        <span className="ext-mcp-icon" aria-hidden="true">
          <ServerIcon size={16} />
        </span>
        <div className="ext-mcp-ident">
          <h4>{server.name}</h4>
          <span>{transportLabel(server.transport)}</span>
        </div>
        {managed ? (
          <Tag soft>{t`由组织管理`}</Tag>
        ) : readOnly ? null : (
          <Switch
            checked={server.enabled}
            disabled={disabledByPlugin || pending.has(key)}
            label={t`${server.enabled ? t`停用` : pendingApproval ? t`允许` : t`启用`} ${server.name}`}
            onChange={(next) => {
              if (!scope || !targetPath) return;
              onToggle({ kind: 'mcp', id: server.name, enabled: next, scope }, targetPath);
            }}
          />
        )}
      </div>

      <Tip text={endpoint} side="top" wide>
        <code className="ext-mcp-endpoint">{endpoint}</code>
      </Tip>

      {state.note && !readOnly && <p className="ext-mcp-note">{state.note}</p>}

      <div className="ext-mcp-foot">
        <Tag soft>{mcpSourceLabel(server, plugins)}</Tag>
        <span className={`ext-mcp-state${state.attention && !readOnly ? ' is-attention' : ''}`}>
          {readOnly ? t`按项目启用` : state.label}
        </span>
      </div>
    </article>
  );
}

export function McpPage(context: ExtPageContext) {
  const { overview, query, pending, onToggle } = context;
  const needle = query.trim().toLowerCase();

  const globalServers = overview.mcp.filter((server) => matches(server, needle, overview.plugins));
  const projectGroups = overview.projects
    .map((project) => ({
      ...project,
      mcp: project.mcp.filter((server) => matches(server, needle, project.plugins)),
    }))
    .filter((project) => project.mcp.length > 0);

  const total = overview.mcp.length + overview.projects.reduce((sum, project) => sum + project.mcp.length, 0);

  return (
    <ExtPageScaffold context={context}>
      <div className="ext-note">{t`MCP 服务器按项目启用。全局只列定义，切换在对应项目中进行。`}</div>

      {total === 0 ? (
        <ExtEmpty title={t`暂无 MCP 服务器`} detail={t`用 Claude Code 的 /mcp 添加。`} />
      ) : globalServers.length === 0 && projectGroups.length === 0 ? (
        <ExtEmpty title={t`暂无匹配的 MCP 服务器`} />
      ) : (
        <>
          {globalServers.length > 0 && (
            <section className="ext-section">
              <ExtSectionHead title={t`全局定义`} count={t`${globalServers.length} 个服务器`} />
              <div className="ext-mcp-grid">
                {globalServers.map((server) => (
                  <McpCard
                    key={mcpKey(server)}
                    server={server}
                    plugins={overview.plugins}
                    targetPath={null}
                    readOnly
                    pending={pending}
                    onToggle={onToggle}
                  />
                ))}
              </div>
            </section>
          )}

          {projectGroups.map((project) => (
            <section className="ext-section" key={project.path}>
              <ExtSectionHead title={project.name} count={t`${project.mcp.length} 个服务器`} />
              <div className="ext-mcp-grid">
                {project.mcp.map((server) => (
                  <McpCard
                    key={mcpKey(server)}
                    server={server}
                    plugins={project.plugins}
                    targetPath={project.path}
                    readOnly={false}
                    pending={pending}
                    onToggle={onToggle}
                  />
                ))}
              </div>
            </section>
          ))}
        </>
      )}
    </ExtPageScaffold>
  );
}
