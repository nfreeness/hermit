import { t } from '@lingui/core/macro';
import { errorText } from './i18n/server-errors';

/**
 * System notification copy: the title names the conversation, the body is the
 * reply or the one action/status that replaces it. One helper per event keeps
 * every runtime's notification in the same shape.
 */

export function sessionNotificationTitle(title: string | null | undefined): string {
  const line = title?.trim();
  return line || t`未命名会话`;
}

export function doneNotificationBody(preview: string | null | undefined): string {
  const line = preview?.trim();
  return line || t`已完成`;
}

export function errorNotificationBody(code: unknown, error: string | null | undefined, detail?: string): string {
  const text = errorText(code, error ?? '', detail).trim();
  return text || t`运行失败`;
}

export function permissionNotificationBody(toolName: string | undefined): string {
  return toolName ? t`等待你允许“${toolName}”` : t`等待你允许`;
}

export function questionNotificationBody(): string {
  return t`等待你回答`;
}

export function planNotificationBody(): string {
  return t`等待你确认计划`;
}

export function externalWaitNotificationBody(waitKind: 'approval' | 'input'): string {
  return waitKind === 'approval' ? t`外部终端正在等待你的允许` : t`外部终端正在等待你的输入`;
}
