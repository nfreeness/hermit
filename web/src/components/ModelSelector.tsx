import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  AgentBackend,
  AgentBackendInfo,
  ModelInfo,
  SessionPromptSummary,
  SystemPromptInfo,
} from '@hermit/protocol';
import {
  CheckIcon,
  ChevronDown,
  ChevronRight,
  EllipsisIcon,
  InfoIcon,
  PinIcon,
  PinOffIcon,
  WorkflowIcon,
  ZapIcon,
} from './Icons';
import { EngineMark } from './EngineMark';
import { useOverlayBack } from '../utils/overlayBack';
import {
  DEFAULT_MODEL_VALUE,
  effortControl,
  effortControlValues,
  isDefaultModelEntry,
  modelDefaultEffort,
} from '../utils/effort';
import { modelSubtitle } from '../utils/model-description';
import {
  resolveFastMode,
  resolveUltracode,
  resolveUltracodeAvailability,
  supportsFastMode,
} from '../utils/model-options';
import { findModel } from '../utils/model-match';
import { builtinPromptChoices } from '../utils/prompts';
import { backendName, backendOf } from '../utils/backend';
import { visibleBackendTabs } from '../utils/backend-tabs';
import { isPhoneLayout } from '../utils/media';
import { t } from '@lingui/core/macro';
import { PopoverLayer } from './ui/PopoverLayer';
import { Tip } from './ui/Tooltip';
import { SegmentedTabs } from './ui/SegmentedTabs';
import { Select } from './ui/Select';
import { RangeSlider } from './ui/RangeSlider';
import { Switch } from './ui/Switch';
import type { ToastNotify } from './ui/Toast';
import { isInsideFloatingLayer } from './ui/floatingLayers';

/** The slider's leftmost item is Hermit's "do not override", not a level. */
const DEFAULT_EFFORT_VALUE = '__default__';

/** Slot aliases whose display name is replaced by a concrete model id. */
const SLOT_LABELS: Partial<Record<string, string>> = {
  opus: 'Opus',
  sonnet: 'Sonnet',
  haiku: 'Haiku',
  fable: 'Fable',
};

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
  /** The runtime's list is still being read; show placeholder rows. */
  loading?: boolean;
  value: string | null;
  effective?: string | null;
  /** User's preferred effort; null means "do not override the CLI default". */
  effort: string | null;
  refreshing?: boolean;
  /** The prompt fixed into this conversation, when the backend records one. */
  prompt?: SessionPromptSummary;
  /** A created conversation whose prompt binding was never recorded. */
  promptUnrecorded?: boolean;
  /** Why the model list could not be read, when the fetch failed. */
  modelsError?: string | null;
  /** Runtime of this conversation; the builtin prompt rows belong to it. */
  backend?: AgentBackend | null;
  /** Registered runtimes; a draft with a choice lists them in the header. */
  backends?: readonly AgentBackendInfo[] | null;
  /** The draft's runtime; absent once the conversation exists, which cannot switch. */
  draftBackend?: AgentBackend | null;
  /** Present only while the conversation can still be created on another runtime. */
  onSelectBackend?: (backend: AgentBackend) => void;
  /** The account's pinned runtimes, shown in the header when there are many. */
  pinnedBackends?: readonly AgentBackend[];
  /** Pin toggle on the harness page; absent hides the control. */
  onTogglePinnedBackend?: (backend: AgentBackend) => void;
  /** A created conversation: its runtime is a read-only identity. */
  created?: boolean;
  /** User-defined prompts (builtins excluded). */
  prompts: SystemPromptInfo[];
  /**
   * A created conversation cannot switch prompts: the text is already pinned
   * into its transcript, and changing it would invalidate the cached prefix.
   */
  promptLocked: boolean;
  onPromptChange: (id: string) => void;
  onManagePrompts: () => void;
  onToast: ToastNotify;
  onChange: (value: string | null) => void;
  onEffortChange: (value: string | null) => void;
  /** Hermit's fast-mode choice; null means no override. */
  fastMode: boolean | null;
  /** The runtime's last observed fast mode, shown when no choice is set. */
  observedFastMode?: boolean;
  onFastModeChange: (value: boolean | null) => void;
  /** Hermit's Ultracode choice; null means no override. */
  ultracode: boolean | null;
  /** The runtime's last observed Ultracode, shown when no choice is set. */
  observedUltracode?: boolean;
  /** Live availability for the model the current run is on, when reported. */
  observedUltracodeAvailable?: boolean;
  onUltracodeChange: (value: boolean | null) => void;
  onRefresh: () => void;
}

