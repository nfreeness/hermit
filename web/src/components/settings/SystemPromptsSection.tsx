import { useEffect, useId, useRef, useState } from 'react';
import type { AgentBackend, AgentBackendInfo, SystemPromptInfo, SystemPromptsResponse } from '@hermit/protocol';
import { api } from '../../api';
import { Button } from '../ui/Button';
import { Dialog } from '../ui/Dialog';
import { Input } from '../ui/Input';
import { Textarea } from '../ui/Textarea';
import { PlusIcon, TrashIcon, XIcon } from '../Icons';
import { RowMenu } from '../ui/RowMenu';
import type { ToastNotify } from '../ui/Toast';
import { SettingPicker } from './SettingRows';
import { backendName } from '../../utils/backend';
import { builtinPromptChoices, builtinPromptId, isBuiltinPromptId } from '../../utils/prompts';
import { t } from '@lingui/core/macro';

interface Props {
  prompts: SystemPromptsResponse | null;
  /** Runtimes this build knows; one default row each. */
  backends: AgentBackendInfo[];
  /** Configured default per runtime; an absent key uses that runtime's builtin. */
  defaultPromptIds: Partial<Record<AgentBackend, string>>;
  onDefaultChange: (backend: AgentBackend, id: string) => void;
  /** Re-read the library after a write, instead of waiting for the broadcast. */
  onRefresh: () => void;
  onToast: ToastNotify;
}

interface Draft {
  /** null creates; an id edits. */
  id: string | null;
  name: string;
  text: string;
}

const NAME_LIMIT = 80;
const TEXT_LIMIT = 64 * 1024;

/**
 * The prompt library and the new-conversation defaults.
 *
 * The library is shared by every runtime, but the builtin rows and the default
 * are per backend: Claude Code's preset is not a Codex value, and Codex's
 * runtime default is not Claude's. Editing or deleting a prompt only affects
 * conversations created afterwards: each conversation pins the resolved text
 * when it starts, so its transcript and cache prefix stay byte-identical. That
 * is also why a prompt in use is not protected from deletion — only the
 * configured defaults are.
 */
