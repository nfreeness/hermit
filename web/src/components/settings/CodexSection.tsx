import { useCallback, useEffect, useRef, useState } from 'react';
import type { CodexConfigField, ExtensionConfigSnapshot } from '@hermit/protocol';
import { api, ApiError } from '../../api';
import { Switch } from '../ui/Switch';
import { Input } from '../ui/Input';
import { Select } from '../ui/Select';
import {
  BrainIcon,
  ChevronDown,
  InfoIcon,
  RefreshIcon,
  SettingsIcon,
  ShieldIcon,
  SlidersHorizontalIcon,
  WarningIcon,
} from '../Icons';
import { t } from '@lingui/core/macro';

interface Props {
  /** Active project; Codex resolves project layers against it. */
  cwd?: string | null;
  /** Bumped when another client changes settings. */
  revision?: number;
}

type FieldValue = string | number | boolean;

interface FieldMeta {
  label: string;
  desc?: string;
}

/** The editable keys in the words the settings page uses, not their TOML names. */
const FIELD_META: Record<string, FieldMeta> = {
  model: { label: t`默认模型`, desc: t`会话默认使用的模型` },
  model_provider: { label: t`模型供应商`, desc: t`模型请求使用的 provider` },
  review_model: { label: t`审查模型`, desc: t`代码审查使用的模型` },
  model_reasoning_effort: { label: t`推理强度`, desc: t`支持 effort 的模型生效` },
  model_reasoning_summary: { label: t`推理摘要`, desc: t`思考过程摘要的详细程度` },
  model_verbosity: { label: t`输出详细度`, desc: t`模型回答的篇幅` },
  service_tier: { label: t`服务等级`, desc: t`请求使用的服务层级` },
  oss_provider: { label: t`开源模型供应商`, desc: t`本地或自建 provider 的名称` },
  approval_policy: { label: t`审批策略`, desc: t`命令执行前的确认要求` },
  sandbox_mode: { label: t`沙盒模式`, desc: t`命令的文件系统与网络隔离` },
  model_context_window: { label: t`上下文窗口`, desc: t`模型可用的 Token 上限` },
  model_auto_compact_token_limit: { label: t`自动压缩阈值`, desc: t`达到后自动压缩上下文` },
  tool_output_token_limit: { label: t`工具输出上限`, desc: t`单次工具结果保留的 Token` },
  web_search: { label: t`网页搜索`, desc: t`是否允许模型搜索网页` },
  include_environment_context: { label: t`环境上下文`, desc: t`把环境信息一并发送给模型` },
  'analytics.enabled': { label: t`分析数据上报`, desc: t`允许向 OpenAI 发送使用分析数据；默认关闭` },
  check_for_update_on_startup: { label: t`启动时检查更新`, desc: t`启动时向 Codex 查询新版本` },
};

interface FieldGroup {
  id: string;
  title: string;
  desc: string;
  icon: typeof InfoIcon;
  keys: string[];
}

const FIELD_GROUPS: FieldGroup[] = [
  {
    id: 'model',
    title: t`模型与推理`,
    desc: t`默认模型、推理强度与服务层级。`,
    icon: BrainIcon,
    keys: [
      'model',
      'model_provider',
      'review_model',
      'model_reasoning_effort',
      'model_reasoning_summary',
      'model_verbosity',
      'service_tier',
      'oss_provider',
    ],
  },
  {
    id: 'approval',
    title: t`权限与沙盒`,
    desc: t`命令执行前的审批与隔离方式。`,
    icon: ShieldIcon,
    keys: ['approval_policy', 'sandbox_mode'],
  },
  {
    id: 'context',
    title: t`上下文与工具`,
    desc: t`上下文上限、压缩与工具输出。`,
    icon: SlidersHorizontalIcon,
    keys: [
      'model_context_window',
      'model_auto_compact_token_limit',
      'tool_output_token_limit',
      'web_search',
      'include_environment_context',
    ],
  },
  {
    id: 'app',
    title: t`应用`,
    desc: t`分析数据上报与启动更新检查。`,
    icon: SettingsIcon,
    keys: ['analytics.enabled', 'check_for_update_on_startup'],
  },
];

const OTHER_GROUP = {
  id: 'other',
  title: t`其他`,
  desc: t`未归类的可编辑项。`,
  icon: InfoIcon,
  keys: [] as string[],
};

function fieldValueOf(field: CodexConfigField): FieldValue {
  return field.value;
}

function sameValue(field: CodexConfigField, draft: FieldValue | undefined): boolean {
  return draft === undefined || draft === fieldValueOf(field);
}

