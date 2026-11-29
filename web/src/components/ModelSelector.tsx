import { useEffect, useMemo, useRef, useState } from 'react';
import type { EffortLevel, ModelInfo, SessionPromptSummary, SystemPromptInfo } from '@hermit/protocol';
import { CheckIcon, ChevronDown, ChevronRight, LockIcon } from './Icons';
import { useOverlayBack } from '../utils/overlayBack';
import { effortOptions, resolveEffort } from '../utils/effort';
import { modelSubtitle } from '../utils/model-description';
import { t } from '@lingui/core/macro';
import { PopoverLayer } from './ui/PopoverLayer';
import { Tip } from './ui/Tooltip';
import { isInsideFloatingLayer } from './ui/floatingLayers';

/** Claude Code's own "default" entry, which Hermit's no-override row stands for. */
const DEFAULT_MODEL_VALUE = 'default';

/** Slot aliases whose display name is replaced by a concrete model id. */
const SLOT_LABELS: Partial<Record<string, string>> = {
  opus: 'Opus',
  sonnet: 'Sonnet',
  haiku: 'Haiku',
  fable: 'Fable',
};

/** Short lists are faster to scan than to filter; only bind the search field
 * once the popover has enough rows to make it useful. */
const SEARCH_MIN_MODELS = 8;

const isDefaultEntry = (model: ModelInfo) => model.value === DEFAULT_MODEL_VALUE;

/**
 * The slot a model entry stands for, when its name no longer says it. Claude
 * Code replaces `Opus` with the concrete model id once a custom model fills
 * the slot; a stock subscription's `Opus` needs no label.
 */
function slotName(model: ModelInfo): string | null {
  const slot = SLOT_LABELS[model.value];
  if (typeof slot !== 'string') return null;
  return (model.displayName || model.value).toLowerCase().startsWith(slot.toLowerCase()) ? null : slot;
}

/** Row and chip text: the slot first, then the model's own name. */
function modelLabel(model: ModelInfo): string {
  const name = model.displayName || model.value;
  const slot = slotName(model);
  return slot ? `${slot} · ${name}` : name;
}

/** The search rule, shared by the model rows and the default row. */
function matchesQuery(model: ModelInfo, query: string): boolean {
  return Boolean(
    modelLabel(model).toLowerCase().includes(query) ||
      model.value.toLowerCase().includes(query) ||
      model.resolvedModel?.toLowerCase().includes(query) ||
      modelSubtitle(model.description)?.toLowerCase().includes(query),
  );
}

interface Props {
  models: ModelInfo[];
  value: string | null;
  effective?: string | null;
  /** User's preferred effort; null means "do not override the CLI default". */
  effort: EffortLevel | null;
  /** What the running CLI actually applies, when it has reported it. */
  effectiveEffort?: EffortLevel | null;
  running?: boolean;
  refreshing?: boolean;
  /** The prompt fixed into this conversation, when the backend records one. */
  prompt?: SessionPromptSummary;
  /** User-defined prompts (builtins excluded). */
  prompts: SystemPromptInfo[];
  /**
   * A created conversation cannot switch prompts: the text is already pinned
   * into its transcript, and changing it would invalidate the cached prefix.
   */
  promptLocked: boolean;
  onPromptChange: (id: string) => void;
  onManagePrompts: () => void;
  onToast: (message: string) => void;
  onChange: (value: string | null) => void;
  onEffortChange: (value: EffortLevel | null) => void;
  onRefresh: () => void;
}

