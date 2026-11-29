/**
 * Last-resort list prices, used only when neither the remote snapshot nor a
 * user override can price a model.
 *
 * It is deliberately conservative: only public list prices, grouped by the
 * provider that publishes them. A reseller's price is never in here, and an
 * unknown id is reported as unpriced rather than silently priced as Sonnet —
 * that is how an earlier flat table turned a DeepSeek session into a Claude
 * bill.
 */
import type { PeakBasis } from './types.js';

export interface BundledPrice {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cacheWrite1h?: number;
  /** Defaults to the provider's own rule; an old standard rate must say flat. */
  peakBasis?: PeakBasis;
  family?: string;
  name?: string;
}

/** 2026-11 list prices, USD per million tokens. */
export const BUNDLED_PROVIDERS: Record<string, Record<string, BundledPrice>> = {
  anthropic: {
    'claude-fable-5-1': { input: 10, output: 50, cacheRead: 0.25, cacheWrite: 12.5, name: 'Claude Fable 5.1' },
    'claude-fable-5': { input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5, name: 'Claude Fable 5' },
    'claude-mythos-5-1': { input: 10, output: 50, cacheRead: 0.25, cacheWrite: 12.5, name: 'Claude Mythos 5.1' },
    'claude-mythos-5': { input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5, name: 'Claude Mythos 5' },
    'claude-opus-5-5': { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5, name: 'Claude Opus 5.5' },
    'claude-opus-5': { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25, name: 'Claude Opus 5' },
    'claude-opus-4-8': { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25, name: 'Claude Opus 4.8' },
    'claude-opus-4-7': { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25, name: 'Claude Opus 4.7' },
    'claude-opus-4-6': { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25, name: 'Claude Opus 4.6' },
    'claude-opus-4-5': { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25, name: 'Claude Opus 4.5' },
    'claude-opus-4-1': { input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75, name: 'Claude Opus 4.1' },
    'claude-opus-4': { input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75, name: 'Claude Opus 4' },
    'claude-opus-3': { input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75, name: 'Claude Opus 3' },
    'claude-sonnet-5': { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5, name: 'Claude Sonnet 5' },
    'claude-sonnet-4-6': { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75, name: 'Claude Sonnet 4.6' },
    'claude-sonnet-4-5': { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75, name: 'Claude Sonnet 4.5' },
    'claude-sonnet-4': { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75, name: 'Claude Sonnet 4' },
    'claude-3-7-sonnet': { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75, name: 'Claude Sonnet 3.7' },
    'claude-3-5-sonnet': { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75, name: 'Claude Sonnet 3.5' },
    'claude-haiku-5-5': { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125, name: 'Claude Haiku 5.5' },
    'claude-haiku-4-5': { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25, name: 'Claude Haiku 4.5' },
    'claude-3-5-haiku': { input: 0.8, output: 4, cacheRead: 0.08, cacheWrite: 1, name: 'Claude Haiku 3.5' },
    'claude-haiku-3-5': { input: 0.8, output: 4, cacheRead: 0.08, cacheWrite: 1, name: 'Claude Haiku 3.5' },
    'claude-3-haiku': { input: 0.25, output: 1.25, cacheRead: 0.03, cacheWrite: 0.3, name: 'Claude Haiku 3' },
    'claude-haiku-3': { input: 0.25, output: 1.25, cacheRead: 0.03, cacheWrite: 0.3, name: 'Claude Haiku 3' },
  },
  deepseek: {
    'deepseek-flash': {
      input: 0.15,
      output: 0.6,
      cacheRead: 0.003,
      cacheWrite: 0.15,
      family: 'deepseek-flash',
      name: 'DeepSeek V4.1 Flash 1017',
    },
    'deepseek-v4-pro': {
      input: 0.66,
      output: 1.98,
      cacheRead: 0.022,
      cacheWrite: 0.66,
      family: 'deepseek-thinking',
      name: 'DeepSeek V4 Pro',
    },
    // 0.28/0.42 is the old standard rate, not the current off-peak half;
    // applying the peak rule to it would double-charge every call.
    'deepseek-chat': {
      input: 0.28,
      output: 0.42,
      cacheRead: 0.028,
      cacheWrite: 0.28,
      peakBasis: 'flat',
      family: 'deepseek-flash',
    },
    'deepseek-reasoner': {
      input: 0.28,
      output: 0.42,
      cacheRead: 0.028,
      cacheWrite: 0.28,
      peakBasis: 'flat',
      family: 'deepseek-thinking',
    },
    'deepseek-v3': {
      input: 0.28,
      output: 0.42,
      cacheRead: 0.028,
      cacheWrite: 0.28,
      peakBasis: 'flat',
      family: 'deepseek-flash',
    },
    'deepseek-v3-2': {
      input: 0.28,
      output: 0.42,
      cacheRead: 0.028,
      cacheWrite: 0.28,
      peakBasis: 'flat',
      family: 'deepseek-flash',
    },
  },
  google: {
    'gemini-2-5-pro': { input: 1.25, output: 10, cacheRead: 0.31, cacheWrite: 1.25, family: 'gemini-pro' },
    'gemini-2-5-flash': { input: 0.3, output: 2.5, cacheRead: 0.075, cacheWrite: 0.3, family: 'gemini-flash' },
  },
};