/** Text, number and boolean controls for the settings the page may write. */
function ConfigFieldControl({
  field,
  value,
  label,
  disabled,
  onChange,
}: {
  field: CodexConfigField;
  value: FieldValue;
  label: string;
  disabled: boolean;
  onChange: (next: FieldValue) => void;
}) {
  if (field.type === 'boolean') {
    return <Switch checked={value === true} disabled={disabled} label={label} onChange={(next) => onChange(next)} />;
  }
  if (field.options) {
    return (
      <div className="codex-config-select">
        <Select
          value={String(value)}
          options={field.options.map((option) => ({ value: option, label: option }))}
          label={label}
          disabled={disabled}
          onChange={(next) => onChange(next)}
        />
      </div>
    );
  }
  return (
    <Input
      className="settings-field codex-config-control"
      type={field.type === 'number' ? 'number' : 'text'}
      value={String(value)}
      disabled={disabled}
      aria-label={label}
      onChange={(event) =>
        onChange(
          field.type === 'number' ? (event.target.value === '' ? NaN : Number(event.target.value)) : event.target.value,
        )
      }
    />
  );
}

/**
 * Codex's settings, structured both ways.
 *
 * The runtime owns `config.toml`; this page asks it for the effective view and
 * writes back only the scalar keys it already shows, through
 * `config/batchWrite`. Every save is one batch with the version the page read,
 * so an external edit in between is a conflict instead of being overwritten.
 * Credential-shaped and non-scalar entries stay read-only in the list below.
 */
