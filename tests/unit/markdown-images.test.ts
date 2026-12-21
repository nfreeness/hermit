import assert from 'node:assert/strict';
import test from 'node:test';
import type { FileContent } from '@hermit/protocol';
import { ApiError, UnauthorizedError } from '../../web/src/api.ts';
import {
  IMAGE_FAILURE_TTL_MS,
  IMAGE_RETRY_DELAYS_MS,
  IMAGE_SUCCESS_TTL_MS,
  attachTokenReset,
  classifyMarkdownImage,
  classifyReadError,
  createMarkdownImageStore,
  describeImageState,
  imageAriaLabel,
  imageReason,
  isAutoRetryFailure,
  localDestination,
  mapFileContent,
  nextRetryDelay,
  shouldShowRetryButton,
  shouldWrapImageButton,
  visibleRefreshAction,
  type ImageDisplayState,
  type ImageResult,
} from '../../web/src/utils/markdown-images.ts';

function file(overrides: Partial<FileContent> = {}): FileContent {
  return {
    path: 'shot.png',
    name: 'shot.png',
    kind: 'image',
    truncated: false,
    size: 10,
    ...overrides,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test('classifyMarkdownImage separates local, external and ignored destinations', () => {
  const locals: Array<[string, string]> = [
    ['shot.png', 'shot.png'],
    ['./shot.png', './shot.png'],
    ['artifacts/shot.png', 'artifacts/shot.png'],
    ['/Users/me/shot.png', '/Users/me/shot.png'],
    ['~/shot.png', '~/shot.png'],
    ['~\\shot.png', '~\\shot.png'],
    ['C:\\images\\shot.png', 'C:\\images\\shot.png'],
    ['C:%5Cimages%5Cshot.png', 'C:\\images\\shot.png'],
    ['file:///tmp/shot.png', '/tmp/shot.png'],
    ['my%20shot.png', 'my shot.png'],
  ];
  for (const [input, path] of locals) {
    assert.deepEqual(classifyMarkdownImage(input), { kind: 'local', path }, input);
  }
  assert.deepEqual(classifyMarkdownImage('https://example.com/a.png'), {
    kind: 'external',
    url: 'https://example.com/a.png',
  });
  assert.deepEqual(classifyMarkdownImage('HTTP://example.com/a.png'), {
    kind: 'external',
    url: 'HTTP://example.com/a.png',
  });
  assert.deepEqual(classifyMarkdownImage('//cdn.example.com/a.png'), {
    kind: 'external',
    url: '//cdn.example.com/a.png',
  });
  for (const input of [
    '',
    '   ',
    undefined,
    '#anchor',
    'mailto:someone@example.com',
    'irc://host/a.png',
    'xmpp:someone@example.com',
    'data:image/png;base64,AAAA',
    'blob:https://example.com/123',
    'javascript:alert(1)',
    'hero',
    'localhost:3000/a.png',
  ]) {
    assert.deepEqual(classifyMarkdownImage(input), { kind: 'none' }, String(input));
  }
  assert.deepEqual(classifyMarkdownImage('  shot.png  '), { kind: 'local', path: 'shot.png' });
});

test('localDestination keeps local paths and rejects everything else', () => {
  assert.equal(localDestination('artifacts/a.png'), 'artifacts/a.png');
  assert.equal(localDestination('my%20shot.png'), 'my%20shot.png');
  assert.equal(localDestination('file:///tmp/a.png'), 'file:///tmp/a.png');
  assert.equal(localDestination('C:%5Cimages%5Ca.png'), 'C:%5Cimages%5Ca.png');
  assert.equal(localDestination('~/a.png'), '~/a.png');
  for (const input of [
    'https://example.com/a.png',
    '//cdn.example.com/a.png',
    '#anchor',
    'mailto:someone@example.com',
    'data:image/png;base64,AAAA',
    'javascript:alert(1)',
    'hero',
    '%E0%A4%A',
  ]) {
    assert.equal(localDestination(input), null, input);
  }
});

test('mapFileContent maps image responses and failures', () => {
  assert.deepEqual(mapFileContent(file({ url: '/api/files/image?a=1', name: 'shot.png' })), {
    status: 'ready',
    url: '/api/files/image?a=1',
    name: 'shot.png',
  });
  assert.deepEqual(mapFileContent(file({ url: undefined, truncated: true })), {
    status: 'failed',
    failure: { kind: 'too_large' },
  });
  for (const kind of ['text', 'markdown', 'binary'] as const) {
    assert.deepEqual(mapFileContent(file({ kind })), {
      status: 'failed',
      failure: { kind: 'not_image' },
    });
  }
});

test('classifyReadError keeps structured facts and never the message text', () => {
  assert.deepEqual(classifyReadError(new UnauthorizedError('nope')), { kind: 'unauthorized' });
  const api = new ApiError('server message', 404, { code: 'file_missing', error: '文件不存在' });
  const classified = classifyReadError(api);
  assert.deepEqual(classified, {
    kind: 'api',
    code: 'file_missing',
    fallback: '文件不存在',
    status: 404,
  });
  assert.equal(JSON.stringify(classified).includes('server message'), false);
  assert.deepEqual(classifyReadError(new ApiError('busy', 503)), {
    kind: 'api',
    fallback: '',
    status: 503,
  });
  assert.deepEqual(classifyReadError(new Error('network down')), { kind: 'request_failed' });
  assert.deepEqual(classifyReadError('boom'), { kind: 'request_failed' });
});

test('pure decisions for wrapping, retry buttons, auto retry and visibility', () => {
  assert.equal(shouldWrapImageButton({ state: 'ready', inLink: false, hasOpener: true }), true);
  assert.equal(shouldWrapImageButton({ state: 'ready', inLink: true, hasOpener: true }), false);
  assert.equal(shouldWrapImageButton({ state: 'ready', inLink: false, hasOpener: false }), false);
  assert.equal(shouldWrapImageButton({ state: 'loading', inLink: false, hasOpener: true }), false);
  assert.equal(shouldWrapImageButton({ state: 'failed', inLink: false, hasOpener: true }), false);

  const failed = (failure: Extract<ImageDisplayState, { status: 'failed' }>['failure']): ImageDisplayState => ({
    status: 'failed',
    failure,
  });
  assert.equal(shouldShowRetryButton({ state: failed({ kind: 'request_failed' }), inLink: false }), true);
  assert.equal(shouldShowRetryButton({ state: failed({ kind: 'not_image' }), inLink: false }), true);
  assert.equal(shouldShowRetryButton({ state: failed({ kind: 'unauthorized' }), inLink: false }), false);
  assert.equal(shouldShowRetryButton({ state: failed({ kind: 'no_cwd' }), inLink: false }), false);
  assert.equal(shouldShowRetryButton({ state: failed({ kind: 'request_failed' }), inLink: true }), false);
  assert.equal(shouldShowRetryButton({ state: { status: 'loading' }, inLink: false }), false);
  assert.equal(shouldShowRetryButton({ state: { status: 'ready', url: '/u', name: 'n' }, inLink: false }), false);

  assert.equal(isAutoRetryFailure({ kind: 'api', code: 'file_missing', fallback: '', status: 404 }), true);
  assert.equal(isAutoRetryFailure({ kind: 'api', code: 'file_search_busy', fallback: '', status: 503 }), true);
  assert.equal(isAutoRetryFailure({ kind: 'api', fallback: '', status: 500 }), true);
  assert.equal(isAutoRetryFailure({ kind: 'request_failed' }), true);
  assert.equal(isAutoRetryFailure({ kind: 'not_image' }), true);
  for (const failure of [
    { kind: 'too_large' as const },
    { kind: 'unauthorized' as const },
    { kind: 'no_cwd' as const },
    { kind: 'load_failed' as const },
    { kind: 'api' as const, code: 'path_forbidden', fallback: '', status: 403 },
    { kind: 'api' as const, code: 'file_ambiguous', fallback: '', status: 409 },
    { kind: 'api' as const, code: 'not_file', fallback: '', status: 400 },
    { kind: 'api' as const, code: 'file_unreadable', fallback: '', status: 403 },
    { kind: 'api' as const, code: 'project_required', fallback: '', status: 400 },
    { kind: 'api' as const, code: 'some_new_code', fallback: '', status: 404 },
    { kind: 'api' as const, fallback: '', status: 400 },
  ]) {
    assert.equal(isAutoRetryFailure(failure), false, JSON.stringify(failure));
  }

  assert.equal(visibleRefreshAction({ status: 'ready', url: '/u', name: 'n' }), 'revalidate');
  assert.equal(visibleRefreshAction(failed({ kind: 'request_failed' })), 'retry');
  assert.equal(visibleRefreshAction(failed({ kind: 'api', code: 'file_missing', fallback: '', status: 404 })), 'retry');
  assert.equal(visibleRefreshAction(failed({ kind: 'unauthorized' })), 'none');
  assert.equal(visibleRefreshAction(failed({ kind: 'too_large' })), 'none');
  assert.equal(visibleRefreshAction({ status: 'loading' }), 'none');
  assert.equal(visibleRefreshAction({ status: 'no-provider' }), 'none');
  assert.equal(visibleRefreshAction({ status: 'no_cwd' }), 'none');

  assert.deepEqual([...IMAGE_RETRY_DELAYS_MS], [3000, 10000, 30000]);
  assert.equal(nextRetryDelay(0), 3000);
  assert.equal(nextRetryDelay(1), 10000);
  assert.equal(nextRetryDelay(2), 30000);
  assert.equal(nextRetryDelay(3), null);
  assert.equal(nextRetryDelay(10), null);
});

test('the store dedupes concurrent reads, including forced ones', async () => {
  let reads = 0;
  const pending = deferred<FileContent>();
  const store = createMarkdownImageStore({
    read: () => {
      reads += 1;
      return pending.promise;
    },
    now: () => 1_000,
  });
  const first = store.load('/p', 'a.png');
  const second = store.load('/p', 'a.png');
  const forced = store.load('/p', 'a.png', { force: true });
  assert.equal(reads, 1);
  assert.equal(first, second);
  assert.equal(first, forced);
  pending.resolve(file({ url: '/api/files/image?a', name: 'a.png' }));
  assert.deepEqual(await first, { status: 'ready', url: '/api/files/image?a', name: 'a.png' });
  assert.deepEqual(await store.load('/p', 'a.png'), { status: 'ready', url: '/api/files/image?a', name: 'a.png' });
  assert.equal(reads, 1);
});

test('success entries serve for 60 seconds, failures for 10, then refetch', async () => {
  let now = 10_000;
  let reads = 0;
  let next: () => Promise<FileContent> = async () => file({ url: `/api/files/image?v=${reads}`, name: 'a.png' });
  const store = createMarkdownImageStore({
    read: (_cwd, _path) => {
      reads += 1;
      return next();
    },
    now: () => now,
  });

  const ready = await store.load('/p', 'a.png');
  assert.equal(ready.status, 'ready');
  assert.equal(reads, 1);
  const peeked = store.peek('/p', 'a.png');
  assert.deepEqual(peeked, {
    status: 'ready',
    url: '/api/files/image?v=1',
    name: 'a.png',
    fresh: true,
  });

  now += IMAGE_SUCCESS_TTL_MS - 1;
  await store.load('/p', 'a.png');
  assert.equal(reads, 1, 'still fresh just before the TTL');
  // A peek does not refresh the timestamp.
  now += 1;
  assert.equal(store.peek('/p', 'a.png')?.fresh, false);
  const refreshed = await store.load('/p', 'a.png');
  assert.equal(reads, 2);
  assert.equal(refreshed.status, 'ready');
  if (refreshed.status === 'ready') assert.equal(refreshed.url, '/api/files/image?v=2');

  await store.load('/other', 'a.png');
  assert.equal(reads, 3, 'different cwd is a separate entry');
  await store.load('/p', 'b.png');
  assert.equal(reads, 4, 'different path is a separate entry');

  now = 1_000;
  reads = 0;
  next = async () => {
    throw new ApiError('missing', 404, { code: 'file_missing', error: '文件不存在' });
  };
  const failed = await store.load('/p', 'missing.png');
  assert.deepEqual(failed, {
    status: 'failed',
    failure: { kind: 'api', code: 'file_missing', fallback: '文件不存在', status: 404 },
  });
  assert.equal(reads, 1);
  assert.equal(store.peek('/p', 'missing.png')?.fresh, true);
  now += IMAGE_FAILURE_TTL_MS - 1;
  await store.load('/p', 'missing.png');
  assert.equal(reads, 1, 'failed lookup is reused inside the failure TTL');
  now += 1;
  assert.equal(store.peek('/p', 'missing.png')?.fresh, false);
  await store.load('/p', 'missing.png');
  assert.equal(reads, 2, 'expired failure asks again');
  // A forced load bypasses the failure TTL immediately.
  await store.load('/p', 'missing.png', { force: true });
  assert.equal(reads, 3);
});

test('the store is bounded at 256 entries and invalidate drops one entry', async () => {
  let reads = 0;
  const store = createMarkdownImageStore({
    read: async (_cwd, path) => {
      reads += 1;
      return file({ url: `/api/files/image?p=${path}`, name: path });
    },
    now: () => 1_000,
  });
  for (let index = 0; index < 256; index += 1) await store.load('/p', `img-${index}.png`);
  assert.equal(reads, 256);
  assert.ok(store.peek('/p', 'img-0.png'));
  await store.load('/p', 'img-256.png');
  assert.equal(store.peek('/p', 'img-0.png'), undefined, 'oldest entry is evicted at 257');
  assert.ok(store.peek('/p', 'img-1.png'));
  assert.ok(store.peek('/p', 'img-256.png'));

  store.invalidate('/p', 'img-1.png');
  assert.equal(store.peek('/p', 'img-1.png'), undefined);
  const before = reads;
  await store.load('/p', 'img-1.png');
  assert.equal(reads, before + 1);
});

test('clear advances the epoch, notifies subscribers and drops in-flight results', async () => {
  const firstRead = deferred<FileContent>();
  const secondRead = deferred<FileContent>();
  let calls = 0;
  let now = 1_000;
  const store = createMarkdownImageStore({
    read: (_cwd, path) => {
      if (path === 'old.png') return Promise.resolve(file({ url: '/api/files/image?old', name: 'old.png' }));
      const pending = calls === 0 ? firstRead : secondRead;
      calls += 1;
      return pending.promise;
    },
    now: () => now,
  });

  let notifications = 0;
  const unsubscribe = store.subscribe(() => {
    notifications += 1;
  });
  await store.load('/p', 'old.png');
  const oldUrl = store.peek('/p', 'old.png');
  assert.equal(oldUrl?.status, 'ready');

  const stale = store.load('/p', 'stale.png');
  assert.equal(store.getEpoch(), 0);
  store.clear();
  assert.equal(store.getEpoch(), 1);
  assert.equal(notifications, 1);
  assert.equal(store.peek('/p', 'old.png'), undefined);

  // A fresh request for the same key owns the in-flight slot after clear().
  const fresh = store.load('/p', 'stale.png');
  assert.notEqual(stale, fresh);
  firstRead.resolve(file({ url: '/api/files/image?old', name: 'stale.png' }));
  assert.deepEqual(await stale, { status: 'ready', url: '/api/files/image?old', name: 'stale.png' });
  assert.equal(store.peek('/p', 'stale.png'), undefined, 'stale result is not cached');
  // The stale completion did not delete the new in-flight entry: a concurrent
  // load still shares the fresh request instead of starting a third read.
  const joined = store.load('/p', 'stale.png', { force: true });
  assert.equal(joined, fresh);
  assert.equal(calls, 2);
  secondRead.resolve(file({ url: '/api/files/image?new', name: 'stale.png' }));
  assert.deepEqual(await fresh, { status: 'ready', url: '/api/files/image?new', name: 'stale.png' });
  assert.deepEqual(store.peek('/p', 'stale.png'), {
    status: 'ready',
    url: '/api/files/image?new',
    name: 'stale.png',
    fresh: true,
  });

  unsubscribe();
  store.clear();
  assert.equal(notifications, 1, 'unsubscribed listener is not called');
  now += 1;
});

test('attachTokenReset clears the store when the token changes', () => {
  let listener: (() => void) | null = null;
  let unsubscribed = 0;
  const store = createMarkdownImageStore({
    read: async () => file(),
    now: () => 0,
  });
  const before = store.getEpoch();
  const unsubscribe = attachTokenReset(store, (next) => {
    listener = next;
    return () => {
      unsubscribed += 1;
    };
  });
  assert.ok(listener);
  (listener as () => void)();
  assert.equal(store.getEpoch(), before + 1);
  unsubscribe?.();
  assert.equal(unsubscribed, 1);
});

test('placeholder copy follows the active locale without caching translated text', () => {
  const scope = globalThis as typeof globalThis & { __linguiTestTranslate?: (message: string) => string };
  const previous = scope.__linguiTestTranslate;
  const en: Record<string, string> = {
    '加载中…': 'Loading…',
    加载失败: 'Load failed',
    图片无法显示: 'Image cannot be displayed',
    此处不显示本地图片: 'Local images are not shown here',
    '文件过大，无法预览': 'File is too large to preview',
    文件不存在: 'File not found',
    '文件搜索繁忙，请稍后重试': 'File search is busy, please retry later',
    '未授权，请重新配对': 'Unauthorized, pair again',
    先选择一个项目: 'Select a project first',
  };
  const tw: Record<string, string> = {
    '加载中…': '載入中…',
    图片无法显示: '圖片無法顯示',
    此处不显示本地图片: '此處不顯示本地圖片',
    '文件搜索繁忙，请稍后重试': '檔案搜尋繁忙，請稍後重試',
  };
  const install = (catalog: Record<string, string>) => {
    scope.__linguiTestTranslate = (message) => {
      const exact = catalog[message];
      if (exact) return exact;
      // The test shim sees the already-interpolated template; emulate the
      // compiled named-placeholder catalog entry for `{altLabel}：{reason}`.
      const colon = /^(.*)：(.*)$/.exec(message);
      if (colon && catalog === en) return `${colon[1]}: ${colon[2]}`;
      return message;
    };
  };

  try {
    install({});
    assert.equal(describeImageState({ state: { status: 'loading' }, alt: '照片' }).ariaLabel, '照片：加载中…');
    assert.equal(describeImageState({ state: { status: 'no-provider' }, alt: '照片' }).reason, '此处不显示本地图片');
    assert.equal(
      describeImageState({ state: { status: 'failed', failure: { kind: 'not_image' } }, alt: '照片' }).reason,
      '图片无法显示',
    );
    assert.equal(imageAriaLabel('', '加载失败'), '加载失败');
    assert.equal(imageAriaLabel(undefined, '加载失败'), '加载失败');
    assert.equal(imageAriaLabel('照片', '加载失败'), '照片：加载失败');
    // The enlarge-button label reuses the same composed message (no new msgid).
    assert.equal(imageAriaLabel('照片', '放大图片'), '照片：放大图片');
    assert.equal(imageAriaLabel('', '放大图片'), '放大图片');

    install(en);
    const loading = describeImageState({ state: { status: 'loading' }, alt: 'photos' });
    assert.deepEqual(loading, { primary: '', reason: 'Loading…', ariaLabel: 'photos: Loading…' });
    assert.equal(imageAriaLabel('照片', 'Enlarge image'), '照片: Enlarge image');
    assert.equal(imageAriaLabel('', 'Enlarge image'), 'Enlarge image');
    const noProvider = describeImageState({ state: { status: 'no-provider' }, alt: 'photos', name: 'shot.png' });
    assert.equal(noProvider.reason, 'Local images are not shown here');
    assert.equal(noProvider.ariaLabel, 'photos: Local images are not shown here');
    const notImage = describeImageState({
      state: { status: 'failed', failure: { kind: 'not_image' } },
      alt: 'photos',
      name: 'shot.png',
    });
    assert.deepEqual(notImage, {
      primary: 'photos',
      reason: 'Image cannot be displayed',
      ariaLabel: 'photos: Image cannot be displayed',
    });
    assert.equal(
      describeImageState({ state: { status: 'failed', failure: { kind: 'no_cwd' } }, name: 'shot.png' }).reason,
      'Select a project first',
    );
    assert.equal(imageReason({ status: 'ready', url: '/u', name: 'shot.png' }), '');
    assert.equal(
      describeImageState({ state: { status: 'ready', url: '/u', name: 'shot.png' }, alt: '', name: 'shot.png' })
        .ariaLabel,
      'shot.png',
    );
    assert.equal(
      describeImageState({ state: { status: 'ready', url: '/u', name: 'shot.png' }, alt: 'photos', name: 'shot.png' })
        .ariaLabel,
      'photos',
    );

    install(tw);
    assert.equal(imageAriaLabel('照片', '放大圖片'), '照片：放大圖片');
    assert.equal(imageAriaLabel('', '放大圖片'), '放大圖片');
    assert.equal(
      describeImageState({ state: { status: 'failed', failure: { kind: 'not_image' } }, alt: '照片' }).reason,
      '圖片無法顯示',
    );
    assert.equal(describeImageState({ state: { status: 'no-provider' }, alt: '照片' }).reason, '此處不顯示本地圖片');
    assert.equal(
      describeImageState({
        state: {
          status: 'failed',
          failure: { kind: 'api', code: 'file_search_busy', fallback: '文件搜索繁忙，请稍后重试', status: 503 },
        },
        alt: '照片',
      }).reason,
      '檔案搜尋繁忙，請稍後重試',
    );
  } finally {
    if (previous === undefined) delete scope.__linguiTestTranslate;
    else scope.__linguiTestTranslate = previous;
  }
});

test('a stored failure keeps the code and renders in whichever locale asks', async () => {
  const scope = globalThis as typeof globalThis & { __linguiTestTranslate?: (message: string) => string };
  const previous = scope.__linguiTestTranslate;
  const en: Record<string, string> = {
    '文件搜索繁忙，请稍后重试': 'File search is busy, please retry later',
    文件不存在: 'File not found',
    加载失败: 'Load failed',
  };
  const store = createMarkdownImageStore({
    read: async () => {
      throw new ApiError('busy message', 503, { code: 'file_search_busy', error: '服务器原文' });
    },
    now: () => 0,
  });
  try {
    delete scope.__linguiTestTranslate;
    const result: ImageResult = await store.load('/p', 'busy.png');
    assert.deepEqual(result, {
      status: 'failed',
      failure: { kind: 'api', code: 'file_search_busy', fallback: '服务器原文', status: 503 },
    });
    assert.equal(JSON.stringify(result).includes('繁忙'), false, 'no localized text is cached');

    const render = () => {
      const cached = store.peek('/p', 'busy.png');
      assert.equal(cached?.status, 'failed');
      if (cached?.status !== 'failed') throw new Error('expected failure');
      return describeImageState({ state: { status: 'failed', failure: cached.failure }, alt: '照片' });
    };
    assert.equal(render().reason, '文件搜索繁忙，请稍后重试');
    scope.__linguiTestTranslate = (message) => {
      const colon = /^(.*)：(.*)$/.exec(message);
      if (colon) return `${colon[1]}: ${colon[2]}`;
      return en[message] ?? message;
    };
    const english = render();
    assert.equal(english.reason, 'File search is busy, please retry later');
    assert.equal(english.ariaLabel, '照片: File search is busy, please retry later');
    // The cached entry itself did not change when the locale did.
    assert.deepEqual(store.peek('/p', 'busy.png'), {
      status: 'failed',
      failure: { kind: 'api', code: 'file_search_busy', fallback: '服务器原文', status: 503 },
      fresh: true,
    });
  } finally {
    if (previous === undefined) delete scope.__linguiTestTranslate;
    else scope.__linguiTestTranslate = previous;
  }
});
