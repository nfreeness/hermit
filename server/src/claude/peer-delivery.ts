/**
 * Claude Code tells the sending session when a cross-session message did not
 * arrive. Two channels carry the same lifecycle:
 *
 * - A model-facing `user` meta row (or queued command) starting with
 *   `[Cross-session delivery notice]`, written by the harness. It may also be
 *   persisted inside a `<task-notification>` wrapper.
 * - A warning-level `system/informational` line shown in the conversation.
 *   Hermit treats the persisted model row as the single visible source and
 *   hides the live warning, because SDK transcripts do not persist that line.
 *
 * Neither is user input. Intermediate `held` and successful release notices
 * stay hidden; terminal failures become one warning notice worded by Hermit.
 */

export const PEER_DELIVERY_PREFIX = '[Cross-session delivery notice]';

const TASK_NOTIFICATION_OPEN = '<task-notification>';
const TASK_NOTIFICATION_CLOSE = '</task-notification>';

export type PeerDeliveryCode =
  | 'peer_delivery_expired'
  | 'peer_delivery_denied'
  | 'peer_delivery_refused'
  | 'peer_delivery_dropped'
  | 'peer_delivery_failed';

export type PeerDeliveryFeedback =
  | { action: 'hide' }
  | { action: 'notice'; code: PeerDeliveryCode; detail?: string; text: string };

const WARNING_PREFIX = /^Cross-session messages?(?: \(\d+\))? /;

function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') return '';
    const entry = block as Record<string, unknown>;
    if (entry.type === 'tool_result') return '';
    if (entry.type === 'text' && typeof entry.text === 'string') parts.push(entry.text);
    else if (entry.type !== 'image') return '';
  }
  return parts.join('\n');
}

/**
 * Returns the `[Cross-session delivery notice]` text carried by a harness row,
 * unwrapping the `<task-notification>` envelope the CLI uses for local drops
 * that did not wake the session. A notice quoted inside `<result>` belongs to
 * a task report, not to the delivery lifecycle, so it is ignored.
 */
export function peerDeliveryNoticeText(content: unknown): string | null {
  const text = contentText(content).trim();
  if (text.startsWith(PEER_DELIVERY_PREFIX)) return text;
  if (!text.startsWith(TASK_NOTIFICATION_OPEN)) return null;
  const close = text.lastIndexOf(TASK_NOTIFICATION_CLOSE);
  if (close <= TASK_NOTIFICATION_OPEN.length) return null;
  const body = text.slice(TASK_NOTIFICATION_OPEN.length, close);
  const resultAt = body.indexOf('<result>');
  const limit = resultAt >= 0 ? resultAt : body.length;
  const atStart = body.startsWith(PEER_DELIVERY_PREFIX);
  const prefixAt = atStart ? 0 : body.lastIndexOf(`\n${PEER_DELIVERY_PREFIX}`, limit);
  if (prefixAt < 0 || prefixAt >= limit) return null;
  return body.slice(atStart ? 0 : prefixAt + 1, limit).trim();
}

function recipientDetail(text: string): string | undefined {
  const match = /recipient:\s*(@[A-Za-z0-9._-]+)/.exec(text);
  return match?.[1];
}

/** Message ids carried by a model-facing delivery notice. UI warnings omit them. */
export function peerDeliveryMsgIds(text: string): string[] {
  const parenthesized = /\(([^)]*)\)/.exec(text)?.[1];
  if (!parenthesized) return [];
  for (const part of parenthesized.split(';')) {
    const trimmed = part.trim();
    if (!trimmed.startsWith('msg_id:')) continue;
    return trimmed
      .slice('msg_id:'.length)
      .split(',')
      .map((id) => id.trim())
      .filter(Boolean);
  }
  return [];
}

export function peerDeliveryText(code: PeerDeliveryCode, detail?: string): string {
  const subject = detail ? `发给 ${detail} 的跨会话消息` : '跨会话消息';
  switch (code) {
    case 'peer_delivery_expired':
      return `${subject}未送达：未获批准，已过期`;
    case 'peer_delivery_denied':
      return `${subject}未送达：对方用户已拒绝`;
    case 'peer_delivery_refused':
      return `${subject}未送达：对方会话不接收跨会话消息`;
    case 'peer_delivery_dropped':
      return `${subject}未送达：对方会话已丢弃`;
    case 'peer_delivery_failed':
      return `${subject}未送达`;
  }
}

