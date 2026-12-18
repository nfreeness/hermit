import assert from 'node:assert/strict';
import test from 'node:test';
import type { SessionDetail } from '@hermit/protocol';
import { buildSessionHtml, buildSessionMarkdown, collectImageUrls, type ExportRenderOptions } from '@hermit/export';
import { encodeSessionReferenceUri } from '@hermit/protocol/session-reference';
import { parseFileLink } from '../../../web/src/utils/file-links';
import { sessionHrefTarget } from '../../../web/src/utils/session-links';

const SESSION_ID = '8d99dae2-9176-4fe4-ae0c-ab89bb2c963d';

function options(
  locale: ExportRenderOptions['locale'],
  overrides: Partial<ExportRenderOptions> = {},
): ExportRenderOptions {
  return {
    locale,
    origin: 'http://127.0.0.1:8787',
    themeFamily: 'graphite',
    theme: 'light',
    uiFontSize: 14,
    codeFontSize: 12,
    exportedAt: '2026-01-02T00:00:00.000Z',
    ...overrides,
  };
}

function linkDetail(): SessionDetail {
  const mention = `@[之前的会话](${encodeSessionReferenceUri(SESSION_ID)})`;
  const text = [
    `看 ${mention} 和 [本地文件](file:///tmp/project/a.ts:12)`,
    '[相对路径](src/App.tsx:3) [绝对路径](/Users/me/a.ts)',
    '[编码路径](src/my%20file.ts) [网页](https://example.com/a?x=1&y=2)',
    '[危险](javascript:alert(1)) [会话路由](/session/8d99dae2-9176-4fe4-ae0c-ab89bb2c963d)',
    '<script>alert(1)</script>',
  ].join('\n\n');
  const imageId = 'a'.repeat(64);
  return {
    summary: {
      id: 's-links',
      projectId: 'p',
      projectPath: '/tmp/p',
      backend: 'claude-code',
      title: '链接导出',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-02T00:00:00.000Z',
      messageCount: 2,
      model: null,
      permissionMode: null,
      costUsd: null,
      size: 10,
    },
    items: [
      {
        kind: 'user',
        id: 'u1',
        timestamp: '2026-01-01T00:00:00.000Z',
        text: `请参考 ${mention}`,
        images: [
          {
            id: imageId,
            url: `/api/attachments/${imageId}?sig=abc`,
            mediaType: 'image/png',
            byteLength: 4,
            name: 'shot.png',
          },
        ],
      },
      {
        kind: 'assistant',
        id: 'a1',
        timestamp: '2026-01-01T00:00:01.000Z',
        blocks: [{ kind: 'text', text }],
      },
    ],
    turns: [],
  };
}

test('export HTML renders session mentions as chips and keeps local file links', () => {
  const detail = linkDetail();
  const images = new Map(collectImageUrls(detail).map((url) => [url, 'data:image/png;base64,AAAA']));
  const uri = encodeSessionReferenceUri(SESSION_ID);
  assert.deepEqual(sessionHrefTarget(uri), { kind: 'mention', sessionId: SESSION_ID });
  for (const url of ['file:///tmp/project/a.ts:12', 'src/App.tsx:3', '/Users/me/a.ts', 'src/my%20file.ts']) {
    assert.ok(parseFileLink(url), `old parser recognizes ${url}`);
  }

  for (const locale of ['zh-CN', 'en', 'zh-TW'] as const) {
    for (const themeFamily of ['graphite', 'clay'] as const) {
      for (const theme of ['light', 'dark'] as const) {
        const html = buildSessionHtml(detail, options(locale, { themeFamily, theme, images }));
        assert.match(
          html,
          new RegExp(`<html lang="${locale}" data-theme-family="${themeFamily}" data-theme="${theme}"`),
        );
        assert.match(
          html,
          new RegExp(`<span class="ref message-session-ref" data-session-id="${SESSION_ID}" title="之前的会话">`),
        );
        assert.match(html, /href="file:\/\/\/tmp\/project\/a\.ts:12"/);
        assert.match(html, /href="src\/App\.tsx:3"/);
        assert.match(html, /href="\/Users\/me\/a\.ts"/);
        assert.match(html, /href="src\/my%20file\.ts"/);
        assert.match(html, /href="https:\/\/example\.com\/a\?x=1&amp;y=2"/);
        assert.equal(html.includes('hermit-session:'), false);
        assert.equal(html.includes('javascript:'), false);
        assert.equal(html.includes('/session/8d99dae2-9176-4fe4-ae0c-ab89bb2c963d'), false);
        assert.equal(html.includes('<script>alert(1)</script>'), false);
        assert.equal(html.includes('@['), false);
        assert.match(html, /data:image\/png;base64,AAAA/);
        assert.equal(html.includes('Bearer '), false);
      }
    }
  }
});

test('markdown export keeps mention plain text and local link destinations', () => {
  const detail = linkDetail();
  const md = buildSessionMarkdown(detail, options('en'));
  assert.match(md, /@之前的会话/);
  assert.equal(md.includes('hermit-session:'), false);
  assert.match(md, /\[本地文件\]\(file:\/\/\/tmp\/project\/a\.ts:12\)/);
  assert.match(md, /\[相对路径\]\(src\/App\.tsx:3\)/);
  assert.match(md, /\[绝对路径\]\(\/Users\/me\/a\.ts\)/);
  assert.equal(md.includes('javascript:'), true); // raw markdown text; HTML renderer sanitizes it.
});
