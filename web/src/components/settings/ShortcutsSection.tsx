import { useEffect, useMemo, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import type { NumberShortcutTarget, ShortcutOverrides } from '@hermit/protocol';
import { Button } from '../ui/Button';
import { ConfirmDialog } from '../ConfirmDialog';
import { Input } from '../ui/Input';
import { Select } from '../ui/Select';
import { Tip } from '../ui/Tooltip';
import { TipGroup, TipItem } from '../ui/TooltipGroup';
import { KeyboardIcon, PencilIcon, RotateCcwIcon, SearchIcon, TrashIcon, XIcon } from '../Icons';
import {
  SHORTCUT_DEFINITIONS,
  comboFromEvent,
  combosEqual,
  findShortcutConflict,
  formatCombo,
  getShortcutDefinition,
  isBindableCombo,
  isReservedCombo,
  primaryNumberLabel,
  secondaryNumberLabel,
  type ShortcutCombo,
  type ShortcutDefinition,
  type ShortcutId,
  type ShortcutPlatform,
} from '../../shortcuts/registry';
import { setShortcutRecording } from '../../shortcuts/store';
import { t } from '@lingui/core/macro';
import { i18n } from '../../i18n/core';

interface Props {
  overrides: ShortcutOverrides;
  platform: ShortcutPlatform;
  primaryNumberTarget: NumberShortcutTarget;
  onPrimaryNumberTarget: (target: NumberShortcutTarget) => void;
  onSet: (id: string, combo: ShortcutCombo | null) => void;
  onRemove: (id: string) => void;
  onClearAll: () => void;
}

function buildGroups(): { id: ShortcutDefinition['group']; label: string; hint?: string }[] {
  return [
    { id: 'conversation', label: t`会话` },
    { id: 'panels', label: t`面板`, hint: t`主侧栏、辅助侧栏、最近活动与终端` },
    { id: 'system', label: t`系统` },
    { id: 'input', label: t`输入` },
  ];
}

let GROUPS = buildGroups();
i18n.on('change', () => {
  GROUPS = buildGroups();
});

type Recording = ShortcutId | null;

function isClearKey(event: ReactKeyboardEvent<HTMLInputElement>): boolean {
  return (
    (event.key === 'Backspace' || event.key === 'Delete') &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.altKey &&
    !event.shiftKey
  );
}

function comboOf(event: ReactKeyboardEvent<HTMLInputElement>): ShortcutCombo | null {
  return comboFromEvent({
    code: event.code,
    key: event.key,
    metaKey: event.metaKey,
    ctrlKey: event.ctrlKey,
    altKey: event.altKey,
    shiftKey: event.shiftKey,
  });
}

export function ShortcutsSection({
  overrides,
  platform,
  primaryNumberTarget,
  onPrimaryNumberTarget,
  onSet,
  onRemove,
  onClearAll,
}: Props) {
  const [query, setQuery] = useState('');
  const [keystrokeMode, setKeystrokeMode] = useState(false);
  /** The combination captured in keystroke-search mode. */
  const [captured, setCaptured] = useState<ShortcutCombo | null>(null);
  const [recording, setRecording] = useState<Recording>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirmReset, setConfirmReset] = useState(false);

  // Every global handler stands down while a key is being recorded or the
  // search field is waiting for one. The shared flag is what makes this
  // deterministic regardless of listener order.
  useEffect(() => {
    const active = recording !== null || keystrokeMode;
    setShortcutRecording(active);
    return () => setShortcutRecording(false);
  }, [recording, keystrokeMode]);

  const bindingFor = (definition: ShortcutDefinition): ShortcutCombo | null => {
    const override = overrides[definition.id];
    if (override === null) return null;
    if (override) return override;
    return definition.getDefaultCombo(platform);
  };

  /** A binding the user changed; `null` is an explicit unbind, not a rebind. */
  const isCustomized = (id: ShortcutId): boolean => {
    const override = overrides[id];
    return override !== undefined && override !== null;
  };

  const stopRecording = () => {
    setRecording(null);
    setError(null);
  };

  const startRecording = (id: ShortcutId) => {
    setError(null);
    setRecording(id);
  };

  const applyBinding = (id: ShortcutId, combo: ShortcutCombo | null) => {
    onSet(id, combo);
  };

  const resetOne = (id: ShortcutId) => {
    onRemove(id);
    if (recording === id) stopRecording();
  };

  const handleRecordKey = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.key === 'Process') return;
    event.preventDefault();
    event.stopPropagation();
    if (event.key === 'Escape') {
      stopRecording();
      return;
    }
    if (recording === null) return;
    if (isClearKey(event)) {
      applyBinding(recording, null);
      stopRecording();
      return;
    }
    const combo = comboOf(event);
    // Modifier-only press: wait for the real key.
    if (!combo) return;
    if (isReservedCombo(combo, platform)) {
      setError(t`这个组合被系统或应用菜单占用，换一个。`);
      return;
    }
    if (!isBindableCombo(combo, platform)) {
      setError(t`需要 ⌘/Ctrl/Alt 组合，或 Shift+Tab、方向键、F1–F24。`);
      return;
    }
    const conflict = findShortcutConflict(recording, combo, overrides, platform);
    if (conflict) {
      setError(t`已绑定给“${getShortcutDefinition(conflict).label}”。`);
      return;
    }
    applyBinding(recording, combo);
    stopRecording();
  };

  const handleSearchKey = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.key === 'Process') return;
    event.preventDefault();
    event.stopPropagation();
    if (event.key === 'Escape') {
      if (captured) setCaptured(null);
      else setKeystrokeMode(false);
      return;
    }
    if (event.key === 'Backspace' || event.key === 'Delete') {
      setCaptured(null);
      return;
    }
    const combo = comboOf(event);
    if (combo) setCaptured(combo);
  };

  const toggleKeystrokeMode = () => {
    setKeystrokeMode((current) => !current);
    setQuery('');
    setCaptured(null);
    stopRecording();
  };

  const normalizedQuery = query.trim().toLowerCase();

  const matchesText = (definition: ShortcutDefinition): boolean => {
    if (!normalizedQuery) return true;
    const combo = bindingFor(definition);
    const haystack = [definition.label, definition.description, ...(combo ? [formatCombo(combo, platform)] : [])];
    return haystack.some((text) => text.toLowerCase().includes(normalizedQuery));
  };

  const matchesKeystroke = (definition: ShortcutDefinition): boolean => {
    if (!captured) return true;
    const combo = bindingFor(definition);
    return combo ? combosEqual(combo, captured) : false;
  };

  const visible = useMemo(
    () =>
      SHORTCUT_DEFINITIONS.filter((definition) => {
        if (definition.hiddenInSettings) return false;
        return keystrokeMode ? matchesKeystroke(definition) : matchesText(definition);
      }),
    // The helpers close over the current query/captured/overrides.
    [keystrokeMode, captured, normalizedQuery, overrides, platform],
  );

  const numberCardVisible =
    !keystrokeMode &&
    (!normalizedQuery ||
      [t`数字快捷键`, primaryNumberLabel(platform), secondaryNumberLabel(platform)].some((text) =>
        text.toLowerCase().includes(normalizedQuery),
      ));

  const hasCustom = Object.keys(overrides).length > 0;
  const primary = primaryNumberLabel(platform);
  const secondary = secondaryNumberLabel(platform);

  return (
    <div className="settings-section shortcut-section">
      <header className="shortcut-page-head">
        <div>
          <h2>{t`键盘快捷键`}</h2>
        </div>
        <Button
          variant="ghost"
          size="sm"
          className="shortcut-reset-all"
          disabled={!hasCustom}
          onClick={() => setConfirmReset(true)}
        >
          {t`全部重置`}
        </Button>
      </header>

      <div className={`shortcut-search ${keystrokeMode ? 'keystrokes' : ''}`}>
        <SearchIcon size={16} className="shortcut-search-icon" aria-hidden />
        {keystrokeMode ? (
          <input
            className="hm-input shortcut-search-input"
            readOnly
            autoFocus
            value={captured ? formatCombo(captured, platform) : ''}
            placeholder={t`按下快捷键搜索`}
            aria-label={t`按按键搜索快捷键`}
            onKeyDown={handleSearchKey}
          />
        ) : (
          <Input
            className="shortcut-search-input"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              // One Escape clears the query; the next one leaves settings.
              if (event.key !== 'Escape' || !query) return;
              event.preventDefault();
              event.stopPropagation();
              setQuery('');
            }}
            placeholder={t`搜索快捷键`}
            aria-label={t`搜索快捷键`}
          />
        )}
        {!keystrokeMode && query && (
          <button type="button" className="shortcut-search-clear" aria-label={t`清空搜索`} onClick={() => setQuery('')}>
            <XIcon size={13} />
          </button>
        )}
        <Tip text={keystrokeMode ? t`按文字搜索` : t`按按键搜索`} side="bottom">
          <Button
            variant="icon"
            size="sm"
            className={`shortcut-search-mode ${keystrokeMode ? 'active' : ''}`}
            aria-label={t`按按键搜索`}
            aria-pressed={keystrokeMode}
            onClick={toggleKeystrokeMode}
          >
            <KeyboardIcon size={15} />
          </Button>
        </Tip>
      </div>

      {numberCardVisible && (
        <section className="settings-card shortcut-number-card">
          <div className="shortcut-number-copy">
            <div>{t`数字快捷键`}</div>
            <p>
              {primaryNumberTarget === 'chats'
                ? t`${primary} 切换会话，${secondary} 切换标签页`
                : t`${primary} 切换标签页，${secondary} 切换会话`}
            </p>
          </div>
          <Select
            label={t`数字快捷键目标`}
            value={primaryNumberTarget}
            options={[
              { value: 'chats', label: t`${primary} 切换会话` },
              { value: 'tabs', label: t`${primary} 切换标签页` },
            ]}
            onChange={(value) => onPrimaryNumberTarget(value === 'tabs' ? 'tabs' : 'chats')}
          />
        </section>
      )}

      {GROUPS.map((group) => {
        const definitions = visible.filter((definition) => definition.group === group.id);
        if (definitions.length === 0) return null;
        return (
          <section key={group.id} className="shortcut-group">
            <div className="shortcut-group-head">
              <h3>{group.label}</h3>
              {group.hint && <span>{group.hint}</span>}
            </div>
            <div className="settings-card">
              {definitions.map((definition) => {
                const binding = bindingFor(definition);
                const isRecording = recording === definition.id;
                return (
                  <div key={definition.id} className={`settings-row shortcut-row ${isRecording ? 'recording' : ''}`}>
                    <div className="settings-row-label">
                      <div className="shortcut-row-title">
                        <span>{definition.label}</span>
                      </div>
                      <p>{definition.description}</p>
                      {isRecording && error && (
                        <p className="shortcut-recording-hint shortcut-error" role="alert">
                          {error}
                        </p>
                      )}
                    </div>

                    <div className="shortcut-bindings">
                      {isRecording ? (
                        <div className="shortcut-capture">
                          <input
                            className="hm-input shortcut-capture-input"
                            readOnly
                            autoFocus
                            placeholder={t`按下快捷键`}
                            aria-label={t`按下“${definition.label}”的新快捷键`}
                            onKeyDown={handleRecordKey}
                          />
                          <button type="button" className="shortcut-cancel" onClick={stopRecording}>
                            {t`取消`}
                          </button>
                        </div>
                      ) : (
                        <>
                          <button
                            type="button"
                            className={`shortcut-key ${binding ? '' : 'unbound'}`}
                            aria-label={t`修改“${definition.label}”快捷键，当前 ${
                              binding ? formatCombo(binding, platform) : t`未绑定`
                            }`}
                            onClick={() => startRecording(definition.id)}
                          >
                            {binding ? formatCombo(binding, platform) : t`未绑定`}
                          </button>
                          <TipGroup>
                            {isCustomized(definition.id) ? (
                              <TipItem text={t`恢复“${definition.label}”的默认快捷键`} side="top">
                                <Button
                                  variant="icon"
                                  size="sm"
                                  className="shortcut-binding-icon"
                                  aria-label={t`恢复“${definition.label}”的默认快捷键`}
                                  onClick={() => resetOne(definition.id)}
                                >
                                  <RotateCcwIcon size={13} />
                                </Button>
                              </TipItem>
                            ) : (
                              <TipItem text={t`更改“${definition.label}”的快捷键`} side="top">
                                <Button
                                  variant="icon"
                                  size="sm"
                                  className="shortcut-binding-icon"
                                  aria-label={t`更改“${definition.label}”的快捷键`}
                                  onClick={() => startRecording(definition.id)}
                                >
                                  <PencilIcon size={13} />
                                </Button>
                              </TipItem>
                            )}
                            {binding ? (
                              <TipItem text={t`清除“${definition.label}”的快捷键`} side="top">
                                <Button
                                  variant="icon"
                                  size="sm"
                                  className="shortcut-binding-icon"
                                  aria-label={t`清除“${definition.label}”的快捷键`}
                                  onClick={() => applyBinding(definition.id, null)}
                                >
                                  <TrashIcon size={13} />
                                </Button>
                              </TipItem>
                            ) : (
                              <TipItem text={t`恢复“${definition.label}”的默认快捷键`} side="top">
                                <Button
                                  variant="icon"
                                  size="sm"
                                  className="shortcut-binding-icon"
                                  aria-label={t`恢复“${definition.label}”的默认快捷键`}
                                  onClick={() => resetOne(definition.id)}
                                >
                                  <RotateCcwIcon size={13} />
                                </Button>
                              </TipItem>
                            )}
                          </TipGroup>
                        </>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </section>
        );
      })}

      {visible.length === 0 && !numberCardVisible && (
        <div className="shortcut-empty">
          <KeyboardIcon size={18} />
          <span>{keystrokeMode ? t`暂无匹配该按键的快捷键` : t`暂无匹配的快捷键`}</span>
        </div>
      )}

      <ConfirmDialog
        open={confirmReset}
        title={t`重置所有快捷键？`}
        message={t`丢弃所有自定义按键。`}
        confirmLabel={t`重置全部`}
        danger
        onConfirm={() => {
          onClearAll();
          stopRecording();
          setConfirmReset(false);
        }}
        onClose={() => setConfirmReset(false)}
      />
    </div>
  );
}
