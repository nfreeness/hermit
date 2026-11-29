import { useEffect, useId, useRef, useState } from 'react';
import type { SystemPromptInfo, SystemPromptsResponse } from '@hermit/protocol';
import { api } from '../../api';
import { Button } from '../ui/Button';
import { Dialog } from '../ui/Dialog';
import { Input } from '../ui/Input';
import { Select } from '../ui/Select';
import { Textarea } from '../ui/Textarea';
import { PlusIcon, TrashIcon, XIcon } from '../Icons';
import { t } from '@lingui/core/macro';

interface Props {
  prompts: SystemPromptsResponse | null;
  /** Resolved default for a new conversation; never undefined. */
  defaultPromptId: string;
  onDefaultChange: (id: string) => void;
  /** Re-read the library after a write, instead of waiting for the broadcast. */
  onRefresh: () => void;
  onToast: (message: string) => void;
}

interface Draft {
  /** null creates; an id edits. */
  id: string | null;
  name: string;
  text: string;
}

const NAME_LIMIT = 80;
const TEXT_LIMIT = 64 * 1024;

function isBuiltin(id: string): boolean {
  return id === 'claude_code' || id === 'none';
}

/**
 * The prompt library and the new-conversation default.
 *
 * Editing or deleting a prompt only affects conversations created afterwards:
 * each conversation pins the resolved text when it starts, so its transcript
 * and cache prefix stay byte-identical. That is also why a prompt in use is not
 * protected from deletion — only the configured default is.
 */
export function SystemPromptsSection({ prompts, defaultPromptId, onDefaultChange, onRefresh, onToast }: Props) {
  const [draft, setDraft] = useState<Draft | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loadingText, setLoadingText] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState<SystemPromptInfo | null>(null);
  const titleId = useId();
  const nameRef = useRef<HTMLInputElement | null>(null);

  const userPrompts = prompts?.prompts.filter((prompt) => !prompt.builtin) ?? [];
  const corrupt = prompts?.corrupt === true;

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
      onToast(caught instanceof Error ? caught.message : String(caught));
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
      onToast(caught instanceof Error ? caught.message : String(caught));
      setConfirmDelete(null);
    } finally {
      setSaving(false);
    }
  };

  const missingDefault =
    prompts !== null && !isBuiltin(defaultPromptId) && !userPrompts.some((prompt) => prompt.id === defaultPromptId);
  const options = [
    { value: 'claude_code', label: t`Claude Code 默认` },
    { value: 'none', label: t`最小提示` },
    // The configured default can point at an id the library no longer has:
    // during corruption, or after the documented recovery replaces the file
    // with an empty library. Keep it visible and replaceable instead of
    // letting Select render a bare id.
    ...(missingDefault
      ? [
          {
            value: defaultPromptId,
            label: corrupt ? t`当前默认（提示词库不可用）` : t`当前默认（提示词已不存在）`,
          },
        ]
      : []),
    ...userPrompts.map((prompt) => ({ value: prompt.id, label: prompt.name || t`未命名提示词` })),
  ];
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
      {missingDefault && !corrupt && (
        <div className="settings-hint warning">
          <span>{t`默认提示词已不存在，新会话使用 Claude Code 默认；重新选择即可清除。`}</span>
        </div>
      )}

      <div className="settings-card">
        <div className="settings-row">
          <div className="settings-row-label">
            <div>{t`新会话默认`}</div>
            <p>{t`只影响之后新建的会话`}</p>
          </div>
          <Select
            value={defaultPromptId}
            options={options}
            onChange={onDefaultChange}
            label={t`新会话默认系统提示词`}
          />
        </div>
      </div>

      <div className="settings-subhead-row">
        <h3 className="settings-subhead">{t`自定义提示词`}</h3>
        <Button variant="primary" size="sm" onClick={openCreate} disabled={corrupt} aria-label={t`新建提示词`}>
          <PlusIcon size={14} />
          {t`新建`}
        </Button>
      </div>
      {!corrupt && prompts !== null && (
        <div className="settings-card">
          {userPrompts.length === 0 ? (
            <div className="settings-row">
              <div className="settings-row-label">
                <p>{t`还没有自定义提示词。`}</p>
              </div>
            </div>
          ) : (
            userPrompts.map((prompt) => {
              const isDefault = defaultPromptId === prompt.id;
              return (
                <div className="settings-row" key={prompt.id}>
                  <div className="settings-row-label">
                    <div>
                      {prompt.name || t`未命名提示词`}
                      {isDefault && <span className="cs-badge">{t`默认`}</span>}
                    </div>
                    {prompt.charCount !== undefined && <p>{t`${prompt.charCount} 个字符`}</p>}
                  </div>
                  <div className="settings-row-actions">
                    <Button size="sm" onClick={() => void openEdit(prompt)} disabled={loadingText}>
                      {t`编辑`}
                    </Button>
                    <Button
                      size="sm"
                      variant="icon"
                      aria-label={t`删除提示词`}
                      disabled={isDefault}
                      onClick={() => setConfirmDelete(prompt)}
                    >
                      <TrashIcon size={15} />
                    </Button>
                  </div>
                </div>
              );
            })
          )}
        </div>
      )}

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
          <p className="prompt-dialog-hint">{t`替换 Claude Code 的默认系统提示词，需自行包含工具与行为说明。`}</p>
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
          <p className="confirm-message">{t`删除「${deletingName}」？已创建的对话不受影响。`}</p>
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
