import { useState, type ReactNode } from 'react';
import type {
  CodexMcpServerInfo,
  ExtensionModuleGroup,
  ExtensionToggleRequest,
  McpExtensionItem,
} from '@hermit/protocol';
import { Button } from '../ui/Button';
import { Dialog } from '../ui/Dialog';
import { ScrollArea } from '../ui/ScrollArea';
import { Switch } from '../ui/Switch';
import { Tip } from '../ui/Tooltip';
import { SettingsIcon } from '../Icons';
import { t } from '@lingui/core/macro';
import {
  ExtDetailHead,
  ExtEmpty,
  ExtPageScaffold,
  ExtSectionHead,
  Tag,
  codexMcpAuthLabel,
  codexMcpStatusLabel,
  extensionGroupLabel,
  isClaudeMcp,
  isCodexMcp,
  isMcpItem,
  mcpEndpoint,
  mcpSourceLabel,
  mcpState,
  moduleGroups,
  moduleHasAction,
  pluginNameFromModules,
  requestKey,
  type ModulePageProps,
} from './shared';
import { CodexMcpDialog } from './CodexMcpDialog';

/**
 * One server is one row: the name and its identity on the left, state and
 * controls on the right. The three provider shapes only differ in which
 * fields they can fill, so they all render through this row.
 */
function McpRow({
  name,
  meta,
  tags,
  note,
  tools,
  state,
  enabled,
  busy,
  toggleLabel,
  onToggle,
  onEdit,
  onOpenTools,
}: {
  name: string;
  meta: ReactNode;
  tags?: ReactNode;
  note?: string | null;
  tools?: string[];
  state?: { label: string; attention: boolean } | null;
  enabled: boolean;
  busy?: boolean;
  /** A pending approval reads 「允许」 rather than 「启用」. */
  toggleLabel?: string;
  onToggle?: (next: boolean) => void;
  onEdit?: () => void;
  /** The tool catalog opens in a dialog instead of expanding the row. */
  onOpenTools?: () => void;
}) {
  return (
    <div className={`ext-mcp-row${enabled ? '' : ' is-off'}`}>
      <div className="ext-mcp-main">
        <div className="ext-mcp-name">
          <h4>{name}</h4>
          {tags}
        </div>
        <div className="ext-mcp-meta">{meta}</div>
        {note && <p className="ext-mcp-note">{note}</p>}
        {tools && tools.length > 0 && onOpenTools && (
          <button type="button" className="ext-mcp-tools" onClick={onOpenTools}>
            {t`${tools.length} 个工具`}
          </button>
        )}
      </div>
      <div className="ext-mcp-side">
        {state && <span className={`ext-mcp-state${state.attention ? ' is-attention' : ''}`}>{state.label}</span>}
        {onEdit && (
          <Tip text={t`编辑配置`} side="top">
            <Button variant="icon" aria-label={t`编辑 ${name} 配置`} onClick={onEdit}>
              <SettingsIcon size={15} />
            </Button>
          </Tip>
        )}
        {onToggle && (
          <Switch
            checked={enabled}
            disabled={busy}
            label={t`${enabled ? t`停用` : (toggleLabel ?? t`启用`)} ${name}`}
            onChange={onToggle}
          />
        )}
      </div>
    </div>
  );
}

function ClaudeMcpRow({
  item,
  source,
  targetPath,
  writable,
  pending,
  onToggle,
}: {
  item: McpExtensionItem;
  source: string;
  targetPath: string | null;
  writable: boolean;
  pending: ReadonlySet<string>;
  onToggle: (request: ExtensionToggleRequest, cwd: string | null) => void;
}) {
  const server = item.detail;
  if (!isClaudeMcp(server)) return null;
  const managed = server.scope === 'managed';
  const disabledByPlugin = server.disabledBy === 'project-disabled';
  const pendingApproval = server.disabledBy === 'approval-pending';
  const scope = server.scope === 'managed' ? null : server.scope;
  const key = requestKey('mcp', server.name, scope, targetPath);
  const state = mcpState(server);
  const endpoint = mcpEndpoint(server);
  const canToggle = writable && !managed;

  return (
    <McpRow
      name={server.name}
      meta={
        <>
          <span>{server.transport === 'unknown' ? t`未知` : server.transport}</span>
          <code className="ext-mcp-endpoint">{endpoint}</code>
        </>
      }
      tags={source ? <Tag soft>{source}</Tag> : null}
      note={state.note && writable ? state.note : null}
      state={{
        label: !writable ? t`按项目启用` : state.label,
        attention: state.attention && writable,
      }}
      enabled={server.enabled && writable}
      busy={pending.has(key) || disabledByPlugin}
      toggleLabel={pendingApproval ? t`允许` : undefined}
      onToggle={
        canToggle
          ? (next) => {
              if (!scope || !targetPath) return;
              onToggle({ kind: 'mcp', id: server.name, enabled: next, scope }, targetPath);
            }
          : undefined
      }
    />
  );
}

