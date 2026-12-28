import { app } from 'electron';
import { setLocaleProvider } from './localeCore.js';

setLocaleProvider(() => app.getLocale());

export * from './localeCore.js';
