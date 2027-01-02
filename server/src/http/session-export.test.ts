import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import type { ImageRef, Item, SessionDetail, SessionSummary } from '@hermit/protocol';

/**
 * Export contract: shared package rendering without vite/global Lingui, prepare
 * live-gap semantics, streaming with backpressure/cancel, attachment safety and
 * the auth gate on both export routes.
 */
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-session-export-'));
const stateDir = path.join(root, 'state');
const dataDir = path.join(root, 'data');
process.env.HERMIT_STATE_DIR = stateDir;
process.env.HERMIT_DATA_DIR = dataDir;
process.env.HERMIT_CONFIG_FILE = path.join(root, 'config.json');
process.env.HERMIT_TOKEN = 'export-test-token-9x2k';
fs.mkdirSync(stateDir, { recursive: true });
fs.mkdirSync(dataDir, { recursive: true });

const { apiRouter } = await import('./api.js');
const { checkHttpAccess } = await import('./auth.js');
const { buildExportStreamUrl, parseExportQuery, prepareSessionExport, requestOrigin, streamSessionExport } =
  await import('./session-export.js');
const { ATTACHMENTS_DIR } = await import('../config.js');
const { readAttachmentBounded, saveAttachmentBuffer } = await import('../state/attachments.js');
const {
  buildSessionHtml,
  buildSessionMarkdown,
  collectAttachmentIds,
  collectImageUrls,
  renderExportHtmlChunks,
  renderExportMarkdownChunks,
  renderSessionExport,
  rootVariableStyle,
} = await import('@hermit/export');
const { EXPORT_BASE_TOKEN_CSS, EXPORT_FAMILY_TOKEN_CSS } = await import('@hermit/export/css');
const { RunManager } = await import('../agent/run-manager.js');
const { PromptStore } = await import('../agent/system-prompts.js');
const { startTurnClock } = await import('../agent/turn-clock.js');

const TOKEN = process.env.HERMIT_TOKEN;
const PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00,
  0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53, 0xde,
]);

function image(name: string): ImageRef {
  const saved = saveAttachmentBuffer(Buffer.concat([PNG, Buffer.from(name)]), name);
  assert.ok(saved.image);
  return saved.image;
}

function summary(id: string, overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id,
    projectId: 'proj-export',
    projectPath: '/tmp/project-export',
    backend: 'claude-code',
    title: '导出测试',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
    messageCount: 4,
    model: 'claude-sonnet-4',
    permissionMode: null,
    costUsd: null,
    size: 128,
    ...overrides,
  };
}

function sampleDetail(id = 's-export'): SessionDetail {
  const userImage = image('user-shot.png');
  const toolImage = image('tool-shot.png');
  const items: Item[] = [
    {
      kind: 'user',
      id: 'u1',
      timestamp: '2026-01-01T00:00:00.000Z',
      text: '请检查 **这个** 文件 <script>alert(1)</script> [link](https://example.com/a?x=1&y=2)',
      images: [userImage],
    },
    {
      kind: 'assistant',
      id: 'a1',
      timestamp: '2026-01-01T00:00:05.000Z',
      blocks: [
        { kind: 'thinking', text: '先读文件' },
        { kind: 'text', text: '回答 <img src=x onerror=alert(1)> & done' },
        {
          kind: 'tool',
          id: 't1',
          name: 'Read',
          input: { file_path: '/tmp/project/src/a.ts' },
          result: 'const x = 1;\nconst y = 2;',
        },
        {
          kind: 'tool',
          id: 't2',
          name: 'Bash',
          input: { command: 'ls -la' },
          result: 'permission denied',
          isError: true,
          images: [toolImage],
        },
      ],
    },
    {
      kind: 'question',
      id: 'q1',
      timestamp: '2026-01-01T00:00:10.000Z',
      questions: [
        {
          question: '选择方案',
          header: '方案',
          multiSelect: false,
          options: [
            { label: 'A', description: '方案 A' },
            { label: 'B', description: '方案 B' },
          ],
        },
      ],
      answers: { 选择方案: 'A' },
    },
    {
      kind: 'compact',
      id: 'c1',
      timestamp: '2026-01-01T00:00:12.000Z',
      trigger: 'auto',
      preTokens: 12000,
      postTokens: 3000,
      durationMs: 1200,
      summary: '压缩摘要',
    },
    { kind: 'recap', id: 'r1', timestamp: '2026-01-01T00:00:13.000Z', text: '回顾内容' },
    {
      kind: 'plan',
      id: 'p1',
      timestamp: '2026-01-01T00:00:14.000Z',
      plan: {
        scope: '导出',
        items: [
          { content: '步骤一', status: 'completed' },
          { content: '步骤二', status: 'in_progress' },
        ],
      },
    },
    {
      kind: 'wrap_up',
      id: 'w1',
      timestamp: '2026-01-01T00:00:15.000Z',
      recap: '收尾总结',
      ask: '继续吗？',
      actions: [{ label: '确认', action: 'confirm' }],
    },
    { kind: 'notice', id: 'n1', timestamp: '2026-01-01T00:00:16.000Z', text: '提示', level: 'info' },
  ];
  return { summary: summary(id), items, turns: [] };
}

