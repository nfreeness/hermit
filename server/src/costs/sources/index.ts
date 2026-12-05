/**
 * Registered usage sources, in the order the aggregator sees their batches.
 *
 * Adding a harness means writing an adapter under `sources/<id>/` and adding it
 * here. Nothing else in the cost service may import a source's internals.
 */
import type { UsageSource } from '../types.js';
import { claudeCodeSource } from './claude-code/index.js';
import { codexSource } from './codex/index.js';

export const SOURCES: readonly UsageSource[] = [claudeCodeSource, codexSource];

export function sourceById(id: string): UsageSource | undefined {
  return SOURCES.find((source) => source.id === id);
}
