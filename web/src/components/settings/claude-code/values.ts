/**
 * Value helpers for the Claude Code settings editor: dotted-path reads and
 * patches, display labels, and shared empty objects.
 */

import type { ClaudeSettingsProvenance } from '@hermit/protocol';
import { t } from '@lingui/core/macro';
import { switchUnsetLabel } from '../switch-defaults';
import type { Field } from './schema';

export function readPath(source: Record<string, unknown>, key: string): unknown {
  let cursor: unknown = source;
  for (const part of key.split('.')) {
    if (!cursor || typeof cursor !== 'object') return undefined;
    cursor = (cursor as Record<string, unknown>)[part];
  }
  return cursor;
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Whether a switch is on, including switches stored as an `env` string.
 * Matches the CLI's own checks: `nonempty` is `Boolean(value)`, `truthy` is
 * 1/true/yes/on after trimming and lowercasing.
 */
export function isSwitchOn(field: Field, value: unknown): boolean {
  if (field.type !== 'switch') return false;
  if (!field.env) return value === true;
  if (typeof value !== 'string') return false;
  if (field.env === 'truthy') return ['1', 'true', 'yes', 'on'].includes(value.toLowerCase().trim());
  return value.length > 0;
}

export function labelFor(value: unknown, field: Field): string {
  if (value === undefined || value === null) {
    if (field.type === 'switch') return switchUnsetLabel(field);
    return t`未设置`;
  }
  if (field.type === 'switch') return isSwitchOn(field, value) ? t`开启` : t`关闭`;
  if (field.type === 'list' || field.type === 'lines') {
    const items = Array.isArray(value) ? value : [value];
    return t`${items.length} 项`;
  }
  if (field.type === 'json') {
    if (Array.isArray(value)) return t`${value.length} 项`;
    if (isPlainObject(value)) return t`${Object.keys(value).length} 个键`;
    return String(value);
  }
  if (field.type === 'select') {
    const hit = field.options?.find((option) => option.value === value);
    return hit?.label ?? String(value);
  }
  return String(value);
}

/** Shared empty values, so an absent file does not produce a new object per render. */
export const EMPTY_SETTINGS: Record<string, unknown> = Object.freeze({});
export const EMPTY_PROVENANCE: Record<string, ClaudeSettingsProvenance> = Object.freeze({});

/**
 * Applies a dotted-path patch to a settings object, the same way the server
 * does. A null leaf removes the key and any parent the removal emptied, so the
 * optimistic copy matches what will land on disk.
 */
export function patchValue(base: Record<string, unknown>, patch: Record<string, unknown>): Record<string, unknown> {
  const next = structuredClone(base) as Record<string, unknown>;
  for (const [key, value] of Object.entries(patch)) {
    const parts = key.split('.').filter(Boolean);
    if (parts.length === 0) continue;
    const removing = value === null || value === undefined;
    const trail: Record<string, unknown>[] = [next];
    let cursor: Record<string, unknown> = next;
    let blocked = false;
    for (let i = 0; i < parts.length - 1; i += 1) {
      const part = parts[i];
      const child = cursor[part];
      if (!isPlainObject(child)) {
        if (removing) {
          blocked = true;
          break;
        }
        const fresh: Record<string, unknown> = {};
        cursor[part] = fresh;
        cursor = fresh;
      } else {
        cursor = child;
      }
      trail.push(cursor);
    }
    if (blocked) continue;
    const leaf = parts[parts.length - 1];
    if (removing) {
      delete cursor[leaf];
      for (let i = trail.length - 1; i > 0; i -= 1) {
        if (Object.keys(trail[i]).length > 0) break;
        delete trail[i - 1][parts[i - 1]];
      }
    } else {
      cursor[leaf] = value;
    }
  }
  return next;
}