function options(locale: 'zh-CN' | 'en' | 'zh-TW', overrides: Record<string, unknown> = {}) {
  return {
    locale,
    origin: 'http://127.0.0.1:8787',
    themeFamily: 'graphite' as const,
    theme: 'light' as const,
    uiFontSize: 14,
    codeFontSize: 12,
    exportedAt: '2026-01-02T03:04:05.000Z',
    ...overrides,
  };
}

/* ------------------------------ shared renderer --------------------------- */

test('shared renderer localizes three locales without vite or a global Lingui instance', () => {
  const detail = sampleDetail();
  const zh = buildSessionMarkdown(detail, options('zh-CN'));
  const en = buildSessionMarkdown(detail, options('en'));
  const tw = buildSessionMarkdown(detail, options('zh-TW'));
  assert.match(zh, /\*\*用户\*\*/);
  assert.match(en, /\*\*User\*\*/);
  assert.match(tw, /\*\*使用者\*\*/);
  assert.match(zh, /\*\*计划\*\*/);
  assert.match(en, /\*\*Plan\*\*/);
  assert.match(tw, /\*\*計畫\*\*/);
  assert.notEqual(zh, en);
  assert.notEqual(en, tw);
  // Image markdown carries the request origin and never the access token.
  assert.match(zh, /!\[user-shot\.png\]\(http:\/\/127\.0\.0\.1:8787\/api\/attachments\/[a-f0-9]{64}\?sig=/);
  assert.equal(zh.includes(TOKEN as string), false);
  assert.equal(en.includes(TOKEN as string), false);
});

test('export renders peer messages with sender and source in markdown and HTML', () => {
  const detail: SessionDetail = {
    summary: summary('s-peer-export'),
    turns: [],
    items: [
      {
        kind: 'agent_message',
        id: 'm1',
        timestamp: '2026-01-01T00:00:03.000Z',
        text: '找到 **两个** 问题 <script>x</script>',
        fromName: 'hermit-34',
        source: 'session',
        fromAddress: 'uds:/tmp/c.sock',
        fromMode: 'bypass',
      },
      {
        kind: 'agent_message',
        id: 'm2',
        timestamp: null,
        text: '子代理汇报',
        fromName: '',
        source: 'subagent',
      },
    ],
  };
  const markdown = buildSessionMarkdown(detail, options('en'));
  assert.match(markdown, /\*\*From another session · hermit-34\*\* · \d{4}-\d{2}-\d{2} \d{2}:\d{2}/);
  assert.match(markdown, /找到 \*\*两个\*\* 问题 <script>x<\/script>/);
  assert.match(markdown, /\*\*From subagent · Unknown\*\*/);
  assert.match(markdown, /子代理汇报/);
  assert.equal(markdown.includes('uds:/tmp/c.sock'), false);

  const zh = buildSessionMarkdown(detail, options('zh-CN'));
  assert.match(zh, /\*\*来自其他会话 · hermit-34\*\*/);
  assert.match(zh, /\*\*来自子代理 · 未知\*\*/);

  const html = buildSessionHtml(detail, options('en'));
  assert.match(html, /agent-message-stack/);
  assert.match(html, /agent-message-bubble/);
  assert.match(html, /From another session/);
  assert.match(html, /hermit-34/);
  assert.match(html, /From subagent/);
  assert.match(html, /&lt;script&gt;x&lt;\/script&gt;/);
  assert.equal(html.includes('<script>x</script>'), false);
});

test('HTML renderer carries locale, theme family x mode and user font scaling', () => {
  const detail = sampleDetail();
  const images = new Map(collectImageUrls(detail).map((url) => [url, 'data:image/png;base64,AAAA']));
  for (const locale of ['zh-CN', 'en', 'zh-TW'] as const) {
    for (const themeFamily of ['graphite', 'clay'] as const) {
      for (const theme of ['light', 'dark'] as const) {
        const html = buildSessionHtml(
          detail,
          options(locale, { themeFamily, theme, uiFontSize: 16, codeFontSize: 15, images }),
        );
        assert.match(
          html,
          new RegExp(`<html lang="${locale}" data-theme-family="${themeFamily}" data-theme="${theme}"`),
        );
        assert.match(html, /--app-ui-font-size: 16px/);
        assert.match(html, /--app-code-font-size: 15px/);
        assert.match(html, /--ui-scale: 1\.1428571428571428/);
        assert.match(html, /--bg:/);
        assert.match(html, /data:image\/png;base64,AAAA/);
        assert.equal(html.includes('<script>alert(1)</script>'), false);
        assert.equal(html.includes('<img src=x onerror=alert(1)>'), false);
        assert.equal(html.includes(TOKEN as string), false);
        assert.equal(html.includes('Bearer '), false);
      }
    }
  }
  assert.equal(rootVariableStyle({ uiFontSize: 14, codeFontSize: 12 }).includes('--ui-scale: 1;'), true);
});

test('generated token CSS mirrors web/tokens/*.json for every family and mode', () => {
  const tokensDir = path.join(process.cwd(), '..', 'web', 'tokens');
  const tokens = (name: string) => JSON.parse(fs.readFileSync(path.join(tokensDir, name), 'utf8'));
  const light = tokens('color.light.json');
  const dark = tokens('color.dark.json');
  const families = fs
    .readdirSync(tokensDir)
    .map((file) => file.match(/^family\.(.+)\.light\.json$/)?.[1])
    .filter((id): id is string => Boolean(id))
    .sort();
  for (const key of Object.keys(light).slice(0, 10)) {
    assert.ok(EXPORT_BASE_TOKEN_CSS.includes(`--${key}: ${light[key].$value ?? light[key].value};`), key);
  }
  for (const key of Object.keys(dark).slice(0, 10)) {
    assert.ok(EXPORT_BASE_TOKEN_CSS.includes(`--${key}: ${dark[key].$value ?? dark[key].value};`), key);
  }
  assert.deepEqual(Object.keys(EXPORT_FAMILY_TOKEN_CSS).sort(), families);
  for (const family of families) {
    const familyCss = EXPORT_FAMILY_TOKEN_CSS[family];
    const familyDark = tokens(`family.${family}.dark.json`);
    for (const key of Object.keys(familyDark).slice(0, 10)) {
      assert.ok(
        familyCss.includes(`--${key}: ${familyDark[key].$value ?? familyDark[key].value};`),
        `${family} ${key}`,
      );
    }
    assert.ok(familyCss.includes(`:root[data-theme-family='${family}'] {`), `${family} light selector`);
    assert.ok(familyCss.includes(`:root[data-theme-family='${family}'][data-theme='dark'] {`), `${family} dark`);
  }
  assert.equal(/@import\s+.*xterm/i.test(EXPORT_BASE_TOKEN_CSS), false);
});

test('standalone export only embeds the selected family token CSS', async () => {
  const { exportAppStylesheet } = await import('@hermit/export');
  const family = 'nord';
  const other = 'tokyo-night';
  const css = exportAppStylesheet(family);
  assert.ok(css.includes(`:root[data-theme-family='${family}'] {`));
  assert.equal(css.includes(`:root[data-theme-family='${other}'] {`), false);
});

test('local and server renderers produce structurally equivalent output', async () => {
  const detail = sampleDetail();
  const server = await createExportApp(() => detail);
  const prepare = await fetch(
    `${server.base}/sessions/${detail.summary.id}/export/prepare?format=html&locale=en&themeFamily=clay&theme=dark&uiFontSize=16&codeFontSize=13`,
    {
      headers: { authorization: `Bearer ${TOKEN}` },
    },
  );
  assert.equal(prepare.status, 200);
  const prepared = (await prepare.json()) as { streamUrl: string };
  const streamed = await (
    await fetch(`http://127.0.0.1:${server.port}${prepared.streamUrl}`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    })
  ).text();
  const local = renderSessionExport(
    detail,
    'html',
    options('en', {
      themeFamily: 'clay',
      theme: 'dark',
      uiFontSize: 16,
      codeFontSize: 13,
      images: new Map(collectImageUrls(detail).map((url) => [url, 'data:image/png;base64,AAAA'])),
    }),
  );
  const normalize = (value: string) =>
    value
      .replace(/data:image\/png;base64,[A-Za-z0-9+/=]+/g, 'IMG')
      .replace(/http:\/\/127\.0\.0\.1:\d+\/api\/attachments\/[a-f0-9]{64}\?sig=[A-Za-z0-9_-]+/g, 'ATT')
      .replace(/\d{4}-\d{2}-\d{2} \d{2}:\d{2}/g, 'TIME');
  assert.equal(normalize(streamed), normalize(local));
  await server.close();
});