export function SystemPromptsSection({
  prompts,
  backends,
  defaultPromptIds,
  onDefaultChange,
  onRefresh,
  onToast,
}: Props) {
  const [draft, setDraft] = useState<Draft | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loadingText, setLoadingText] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState<SystemPromptInfo | null>(null);
  const titleId = useId();
  const nameRef = useRef<HTMLInputElement | null>(null);

  const userPrompts = prompts?.prompts.filter((prompt) => !prompt.builtin) ?? [];
  const corrupt = prompts?.corrupt === true;
  // Before `/api/backends` answers (or if it fails) keep the one runtime the
  // library was built around; the section must stay usable.
  const backendList: AgentBackend[] = backends.length > 0 ? backends.map((info) => info.backend) : ['claude-code'];
  // An empty list is "not answered yet", not "no runtime declares a builtin",
  // so the helpers fall back to the Claude Code baseline until it arrives.
  const knownBackends = backends.length > 0 ? backends : null;

  useEffect(() => {
    if (!draft) return;
    setError(null);
    const timer = window.setTimeout(() => nameRef.current?.focus(), 20);
    return () => window.clearTimeout(timer);
  }, [draft?.id]);

  const openCreate = () => setDraft({ id: null, name: '', text: '' });

  const openEdit = async (prompt: SystemPromptInfo) => {
    setLoadingText(true);
    try {
      // The list carries metadata only; the text is fetched when editing.
      const detail = await api.systemPrompt(prompt.id);
      setDraft({ id: detail.id, name: detail.name ?? '', text: detail.text });
    } catch (caught) {
      onToast(caught instanceof Error ? caught.message : String(caught), { tone: 'error' });
    } finally {
      setLoadingText(false);
    }
  };

  const save = async () => {
    if (!draft) return;
    const name = draft.name.trim();
    if (!name) {
      setError(t`提示词名称不能为空`);
      return;
    }
    if (name.length > NAME_LIMIT) {
      setError(t`提示词名称不能超过 ${NAME_LIMIT} 个字符`);
      return;
    }
    if (!draft.text.trim()) {
      setError(t`提示词内容不能为空`);
      return;
    }
    if (new TextEncoder().encode(draft.text).byteLength > TEXT_LIMIT) {
      setError(t`提示词内容不能超过 64 KiB`);
      return;
    }
    setSaving(true);
    try {
      if (draft.id) await api.updateSystemPrompt(draft.id, { name, text: draft.text });
      else await api.createSystemPrompt({ name, text: draft.text });
      setDraft(null);
      onRefresh();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setSaving(false);
    }
  };

  const remove = async () => {
    if (!confirmDelete) return;
    setSaving(true);
    try {
      await api.deleteSystemPrompt(confirmDelete.id);
      setConfirmDelete(null);
      onRefresh();
    } catch (caught) {
      onToast(caught instanceof Error ? caught.message : String(caught), { tone: 'error' });
      setConfirmDelete(null);
    } finally {
      setSaving(false);
    }
  };

  const backendDefaults = backendList.map((backend) => {
    const builtins = builtinPromptChoices(knownBackends, backend);
    const defaultId = defaultPromptIds[backend] ?? builtinPromptId(knownBackends, backend);
    // The configured default can point at an id the library no longer has:
    // during corruption, or after the documented recovery replaces the file
    // with an empty library. Keep it visible and replaceable instead of
    // letting Select render a bare id.
    const known =
      builtins.some((choice) => choice.id === defaultId) || userPrompts.some((prompt) => prompt.id === defaultId);
    const options = [
      ...builtins.map((choice) => ({ value: choice.id, label: choice.name })),
      ...(prompts !== null && !known
        ? [
            {
              value: defaultId,
              label: corrupt ? t`当前默认（提示词库不可用）` : t`当前默认（提示词已不存在）`,
            },
          ]
        : []),
      ...userPrompts.map((prompt) => ({ value: prompt.id, label: prompt.name || t`未命名提示词` })),
    ];
    return { backend, defaultId, options };
  });
  const missingDefaults =
    prompts === null || corrupt
      ? []
      : backendList.filter((backend) => {
          const configured = defaultPromptIds[backend];
          return (
            configured !== undefined &&
            !isBuiltinPromptId(knownBackends, configured) &&
            !userPrompts.some((prompt) => prompt.id === configured)
          );
        });
  const missingNames = missingDefaults.map((backend) => backendName(backend)).join('、');
  const deletingName = confirmDelete?.name || t`未命名提示词`;

  return (
    <div className="settings-section">
      <header className="settings-section-head">
        <h2>{t`系统提示词`}</h2>
      </header>

      {corrupt && (
        <div className="settings-hint warning">
          <span>{t`提示词库已损坏，编辑已暂停。修复 system-prompts.json 后重启。`}</span>
        </div>
      )}
      {missingDefaults.length > 0 && (
        <div className="settings-hint warning">
          <span>{t`${missingNames} 的默认提示词已不存在，将使用内置默认；重新选择即可清除。`}</span>
        </div>
      )}

      <h3 className="settings-subhead">{t`默认提示词`}</h3>
      <div className="settings-card">
        {backendDefaults.map(({ backend, defaultId, options }) => (
          <SettingPicker
            key={backend}
            label={t`${backendName(backend)} 默认提示词`}
            description={t`只影响之后新建的会话`}
            value={defaultId}
            options={options}
            onChange={(id) => onDefaultChange(backend, id)}
          />
        ))}
      </div>

      <div className="settings-subhead-row">
        <h3 className="settings-subhead">{t`自定义提示词`}</h3>
        <Button variant="primary" size="sm" onClick={openCreate} disabled={corrupt}>
          <PlusIcon size={15} />
          {t`新建提示词`}
        </Button>
      </div>
      <div className="settings-card">
        {!corrupt &&
          prompts !== null &&
          (userPrompts.length === 0 ? (
            <div className="settings-row">
              <div className="settings-row-label">
                <p>{t`还没有自定义提示词。`}</p>
              </div>
            </div>
          ) : (
            userPrompts.map((prompt) => {
              const isDefault = Object.values(defaultPromptIds).includes(prompt.id);
              const promptName = prompt.name || t`未命名提示词`;
              return (
                <div className="settings-row settings-open-row" key={prompt.id}>
                  <button
                    type="button"
                    className="settings-open-button"
                    disabled={loadingText}
                    onClick={() => void openEdit(prompt)}
                  >
                    <span className="settings-row-label">
                      <span className="settings-row-title">
                        {promptName}
                        {isDefault && <span className="cs-badge">{t`默认`}</span>}
                      </span>
                      {prompt.charCount !== undefined && (
                        <span className="settings-row-desc">{t`${prompt.charCount} 个字符`}</span>
                      )}
                    </span>
                  </button>
                  <RowMenu
                    label={t`${promptName} 的更多操作`}
                    items={[
                      {
                        key: 'delete',
                        label: t`删除`,
                        icon: <TrashIcon size={16} />,
                        danger: true,
                        disabled: isDefault,
                        onSelect: () => setConfirmDelete(prompt),
                      },
                    ]}
                  />
                </div>
              );
            })
          ))}
      </div>

      {draft && (
        <Dialog
          aria-labelledby={titleId}
          scrimClassName="confirm-scrim"
          className="confirm-dialog prompt-dialog"
          initialFocus={nameRef}
          onClose={() => setDraft(null)}
        >
          <div className="confirm-head">
            <h2 id={titleId}>{draft.id ? t`编辑提示词` : t`新建提示词`}</h2>
            <Button variant="icon" onClick={() => setDraft(null)} aria-label={t`关闭`}>
              <XIcon size={17} />
            </Button>
          </div>
          <Input
            ref={nameRef}
            value={draft.name}
            maxLength={NAME_LIMIT}
            placeholder={t`名称`}
            aria-label={t`提示词名称`}
            onChange={(event) => {
              setDraft({ ...draft, name: event.target.value });
              setError(null);
            }}
          />
          <p className="prompt-dialog-hint">{t`替换运行时的默认系统提示词，需自行包含工具与行为说明。`}</p>
          <Textarea
            className="prompt-dialog-text"
            value={draft.text}
            maxLength={TEXT_LIMIT}
            placeholder={t`系统提示词正文`}
            aria-label={t`系统提示词正文`}
            spellCheck={false}
            onChange={(event) => {
              setDraft({ ...draft, text: event.target.value });
              setError(null);
            }}
          />
          {error && <p className="settings-hint warning">{error}</p>}
          <div className="confirm-actions">
            <Button onClick={() => setDraft(null)}>{t`取消`}</Button>
            <Button variant="primary" onClick={() => void save()} disabled={saving}>
              {saving ? t`保存中…` : t`保存`}
            </Button>
          </div>
        </Dialog>
      )}

      {confirmDelete && (
        <Dialog
          aria-labelledby={`${titleId}-delete`}
          scrimClassName="confirm-scrim"
          className="confirm-dialog"
          onClose={() => setConfirmDelete(null)}
        >
          <div className="confirm-head">
            <h2 id={`${titleId}-delete`}>{t`删除提示词`}</h2>
          </div>
          <p className="confirm-message">{t`删除「${deletingName}」？已创建的会话不受影响。`}</p>
          <div className="confirm-actions">
            <Button onClick={() => setConfirmDelete(null)}>{t`取消`}</Button>
            <Button variant="primary" danger onClick={() => void remove()} disabled={saving}>
              {t`删除`}
            </Button>
          </div>
        </Dialog>
      )}
    </div>
  );
}
