import type { AppearancePreferences, ThemeFamily, ThemeMode } from '@hermit/protocol';
import { Input } from '../ui/Input';
import { CODE_FONT_MAX, CODE_FONT_MIN, UI_FONT_MAX, UI_FONT_MIN } from '../../theme/appearance';
import { t } from '@lingui/core/macro';
import { i18n } from '../../i18n/core';

interface Props {
  appearance: AppearancePreferences;
  onThemeFamily: (family: ThemeFamily) => void;
  onThemeMode: (mode: ThemeMode) => void;
  onUiFontSize: (size: number) => void;
  onCodeFontSize: (size: number) => void;
}

function buildFamilies(): { id: ThemeFamily; label: string; description: string }[] {
  return [
    { id: 'graphite', label: t`石墨`, description: t`中性黑白` },
    { id: 'clay', label: t`陶土`, description: t`奶油陶土` },
  ];
}

function buildThemes(): { mode: ThemeMode; label: string }[] {
  return [
    { mode: 'light', label: t`浅色` },
    { mode: 'dark', label: t`深色` },
    { mode: 'system', label: t`跟随系统` },
  ];
}

let FAMILIES = buildFamilies();
let THEMES = buildThemes();
i18n.on('change', () => {
  FAMILIES = buildFamilies();
  THEMES = buildThemes();
});

/**
 * The display-mode thumbnail: a 92×60 mini window — sidebar with avatar and
 * two bars, a right-aligned user bubble, three reply lines, and the composer
 * with the send dot. Colours come from the selected family's light/dark preview
 * tokens, so both variants stay honest while the setting is switched.
 */
function MiniWindow({ family, mode }: { family: ThemeFamily; mode: 'light' | 'dark' }) {
  return (
    <span className={`mini-window ${family} ${mode}`} aria-hidden>
      <span className="mw-sidebar">
        <span className="mw-avatar" />
        <span className="mw-bar mw-bar-a" />
        <span className="mw-bar mw-bar-b" />
      </span>
      <span className="mw-bubble" />
      <span className="mw-line mw-line-a" />
      <span className="mw-line mw-line-b" />
      <span className="mw-line mw-line-c" />
      <span className="mw-composer">
        <span className="mw-send" />
      </span>
    </span>
  );
}

function ModeCard({
  family,
  mode,
  label,
  active,
  onClick,
}: {
  family: ThemeFamily;
  mode: ThemeMode;
  label: string;
  active: boolean;
  onClick: () => void;
}) {
  return (
    <button className="picker-card" role="radio" aria-checked={active} aria-label={label} onClick={onClick}>
      <span className={`picker-ring ${active ? 'active' : ''}`}>
        <span className={`mode-thumb ${family}`}>
          <MiniWindow family={family} mode={mode === 'dark' ? 'dark' : 'light'} />
          {mode === 'system' && (
            <span className="mode-thumb-half">
              <MiniWindow family={family} mode="dark" />
            </span>
          )}
        </span>
      </span>
      <span className={`picker-label ${active ? 'active' : ''}`}>{label}</span>
    </button>
  );
}

function SizeRow({
  label,
  description,
  value,
  min,
  max,
  onChange,
}: {
  label: string;
  description: string;
  value: number;
  min: number;
  max: number;
  onChange: (value: number) => void;
}) {
  const set = (next: number) => {
    if (!Number.isFinite(next)) return;
    onChange(Math.min(max, Math.max(min, Math.round(next))));
  };
  return (
    <div className="settings-row">
      <div className="settings-row-label">
        <div>{label}</div>
        <p>{description}</p>
      </div>
      <div className="size-control">
        <input
          className="size-slider"
          type="range"
          min={min}
          max={max}
          step={1}
          value={value}
          aria-label={label}
          onChange={(event) => set(Number(event.target.value))}
          style={{
            background: `linear-gradient(to right, var(--accent-cta-bg) ${
              ((value - min) / (max - min)) * 100
            }%, var(--surface-chip) ${((value - min) / (max - min)) * 100}%)`,
          }}
        />
        <Input
          className="size-number"
          type="number"
          min={min}
          max={max}
          step={1}
          value={value}
          aria-label={t`${label}（像素）`}
          onChange={(event) => set(Number(event.target.value))}
        />
        <span className="size-unit">px</span>
      </div>
    </div>
  );
}

export function AppearanceSection({ appearance, onThemeFamily, onThemeMode, onUiFontSize, onCodeFontSize }: Props) {
  return (
    <div className="settings-section">
      <header className="settings-section-head">
        <h2>{t`外观`}</h2>
      </header>

      <div className="settings-card">
        <div className="settings-row theme-row">
          <div className="settings-row-label">
            <div>{t`主题风格`}</div>
          </div>
          <div className="picker-grid" role="radiogroup" aria-label={t`主题风格`}>
            {FAMILIES.map((item) => {
              const active = appearance.themeFamily === item.id;
              return (
                <button
                  key={item.id}
                  className="picker-card"
                  role="radio"
                  aria-checked={active}
                  aria-label={t`${item.label}：${item.description}`}
                  onClick={() => onThemeFamily(item.id)}
                >
                  <span className={`picker-ring ${active ? 'active' : ''}`}>
                    <span className={`family-swatch ${item.id}`} aria-hidden>
                      <span className="fs-rail" />
                      <span className="fs-body">
                        <span className="fs-line" />
                        <span className="fs-accent" />
                      </span>
                    </span>
                  </span>
                  <span className="picker-desc">{item.description}</span>
                </button>
              );
            })}
          </div>
        </div>

        <div className="settings-row theme-row">
          <div className="settings-row-label">
            <div>{t`明暗`}</div>
          </div>
          <div className="picker-grid" role="radiogroup" aria-label={t`主题`}>
            {THEMES.map((item) => (
              <ModeCard
                key={item.mode}
                family={appearance.themeFamily}
                mode={item.mode}
                label={item.label}
                active={appearance.themeMode === item.mode}
                onClick={() => onThemeMode(item.mode)}
              />
            ))}
          </div>
        </div>
      </div>

      <h3 className="settings-subhead">{t`字号`}</h3>
      <div className="settings-card">
        <SizeRow
          label={t`界面字号`}
          description={t`主侧栏、消息与按钮文字`}
          value={appearance.uiFontSize}
          min={UI_FONT_MIN}
          max={UI_FONT_MAX}
          onChange={onUiFontSize}
        />
        <div className="settings-row preview-row">
          <div className="font-preview ui-preview">{t`今天下午三点，团队一起评审新版本。`}</div>
        </div>
        <SizeRow
          label={t`代码字号`}
          description={t`代码块、文件预览与终端`}
          value={appearance.codeFontSize}
          min={CODE_FONT_MIN}
          max={CODE_FONT_MAX}
          onChange={onCodeFontSize}
        />
        <div className="settings-row preview-row">
          <pre className="font-preview code-preview">
            <code>{'const hermit = await claude.run({ session });'}</code>
          </pre>
        </div>
      </div>
    </div>
  );
}
