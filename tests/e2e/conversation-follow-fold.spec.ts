import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect, type Page } from '@playwright/test';
import type { RunSnapshot, ServerMsg } from '@hermit/protocol';
import { readToken } from './token';
import { E2E_SANDBOX_DIR } from './sandbox';

const token = readToken();
const TOKEN_QUERY = `?token=${encodeURIComponent(token)}`;
const repoRoot = fileURLToPath(new URL('../..', import.meta.url)).replace(/\/+$/, '');
const PROJECT_DIR = path.join(
  E2E_SANDBOX_DIR,
  'claude',
  'projects',
  `-${repoRoot.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'root'}`,
);

type Row = Record<string, unknown>;

function isoNow(): string {
  return new Date().toISOString();
}

function parseMessage(message: string | Buffer): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(typeof message === 'string' ? message : message.toString('utf8'));
    return value && typeof value === 'object' ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

async function installSocket(page: Page, helloRuns: RunSnapshot[] = []): Promise<{ send(frame: unknown): void }> {
  let sendRaw: ((payload: string) => void) | null = null;
  await page.routeWebSocket(/\/ws(\?|$)/, (ws) => {
    sendRaw = (payload) => ws.send(payload);
    const server = ws.connectToServer();
    ws.onMessage((message) => {
      const parsed = parseMessage(message);
      if (parsed?.type === 'abort') return;
      server.send(message);
    });
    server.onMessage((message) => {
      const parsed = parseMessage(message);
      if (parsed?.type === 'hello') {
        parsed.runs = [...((parsed.runs as RunSnapshot[] | undefined) ?? []), ...helloRuns];
        ws.send(JSON.stringify(parsed));
        return;
      }
      ws.send(message);
    });
  });
  return {
    send(frame) {
      if (!sendRaw) throw new Error('websocket mock is not connected');
      sendRaw(JSON.stringify(frame));
    },
  };
}

async function seedStandard(page: Page): Promise<void> {
  await page.addInitScript(() => {
    localStorage.setItem(
      'hermit.prefs.v1',
      JSON.stringify({
        version: 1,
        values: {
          display: {
            timeline: 'standard',
            foldedReplies: 'final',
            showInternalEvents: false,
            sidebarRuntimeIcons: true,
          },
        },
      }),
    );
  });
}