/* ------------------------------ prepare/liveGap --------------------------- */

function runFixture(sessionId: string) {
  const manager = new RunManager(
    {
      broadcast: () => {},
      onSessionChanged: () => {},
      onSessionActivity: () => {},
    } as never,
    (() => {
      throw new Error('no harness');
    }) as never,
    new PromptStore(),
  );
  const entry = {
    handle: {
      abort: () => {},
      interrupt: () => {},
      steer: () => null,
      answerPermission: () => true,
      tasks: { liveCount: () => 0, snapshot: () => [] },
    },
    runId: `run-${sessionId}`,
    sessionId,
    backend: 'claude-code',
    cwd: stateDir,
    startedAt: new Date().toISOString(),
    turnUuid: 'turn-1',
    clock: startTurnClock(Date.now()),
    status: 'running',
    paused: false,
    events: [],
    seq: 0,
    approvals: new Map(),
    questions: new Map(),
    permissions: new Map(),
  };
  const runs = (manager as unknown as { runs: Map<string, unknown> }).runs;
  runs.set(entry.runId, entry);
  (manager as unknown as { runBySession: Map<string, string> }).runBySession.set(sessionId, entry.runId);
  const emit = (message: unknown) =>
    (manager as unknown as { emit: (entry: unknown, message: unknown) => void }).emit(entry, message);
  emit({
    type: 'user_item',
    runId: entry.runId,
    item: {
      kind: 'user',
      id: 'live-u1',
      turnId: 'turn-1',
      text: 'live prompt',
      timestamp: '2026-01-01T00:00:00.000Z',
    },
  });
  emit({
    type: 'assistant_started',
    runId: entry.runId,
    itemId: 'live-a1',
    timestamp: '2026-01-01T00:00:01.000Z',
    turnId: 'turn-1',
  });
  emit({
    type: 'block_started',
    runId: entry.runId,
    itemId: 'live-a1',
    blockId: 'live-a1:0',
    block: { kind: 'text', text: 'live reply' },
  });
  return { manager, emit };
}

