import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildSnippet,
  mergeRanges,
  plainText,
  rangesForTerms,
  searchDocs,
  tokenizeQuery,
  type SearchDoc,
} from '../../server/src/search/session-search.ts';

function doc(overrides: Partial<SearchDoc> & Pick<SearchDoc, 'sessionId' | 'title'>): SearchDoc {
  return {
    projectId: 'p',
    projectPath: '/tmp/project',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
    units: [],
    ...overrides,
  };
}

test('plainText drops markdown markers but keeps the words', () => {
  const text = plainText('## 标题\n\n**重点** 和 `code`，[链接](https://x.test)，\n- 列表');
  assert.equal(text, '标题 重点 和 code，链接， 列表');
});

test('plainText flattens a markdown table into words', () => {
  const text = plainText('| 英文 | 中文 |\n| --- | --- |\n| session | 会话 |');
  assert.equal(text, '英文 中文 session 会话');
});

test('plainText drops a horizontal rule instead of reading it as words', () => {
  assert.equal(plainText('上一段\n\n---\n\n下一段'), '上一段 下一段');
});

test('rangesForTerms is case-insensitive and merges overlaps', () => {
  assert.deepEqual(rangesForTerms('Hermit hermit', ['hermit']), [
    { start: 0, end: 6 },
    { start: 7, end: 13 },
  ]);
  assert.deepEqual(rangesForTerms('abc', ['ab', 'bc']), [{ start: 0, end: 3 }]);
});

test('buildSnippet adds ellipses and keeps ranges aligned', () => {
  const text = `${'前'.repeat(100)}关键字${'后'.repeat(300)}`;
  const result = buildSnippet(text, [{ start: 100, end: 103 }]);
  assert.ok(result.snippet.startsWith('…'));
  assert.ok(result.snippet.endsWith('…'));
  const marked = result.ranges.map((range) => result.snippet.slice(range.start, range.end));
  assert.deepEqual(marked, ['关键字']);
});

test('tokenizeQuery lowercases and deduplicates', () => {
  assert.deepEqual(tokenizeQuery('  Foo  foo bar '), ['foo', 'bar']);
});

test('tokenizeQuery caps a pathological term list', () => {
  const query = Array.from({ length: 12 }, (_, index) => `term${index}`).join(' ');
  assert.equal(tokenizeQuery(query).length, 8);
});

test('one Chinese character matches body text', () => {
  const result = searchDocs(
    [
      doc({
        sessionId: 'a',
        title: '无关标题',
        units: [
          {
            id: 'u1',
            itemId: 'i1',
            turnId: 't1',
            role: 'assistant',
            timestamp: null,
            text: '这里提到了世界模型。',
          },
        ],
      }),
    ],
    '世',
  );
  assert.equal(result.totalGroups, 1);
  assert.equal(result.groups[0]?.hits[0]?.turnId, 't1');
  assert.deepEqual(
    result.groups[0]?.hits[0]?.ranges.map((range) => result.groups[0]!.hits[0]!.snippet.slice(range.start, range.end)),
    ['世'],
  );
});

test('agent message units keep their role on search hits', () => {
  const result = searchDocs(
    [
      doc({
        sessionId: 'a',
        title: '无关标题',
        units: [
          {
            id: 'agent:m1',
            itemId: 'm1',
            turnId: 't1',
            role: 'agent',
            timestamp: null,
            text: '来自其他会话的进度汇报',
          },
        ],
      }),
    ],
    '进度',
  );
  assert.equal(result.totalGroups, 1);
  assert.equal(result.groups[0]?.hits[0]?.role, 'agent');
  assert.equal(result.groups[0]?.hits[0]?.itemId, 'm1');
});

test('search is case-insensitive and every term must appear', () => {
  const docs = [
    doc({
      sessionId: 'a',
      title: 'Hermit 搜索',
      units: [
        {
          id: 'u1',
          itemId: 'i1',
          role: 'assistant',
          timestamp: null,
          text: 'Conversation search is fast.',
        },
      ],
    }),
  ];
  assert.equal(searchDocs(docs, 'hermit SEARCH').totalGroups, 1);
  // "fast" is content, "hermit" is the title: AND spans both.
  assert.equal(searchDocs(docs, 'hermit fast').totalGroups, 1);
  assert.equal(searchDocs(docs, 'hermit missing').totalGroups, 0);
});

test('an exact title match ranks above a body-only match', () => {
  const titleHit = doc({ sessionId: 'title', title: '搜索' });
  const bodyHit = doc({
    sessionId: 'body',
    title: '别的会话',
    updatedAt: '2026-02-01T00:00:00.000Z',
    units: [
      {
        id: 'u1',
        itemId: 'i1',
        role: 'user',
        timestamp: null,
        text: '搜索 搜索 搜索',
      },
    ],
  });
  const result = searchDocs([bodyHit, titleHit], '搜索');
  assert.equal(result.groups[0]?.session.id, 'title');
});

test('limit marks the response truncated without hiding totalGroups', () => {
  const docs = Array.from({ length: 5 }, (_, index) =>
    doc({
      sessionId: `s${index}`,
      title: `会话 ${index}`,
      units: [
        {
          id: 'u1',
          itemId: 'i1',
          role: 'assistant',
          timestamp: null,
          text: '共同关键词',
        },
      ],
    }),
  );
  const result = searchDocs(docs, '共同关键词', { limit: 2 });
  assert.equal(result.groups.length, 2);
  assert.equal(result.totalGroups, 5);
  assert.equal(result.truncated, true);
});

test('offset pages cover the ranked list without overlap', () => {
  const docs = Array.from({ length: 5 }, (_, index) =>
    doc({
      sessionId: `s${index}`,
      title: `会话 ${index}`,
      updatedAt: `2026-01-0${index + 1}T00:00:00.000Z`,
      units: [
        {
          id: 'u1',
          itemId: 'i1',
          role: 'assistant',
          timestamp: null,
          text: '共同关键词',
        },
      ],
    }),
  );
  const page = (offset: number) => searchDocs(docs, '共同关键词', { limit: 2, offset });

  const first = page(0);
  const second = page(2);
  const third = page(4);
  const ids = [...first.groups, ...second.groups, ...third.groups].map((group) => group.session.id);

  assert.equal(new Set(ids).size, 5);
  assert.deepEqual(
    [first, second, third].map((result) => result.truncated),
    [true, true, false],
  );
  assert.equal(third.groups.length, 1);
  // A stale page request past the end is empty, not an error.
  assert.deepEqual(page(10).groups, []);
  assert.equal(page(10).truncated, false);
});

test('mergeRanges tolerates empty and touching ranges', () => {
  assert.deepEqual(mergeRanges([]), []);
  assert.deepEqual(
    mergeRanges([
      { start: 0, end: 2 },
      { start: 2, end: 4 },
    ]),
    [{ start: 0, end: 4 }],
  );
  // A degenerate range is dropped even when it is the only one.
  assert.deepEqual(mergeRanges([{ start: 3, end: 3 }]), []);
});
