import { useEffect, useState } from 'react';
import type { AgentBackend, CodexMcpServerInfo, McpConfigEntry, McpServerConfig } from '@hermit/protocol';
import { api } from '../../api';
import { ConfirmDialog } from '../ConfirmDialog';
import { Button } from '../ui/Button';
import { Dialog } from '../ui/Dialog';
import { Input } from '../ui/Input';
import { ScrollArea } from '../ui/ScrollArea';
import { Switch } from '../ui/Switch';
import { Textarea } from '../ui/Textarea';
import { PlusIcon, TrashIcon } from '../Icons';
import { t } from '@lingui/core/macro';
import { ExtDetailHead, errorMessage, mcpRemoveKey, mcpWriteKey } from './shared';

interface Props {
  backend: AgentBackend;
  server: CodexMcpServerInfo;
  pending: ReadonlySet<string>;
  onSave: (config: McpServerConfig) => Promise<boolean>;
  onRemove: () => Promise<boolean>;
  onClose: () => void;
}

/**
 * One existing MCP server's editor. The definition is read when the dialog
 * opens, not with the list: a command, URL or credential never rides along in
 * the cached rows. Credential values arrive as a placeholder; leaving one
 * untouched keeps the stored value, and deleting its row removes it.
 */
export function CodexMcpDialog({ backend, server, pending, onSave, onRemove, onClose }: Props) {
  const [config, setConfig] = useState<McpServerConfig | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [confirmRemove, setConfirmRemove] = useState(false);

  const [command, setCommand] = useState('');
  const [args, setArgs] = useState('');
  const [cwd, setCwd] = useState('');
  const [env, setEnv] = useState<McpConfigEntry[]>([]);
  const [envVars, setEnvVars] = useState('');
  const [url, setUrl] = useState('');
  const [headers, setHeaders] = useState<McpConfigEntry[]>([]);
  const [enabled, setEnabled] = useState(true);

  const saving = pending.has(mcpWriteKey(server.name));
  const removing = pending.has(mcpRemoveKey(server.name));

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    api
      .mcpServerConfig(backend, server.name, null)
      .then((next) => {
        if (cancelled) return;
        setConfig(next);
        setCommand(next.command ?? '');
        setArgs(next.args.join('\n'));
        setCwd(next.cwd ?? '');
        setEnv(next.env);
        setEnvVars(next.envVars.join('\n'));
        setUrl(next.url ?? '');
        setHeaders(next.httpHeaders);
        setEnabled(next.enabled);
      })
      .catch((cause) => {
        if (!cancelled) setError(errorMessage(cause, t`加载失败`));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [backend, server.name, attempt]);

  const isHttp = Boolean(config?.url);
  const title = server.name;

  const updateEntry = (
    entries: McpConfigEntry[],
    set: (next: McpConfigEntry[]) => void,
    index: number,
    patch: Partial<McpConfigEntry>,
  ) => {
    set(entries.map((entry, current) => (current === index ? { ...entry, ...patch } : entry)));
  };

  const save = async () => {
    if (!config) return;
    const next: McpServerConfig = {
      command: isHttp ? null : command.trim() || null,
      args: isHttp
        ? []
        : args
            .split('\n')
            .map((line) => line.trim())
            .filter(Boolean),
      env: isHttp ? [] : env.filter((entry) => entry.key.trim()),
      envVars: isHttp
        ? []
        : envVars
            .split('\n')
            .map((line) => line.trim())
            .filter(Boolean),
      cwd: isHttp ? null : cwd.trim() || null,
      url: isHttp ? url.trim() || null : null,
      httpHeaders: isHttp ? headers.filter((entry) => entry.key.trim()) : [],
      enabled,
    };
    if (!next.command && !next.url) {
      setError(t`启动命令和服务器地址至少填一个`);
      return;
    }
    setError(null);
    if (await onSave(next)) onClose();
  };

  const remove = async () => {
    if (await onRemove()) {
      setConfirmRemove(false);
      onClose();
    }
  };

  const entryRows = (
    entries: McpConfigEntry[],
    set: (next: McpConfigEntry[]) => void,
    keyLabel: string,
    valueLabel: string,
  ) => (
    <div className="ext-mcp-entries">
      {entries.map((entry, index) => (
        <div className="ext-mcp-entry" key={index}>
          <Input
            aria-label={keyLabel}
            placeholder={keyLabel}
            value={entry.key}
            onChange={(event) => updateEntry(entries, set, index, { key: event.target.value })}
          />
          <Input
            aria-label={valueLabel}
            placeholder={entry.redacted ? t`已隐藏，保持占位符则不修改` : valueLabel}
            value={entry.value}
            onChange={(event) => updateEntry(entries, set, index, { value: event.target.value, redacted: false })}
          />
          <Button
            variant="icon"
            aria-label={t`删除这一行`}
            onClick={() => set(entries.filter((_, current) => current !== index))}
          >
            <TrashIcon size={14} />
          </Button>
        </div>
      ))}
      <Button size="sm" onClick={() => set([...entries, { key: '', value: '', redacted: false }])}>
        <PlusIcon size={14} />
        {t`添加一行`}
      </Button>
    </div>
  );

  return (
    <>
      <Dialog className="ext-mcp-dialog" label={t`${title} MCP 服务器`} onClose={onClose}>
        <ExtDetailHead
          title={title}
          description={
            <>
              {isHttp ? t`HTTP 服务器` : t`本地命令`} · {t`修改会写入 Codex 的用户配置`}
            </>
          }
          actions={
            !loading && config ? (
              <Switch
                checked={enabled}
                disabled={saving}
                label={t`${enabled ? t`停用` : t`启用`} ${title}`}
                onChange={setEnabled}
              />
            ) : null
          }
          onClose={onClose}
        />

        {loading ? (
          <div className="costs-loading">
            <span className="costs-spinner" />
            {t`正在读取 MCP 配置…`}
          </div>
        ) : error && !config ? (
          <div className="costs-error" role="alert">
            <span>{error}</span>
            <Button size="sm" onClick={() => setAttempt((value) => value + 1)}>
              {t`重试`}
            </Button>
          </div>
        ) : config ? (
          <ScrollArea className="ext-mcp-form-scroll" scroll="auto">
            <div className="ext-mcp-form">
              {isHttp ? (
                <div className="ext-mcp-field">
                  <span>{t`服务器地址`}</span>
                  <Input
                    aria-label={t`服务器地址`}
                    value={url}
                    onChange={(event) => setUrl(event.target.value)}
                    spellCheck={false}
                  />
                </div>
              ) : (
                <>
                  <div className="ext-mcp-field">
                    <span>{t`启动命令`}</span>
                    <Input
                      aria-label={t`启动命令`}
                      value={command}
                      onChange={(event) => setCommand(event.target.value)}
                      spellCheck={false}
                    />
                  </div>
                  <div className="ext-mcp-field">
                    <span>{t`参数`}</span>
                    <Textarea
                      aria-label={t`参数`}
                      rows={3}
                      value={args}
                      placeholder={t`每行一个参数`}
                      onChange={(event) => setArgs(event.target.value)}
                      spellCheck={false}
                    />
                  </div>
                  <div className="ext-mcp-field">
                    <span>{t`工作目录`}</span>
                    <Input
                      aria-label={t`工作目录`}
                      value={cwd}
                      placeholder={t`留空则使用默认目录`}
                      onChange={(event) => setCwd(event.target.value)}
                      spellCheck={false}
                    />
                  </div>
                  <div className="ext-mcp-field">
                    <span>{t`环境变量`}</span>
                    {entryRows(env, setEnv, t`变量名`, t`值`)}
                  </div>
                  <div className="ext-mcp-field">
                    <span>{t`透传环境变量`}</span>
                    <Textarea
                      aria-label={t`透传环境变量`}
                      rows={2}
                      value={envVars}
                      placeholder={t`每行一个变量名，从运行时环境透传`}
                      onChange={(event) => setEnvVars(event.target.value)}
                      spellCheck={false}
                    />
                  </div>
                </>
              )}

              {isHttp && (
                <div className="ext-mcp-field">
                  <span>{t`HTTP 头`}</span>
                  {entryRows(headers, setHeaders, t`头名称`, t`值`)}
                </div>
              )}

              {[...env, ...headers].some((entry) => entry.redacted) && (
                <p className="ext-mcp-hint">{t`显示为 [redacted] 的值保持原样；删除该行才会移除它。`}</p>
              )}
              {error && (
                <p className="ext-mcp-hint cs-error" role="alert">
                  {error}
                </p>
              )}
            </div>
          </ScrollArea>
        ) : null}

        <div className="ext-mcp-dialog-actions">
          <Button variant="ghost" danger disabled={saving || removing} onClick={() => setConfirmRemove(true)}>
            {t`卸载`}
          </Button>
          <div className="ext-mcp-dialog-primary">
            <Button variant="ghost" onClick={onClose} disabled={saving || removing}>
              {t`取消`}
            </Button>
            <Button variant="primary" onClick={() => void save()} disabled={saving || removing || !config}>
              {saving ? t`保存中…` : t`保存`}
            </Button>
          </div>
        </div>
      </Dialog>

      <ConfirmDialog
        open={confirmRemove}
        title={t`卸载 ${title}？`}
        message={t`这条 MCP 服务器定义会从 Codex 用户配置中移除。`}
        confirmLabel={t`卸载`}
        danger
        busy={removing}
        onConfirm={() => void remove()}
        onClose={() => setConfirmRemove(false)}
      />
    </>
  );
}