class Fixture {
  readonly id = randomUUID();
  readonly file = path.join(PROJECT_DIR, `${this.id}.jsonl`);
  readonly cwd = repoRoot;
  parent: string | null = null;
  clock = Date.UTC(2026, 11, 20, 8, 0);
  counter = 0;
  rows: Row[] = [];
  constructor() {
    fs.mkdirSync(PROJECT_DIR, { recursive: true });
  }
  nextUuid(prefix: string): string {
    this.counter += 1;
    return `${this.id}-${prefix}-${this.counter}`;
  }
  nextTimestamp(): string {
    this.clock += 1000;
    return new Date(this.clock).toISOString();
  }
  base(type: string, uuid: string): Row {
    return {
      sessionId: this.id,
      cwd: this.cwd,
      isSidechain: false,
      isMeta: false,
      type,
      uuid,
      ...(this.parent ? { parentUuid: this.parent } : {}),
      timestamp: this.nextTimestamp(),
    };
  }
  user(text: string, uuid = this.nextUuid('u')): string {
    const row = {
      ...this.base('user', uuid),
      promptId: uuid,
      permissionMode: 'default',
      message: { role: 'user', content: text },
    };
    this.parent = uuid;
    this.rows.push(row);
    this.write();
    return uuid;
  }
  assistant(content: Row[], messageId: string): string {
    const uuid = this.nextUuid('a');
    const row = {
      ...this.base('assistant', uuid),
      message: { id: messageId, model: 'claude-sonnet-4-5', content },
    };
    this.parent = uuid;
    this.rows.push(row);
    this.write();
    return uuid;
  }
  write(): void {
    fs.writeFileSync(this.file, `${this.rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
  }
  cleanup(): void {
    fs.rmSync(this.file, { force: true });
  }
}

async function waitIndexed(page: Page, id: string): Promise<void> {
  await expect
    .poll(
      async () => {
        const response = await page.request.get(`/api/sessions/${id}${TOKEN_QUERY}`);
        return response.status();
      },
      { timeout: 20_000 },
    )
    .toBe(200);
}

function snapshot(sessionId: string, runId: string, turnId: string, events: ServerMsg[]): RunSnapshot {
  const now = isoNow();
  return {
    runId,
    sessionId,
    cwd: repoRoot,
    startedAt: now,
    turnStartedAt: now,
    turnActiveMs: 1000,
    currentTurnId: turnId,
    status: 'running',
    events,
    tasks: [],
    seq: 1,
  };
}

function userEvent(runId: string, turnId: string, text: string, id = turnId): ServerMsg {
  const now = isoNow();
  return {
    type: 'user_item',
    runId,
    item: { kind: 'user', id, text, timestamp: now, turnId },
    turnStartedAt: now,
    turnActiveMs: 0,
    currentTurnId: turnId,
  };
}

function assistantStarted(runId: string, itemId: string, turnId: string): ServerMsg {
  return { type: 'assistant_started', runId, itemId, timestamp: isoNow(), turnId, currentTurnId: turnId };
}

function blockStarted(runId: string, itemId: string, blockId: string, block: Row): ServerMsg {
  return { type: 'block_started', runId, itemId, blockId, block: block as never };
}

function toolBlock(id: string, command: string, background = false): Row {
  return {
    kind: 'tool',
    id,
    name: 'Bash',
    input: { command, ...(background ? { run_in_background: true } : {}) },
    running: true,
  };
}

function toolInput(runId: string, itemId: string, blockId: string, input: Row): ServerMsg {
  return { type: 'tool_input', runId, itemId, blockId, input };
}

function toolResult(runId: string, itemId: string, blockId: string, result = 'ok'): ServerMsg {
  return { type: 'tool_result', runId, itemId, blockId, result, isError: false };
}

const QUESTION = {
  question: '选哪一步？',
  header: '选择',
  multiSelect: false,
  options: [
    { label: 'A', description: '' },
    { label: 'B', description: '' },
  ],
};

function questionRequest(runId: string, requestId: string, toolUseId: string): ServerMsg {
  return { type: 'question_request', runId, requestId, toolUseId, questions: [QUESTION] };
}

function questionResolved(runId: string, requestId: string): ServerMsg {
  return { type: 'question_resolved', runId, requestId, answers: { [QUESTION.question]: 'A' } };
}

async function switchSidebarSession(page: Page, sessionId: string): Promise<void> {
  const collapsed = page.locator('.project-toggle[aria-expanded="false"]');
  while ((await collapsed.count()) > 0) await collapsed.first().click();
  const row = page.locator(`.session-row[data-session-id="${sessionId}"]`);
  await row.scrollIntoViewIfNeeded();
  await row.click();
  await expect(page.locator(`.session-row.active[data-session-id="${sessionId}"]`)).toHaveCount(1);
}

async function segmentStates(page: Page) {
  return page.locator('.focus-group.live').evaluate((node) =>
    [...node.querySelectorAll<HTMLElement>('.turn-segment')].map((segment) => ({
      key: segment.dataset.timelineKey ?? null,
      open: segment.classList.contains('open'),
    })),
  );
}

test('standard: a collapsed live group stays collapsed through activity split and waiting', async ({ page }) => {
  const fixture = new Fixture();
  try {
    const turnId = fixture.user('折叠持久化探针');
    await waitIndexed(page, fixture.id);
    await seedStandard(page);
    const runId = 'follow-fold-activity';
    const msg1 = `${fixture.id}-msg-1`;
    const mock = await installSocket(page, [
      snapshot(fixture.id, runId, turnId, [
        userEvent(runId, turnId, '折叠持久化探针'),
        assistantStarted(runId, msg1, turnId),
        blockStarted(runId, msg1, `${msg1}:0`, toolBlock('tool-follow-1', 'sleep 10')),
        blockStarted(runId, msg1, `${msg1}:1`, toolBlock('tool-follow-2', 'echo two')),
      ]),
    ]);
    await page.goto(`/session/${fixture.id}${TOKEN_QUERY}`);
    await expect(page.locator('.focus-group.live .turn-segment.open')).toHaveCount(1);

    await page.locator('.focus-group.live .turn-segment-head').first().click();
    await expect(page.locator('.focus-group.live .turn-segment.open')).toHaveCount(0);

    // The first call becomes a background activity outside the run; the
    // remaining call must keep the reader's folded placement.
    mock.send(toolInput(runId, msg1, `${msg1}:0`, { command: 'sleep 10', run_in_background: true }));
    await page.waitForTimeout(400);
    expect(await segmentStates(page)).toEqual([{ key: `p:t:${msg1}:1`, open: false }]);

    // The call completes while the model is waited on: it rejoins the run.
    mock.send(toolResult(runId, msg1, `${msg1}:0`));
    await page.waitForTimeout(500);
    expect(await segmentStates(page)).toEqual([{ key: `p:t:${msg1}:0`, open: false }]);

    // The transcript catches up with the same assistant row on disk.
    fixture.assistant(
      [
        {
          type: 'tool_use',
          id: 'tool-follow-1',
          name: 'Bash',
          input: { command: 'sleep 10', run_in_background: true },
        },
        { type: 'tool_use', id: 'tool-follow-2', name: 'Bash', input: { command: 'echo two' } },
      ],
      msg1,
    );
    await page.waitForTimeout(1200);
    expect(await segmentStates(page)).toEqual([{ key: `p:t:${msg1}:0`, open: false }]);
  } finally {
    fixture.cleanup();
  }
});

test('standard: a running activity row does not make the live process group non-current', async ({ page }) => {
  const fixture = new Fixture();
  try {
    const turnId = fixture.user('活动组当前性探针');
    await waitIndexed(page, fixture.id);
    await seedStandard(page);
    const runId = 'follow-fold-running-activity';
    const msg1 = `${fixture.id}-msg-1`;
    await installSocket(page, [
      snapshot(fixture.id, runId, turnId, [
        userEvent(runId, turnId, '活动组当前性探针'),
        assistantStarted(runId, msg1, turnId),
        blockStarted(runId, msg1, `${msg1}:0`, { kind: 'thinking', text: '先看一下', done: false }),
        blockStarted(runId, msg1, `${msg1}:1`, toolBlock('tool-act-1', 'sleep 10', true)),
      ]),
    ]);
    await page.goto(`/session/${fixture.id}${TOKEN_QUERY}`);
    await expect(page.locator('.focus-group.live .turn-segment.open')).toHaveCount(1);
    expect(await segmentStates(page)).toEqual([{ key: `p:h:${msg1}:0`, open: true }]);
  } finally {
    fixture.cleanup();
  }
});

test('inner reading: scrolling a capped group body up leaves both inner and main viewport alone', async ({ page }) => {
  const fixture = new Fixture();
  try {
    fixture.user('内层滚动探针');
    for (let index = 0; index < 12; index += 1) {
      const userUuid = fixture.nextUuid('u');
      fixture.user(`历史提问 ${index}\n\n${'内容 '.repeat(120)}`, userUuid);
      fixture.assistant(
        [{ type: 'text', text: `历史回答 ${index}\n\n${'答案 '.repeat(120)}` }],
        `${fixture.id}-old-${index}`,
      );
    }
    const turnId = fixture.user(`当前问题\n\n${'长内容 '.repeat(80)}`);
    await waitIndexed(page, fixture.id);
    await seedStandard(page);
    const runId = 'follow-fold-inner-scroll';
    const msg1 = `${fixture.id}-msg-inner-1`;
    const events: ServerMsg[] = [userEvent(runId, turnId, '当前问题'), assistantStarted(runId, msg1, turnId)];
    for (let index = 0; index < 18; index += 1) {
      events.push(blockStarted(runId, msg1, `${msg1}:${index}`, toolBlock(`tool-inner-${index}`, `echo ${index}`)));
    }
    const mock = await installSocket(page, [snapshot(fixture.id, runId, turnId, events)]);
    await page.goto(`/session/${fixture.id}${TOKEN_QUERY}`);
    const body = page.locator('.focus-group.live .turn-segment-body.capped');
    await expect(body).toBeVisible();
    await expect.poll(async () => body.evaluate((node) => node.scrollHeight > node.clientHeight + 20)).toBe(true);
    await page.waitForTimeout(500);

    const mainBefore = await page.locator('.messages').evaluate((node) => {
      const el = node as HTMLElement;
      const topRow = [...el.querySelectorAll<HTMLElement>('[data-transcript-row]')].find(
        (row) => row.getBoundingClientRect().bottom > el.getBoundingClientRect().top + 8,
      );
      return {
        top: Math.round(el.scrollTop),
        floor: Math.round(el.scrollHeight - el.clientHeight),
        row: topRow?.dataset.transcriptRow ?? null,
      };
    });
    expect(mainBefore.top).toBe(mainBefore.floor);

    const innerBefore = await body.evaluate((node) => {
      const el = node as HTMLElement;
      el.scrollTop = Math.max(0, el.scrollHeight - el.clientHeight - 80);
      return Math.round(el.scrollTop);
    });
    await page.waitForTimeout(250);

    // A new call joins the capped group and reply prose streams in the same
    // message. A later assistant_started would settle the still-running tools,
    // which is the new-message residue path rather than an open process group.
    mock.send(blockStarted(runId, msg1, `${msg1}:18`, toolBlock('tool-inner-18', 'echo 18')));
    mock.send(blockStarted(runId, msg1, `${msg1}:19`, { kind: 'text', text: `新回答到了\n\n${'结果 '.repeat(100)}` }));
    await page.waitForTimeout(800);

    const innerAfter = await body.evaluate((node) => Math.round((node as HTMLElement).scrollTop));
    expect(Math.abs(innerAfter - innerBefore)).toBeLessThanOrEqual(2);
    const mainAfter = await page.locator('.messages').evaluate((node) => {
      const el = node as HTMLElement;
      const topRow = [...el.querySelectorAll<HTMLElement>('[data-transcript-row]')].find(
        (row) => row.getBoundingClientRect().bottom > el.getBoundingClientRect().top + 8,
      );
      return { top: Math.round(el.scrollTop), row: topRow?.dataset.transcriptRow ?? null };
    });
    expect(Math.abs(mainAfter.top - mainBefore.top)).toBeLessThanOrEqual(2);
    expect(mainAfter.row).toBe(mainBefore.row);
  } finally {
    fixture.cleanup();
  }
});

test('switching sessions with shared node ids keeps their reader placements separate', async ({ page }) => {
  const sharedMessageId = 'shared-message';
  const build = (label: string): Fixture => {
    const fixture = new Fixture();
    fixture.user(label);
    fixture.assistant(
      [
        { type: 'tool_use', id: 'tool-scope-1', name: 'Bash', input: { command: 'echo one' } },
        { type: 'tool_use', id: 'tool-scope-2', name: 'Bash', input: { command: 'echo two' } },
        { type: 'text', text: `${label} 的回答` },
      ],
      sharedMessageId,
    );
    return fixture;
  };
  const first = build('隔离会话 A');
  const second = build('隔离会话 B');
  try {
    await waitIndexed(page, first.id);
    await waitIndexed(page, second.id);
    await seedStandard(page);
    await page.goto(`/session/${first.id}${TOKEN_QUERY}`);
    await page.locator('.turn-digest').click();
    const firstGroup = page.locator('.turn-segment.open');
    await expect(firstGroup).toHaveCount(1);
    await firstGroup.locator('.turn-segment-head').click();
    await expect(page.locator('.turn-segment.open')).toHaveCount(0);

    await switchSidebarSession(page, second.id);
    await expect(page.locator(`.session-row.active[data-session-id="${second.id}"]`)).toHaveCount(1);
    await expect(page.locator('.messages')).toContainText('隔离会话 B');
    await page.locator('.turn-digest').click();
    // The forked/shared node id must not inherit the first session's collapse.
    await expect(page.locator('.turn-segment.open')).toHaveCount(1);
  } finally {
    first.cleanup();
    second.cleanup();
  }
});

test('a question disclosure survives the live-to-disk merge', async ({ page }) => {
  const fixture = new Fixture();
  try {
    const turnId = fixture.user('提问行合并探针');
    await waitIndexed(page, fixture.id);
    await seedStandard(page);
    const runId = 'follow-fold-question';
    await installSocket(page, [
      snapshot(fixture.id, runId, turnId, [
        userEvent(runId, turnId, '提问行合并探针'),
        questionRequest(runId, 'question-req-1', 'tool-q1'),
        questionResolved(runId, 'question-req-1'),
      ]),
    ]);
    await page.goto(`/session/${fixture.id}${TOKEN_QUERY}`);
    const question = page.locator('.question-step');
    await expect(question).toHaveCount(1);
    await question.locator('.tool-head').click();
    await expect(page.locator('.question-step.open')).toHaveCount(1);

    // The answer lands in the transcript: the live item id is replaced by the
    // parser's row id while the AskUserQuestion tool_use id stays the same.
    fixture.assistant(
      [{ type: 'tool_use', id: 'tool-q1', name: 'AskUserQuestion', input: { questions: [QUESTION] } }],
      `${fixture.id}-question-msg`,
    );
    fixture.assistant([{ type: 'text', text: '提问落盘标记' }], `${fixture.id}-question-after`);
    await expect(page.locator('.messages')).toContainText('提问落盘标记');
    await expect(page.locator('.question-step')).toHaveCount(1);
    await expect(page.locator('.question-step.open')).toHaveCount(1);
  } finally {
    fixture.cleanup();
  }
});
