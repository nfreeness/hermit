import {
  isThemeFamily,
  THEME_FAMILIES,
  type AppearancePreferences,
  type ThemeFamily,
  type ThemeMode,
} from '@hermit/protocol';
import type { ReactNode } from 'react';
import { Input } from '../ui/Input';
import { SegmentedTabs } from '../ui/SegmentedTabs';
import { LaptopIcon, MoonIcon, SunIcon } from '../Icons';
import { SettingPicker } from './SettingRows';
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

/** Theme family names are proper nouns and stay as-is in every locale. */
const FAMILY_LABELS: Record<ThemeFamily, string> = {
  graphite: 'Graphite',
  clay: 'Clay',
  absolutely: 'Absolutely',
  ayu: 'Ayu',
  catppuccin: 'Catppuccin',
  codex: 'Codex',
  dracula: 'Dracula',
  everforest: 'Everforest',
  github: 'GitHub',
  gruvbox: 'Gruvbox',
  linear: 'Linear',
  lobster: 'Lobster',
  material: 'Material',
  matrix: 'Matrix',
  monokai: 'Monokai',
  'night-owl': 'Night Owl',
  nord: 'Nord',
  notion: 'Notion',
  og: 'OG',
  one: 'One',
  oscurange: 'Oscurange',
  proof: 'Proof',
  raycast: 'Raycast',
  'rose-pine': 'Rose Pine',
  sentry: 'Sentry',
  solarized: 'Solarized',
  temple: 'Temple',
  'tokyo-night': 'Tokyo Night',
  vercel: 'Vercel',
  'vscode-plus': 'VS Code Plus',
  xcode: 'Xcode',
};

function ThemePreview({ family }: { family: ThemeFamily }) {
  return (
    <span className="theme-preview" data-family={family} aria-hidden="true">
      Aa
    </span>
  );
}

function buildFamilies(): { value: ThemeFamily; label: string; icon: ReactNode }[] {
  return THEME_FAMILIES.map((id) => ({
    value: id,
    label: FAMILY_LABELS[id],
    icon: <ThemePreview family={id} />,
  }));
}

function buildThemes(): { id: ThemeMode; label: ReactNode }[] {
  return [
    {
      id: 'light',
      label: (
        <>
          <SunIcon size={16} aria-hidden="true" />
          <span>{t`浅色`}</span>
        </>
      ),
    },
    {
      id: 'dark',
      label: (
        <>
          <MoonIcon size={16} aria-hidden="true" />
          <span>{t`深色`}</span>
        </>
      ),
    },
    {
      id: 'system',
      label: (
        <>
          <LaptopIcon size={16} aria-hidden="true" />
          <span>{t`跟随系统`}</span>
        </>
      ),
    },
  ];
}

const FAMILIES = buildFamilies();
let THEMES = buildThemes();
i18n.on('change', () => {
  THEMES = buildThemes();
});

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
        <SettingPicker
          label={t`主题风格`}
          value={appearance.themeFamily}
          options={FAMILIES}
          onChange={(value) => {
            if (isThemeFamily(value)) onThemeFamily(value);
          }}
        />

        <div className="settings-row theme-row">
          <div className="settings-row-label">
            <div>{t`明暗`}</div>
          </div>
          <SegmentedTabs<ThemeMode>
            items={THEMES}
            value={appearance.themeMode}
            onChange={onThemeMode}
            label={t`明暗`}
          />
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