export function ModelSelector({
  models,
  value,
  effective,
  effort,
  effectiveEffort,
  running,
  refreshing,
  prompt,
  prompts,
  promptLocked,
  onPromptChange,
  onManagePrompts,
  onToast,
  onChange,
  onEffortChange,
  onRefresh,
}: Props) {
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<'root' | 'prompts' | 'models' | 'effort'>('root');
  const [query, setQuery] = useState('');
  const ref = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  // A floating menu on a phone: back returns to the root list, then closes.
  // Register only the visible view so each back step gets its own guard entry.
  useOverlayBack(open && view === 'root', () => setOpen(false));
  useOverlayBack(open && view !== 'root', () => setView('root'));
  const showSearch = models.length >= SEARCH_MIN_MODELS;
  const queryText = showSearch ? query.trim().toLowerCase() : '';
  const searched = useMemo(() => {
    // The CLI's `default` entry and Hermit's own no-override row are the same
    // choice; the row below renders the CLI's wording once, so it is not listed
    // again here.
    const list = models.filter((model) => !isDefaultEntry(model));
    if (!queryText) return list;
    return list.filter((model) => matchesQuery(model, queryText));
  }, [models, queryText]);

  useEffect(() => {
    if (!open) return;
    const onPointer = (event: PointerEvent) => {
      if (ref.current?.contains(event.target as Node) || isInsideFloatingLayer(event.target)) return;
      setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (view !== 'root') setView('root');
      else setOpen(false);
    };
    document.addEventListener('pointerdown', onPointer);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onPointer);
      document.removeEventListener('keydown', onKey);
    };
  }, [open, view]);

  // A closed popover starts fresh: a leftover filter or sub-view would hide
  // rows the next time it opens.
  useEffect(() => {
    if (!open) {
      setQuery('');
      setView('root');
    }
  }, [open]);

  // If the list shrinks below the search threshold while open, drop the filter
  // with the field so a later expansion cannot hide rows unexpectedly.
  useEffect(() => {
    if (!showSearch) setQuery('');
  }, [showSearch]);

  const selected = models.find((model) => model.value === value);
  const effectiveModel = effective
    ? models.find(
        (model) =>
          !isDefaultEntry(model) &&
          (model.value === effective || model.resolvedModel === effective || model.displayName === effective),
      )
    : undefined;
  // Claude Code's `default` entry says the same thing as Hermit's no-override
  // row. Show it once, with the CLI's own wording, so a stock subscription
  // keeps the familiar "Default (recommended)" and a custom model does not
  // produce two default rows.
  const defaultEntry = models.find(isDefaultEntry);
  // Capabilities belong to the model that will actually run: an explicit pick,
  // otherwise the model the CLI resolved, otherwise the default row's own
  // report. A default model often reports nothing, so `effortOptions` then
  // keeps every level visible instead of hiding the whole control.
  const capabilityModel =
    (selected && !isDefaultEntry(selected) ? selected : undefined) ?? effectiveModel ?? defaultEntry;
  const levels = effortOptions(capabilityModel);
  const levelsReported = Boolean(capabilityModel?.supportedEffortLevels?.length);
  const capabilityIsDefault = !capabilityModel || capabilityModel === defaultEntry;
  const showEffort = levels.length > 0;
  // Effort levels stay in English across locales: they are the values `/effort`
  // and the provider APIs use, so low / medium / high / xhigh / max are not
  // translated.
  const effortName = (level: EffortLevel): string => level;
  // While a run is live the applied value wins, including an applied `null`;
  // between runs the user's pick wins so a just-chosen level does not flicker
  // back to the previous turn's applied value.
  const knownEffort = running
    ? effectiveEffort !== undefined
      ? effectiveEffort
      : effort
    : (effort ?? (effectiveEffort !== undefined ? effectiveEffort : undefined));
  const effortText = showEffort ? (knownEffort ? effortName(knownEffort) : t`默认`) : null;
  const effortUnsupported = effort !== null && !levels.includes(effort);
  const effortPreview = resolveEffort(effort, levels);
  const appliedDiffers =
    running && effectiveEffort !== undefined && effectiveEffort !== (effort ?? null) && effectiveEffort !== null;
  const defaultSelected = !value || value === DEFAULT_MODEL_VALUE;
  const defaultName = defaultEntry?.displayName || t`默认模型`;
  const effectiveLabel = effective && effective !== DEFAULT_MODEL_VALUE ? effective : null;
  // Hermit's own row, so its description follows the UI language rather than
  // the CLI's English wording.
  const defaultDescription = t`使用 Claude Code 自身配置${effectiveLabel ? t`（当前 ${effectiveLabel}）` : ''}`;
  const defaultMatches =
    !queryText ||
    t`默认模型`.includes(queryText) ||
    (defaultEntry
      ? matchesQuery(defaultEntry, queryText)
      : defaultName.toLowerCase().includes(queryText) || defaultDescription.toLowerCase().includes(queryText));
  const label = value
    ? value === DEFAULT_MODEL_VALUE
      ? defaultName
      : selected
        ? modelLabel(selected)
        : value
    : effectiveModel
      ? modelLabel(effectiveModel)
      : (effectiveLabel ?? defaultName);
  const promptLabel = !prompt
    ? t`Claude Code 默认`
    : prompt.kind === 'none'
      ? t`最小提示`
      : prompt.kind === 'preset'
        ? prompt.name || t`Claude Code 默认`
        : prompt.name || t`自定义提示词`;
  const promptEntries: { id: string; name: string; description?: string }[] = [
    { id: 'claude_code', name: t`Claude Code 默认`, description: t`与直接用 Claude Code 时一致` },
    { id: 'none', name: t`最小提示`, description: t`只发送最小系统提示` },
    ...prompts
      .filter((entry) => !entry.builtin)
      .map((entry) => ({
        id: entry.id,
        name: entry.name || t`未命名提示词`,
        description: entry.charCount !== undefined ? t`${entry.charCount} 个字符` : undefined,
      })),
  ];
  const choosePrompt = (id: string) => {
    if (promptLocked) {
      onToast(t`已创建对话不能切换系统提示词`);
      return;
    }
    onPromptChange(id);
    setOpen(false);
  };

  return (
    <div className="model-selector" ref={ref}>
      <button
        ref={triggerRef}
        className="composer-pill model-chip"
        onClick={() => setOpen((current) => !current)}
        aria-haspopup="listbox"
        aria-expanded={open}
      >
        {/* No leading marks: the chip is a plain text trigger.
            Hermit has no per-source branding to show,
            so a generic square glyph would only add noise. */}
        <span className="model-label">{label}</span>
        {effortText && (
          <>
            <span className="model-effort-sep" aria-hidden="true">
              ·
            </span>
            <span className="model-effort">{effortText}</span>
          </>
        )}
        <ChevronDown size={13} />
      </button>

      {open && (
        <PopoverLayer
          anchor={triggerRef.current}
          placement="top-end"
          maxWidth={272}
          maxHeight={430}
          className="model-popover"
          role="listbox"
        >
          {view === 'root' ? (
            <>
              <div className="model-popover-scroll hm-scroll-auto hm-scroll-sm" role="presentation">
                {prompt && (
                  <Tip
                    text={promptLocked ? t`已创建对话不能切换` : t`选择系统提示词`}
                    side="left"
                    disabled={!promptLocked}
                  >
                    <button
                      className={`model-option model-effort-entry ${promptLocked ? 'is-locked' : ''}`}
                      aria-disabled={promptLocked}
                      onClick={() => {
                        if (promptLocked) {
                          onToast(t`已创建对话不能切换系统提示词`);
                          return;
                        }
                        setView('prompts');
                      }}
                    >
                      <span className="model-option-name model-effort-label">{t`系统提示词`}</span>
                      <span className="model-effort-value">{promptLabel}</span>
                      {promptLocked ? (
                        <LockIcon size={12} className="model-effort-chevron" />
                      ) : (
                        <ChevronRight size={13} className="model-effort-chevron" />
                      )}
                    </button>
                  </Tip>
                )}
                <button className="model-option model-effort-entry" onClick={() => setView('models')}>
                  <span className="model-option-name model-effort-label">{t`模型`}</span>
                  <span className="model-effort-value">{label}</span>
                  <ChevronRight size={13} className="model-effort-chevron" />
                </button>
                {showEffort && (
                  <button className="model-option model-effort-entry" onClick={() => setView('effort')}>
                    <span className="model-option-name model-effort-label">{t`推理等级`}</span>
                    <span className="model-effort-value">{effortText}</span>
                    <ChevronRight size={13} className="model-effort-chevron" />
                  </button>
                )}
              </div>
            </>
          ) : view === 'prompts' ? (
            <div className="model-popover-scroll hm-scroll-auto hm-scroll-sm" role="presentation">
              {promptEntries.map((entry) => {
                const selectedEntry = prompt?.id === entry.id;
                return (
                  <button
                    key={entry.id}
                    className={`model-option ${selectedEntry ? 'selected' : ''}`}
                    role="option"
                    aria-selected={selectedEntry}
                    onClick={() => choosePrompt(entry.id)}
                  >
                    <span className="model-option-body">
                      <span className="model-option-name">{entry.name}</span>
                      {entry.description && <span className="model-option-desc">{entry.description}</span>}
                    </span>
                    {selectedEntry && <CheckIcon size={14} className="menu-check" />}
                  </button>
                );
              })}
              <div className="model-popover-divider" role="separator" />
              <button
                className="btn-ghost small model-refresh"
                onClick={() => {
                  setOpen(false);
                  onManagePrompts();
                }}
              >
                {t`管理提示词…`}
              </button>
            </div>
          ) : view === 'models' ? (
            <>
              {showSearch && (
                <div className="model-search">
                  <input
                    value={query}
                    onChange={(event) => setQuery(event.target.value)}
                    placeholder={t`搜索模型`}
                    autoFocus
                    spellCheck={false}
                  />
                </div>
              )}
              {/* Only the rows scroll: the search field stays reachable
                  however long the model list is. */}
              <div className="model-popover-scroll hm-scroll-auto hm-scroll-sm" role="presentation">
                {defaultMatches && (
                  <button
                    className={`model-option ${defaultSelected ? 'selected' : ''}`}
                    role="option"
                    aria-selected={defaultSelected}
                    onClick={() => {
                      // The SDK treats `default` as "reset to the session default",
                      // the same as omitting the model, so a live run switches too.
                      onChange(DEFAULT_MODEL_VALUE);
                      setOpen(false);
                    }}
                  >
                    <span className="model-option-body">
                      <span className="model-option-name">{defaultName}</span>
                      <span className="model-option-desc">{defaultDescription}</span>
                    </span>
                    {defaultSelected && <CheckIcon size={14} className="menu-check" />}
                  </button>
                )}
                {searched.map((model) => {
                  // A slot alias keeps its value (`opus`, `sonnet`, …) but the CLI
                  // shows the concrete model id as its name once an external editor
                  // points the slot at a custom model; modelLabel names the slot so
                  // three such rows stay distinguishable.
                  const name = modelLabel(model);
                  const subtitle = modelSubtitle(model.description);
                  return (
                    <button
                      key={model.value}
                      className={`model-option ${value === model.value ? 'selected' : ''}`}
                      role="option"
                      aria-selected={value === model.value}
                      onClick={() => {
                        onChange(model.value);
                        setOpen(false);
                      }}
                    >
                      <span className="model-option-body">
                        <span className="model-option-name">{name}</span>
                        {subtitle && <span className="model-option-desc">{subtitle}</span>}
                      </span>
                      {value === model.value && <CheckIcon size={14} className="menu-check" />}
                    </button>
                  );
                })}
                {searched.length === 0 && models.length === 0 && (
                  <div className="empty-hint">{t`暂无模型列表。发送一条消息后自动获取。`}</div>
                )}
                {searched.length === 0 && models.length > 0 && queryText && !defaultMatches && (
                  <div className="empty-hint">{t`暂无匹配的模型`}</div>
                )}
                {models.length === 0 && (
                  <button className="btn-ghost small model-refresh" onClick={onRefresh} disabled={refreshing}>
                    {refreshing ? t`刷新中…` : t`重新获取`}
                  </button>
                )}
              </div>
            </>
          ) : (
            <div className="model-popover-scroll hm-scroll-auto hm-scroll-sm" role="presentation">
              <button
                className={`model-option ${effort === null ? 'selected' : ''}`}
                role="option"
                aria-selected={effort === null}
                onClick={() => {
                  onEffortChange(null);
                  setOpen(false);
                }}
              >
                <span className="model-option-body">
                  <span className="model-option-name">{t`由 Claude Code 决定`}</span>
                </span>
                {effort === null && <CheckIcon size={14} className="menu-check" />}
              </button>
              {levels.map((level) => (
                <button
                  key={level}
                  className={`model-option ${effort === level ? 'selected' : ''}`}
                  role="option"
                  aria-selected={effort === level}
                  onClick={() => {
                    onEffortChange(level);
                    setOpen(false);
                  }}
                >
                  <span className="model-option-body">
                    <span className="model-option-name">{effortName(level)}</span>
                  </span>
                  {effort === level && <CheckIcon size={14} className="menu-check" />}
                </button>
              ))}
              {effortUnsupported && effort && (
                <div className="model-effort-note">
                  {effortPreview && effortPreview !== effort
                    ? t`当前选择 ${effortName(effort)}，当前模型不支持；预计按 ${effortName(effortPreview)} 运行`
                    : t`当前选择 ${effortName(effort)}，当前模型不支持`}
                </div>
              )}
              {appliedDiffers && effectiveEffort && (
                <div className="model-effort-note">{t`当前实际按 ${effortName(effectiveEffort)} 运行`}</div>
              )}
              {!levelsReported && (
                <div className="model-effort-note">
                  {capabilityIsDefault
                    ? t`默认模型尚未报告档位；发送后按实际运行值更新`
                    : t`当前模型未报告档位；提供方可能映射、忽略或拒绝`}
                </div>
              )}
            </div>
          )}
        </PopoverLayer>
      )}
    </div>
  );
}