test('prepare reports liveGap while active items are unpersisted, then clears after flush and retry', () => {
  const id = 's-live-gap';
  const file = path.join(root, `${id}.jsonl`);
  fs.writeFileSync(file, '{"a":1}\n');
  let detail: SessionDetail = { summary: summary(id), items: [], turns: [] };
  const transcript = {
    getSession: (sessionId: string) => (sessionId === id ? detail : null),
    transcriptFile: () => file,
  };
  const { manager } = runFixture(id);
  const query = parseExportQuery({ format: 'markdown', locale: 'en' })!;
  try {
    const before = prepareSessionExport({ transcript, runManager: manager }, id, query)!;
    assert.equal(before.liveGap, true);
    assert.equal(before.liveItems, 2);
    assert.equal(before.transcriptVersion, `${fs.statSync(file).size}:${Math.trunc(fs.statSync(file).mtimeMs)}`);
    assert.match(before.streamUrl, /\/api\/sessions\/s-live-gap\/export\/stream\?/);
    assert.match(before.streamUrl, /locale=en/);

    // Flush: persisted snapshot now contains both live items and the file
    // identity advanced. The retry sees no gap and a new transcript version.
    fs.appendFileSync(file, '{"persisted":true}\n');
    detail = {
      summary: summary(id),
      items: [
        { kind: 'user', id: 'live-u1', text: 'live prompt', timestamp: '2026-01-01T00:00:00.000Z' },
        {
          kind: 'assistant',
          id: 'live-a1',
          timestamp: '2026-01-01T00:00:01.000Z',
          blocks: [{ kind: 'text', text: 'live reply' }],
        },
      ],
      turns: [],
    };
    const materialization = (
      manager as unknown as {
        liveRunMaterialization: (sid: string) => {
          seq: number;
          flushWatermark: number;
          transcriptVersion: string | null;
        } | null;
      }
    ).liveRunMaterialization(id);
    assert.ok(materialization);
    const seq = materialization.seq;
    const after = prepareSessionExport({ transcript, runManager: manager }, id, query)!;
    assert.equal(after.liveGap, false);
    assert.equal(after.liveItems, 0);
    assert.notEqual(after.transcriptVersion, before.transcriptVersion);
    const flushed = (
      manager as unknown as {
        liveRunMaterialization: (sid: string) => {
          seq: number;
          flushWatermark: number;
          transcriptVersion: string | null;
        } | null;
      }
    ).liveRunMaterialization(id);
    assert.ok(flushed);
    assert.equal(flushed.flushWatermark, seq);
    assert.equal(flushed.transcriptVersion, after.transcriptVersion);

    // An external writer has no Hermit live materialization at all.
    const external = prepareSessionExport({ transcript, runManager: undefined }, id, query)!;
    assert.equal(external.liveGap, false);
    assert.equal(external.liveItems, 0);
  } finally {
    manager.shutdown();
  }
});

