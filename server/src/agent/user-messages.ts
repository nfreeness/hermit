import type { SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import type { ImageRef } from '@hermit/protocol';
import { readAttachmentAsync } from '../state/attachments.js';

/** A pending input stream that stays open until the query is finished. */
export class InputQueue implements AsyncIterable<SDKUserMessage> {
  private queue: SDKUserMessage[] = [];
  private waiters: ((result: IteratorResult<SDKUserMessage>) => void)[] = [];
  private closed = false;
  /**
   * The first prompt is assembled asynchronously (image attachments are read
   * off the event loop), but it owns the stream head before any steer can
   * push. Reserving the head keeps that order without blocking the caller.
   */
  private reservedHead: Promise<SDKUserMessage | null> | null = null;
  /**
   * Delivery is held until `release()`. Messages pushed while held keep their
   * order behind the first one, so a prompt that must not reach the CLI yet
   * still owns the head of the queue.
   */
  private gate: Promise<void> | null = null;
  private openGate: (() => void) | null = null;

  push(message: SDKUserMessage): boolean {
    if (this.closed) return false;
    const waiter = this.waiters.shift();
    if (waiter) waiter({ value: message, done: false });
    else this.queue.push(message);
    return true;
  }

  /** Reserve the head of the stream for a prompt that is still being built. */
  reserveHead(message: Promise<SDKUserMessage | null>): void {
    this.reservedHead = message;
  }

  hold(): void {
    if (this.gate) return;
    this.gate = new Promise((resolve) => {
      this.openGate = resolve;
    });
  }

  release(): void {
    this.openGate?.();
    this.openGate = null;
    this.gate = null;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    // Queued input must not leak to the consumer when the gate opens as part
    // of closing (for example a stop before the held prompt was delivered).
    this.queue.length = 0;
    this.release();
    for (const waiter of this.waiters.splice(0)) {
      waiter({ value: undefined, done: true });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    return {
      next: async () => {
        if (this.gate) await this.gate;
        if (this.reservedHead) {
          const head = this.reservedHead;
          this.reservedHead = null;
          const message = await head.catch(() => null);
          if (this.closed) return { value: undefined, done: true };
          if (message) return { value: message, done: false };
        }
        if (this.closed) return { value: undefined, done: true };
        if (this.queue.length > 0) {
          return { value: this.queue.shift()!, done: false };
        }
        return new Promise((resolve) => this.waiters.push(resolve));
      },
      return: () => {
        this.close();
        return Promise.resolve({ value: undefined, done: true });
      },
    };
  }
}

function wrapUserMessage(
  content: Record<string, unknown>[],
  sessionId: string | null,
  uuid: string,
  priority?: 'now' | 'next' | 'later',
): SDKUserMessage {
  if (content.length === 0) content.push({ type: 'text', text: '' });
  return {
    type: 'user',
    message: { role: 'user', content },
    parent_tool_use_id: null,
    uuid,
    ...(priority ? { priority } : {}),
    ...(sessionId ? { session_id: sessionId } : {}),
    timestamp: new Date().toISOString(),
  } as unknown as SDKUserMessage;
}

/**
 * Text-only fast path: no attachment bytes to read, so the message can be
 * handed to the runtime without an await (keeps the steer call synchronous).
 * Returns null when images need the async attachment read.
 */
export function buildUserMessageSync(
  text: string,
  images: ImageRef[],
  sessionId: string | null,
  uuid: string,
  priority?: 'now' | 'next' | 'later',
  referenceText?: string | null,
): SDKUserMessage | null {
  if (images.length > 0) return null;
  const content: Record<string, unknown>[] = [];
  if (text) content.push({ type: 'text', text });
  if (referenceText) content.push({ type: 'text', text: referenceText });
  return wrapUserMessage(content, sessionId, uuid, priority);
}

export async function buildUserMessage(
  text: string,
  images: ImageRef[],
  sessionId: string | null,
  uuid: string,
  priority?: 'now' | 'next' | 'later',
  referenceText?: string | null,
): Promise<SDKUserMessage> {
  if (images.length === 0) return buildUserMessageSync(text, images, sessionId, uuid, priority, referenceText)!;
  const content: Record<string, unknown>[] = [];
  if (text) content.push({ type: 'text', text });
  if (referenceText) content.push({ type: 'text', text: referenceText });
  for (const image of images) {
    const read = await readAttachmentAsync(image.id);
    if (!read) continue;
    content.push({
      type: 'image',
      source: {
        type: 'base64',
        media_type: read.mediaType,
        data: read.buffer.toString('base64'),
      },
    });
  }
  return wrapUserMessage(content, sessionId, uuid, priority);
}
