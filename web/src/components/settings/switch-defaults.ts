import { t } from '@lingui/core/macro';

/**
 * Native defaults for the switches in Claude Code's settings.json.
 *
 * Claude Code resolves an absent key in code, not in the JSON schema: some
 * switches are on unless explicitly disabled, some are off, and some follow
 * the account, plan, install or a server-side flag. The settings page shows
 * that default next to an unset switch so an empty file does not read as
 * "everything is off".
 *
 * Keep this pure (no React, no DOM) so it can be unit-tested directly.
 */

type SwitchDefault = 'on' | 'off' | 'dynamic';

interface SwitchDefaultField {
  type: string;
  defaultOn?: boolean;
  defaultDynamic?: boolean;
}

/** What the CLI does when the key is absent from every settings file. */
export function switchDefault(field: SwitchDefaultField): SwitchDefault {
  if (field.defaultDynamic) return 'dynamic';
  return field.defaultOn ? 'on' : 'off';
}

/** Whether an absent switch should render as on (dynamic shows off). */
export function switchShowsOn(field: SwitchDefaultField): boolean {
  return switchDefault(field) === 'on';
}

/** Badge shown beside an unset switch. */
export function switchDefaultLabel(state: SwitchDefault): string {
  if (state === 'on') return t`默认开启`;
  if (state === 'dynamic') return t`未设置`;
  return t`默认关闭`;
}

/** Tooltip explaining why the switch looks the way it does while unset. */
export function switchDefaultTip(state: SwitchDefault): string {
  if (state === 'dynamic') return t`未设置时由账号决定；点击会显式开启，写入当前范围。`;
  return t`未设置时使用 Claude Code 原生默认；打开或关闭会写入当前范围。`;
}

/** Summary used when an unset switch is described in prose. */
export function switchUnsetLabel(field: SwitchDefaultField): string {
  const state = switchDefault(field);
  if (state === 'on') return t`未设置（默认开启）`;
  if (state === 'dynamic') return t`未设置（默认跟随账号）`;
  return t`未设置（默认关闭）`;
}