export function CodexSection({ cwd = null, revision = 0 }: Props) {
  const [snapshot, setSnapshot] = useState<ExtensionConfigSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [draft, setDraft] = useState<Record<string, FieldValue>>({});
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ kind: 'error' | 'notice'; text: string } | null>(null);
  const [query, setQuery] = useState('');
  const [openGroups, setOpenGroups] = useState<Record<string, boolean>>({ model: true });
  const seq = useRef(0);

  const load = useCallback(async () => {
    const current = ++seq.current;
    setLoading(true);
    try {
      const next = await api.extensionConfig('codex', cwd);
      if (current === seq.current) {
        setSnapshot(next);
        setDraft({});
      }
    } catch {
      if (current === seq.current) {
        setSnapshot({
          backend: 'codex',
          available: false,
          unavailableReason: t`读取 Codex 配置失败`,
          readOnly: true,
          config: null,
          generatedAt: new Date().toISOString(),
          timeZone: 'local',
        });
      }
    } finally {
      if (current === seq.current) setLoading(false);
    }
  }, [cwd]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (revision > 0) void load();
  }, [revision]);

  const config = snapshot?.config ?? null;
  const userLayer = config?.layers.find((layer) => layer.type === 'user') ?? null;
  const fields = config?.fields ?? [];
  const writable = snapshot?.available === true && snapshot.readOnly === false && config !== null;
  const changed = fields.filter((field) => !sameValue(field, draft[field.key]));
  const canSave = writable && changed.length > 0 && !saving;

  const knownKeys = new Set(FIELD_GROUPS.flatMap((group) => group.keys));
  const groupedFields = FIELD_GROUPS.map((group) => ({
    ...group,
    fields: fields.filter((field) => group.keys.includes(field.key)),
  }));
  const otherFields = fields.filter((field) => !knownKeys.has(field.key));
  if (otherFields.length > 0) groupedFields.push({ ...OTHER_GROUP, fields: otherFields });
  const normalizedQuery = query.trim().toLowerCase();
  const visibleGroups = groupedFields
    .map((group) => ({
      ...group,
      fields: group.fields.filter((field) => {
        if (!normalizedQuery) return true;
        const meta = FIELD_META[field.key];
        return (
          field.key.toLowerCase().includes(normalizedQuery) ||
          (meta?.label.toLowerCase().includes(normalizedQuery) ?? false) ||
          (meta?.desc?.toLowerCase().includes(normalizedQuery) ?? false)
        );
      }),
    }))
    .filter((group) => group.fields.length > 0);
  const groupOpen = (id: string) => normalizedQuery !== '' || (openGroups[id] ?? false);

  const save = async () => {
    if (!config || changed.length === 0) return;
    const edits = changed.map((field) => ({
      key: field.key,
      value: draft[field.key] ?? fieldValueOf(field),
    }));
    if (edits.some((edit) => typeof edit.value === 'number' && !Number.isFinite(edit.value))) {
      setMessage({ kind: 'error', text: t`请输入有效的数字` });
      return;
    }
    setSaving(true);
    setMessage(null);
    try {
      const result = await api.writeExtensionConfig({
        backend: 'codex',
        cwd,
        expectedVersion: config.version,
        edits,
      });
      setSnapshot(result.config);
      setDraft({});
      if (result.status === 'okOverridden') {
        setMessage({ kind: 'notice', text: t`已写入用户配置，但有更高层的配置覆盖了它们。` });
      } else {
        setMessage({ kind: 'notice', text: t`已保存` });
      }
    } catch (cause) {
      if (cause instanceof ApiError && cause.body?.code === 'config_version_conflict') {
        setMessage({
          kind: 'error',
          text: t`配置文件已被外部修改，这次没有写入。刷新后再试。`,
        });
        // Re-read so the next save builds on the version that is actually on
        // disk; the failed write did not touch it.
        await load();
      } else {
        setMessage({
          kind: 'error',
          text: cause instanceof Error ? cause.message : t`保存失败`,
        });
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="settings-section">
      <header className="settings-section-head">
        <h2>Codex</h2>
        <p>{t`查看 Codex 运行时的配置，并修改下面这些常用项。`}</p>
      </header>

      <div className="cs-toolbar">
        <span className="cs-scope-label">{t`用户配置`}</span>
        <div className="cs-toolbar-actions">
          <Input
            className="cs-search"
            value={query}
            placeholder={t`搜索设置`}
            aria-label={t`搜索 Codex 设置`}
            onChange={(event) => setQuery(event.target.value)}
          />
          <button type="button" className="btn-ghost small" onClick={() => void load()}>
            <RefreshIcon size={14} />
            {t`刷新`}
          </button>
          {writable && fields.length > 0 && (
            <button type="button" className="btn-primary small" disabled={!canSave} onClick={() => void save()}>
              {saving ? t`保存中…` : t`保存`}
            </button>
          )}
          {changed.length > 0 && <span className="codex-config-pending">{t`${changed.length} 项待保存`}</span>}
        </div>
      </div>

      <p className="cs-scope-hint">
        <code className="cs-raw-path">{userLayer?.file ?? '~/.codex/config.toml'}</code>
        {` · `}
        {userLayer ? t`文件已存在` : t`文件尚未创建`}
        {fields.length > 0 ? t`，已设置 ${fields.length} 项` : ''}
      </p>

      {message && (
        <div className={`settings-hint${message.kind === 'error' ? ' cs-error' : ''}`}>
          {message.kind === 'error' ? <WarningIcon size={14} /> : <InfoIcon size={14} />}
          <span>{message.text}</span>
        </div>
      )}

      {loading && !snapshot ? (
        <div className="settings-empty">
          <span className="settings-empty-icon">
            <RefreshIcon size={18} />
          </span>
          <div>
            <strong>{t`正在读取 Codex 配置…`}</strong>
            <p>{t`配置由 Codex 运行时解析；这里只展示结果。`}</p>
          </div>
        </div>
      ) : !snapshot?.available ? (
        <div className="settings-hint cs-error">
          <WarningIcon size={14} />
          <span>{snapshot?.unavailableReason ?? t`Codex 暂时不可用`}</span>
        </div>
      ) : config ? (
        <>
          {visibleGroups.map((group) => {
            const Icon = group.icon;
            const open = groupOpen(group.id);
            return (
              <section className="cs-group" key={group.id}>
                <button
                  type="button"
                  className={`cs-group-head ${open ? 'open' : ''}`}
                  aria-expanded={open}
                  onClick={() => setOpenGroups((current) => ({ ...current, [group.id]: !open }))}
                >
                  <span className="cs-group-icon">
                    <Icon size={18} />
                  </span>
                  <span className="cs-group-title">
                    <strong>{group.title}</strong>
                    <span>{group.desc}</span>
                  </span>
                  <ChevronDown size={16} className="cs-group-chevron" />
                </button>
                {open && (
                  <div className="cs-group-body">
                    {group.fields.map((field) => {
                      const meta = FIELD_META[field.key] ?? { label: field.key };
                      return (
                        <div className="settings-row cs-row codex-config-field" key={field.key}>
                          <div className="settings-row-label">
                            <div>{meta.label}</div>
                            {meta.desc && <p>{meta.desc}</p>}
                          </div>
                          <div className={`cs-control ${saving ? 'cs-control-blocked' : ''}`}>
                            <div className="cs-control-inner">
                              <ConfigFieldControl
                                field={field}
                                value={draft[field.key] ?? fieldValueOf(field)}
                                label={meta.label}
                                disabled={saving}
                                onChange={(next) => setDraft((entries) => ({ ...entries, [field.key]: next }))}
                              />
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>
            );
          })}

          {normalizedQuery !== '' && visibleGroups.length === 0 && (
            <div className="settings-empty cs-no-results">
              <span className="settings-empty-icon">
                <InfoIcon size={18} />
              </span>
              <div>
                <strong>{t`暂无匹配的设置项`}</strong>
                <p>{t`换一个关键词试试。`}</p>
              </div>
            </div>
          )}
        </>
      ) : null}

      <div className="settings-hint">
        <InfoIcon size={14} />
        <span>
          {t`修改先暂存，点「保存」写入用户配置文件。`}
          {cwd ? t`项目层的配置按当前选中的项目解析。` : t`选择项目后可查看项目层配置。`}
        </span>
      </div>
    </div>
  );
}
