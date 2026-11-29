import { messages as en } from '../locales/en.po';
import { messages as zhCN } from '../locales/zh-CN.po';
import { messages as zhTW } from '../locales/zh-TW.po';
import { detectLocale, i18n, type AppLocale } from './core';

export { getLocale, setLocale, LOCALES, i18n } from './core';
export type { AppLocale } from './core';

export function initI18n(): AppLocale {
  const locale = detectLocale();
  i18n.load({ 'zh-CN': zhCN, en, 'zh-TW': zhTW });
  i18n.activate(locale);
  if (typeof document !== 'undefined') document.documentElement.lang = locale;
  return locale;
}

// Load catalogs during module evaluation, before App and its static labels are
// imported. main.tsx imports this module ahead of App for exactly that reason.
export const initialLocale = initI18n();