export function ModelSelector({
  models,
  loading = false,
  value,
  effective,
  effort,
  refreshing,
  prompt,
  promptUnrecorded = false,
  modelsError = null,
  backend,
  backends = null,
  draftBackend = null,
  onSelectBackend,
  pinnedBackends = [],
  onTogglePinnedBackend,
  created = false,
  prompts,
  promptLocked,
  onPromptChange,
  onManagePrompts,
  onToast,
  onChange,
  onEffortChange,
  fastMode,
  observedFastMode,
  onFastModeChange,
  ultracode,
  observedUltracode,
  observedUltracodeAvailable,
  onUltracodeChange,
  onRefresh,
}: Props) {
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<'root' | 'prompts' | 'backends'>('root');
  const [query, setQuery] = useState('');
  const ref = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  // A corrupted/missing entry still has to read as itself: remember the last
  // label each runtime printed, keyed by backend+value, rather than showing an
  // opaque id after the model leaves the list.
  const lastModelLabels = useRef(new Map<string, string>());
  // A floating menu on a phone: back returns to the root list, then closes.
  // Register only the visible view so each back step gets its own guard entry.
  useOverlayBack(open && view === 'root', () => setOpen(false));
  useOverlayBack(open && view !== 'root', () => setView('root'));
  // The search row is always present: a harness switch must not change the
  // panel's height, and short lists are still quick to filter.
  const queryText = query.trim().toLowerCase();
  const searched = useMemo(() => {
    // The CLI's `default` entry and Hermit's own no-override row are the same
    // choice; the row below renders the CLI's wording once, so it is not listed
    // again here.
    const list = models.filter((model) => !isDefaultModelEntry(model));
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

  // Typing is the point of the search row, but a phone would pop its keyboard
  // over the list the moment the panel opens. Focus only where a pointer that
  // hovers exists.
  useEffect(() => {
    if (!open || view !== 'root' || isPhoneLayout()) return;
    const frame = requestAnimationFrame(() => searchRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [open, view]);

  const selected = findModel(models, value);
  const nonDefaultModels = models.filter((model) => !isDefaultModelEntry(model));
  const effectiveModel = effective
    ? (findModel(nonDefaultModels, effective) ?? nonDefaultModels.find((model) => model.displayName === effective))
    : undefined;
  // Claude Code's `default` entry says the same thing as Hermit's no-override
  // row. Show it once, with the CLI's own wording, so a stock subscription
  // keeps the familiar "Default (recommended)" and a custom model does not
  // produce two default rows.
  const defaultEntry = models.find(isDefaultModelEntry);
  // Capabilities belong to the model that will actually run: an explicit pick,
  // otherwise the model the CLI resolved, otherwise the default row's own
  // report.
  const capabilityModel =
    (selected && !isDefaultModelEntry(selected) ? selected : undefined) ?? effectiveModel ?? defaultEntry;
  const effortUi = effortControl(capabilityModel);
  const effortReported =
    effortUi.kind === 'single' ||
    effortUi.kind === 'segments' ||
    effortUi.kind === 'slider' ||
    effortUi.kind === 'select';
  const fastModeAvailable = supportsFastMode(capabilityModel);
  // A live report belongs to the model the run is on; ignore it when the
  // picker is showing a different model.
  const liveUltracodeAvailable =
    observedUltracodeAvailable !== undefined &&
    capabilityModel &&
    effectiveModel &&
    capabilityModel.value === effectiveModel.value
      ? observedUltracodeAvailable
      : undefined;
  const ultracodeAvailable = resolveUltracodeAvailability(capabilityModel, liveUltracodeAvailable);
  const fastModeOn = resolveFastMode(capabilityModel, fastMode, observedFastMode);
  const ultracodeOn = resolveUltracode(capabilityModel, ultracode, observedUltracode, ultracodeAvailable);
  const speedText = fastModeOn ? t`快速` : t`标准`;
  const fastModeLabel = t`快速模式`;
  const ultracodeLabel = t`Ultracode`;
  const showEffort = effortUi.kind !== 'unsupported' || effort !== null;
  const showOptions = showEffort || fastModeAvailable || ultracodeAvailable;
  // The footer must show the level the next run will send, even when this model
  // does not declare it: an existing conversation can carry a stale preferred
  // level, and hiding it behind 「默认」 would make display and send disagree.
  const chosenEffort = effort;
  // Effort levels stay in English across locales: they are the values `/effort`
  // and the provider APIs use, so low / medium / high / xhigh / max are not
  // translated.
  const effortName = (level: string): string => level;
  const effortText = chosenEffort ? effortName(chosenEffort) : t`默认`;
  const defaultName = defaultEntry?.displayName || t`默认模型`;
  const defaultSelected = !value || value === DEFAULT_MODEL_VALUE;
  const effectiveLabel = effective && effective !== DEFAULT_MODEL_VALUE ? effective : null;
  const runtimeName = backendName(backend);
  const defaultDescription = effectiveLabel
    ? t`使用 ${runtimeName} 自身配置（当前 ${effectiveLabel}）`
    : t`使用 ${runtimeName} 自身配置`;
  const defaultMatches =
    !queryText ||
    t`默认模型`.includes(queryText) ||
    (defaultEntry
      ? matchesQuery(defaultEntry, queryText)
      : defaultName.toLowerCase().includes(queryText) || defaultDescription.toLowerCase().includes(queryText));
  // A model that left the runtime's list keeps its last printed name and gains
  // a failure marker; the raw id is never the visible label.
  const modelKey = `${backendOf(backend)}|${value ?? ''}`;
  if (selected && value) lastModelLabels.current.set(modelKey, modelLabel(selected));
  const modelMissing = Boolean(value && value !== DEFAULT_MODEL_VALUE && !selected);
  const missingModelLabel = lastModelLabels.current.get(modelKey) ?? t`模型不可用`;
  const label = value
    ? value === DEFAULT_MODEL_VALUE
      ? defaultName
      : selected
        ? modelLabel(selected)
        : missingModelLabel
    : effectiveModel
      ? modelLabel(effectiveModel)
      : (effectiveLabel ?? defaultName);
  // Builtin rows come from the runtime's own declaration on `/api/backends`:
  // Claude Code never shows Codex's runtime default, and a new runtime needs
  // no change here.
  const builtinPrompts = builtinPromptChoices(backends, backend);
  const promptEntries = [
    ...builtinPrompts,
    ...prompts
      .filter((entry) => !entry.builtin)
      .map((entry) => ({
        id: entry.id,
        name: entry.name || t`未命名提示词`,
        description: entry.charCount !== undefined ? t`${entry.charCount} 个字符` : undefined,
      })),
  ];
  const builtinPromptName = prompt ? builtinPrompts.find((entry) => entry.id === prompt.id)?.name : undefined;
  const promptDisplay = promptUnrecorded
    ? t`未记录`
    : prompt
      ? (builtinPromptName ??
        (prompt.kind === 'none'
          ? t`最小提示`
          : prompt.kind === 'preset'
            ? prompt.name || t`内置默认`
            : prompt.name || t`自定义提示词`))
      : created
        ? t`未固定`
        : (builtinPrompts[0]?.name ?? t`默认`);
  const promptMissing = Boolean(
    prompt && prompt.kind !== 'none' && !promptEntries.some((entry) => entry.id === prompt.id),
  );
  const choosePrompt = (id: string) => {
    if (promptLocked) {
      onToast(t`已创建会话不能切换系统提示词`, { tone: 'error' });
      return;
    }
    onPromptChange(id);
    setView('root');
  };

  // The header lists the runtime the draft will start on. A created
  // conversation is a single read-only identity instead.
  const tabBackend = backendOf(draftBackend ?? backend);
  const tabs = visibleBackendTabs(backends, pinnedBackends, tabBackend);
  const allBackends = backends ?? [];
  const backendPageReachable =
    !created && Boolean(onSelectBackend) && allBackends.filter((info) => info.available).length > 4;
  const pinnedSet = new Set(pinnedBackends);

  const chooseModel = (next: string) => {
    onChange(next);
    // The panel stays open; the footer must switch now. A level the new model
    // does not declare snaps to its own default, then to no override.
    const info = next === DEFAULT_MODEL_VALUE ? (effectiveModel ?? defaultEntry) : findModel(models, next);
    const control = effortControl(info ?? null);
    const reported =
      control.kind === 'single' ||
      control.kind === 'segments' ||
      control.kind === 'slider' ||
      control.kind === 'select';
    if (effort !== null && !(reported && control.levels.includes(effort))) {
      onEffortChange(reported ? modelDefaultEffort(info, control.levels) : null);
    }
    const liveUltra =
      observedUltracodeAvailable !== undefined && info && effectiveModel && info.value === effectiveModel.value
        ? observedUltracodeAvailable
        : undefined;
    if (fastMode !== null && !supportsFastMode(info ?? null)) onFastModeChange(null);
    if (ultracode !== null && !resolveUltracodeAvailability(info ?? null, liveUltra)) onUltracodeChange(null);
  };

  // The control offers the declared levels plus the current one when it is no
  // longer declared, so selecting it never silently changes what is sent.
  const effortValues = effortControlValues(effortUi.levels, effort);
  const effortChoices = effortValues.map((choice) => choice ?? DEFAULT_EFFORT_VALUE);
  const effortIndex = effortValues.indexOf(effort);
  const chooseEffortIndex = (index: number) => {
    onEffortChange(effortValues[index] ?? null);
  };

  return (
    <div className="model-selector" ref={ref}>
      <button
        ref={triggerRef}
        className="composer-pill model-chip"
        onClick={() => setOpen((current) => !current)}
        aria-haspopup="dialog"
        aria-expanded={open}
      >
        {/* The runtime mark leads the chip so the identity is read first;
            the model name follows and still gives up width to the effort
            level when the bar runs out of room. */}
        {backend && <EngineMark backend={backend} size={14} variant="brand" className="model-engine-mark" />}
        <span className="model-label">{label}</span>
        {modelMissing && <span className="model-invalid">{t`已失效`}</span>}
        {effortText && (effortReported || effort !== null) && (
          <>
            <span className="model-effort-sep" aria-hidden="true">
              ·
            </span>
            <span className="model-effort">{effortText}</span>
          </>
        )}
        {(fastModeOn || ultracodeOn) && (
          <>
            <span className="model-trait-sep" aria-hidden="true">
              ·
            </span>
            <span className="model-traits">
              {fastModeOn && (
                <Tip text={fastModeLabel} side="top">
                  <span className="model-trait" role="img" aria-label={fastModeLabel}>
                    <ZapIcon size={12} />
                  </span>
                </Tip>
              )}
              {ultracodeOn && (
                <Tip text={ultracodeLabel} side="top">
                  <span className="model-trait" role="img" aria-label={ultracodeLabel}>
                    <WorkflowIcon size={12} />
                  </span>
                </Tip>
              )}
            </span>
          </>
        )}
        <ChevronDown size={14} />
      </button>

      {open && (
        <PopoverLayer
          anchor={triggerRef.current}
          placement="top-end"
          maxWidth={344}
          maxHeight={470}
          className="model-popover model-picker"
          role="dialog"
          aria-label={t`模型与推理等级`}
        >
          {view === 'root' ? (
            <>
              <div className="model-picker-head">
                {created || !onSelectBackend ? (
                  /* A created conversation keeps the draft's runtime switcher
                     shape so the header does not change personality, but the
                     runtime is already fixed: every tab is inert and says why. */
                  <SegmentedTabs
                    small
                    label={t`运行时`}
                    items={tabs.map((item) => ({
                      id: item,
                      label: <EngineMark backend={item} size={16} variant="brand" />,
                      ariaLabel: backendName(item),
                      tip: created ? t`已创建会话不能切换运行时` : backendName(item),
                      disabled: true,
                    }))}
                    value={tabBackend}
                    onChange={() => {}}
                  />
                ) : (
                  <>
                    <SegmentedTabs
                      small
                      label={t`运行时`}
                      items={tabs.map((item) => ({
                        id: item,
                        label: <EngineMark backend={item} size={16} variant="brand" />,
                        ariaLabel: backendName(item),
                        tip: backendName(item),
                        disabled: allBackends.find((entry) => entry.backend === item)?.available === false,
                      }))}
                      value={tabBackend}
                      onChange={(next) => {
                        if (next === tabBackend) return;
                        onSelectBackend?.(next);
                      }}
                    />
                    {backendPageReachable && (
                      <Tip text={t`全部运行时`} side="top">
                        <button
                          type="button"
                          className="model-picker-more"
                          aria-label={t`全部运行时`}
                          onClick={() => setView('backends')}
                        >
                          <EllipsisIcon size={14} />
                        </button>
                      </Tip>
                    )}
                  </>
                )}
                {created || promptLocked ? (
                  <Tip
                    text={
                      promptUnrecorded ? t`会话创建时未记录提示词，后续按内置默认运行` : t`已创建会话不能切换系统提示词`
                    }
                    side="top"
                    touch
                  >
                    <span className="model-picker-prompt is-readonly">
                      <span className="model-picker-prompt-label">{t`系统提示词`}</span>
                      <span className="model-picker-prompt-value">{promptDisplay}</span>
                      {promptMissing && <span className="model-invalid">{t`已失效`}</span>}
                    </span>
                  </Tip>
                ) : (
                  <Tip text={t`选择系统提示词`} side="top">
                    <button
                      type="button"
                      className="model-picker-prompt"
                      aria-label={t`选择系统提示词`}
                      onClick={() => setView('prompts')}
                    >
                      <span className="model-picker-prompt-label">{t`系统提示词`}</span>
                      <span className="model-picker-prompt-value">{promptDisplay}</span>
                      {promptMissing && <span className="model-invalid">{t`已失效`}</span>}
                      <ChevronRight size={14} className="model-picker-prompt-icon" />
                    </button>
                  </Tip>
                )}
              </div>

              <div className="model-search">
                <input
                  ref={searchRef}
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder={t`搜索模型`}
                  spellCheck={false}
                />
              </div>
              <div className="model-picker-list hm-scroll-auto hm-scroll-sm" role="listbox" aria-label={t`模型`}>
                {loading && models.length === 0 ? (
                  <div className="model-skeleton" aria-hidden="true">
                    {[0, 1, 2].map((row) => (
                      <div className="model-skeleton-row" key={row}>
                        <span />
                        <span />
                      </div>
                    ))}
                  </div>
                ) : (
                  <>
                    {defaultMatches && (
                      <button
                        className={`model-option ${defaultSelected ? 'selected' : ''}`}
                        role="option"
                        aria-selected={defaultSelected}
                        onClick={() => chooseModel(DEFAULT_MODEL_VALUE)}
                      >
                        <span className="model-option-body">
                          <span className="model-option-name">{defaultName}</span>
                          <span className="model-option-desc">{defaultDescription}</span>
                        </span>
                        {defaultSelected && <CheckIcon size={14} className="menu-check" />}
                      </button>
                    )}
                    {searched.map((model) => {
                      const name = modelLabel(model);
                      const subtitle = modelSubtitle(model.description);
                      return (
                        <button
                          key={model.value}
                          className={`model-option ${value === model.value ? 'selected' : ''}`}
                          role="option"
                          aria-selected={value === model.value}
                          onClick={() => chooseModel(model.value)}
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
                      <div className="empty-hint">{modelsError ?? t`暂无模型列表。发送一条消息后自动获取。`}</div>
                    )}
                    {searched.length === 0 && models.length > 0 && queryText && !defaultMatches && (
                      <div className="empty-hint">{t`暂无匹配的模型`}</div>
                    )}
                    {models.length === 0 && (
                      <button className="btn-ghost small model-refresh" onClick={onRefresh} disabled={refreshing}>
                        {refreshing ? t`刷新中…` : t`重新获取`}
                      </button>
                    )}
                  </>
                )}
              </div>

              {showOptions && (
                <div className="model-picker-options">
                  {showEffort && (
                    <div className="model-picker-option model-picker-effort">
                      <div className="model-picker-effort-head">
                        <span className="model-picker-effort-label">{t`推理等级`}</span>
                        <span className="model-picker-effort-value">
                          <span className="model-picker-effort-value-text">{effortText}</span>
                          {chosenEffort === null && (
                            <Tip text={t`跟随模型默认等级`} side="top" touch>
                              <span className="model-picker-effort-info" tabIndex={0} aria-label={t`默认推理等级说明`}>
                                <InfoIcon size={12} />
                              </span>
                            </Tip>
                          )}
                        </span>
                      </div>
                      {(effortUi.kind === 'single' || effortUi.kind === 'segments') && (
                        <SegmentedTabs
                          small
                          label={t`推理等级`}
                          items={effortChoices.map((choice) => ({
                            id: choice,
                            label: choice === DEFAULT_EFFORT_VALUE ? t`默认` : effortName(choice),
                          }))}
                          value={chosenEffort ?? DEFAULT_EFFORT_VALUE}
                          onChange={(next) => onEffortChange(next === DEFAULT_EFFORT_VALUE ? null : next)}
                        />
                      )}
                      {effortUi.kind === 'slider' && (
                        <div className="model-picker-slider">
                          <RangeSlider
                            label={t`推理等级`}
                            min={0}
                            max={effortChoices.length - 1}
                            value={effortIndex}
                            onChange={chooseEffortIndex}
                          />
                          <span className="model-picker-slider-dots" aria-hidden="true">
                            {effortChoices.map((choice, index) => (
                              <span
                                key={choice}
                                className={index === effortIndex ? 'current' : index < effortIndex ? 'on' : ''}
                              />
                            ))}
                          </span>
                        </div>
                      )}
                      {effortUi.kind === 'select' && (
                        <Select
                          label={t`推理等级`}
                          value={chosenEffort ?? DEFAULT_EFFORT_VALUE}
                          options={effortChoices.map((choice) => ({
                            value: choice,
                            label: choice === DEFAULT_EFFORT_VALUE ? t`默认` : effortName(choice),
                          }))}
                          onChange={(next) => onEffortChange(next === DEFAULT_EFFORT_VALUE ? null : next)}
                        />
                      )}
                    </div>
                  )}
                  {fastModeAvailable && (
                    <div className="model-picker-option">
                      <div className="model-picker-effort-head">
                        <span className="model-picker-effort-label">{t`速度`}</span>
                        <span className="model-picker-effort-value">
                          <span className="model-picker-effort-value-text">{speedText}</span>
                        </span>
                      </div>
                      <SegmentedTabs
                        small
                        label={t`速度`}
                        items={[
                          { id: 'standard', label: t`标准` },
                          {
                            id: 'fast',
                            label: (
                              <span className="model-speed-option">
                                <ZapIcon size={12} />
                                {t`快速`}
                              </span>
                            ),
                          },
                        ]}
                        value={fastModeOn ? 'fast' : 'standard'}
                        onChange={(next) => onFastModeChange(next === 'fast')}
                      />
                    </div>
                  )}
                  {ultracodeAvailable && (
                    <div className="model-picker-option model-picker-switch-row">
                      <span className="model-picker-effort-label">{ultracodeLabel}</span>
                      <Switch checked={ultracodeOn} label={ultracodeLabel} onChange={onUltracodeChange} />
                    </div>
                  )}
                </div>
              )}
            </>
          ) : view === 'prompts' ? (
            <div className="model-picker-sub">
              <button className="model-picker-back" onClick={() => setView('root')}>
                <ChevronLeftGlyph />
                {t`返回`}
              </button>
              <div className="model-picker-group">{t`${runtimeName} 内置`}</div>
              {builtinPrompts.map((entry) => {
                const selectedEntry = prompt?.id === entry.id;
                return (
                  <button
                    key={entry.id}
                    className={`model-option ${selectedEntry ? 'selected' : ''}`}
                    role="option"
                    aria-selected={selectedEntry}
                    disabled={promptLocked}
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
              <div className="model-picker-group">{t`自定义提示词`}</div>
              {prompts
                .filter((entry) => !entry.builtin)
                .map((entry) => {
                  const selectedEntry = prompt?.id === entry.id;
                  return (
                    <button
                      key={entry.id}
                      className={`model-option ${selectedEntry ? 'selected' : ''}`}
                      role="option"
                      aria-selected={selectedEntry}
                      disabled={promptLocked}
                      onClick={() => choosePrompt(entry.id)}
                    >
                      <span className="model-option-body">
                        <span className="model-option-name">{entry.name || t`未命名提示词`}</span>
                        {entry.charCount !== undefined && (
                          <span className="model-option-desc">{t`${entry.charCount} 个字符`}</span>
                        )}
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
          ) : (
            <div className="model-picker-sub">
              <button className="model-picker-back" onClick={() => setView('root')}>
                <ChevronLeftGlyph />
                {t`返回`}
              </button>
              <div className="model-picker-group">{t`选择运行时`}</div>
              {allBackends.map((info) => {
                const chosen = backendOf(draftBackend) === info.backend;
                const pinned = pinnedSet.has(info.backend);
                return (
                  <div key={info.backend} className="model-picker-harness-row">
                    <button
                      className={`model-option ${chosen ? 'selected' : ''}`}
                      role="option"
                      aria-selected={chosen}
                      disabled={!info.available}
                      onClick={() => {
                        if (!info.available) return;
                        if (!chosen) onSelectBackend?.(info.backend);
                        setView('root');
                      }}
                    >
                      <EngineMark backend={info.backend} size={16} variant="brand" />
                      <span className="model-option-body">
                        <span className="model-option-name">{backendName(info.backend)}</span>
                        {!info.available && <span className="model-option-desc">{t`本机未安装，无法新建会话`}</span>}
                      </span>
                      {chosen && <CheckIcon size={14} className="menu-check" />}
                    </button>
                    {onTogglePinnedBackend && (
                      <Tip text={pinned ? t`取消固定` : t`固定`} side="left">
                        <button
                          type="button"
                          className={`model-picker-pin ${pinned ? 'on' : ''}`}
                          aria-label={pinned ? t`取消固定` : t`固定`}
                          aria-pressed={pinned}
                          onClick={() => onTogglePinnedBackend(info.backend)}
                        >
                          {pinned ? <PinOffIcon size={14} /> : <PinIcon size={14} />}
                        </button>
                      </Tip>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </PopoverLayer>
      )}
    </div>
  );
}

/** A local mark keeps the back row from pulling in a whole icon module. */
function ChevronLeftGlyph() {
  return (
    <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
      <path
        d="M7.5 2.5 4 6l3.5 3.5"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