test('prepare treats active-all-persisted, no live items and completed sessions as no gap', () => {
  const id = 's-no-gap';
  const detail: SessionDetail = {
    summary: summary(id),
    items: [
      { kind: 'user', id: 'live-u1', text: 'live prompt', timestamp: '2026-01-01T00:00:00.000Z' },
      { kind: 'assistant', id: 'live-a1', timestamp: null, blocks: [{ kind: 'text', text: 'live reply' }] },
    ],
    turns: [],
  };
  const transcript = { getSession: () => detail, transcriptFile: () => null };
  const query = parseExportQuery({ format: 'html' })!;

  const allPersisted = runFixture(id);
  try {
    const prepared = prepareSessionExport({ transcript, runManager: allPersisted.manager }, id, query)!;
    assert.equal(prepared.liveGap, false);
    assert.equal(prepared.liveItems, 0);
    assert.equal(prepared.transcriptVersion, `${detail.summary.updatedAt}:${detail.items.length}`);
  } finally {
    allPersisted.manager.shutdown();
  }

  // Active run with an empty accumulator / no materialized live items.
  const emptyId = 's-empty-run';
  const empty = runFixture(emptyId);
  try {
    (empty.manager as unknown as { liveRuns: Map<string, unknown> }).liveRuns.clear();
    const prepared = prepareSessionExport({ transcript, runManager: empty.manager }, emptyId, query)!;
    assert.equal(prepared.liveGap, false);
    assert.equal(prepared.liveItems, 0);
  } finally {
    empty.manager.shutdown();
  }

  // Completed session: run ended, materialization released.
  const doneId = 's-done';
  const doneDetail: SessionDetail = { summary: summary(doneId), items: [], turns: [] };
  const done = runFixture(doneId);
  done.emit({ type: 'turn_end', runId: `run-${doneId}`, sessionId: doneId });
  try {
    const prepared = prepareSessionExport(
      { transcript: { getSession: () => doneDetail, transcriptFile: () => null }, runManager: done.manager },
      doneId,
      query,
    )!;
    assert.equal(prepared.liveGap, false);
    assert.equal(prepared.liveItems, 0);
  } finally {
    done.manager.shutdown();
  }
});

/* ------------------------------ HTTP + stream ----------------------------- */

async function createExportApp(getDetail: () => SessionDetail | null, runManager?: unknown) {
  const transcript = {
    getSession: (id: string) => {
      const detail = getDetail();
      return detail && detail.summary.id === id ? detail : null;
    },
    transcriptFile: () => null,
    listSessions: () => [],
    listedSummary: () => null,
    hasSession: () => true,
    listProjects: () => [],
    listProjectsAsync: async () => [],
    sessionsForProject: () => [],
    projectIdFor: () => 'proj',
    projectPathFromId: () => null,
    knownProjectPaths: () => [],
    readGoal: () => null,
    readSessionPermissionMode: () => null,
  };
  const app = express();
  app.use(express.json());
  app.use('/api', async (req, res, next) => {
    const access = await checkHttpAccess(req);
    if (!access.ok) {
      res.status(access.status).json({ error: access.error ?? 'unauthorized' });
      return;
    }
    next();
  });
  app.use(
    '/api',
    apiRouter({
      runManager: (runManager ?? {
        liveRunGap: () => null,
      }) as never,
      transcript: transcript as never,
      prompts: new PromptStore(),
      broadcast: () => {},
      notifySessionsChanged: () => {},
      sessionsRevision: () => 1,
      runtime: {} as never,
      rotateAccessToken: async () => ({ token: '' }),
      revokeDevice: () => null,
      refreshPublicMode: async () => {},
    } as never),
  );
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    port,
    base: `http://127.0.0.1:${port}/api`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
  };
}