/** The full tool catalog; the row only carries the count that opens it. */
function McpToolsDialog({ name, tools, onClose }: { name: string; tools: string[]; onClose: () => void }) {
  return (
    <Dialog className="ext-mcp-dialog" label={t`${name} 的工具`} onClose={onClose}>
      <ExtDetailHead title={name} description={t`${tools.length} 个工具`} onClose={onClose} />
      <ScrollArea className="ext-mcp-tool-scroll" scroll="auto">
        <div className="ext-mcp-tool-list">
          {tools.map((tool) => (
            <code key={tool}>{tool}</code>
          ))}
        </div>
      </ScrollArea>
    </Dialog>
  );
}

function CodexMcpRow({
  server,
  writable,
  busy,
  onToggle,
  onEdit,
}: {
  server: CodexMcpServerInfo;
  writable: boolean;
  busy: boolean;
  onToggle: (next: boolean) => void;
  onEdit: () => void;
}) {
  const [toolsOpen, setToolsOpen] = useState(false);
  const state = codexMcpStatusLabel(server.runtimeStatus);
  const editable = server.userConfig === true && writable;
  // A configured server is authoritative for its switch even when the runtime
  // has not restarted it yet.
  const enabled = server.enabled;
  const stateLabel = !enabled ? t`已停用` : server.runtimeStatus === 'disabled' ? t`待重新加载` : state.label;
  const transport = server.transport === 'http' ? 'HTTP' : server.transport === 'stdio' ? t`本地命令` : t`未知传输`;

  return (
    <>
      <McpRow
        name={server.name}
        meta={
          <>
            <span>{transport}</span>
            {(server.endpoint || server.transport !== 'stdio') && (
              <code className="ext-mcp-endpoint">{server.endpoint ?? t`未提供地址`}</code>
            )}
            <span>{codexMcpAuthLabel(server.authStatus)}</span>
          </>
        }
        tags={server.pluginId ? <Tag soft>{server.pluginId}</Tag> : null}
        note={server.toolsError}
        tools={server.tools}
        state={{ label: stateLabel, attention: state.attention && enabled }}
        enabled={enabled}
        busy={busy}
        onToggle={editable ? onToggle : undefined}
        onEdit={editable ? onEdit : undefined}
        onOpenTools={() => setToolsOpen(true)}
      />
      {toolsOpen && <McpToolsDialog name={server.name} tools={server.tools} onClose={() => setToolsOpen(false)} />}
    </>
  );
}

function GenericMcpRow({
  item,
  writable,
  busy,
  onToggle,
}: {
  item: McpExtensionItem;
  writable: boolean;
  busy: boolean;
  onToggle: (next: boolean) => void;
}) {
  const enabled = item.enabled !== false;
  return (
    <McpRow
      name={item.title}
      meta={
        <>
          <span>{item.transport ?? t`未知传输`}</span>
          {item.subtitle && <code className="ext-mcp-endpoint">{item.subtitle}</code>}
        </>
      }
      tags={item.scope ? <Tag soft>{item.scope}</Tag> : null}
      state={{ label: enabled ? t`已启用` : t`已停用`, attention: false }}
      enabled={enabled}
      busy={busy}
      onToggle={writable ? onToggle : undefined}
    />
  );
}

function matches(item: McpExtensionItem, needle: string, source: string): boolean {
  if (!needle) return true;
  const detail = item.detail;
  const endpoint = isClaudeMcp(detail)
    ? mcpEndpoint(detail)
    : isCodexMcp(detail)
      ? (detail.endpoint ?? '')
      : (item.endpoint ?? '');
  const tools = isCodexMcp(detail) ? detail.tools : (item.tools ?? []);
  return [item.title, endpoint, source, ...tools].some((value) => value.toLowerCase().includes(needle));
}