function notice(code: PeerDeliveryCode, text: string): PeerDeliveryFeedback {
  const detail = recipientDetail(text);
  return {
    action: 'notice',
    code,
    ...(detail ? { detail } : {}),
    text: peerDeliveryText(code, detail),
  };
}

function outcome(text: string): PeerDeliveryFeedback | null {
  if (
    /approved and released to that session/i.test(text) ||
    /that session reports that it has now accepted/i.test(text) ||
    /that session reports that its Claude has now been given/i.test(text) ||
    /that session reports that it is no longer holding/i.test(text) ||
    /^Cross-session messages?(?: \(\d+\))? released\b/i.test(text) ||
    /^Cross-session messages?(?: \(\d+\))? delivered\b/i.test(text) ||
    /^Cross-session messages?(?: \(\d+\))? accepted\b/i.test(text) ||
    /Cross-session message released after approval/i.test(text) ||
    /Cross-session message delivered after all/i.test(text) ||
    /Cross-session message accepted after all/i.test(text)
  ) {
    return { action: 'hide' };
  }
  if (
    /not approved before expiry/i.test(text) ||
    /expired without approval/i.test(text) ||
    /nobody approved (?:it|them) in time/i.test(text)
  ) {
    return notice('peer_delivery_expired', text);
  }
  if (/denied by the recipient user/i.test(text) || /user declined/i.test(text)) {
    return notice('peer_delivery_denied', text);
  }
  if (
    /\bwas refused\b/i.test(text) ||
    /\bwere refused\b/i.test(text) ||
    /not accepting cross-session messages/i.test(text) ||
    /does not accept cross-session messages/i.test(text) ||
    /^Cross-session messages?(?: \(\d+\))? refused\b/i.test(text)
  ) {
    return notice('peer_delivery_refused', text);
  }
  if (
    /dropped at (?:that|the recipient) session's inbox/i.test(text) ||
    /reports that it dropped (?:it|them)/i.test(text)
  ) {
    return notice('peer_delivery_dropped', text);
  }
  if (
    /\bwas held by that session\b/i.test(text) ||
    /\bwere held by that session\b/i.test(text) ||
    /^Cross-session messages?(?: \(\d+\))? held\b/i.test(text) ||
    /that session reports that it is holding/i.test(text)
  ) {
    return { action: 'hide' };
  }
  if (
    /\bNOT delivered\b/i.test(text) ||
    /Not delivered to that session's Claude/i.test(text) ||
    /^Cross-session messages?(?: \(\d+\))? not delivered\b/i.test(text)
  ) {
    return notice('peer_delivery_failed', text);
  }
  if (text.startsWith(PEER_DELIVERY_PREFIX)) return { action: 'hide' };
  return null;
}

export function classifyPeerDeliveryText(text: string): PeerDeliveryFeedback | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith(PEER_DELIVERY_PREFIX) && !WARNING_PREFIX.test(trimmed)) return null;
  return outcome(trimmed);
}

/** A harness-injected meta user row carrying a delivery notice. */
export function readPeerDeliveryRow(row: Record<string, unknown>): PeerDeliveryFeedback | null {
  if (row.type !== 'user') return null;
  const harnessInjected =
    row.isMeta === true || row.rowSource === 'harness' || row.turnOrigin === 'system' || row.promptSource === 'system';
  if (!harnessInjected) return null;
  const message = row.message as Record<string, unknown> | undefined;
  const text = peerDeliveryNoticeText(message?.content);
  if (!text) return null;
  return classifyPeerDeliveryText(text);
}

/** A queued command attachment carrying a harness-injected delivery notice. */
export function readPeerDeliveryPrompt(attachment: Record<string, unknown>): PeerDeliveryFeedback | null {
  const harnessInjected = attachment.isMeta === true || attachment.rowSource === 'harness';
  if (!harnessInjected) return null;
  const text = peerDeliveryNoticeText(attachment.prompt);
  if (!text) return null;
  return classifyPeerDeliveryText(text);
}