test('export routes require the access token and return stable error codes', async () => {
  const detail = sampleDetail('s-auth');
  const app = await createExportApp(() => detail);
  try {
    const unauthorized = await fetch(`${app.base}/sessions/s-auth/export/prepare?format=markdown`);
    assert.equal(unauthorized.status, 401);
    const streamUnauthorized = await fetch(`${app.base}/sessions/s-auth/export/stream?format=markdown`);
    assert.equal(streamUnauthorized.status, 401);

    const invalid = await fetch(`${app.base}/sessions/s-auth/export/prepare?format=pdf`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    assert.equal(invalid.status, 400);
    const invalidBody = (await invalid.json()) as { code?: string };
    assert.equal(invalidBody.code, 'export_format_invalid');

    const invalidStream = await fetch(`${app.base}/sessions/s-auth/export/stream?format=pdf`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    assert.equal(invalidStream.status, 400);
    assert.equal(((await invalidStream.json()) as { code?: string }).code, 'export_format_invalid');

    const missing = await fetch(`${app.base}/sessions/missing/export/prepare?format=markdown`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    assert.equal(missing.status, 404);
    assert.equal(((await missing.json()) as { code?: string }).code, 'session_missing');

    const missingStream = await fetch(`${app.base}/sessions/missing/export/stream?format=markdown`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    assert.equal(missingStream.status, 404);
    assert.equal(((await missingStream.json()) as { code?: string }).code, 'session_missing');
  } finally {
    await app.close();
  }
});

test('prepare and stream honor locale, theme, scale, origin, attachments and no-token rules', async () => {
  const detail = sampleDetail('s-stream');
  const app = await createExportApp(() => detail);
  try {
    const headers = { authorization: `Bearer ${TOKEN}` };
    const prepare = await fetch(
      `${app.base}/sessions/s-stream/export/prepare?format=html&locale=zh-TW&themeFamily=clay&theme=dark&uiFontSize=16&codeFontSize=13`,
      { headers: { ...headers, 'x-forwarded-proto': 'https', 'x-forwarded-host': 'hermit.example:9443' } },
    );
    assert.equal(prepare.status, 200);
    assert.equal(prepare.headers.get('cache-control'), 'no-store');
    const prepared = (await prepare.json()) as {
      liveGap: boolean;
      liveItems: number;
      transcriptVersion: string | null;
      streamUrl: string;
      filename?: string;
    };
    assert.equal(prepared.liveGap, false);
    assert.equal(prepared.liveItems, 0);
    assert.ok(prepared.transcriptVersion);
    assert.match(prepared.filename ?? '', /\.html$/);
    assert.match(prepared.streamUrl, /themeFamily=clay/);

    const htmlRes = await fetch(`http://127.0.0.1:${app.port}${prepared.streamUrl}`, { headers });
    assert.equal(htmlRes.status, 200);
    assert.equal(htmlRes.headers.get('content-type'), 'text/html; charset=utf-8');
    assert.match(htmlRes.headers.get('content-disposition') ?? '', /^attachment; filename\*=UTF-8''/);
    assert.equal(htmlRes.headers.get('cache-control'), 'no-store');
    assert.equal(htmlRes.headers.get('x-content-type-options'), 'nosniff');
    const html = await htmlRes.text();
    assert.match(html, /<html lang="zh-TW" data-theme-family="clay" data-theme="dark"/);
    assert.match(html, /--app-ui-font-size: 16px/);
    assert.match(html, /--app-code-font-size: 13px/);
    assert.match(html, /計畫/);
    assert.match(html, /data:image\/png;base64,/);
    assert.equal(html.includes(TOKEN as string), false);
    assert.equal(html.includes('Bearer '), false);
    assert.equal(html.includes('<script>alert(1)</script>'), false);
    assert.equal(html.includes('<img src=x onerror=alert(1)>'), false);
    assert.equal(collectAttachmentIds(detail).length, 2);

    const mdUrl = buildExportStreamUrl(
      's-stream',
      parseExportQuery({
        format: 'markdown',
        locale: 'en',
        themeFamily: 'graphite',
        theme: 'light',
        uiFontSize: 14,
        codeFontSize: 12,
      })!,
    );
    const mdRes = await fetch(`http://127.0.0.1:${app.port}${mdUrl}`, {
      headers: { ...headers, 'x-forwarded-proto': 'https', 'x-forwarded-host': 'hermit.example:9443' },
    });
    assert.equal(mdRes.status, 200);
    assert.equal(mdRes.headers.get('content-type'), 'text/markdown; charset=utf-8');
    const md = await mdRes.text();
    assert.match(md, /\*\*User\*\*/);
    assert.match(md, /!\[user-shot\.png\]\(https:\/\/hermit\.example:9443\/api\/attachments\/[a-f0-9]{64}\?sig=/);
    assert.equal(md.includes(TOKEN as string), false);
  } finally {
    await app.close();
  }
});

test('requestOrigin respects forwarded headers and falls back to the request host', () => {
  assert.equal(
    requestOrigin({
      headers: { 'x-forwarded-proto': 'https', 'x-forwarded-host': 'a.example' },
      protocol: 'http',
      get: () => 'localhost',
    } as never),
    'https://a.example',
  );
  assert.equal(
    requestOrigin({ headers: {}, protocol: 'http', get: () => '127.0.0.1:8787' } as never),
    'http://127.0.0.1:8787',
  );
});

/* --------------------------- attachments boundary ------------------------- */

test('attachment reads reject traversal, symlinks outside the data dir, non-images and oversized files', async () => {
  fs.mkdirSync(ATTACHMENTS_DIR, { recursive: true });
  const outside = path.join(root, 'outside.png');
  fs.writeFileSync(outside, PNG);
  const symlinkId = 'f'.repeat(64);
  try {
    fs.symlinkSync(outside, path.join(ATTACHMENTS_DIR, symlinkId));
  } catch {
    // Symlinks may be unavailable on some filesystems; other checks still run.
  }
  assert.equal(await readAttachmentBounded(symlinkId), null);
  assert.equal(await readAttachmentBounded('../outside.png'), null);
  assert.equal(await readAttachmentBounded('/etc/passwd'), null);
  assert.equal(await readAttachmentBounded('A'.repeat(64)), null);
  assert.equal(await readAttachmentBounded('0'.repeat(64)), null);

  const textId = '1'.repeat(64);
  fs.writeFileSync(path.join(ATTACHMENTS_DIR, textId), 'not an image');
  assert.equal(await readAttachmentBounded(textId), null);

  const hugeId = '2'.repeat(64);
  const huge = path.join(ATTACHMENTS_DIR, hugeId);
  fs.writeFileSync(huge, PNG);
  fs.truncateSync(huge, 10 * 1024 * 1024 + 1);
  assert.equal(await readAttachmentBounded(hugeId), null);
  fs.rmSync(huge, { force: true });

  const saved = saveAttachmentBuffer(PNG, 'ok.png');
  assert.ok(saved.image);
  const id = saved.image.id;
  const read = await readAttachmentBounded(id);
  assert.ok(read);
  assert.equal(read.mediaType, 'image/png');
  assert.deepEqual(read.buffer, PNG);
});

/* ------------------------- streaming / backpressure ----------------------- */

class FakeResponse {
  headersSent = false;
  writableEnded = false;
  destroyed = false;
  statusCode = 0;
  headers = new Map<string, string>();
  chunks: string[] = [];
  jsonBody: unknown = null;
  backpressure = false;
  private listeners = new Map<string, Set<() => void>>();
  private firstWriteListeners = new Set<() => void>();

  status(code: number) {
    this.statusCode = code;
    return this;
  }
  setHeader(name: string, value: string) {
    this.headers.set(name.toLowerCase(), value);
  }
  write(chunk: string) {
    this.headersSent = true;
    this.chunks.push(chunk);
    for (const listener of [...this.firstWriteListeners]) listener();
    this.firstWriteListeners.clear();
    return !this.backpressure;
  }
  /** Resolves once the stream has written its first chunk. */
  waitForFirstWrite(timeoutMs = 5_000): Promise<void> {
    if (this.chunks.length > 0) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.firstWriteListeners.delete(onWrite);
        reject(new Error(`no chunk written within ${timeoutMs}ms`));
      }, timeoutMs);
      const onWrite = (): void => {
        clearTimeout(timer);
        resolve();
      };
      this.firstWriteListeners.add(onWrite);
    });
  }
  on(event: string, listener: () => void) {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(listener);
    return this;
  }
  once(event: string, listener: () => void) {
    this.on(event, listener);
    return this;
  }
  off(event: string, listener: () => void) {
    this.listeners.get(event)?.delete(listener);
    return this;
  }
  emitDrain() {
    for (const listener of [...(this.listeners.get('drain') ?? [])]) listener();
  }
  end() {
    this.headersSent = true;
    this.writableEnded = true;
  }
  destroy() {
    this.destroyed = true;
  }
  json(body: unknown) {
    this.headersSent = true;
    this.jsonBody = body;
    return this;
  }
}

test('streaming applies backpressure, cancels on abort, and yields bounded chunks for a large export', async () => {
  const items: Item[] = [];
  for (let index = 0; index < 600; index += 1) {
    items.push({
      kind: 'assistant',
      id: `a-${index}`,
      timestamp: '2026-01-01T00:00:00.000Z',
      blocks: [{ kind: 'text', text: `段落 ${index} ${'x'.repeat(4000)}` }],
    });
  }
  const detail: SessionDetail = { summary: summary('s-large'), items, turns: [] };
  const deps = {
    transcript: {
      getSession: () => detail,
      transcriptFile: () => null,
    },
  };
  const query = parseExportQuery({ format: 'markdown', locale: 'zh-CN' })!;

  // Chunk generator: one bounded chunk per item, never one giant string.
  let maxChunk = 0;
  let count = 0;
  for (const chunk of renderExportMarkdownChunks(detail, options('zh-CN'))) {
    count += 1;
    maxChunk = Math.max(maxChunk, Buffer.byteLength(chunk));
  }
  assert.equal(count, items.length + 2);
  assert.ok(maxChunk < 64 * 1024, `chunk too large: ${maxChunk}`);
  let maxHtmlChunk = 0;
  let htmlChunks = 0;
  for (const chunk of renderExportHtmlChunks(detail, options('zh-CN'))) {
    htmlChunks += 1;
    // The first chunk carries the static generated stylesheet; every
    // transcript chunk after it is bounded to one item.
    if (htmlChunks > 1) maxHtmlChunk = Math.max(maxHtmlChunk, Buffer.byteLength(chunk));
  }
  assert.ok(htmlChunks > items.length);
  assert.ok(maxHtmlChunk < 128 * 1024, `html chunk too large: ${maxHtmlChunk}`);

  // Backpressure: write returns false, the generator resumes after drain.
  const slow = new FakeResponse();
  slow.backpressure = true;
  const controller = new AbortController();
  const pending = streamSessionExport(slow as never, deps, 's-large', query, {
    origin: 'http://127.0.0.1:8787',
    signal: controller.signal,
  });
  await slow.waitForFirstWrite();
  assert.equal(slow.chunks.length, 1, 'must wait for drain before writing more');
  let drains = 0;
  const interval = setInterval(() => {
    drains += 1;
    slow.emitDrain();
    if (slow.writableEnded) clearInterval(interval);
  }, 0);
  await pending;
  clearInterval(interval);
  assert.equal(slow.writableEnded, true);
  assert.equal(slow.chunks.length, count);
  assert.ok(drains > 1);

  // Abort while waiting on drain: rejects the wait, destroys, stops writing.
  const aborted = new FakeResponse();
  aborted.backpressure = true;
  const abortController = new AbortController();
  const abortedPending = streamSessionExport(aborted as never, deps, 's-large', query, {
    origin: 'http://127.0.0.1:8787',
    signal: abortController.signal,
  });
  await aborted.waitForFirstWrite();
  const beforeAbort = aborted.chunks.length;
  abortController.abort();
  await abortedPending;
  assert.equal(aborted.destroyed, true);
  assert.equal(aborted.chunks.length, beforeAbort);
  assert.equal(aborted.writableEnded, false);
});

test('a client disconnect cancels the streaming export without affecting later requests', async () => {
  const items: Item[] = Array.from({ length: 1500 }, (_, index) => ({
    kind: 'assistant' as const,
    id: `a-${index}`,
    timestamp: '2026-01-01T00:00:00.000Z',
    blocks: [{ kind: 'text' as const, text: 'y'.repeat(8000) }],
  }));
  const detail: SessionDetail = { summary: summary('s-disconnect'), items, turns: [] };
  const app = await createExportApp(() => detail);
  try {
    const headers = { authorization: `Bearer ${TOKEN}` };
    const controller = new AbortController();
    const response = await fetch(`${app.base}/sessions/s-disconnect/export/stream?format=markdown`, {
      headers,
      signal: controller.signal,
    });
    assert.equal(response.status, 200);
    const reader = response.body!.getReader();
    const first = await reader.read();
    assert.equal(first.done, false);
    controller.abort();
    await reader.cancel().catch(() => undefined);

    const again = await fetch(`${app.base}/sessions/s-disconnect/export/prepare?format=markdown`, { headers });
    assert.equal(again.status, 200);
    assert.equal(((await again.json()) as { liveGap: boolean }).liveGap, false);
  } finally {
    await app.close();
  }
});