function groupRows(
  view: ModulePageProps['view'],
  group: ExtensionModuleGroup,
  needle: string,
  modules: ModulePageProps['modules'],
) {
  return view.items
    .filter((item): item is McpExtensionItem => isMcpItem(item) && (item.groupId ?? 'default') === group.id)
    .filter((item) => {
      const source = isClaudeMcp(item.detail) ? mcpSourceLabel(item.detail, []) : (item.scope ?? '');
      const display =
        isClaudeMcp(item.detail) && item.detail.scope === 'plugin'
          ? pluginNameFromModules(modules, item.detail.source)
          : source;
      return matches(item, needle, display);
    });
}

export function McpPage({
  view,
  backend,
  modules,
  readOnly,
  query,
  pending,
  onToggle,
  onWriteMcp,
  onRemoveMcp,
}: ModulePageProps) {
  const [editing, setEditing] = useState<CodexMcpServerInfo | null>(null);
  const groups = moduleGroups(view);
  const needle = query.trim().toLowerCase();
  const canToggle = moduleHasAction(view, 'toggle') && !readOnly;
  const canEdit = moduleHasAction(view, 'edit-mcp') && !readOnly;
  const total = view.items.filter(isMcpItem).length;

  const renderRow = (item: McpExtensionItem, group: ExtensionModuleGroup) => {
    const targetPath = group.path ?? null;
    const writable = canToggle && !group.readOnly;
    const detail = item.detail;
    if (isCodexMcp(detail)) {
      const busy = pending.has(requestKey('mcp', detail.name, 'user', null));
      return (
        <CodexMcpRow
          key={item.id}
          server={detail}
          writable={writable && canEdit}
          busy={busy}
          onToggle={(next) => onToggle({ kind: 'mcp', id: detail.name, enabled: next, scope: 'user' }, null)}
          onEdit={() => {
            if (detail.userConfig) setEditing(detail);
          }}
        />
      );
    }
    if (isClaudeMcp(detail)) {
      const source =
        detail.scope === 'plugin' ? pluginNameFromModules(modules, detail.source) : mcpSourceLabel(detail, []);
      return (
        <ClaudeMcpRow
          key={item.id}
          item={item}
          source={source}
          targetPath={targetPath}
          writable={writable}
          pending={pending}
          onToggle={onToggle}
        />
      );
    }
    const busyKey = requestKey('mcp', item.title, undefined, targetPath);
    return (
      <GenericMcpRow
        key={item.id}
        item={item}
        writable={writable}
        busy={pending.has(busyKey)}
        onToggle={(next) => onToggle({ kind: 'mcp', id: item.title, enabled: next }, targetPath)}
      />
    );
  };

  const editingServer = (() => {
    if (!editing) return null;
    const item = view.items.find(
      (entry): entry is McpExtensionItem =>
        isMcpItem(entry) && isCodexMcp(entry.detail) && entry.detail.name === editing.name,
    );
    return item && isCodexMcp(item.detail) ? item.detail : editing;
  })();

  return (
    <ExtPageScaffold>
      {view.error && (
        <div className="settings-hint cs-error">
          <span>{view.error.message}</span>
        </div>
      )}

      {total === 0 ? (
        <ExtEmpty title={t`暂无 MCP 服务器`} detail={t`在运行时的配置中添加。`} />
      ) : (
        groups.map((group) => {
          const items = groupRows(view, group, needle, modules);
          if (items.length === 0) return null;
          return (
            <section className="ext-section" key={group.id}>
              <ExtSectionHead title={extensionGroupLabel(group)} count={t`${items.length} 个服务器`} />
              <div className="ext-mcp-table">{items.map((item) => renderRow(item, group))}</div>
            </section>
          );
        })
      )}

      {total > 0 && groups.every((group) => groupRows(view, group, needle, modules).length === 0) && (
        <ExtEmpty title={t`暂无匹配的 MCP 服务器`} />
      )}

      {editing && editingServer && (
        <CodexMcpDialog
          backend={backend}
          server={editingServer}
          pending={pending}
          onSave={(config) => onWriteMcp(editing.name, config)}
          onRemove={() => onRemoveMcp(editing.name)}
          onClose={() => setEditing(null)}
        />
      )}
    </ExtPageScaffold>
  );
}
