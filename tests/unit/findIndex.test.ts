import assert from 'node:assert/strict';
import test from 'node:test';
import type { Item, TurnChanges } from '@hermit/protocol';
import {
  MAX_FIND_MATCHES,
  collectFindIndexMatches,
  itemSearchBlocks,
  searchableBlocks,
  transcriptNoticeBlocks,
  turnSearchBlocks,
} from '../../web/src/search/findIndex.ts';
import { markdownPlainBlocks } from '../../web/src/utils/markdownText.ts';
import { encodeSessionReferenceUri } from '../../packages/protocol/src/session-reference.ts';

const user = (text: string, id = 'u1'): Item => ({ id, kind: 'user', text, timestamp: null });
const assistant = (
  blocks: Extract<Item, { kind: 'assistant' }>['blocks'],
  id = 'a1',
  extra: Partial<Extract<Item, { kind: 'assistant' }>> = {},
): Item => ({
  id,
  kind: 'assistant',
  timestamp: null,
  blocks,
  ...extra,
});

test('markdownPlainBlocks extracts rendered text blocks without Markdown syntax', () => {
  assert.deepEqual(markdownPlainBlocks('**bo**ld and `code`'), ['bold and code']);
  assert.deepEqual(markdownPlainBlocks('# Title\n\npara one\n\npara two'), ['Title', 'para one', 'para two']);
  assert.deepEqual(markdownPlainBlocks('- one\n- two'), ['one', 'two']);
  assert.deepEqual(markdownPlainBlocks('```ts\nconst x = 1;\n```'), ['const x = 1;']);
  assert.deepEqual(markdownPlainBlocks('[label](https://example.com)'), ['label']);
  assert.deepEqual(markdownPlainBlocks('| a | b |\n| - | - |\n| c | d |'), ['a', 'b', 'c', 'd']);
  assert.deepEqual(markdownPlainBlocks('**raw**'), ['raw']);
});

test('markdownPlainBlocks drops footnote chrome and session-mention chips like the rendered page', () => {
  // Footnote reference markers, the "Footnotes" heading and the back-link are
  // chrome; the note body is content.
  assert.deepEqual(markdownPlainBlocks('正文 FOOT[^1] 说明\n\n[^1]: 脚注 FOOT 说明'), [
    '正文 FOOT 说明',
    '脚注 FOOT 说明',
  ]);
  const mention = `@[旧会话](${encodeSessionReferenceUri('s1')})`;
  // The chip is a button (skipped as chrome); only the surrounding text stays.
  assert.deepEqual(markdownPlainBlocks(`见 ${mention} 说明`), ['见  说明']);
  assert.deepEqual(markdownPlainBlocks(`[旧会话](${encodeSessionReferenceUri('s1')})`), []);
});

test('searchableBlocks derives user prompts, notices and cards as rendered', () => {
  const mention = `@[旧会话](${encodeSessionReferenceUri('s1')})`;
  assert.deepEqual(searchableBlocks(user(`看 ${mention} 和 @src/App.tsx 说明`)), ['看  和 App.tsx 说明']);
  assert.deepEqual(searchableBlocks(user('@src/App.tsx')), ['App.tsx']);
  assert.deepEqual(searchableBlocks(user('@"my file.ts"')), ['my file.ts']);
  // A coded notice renders its localized text, not the server's fallback.
  assert.deepEqual(
    searchableBlocks({
      id: 'n1',
      kind: 'notice',
      level: 'error',
      code: 'session_missing',
      text: 'fallback wording',
      timestamp: null,
    }),
    ['会话不存在'],
  );
  assert.deepEqual(
    searchableBlocks({
      id: 'n2',
      kind: 'notice',
      level: 'info',
      code: 'goal_met',
      detail: 'DETAILNEEDLE',
      text: 'fallback wording',
      timestamp: null,
    }),
    ['目标已达成：DETAILNEEDLE'],
  );
});

test('searchableBlocks returns visible text with default closed disclosures', () => {
  assert.deepEqual(searchableBlocks(user('hello')), ['hello']);
  assert.deepEqual(
    searchableBlocks({
      id: 'peer1',
      kind: 'agent_message',
      text: '**peer** 汇报',
      fromName: 'scout',
      source: 'subagent',
      timestamp: null,
    }),
    ['peer 汇报'],
  );
  assert.deepEqual(searchableBlocks(user('')), []);
  // Thinking and tool bodies are closed by default; rendered Markdown text is kept.
  assert.deepEqual(
    searchableBlocks(
      assistant([
        { kind: 'thinking', text: 'consider', done: true },
        {
          kind: 'tool',
          id: 't1',
          name: 'Read',
          input: { file_path: '/repo/a.ts', nested: ['x', 'y'] },
          result: 'contents',
        },
        { kind: 'text', text: '**bo**ld answer' },
      ]),
    ),
    ['bold answer'],
  );
  // TodoWrite renders its list without a disclosure.
  assert.deepEqual(
    searchableBlocks(
      assistant([
        {
          kind: 'tool',
          id: 't2',
          name: 'TodoWrite',
          input: { todos: [{ content: 'step one', status: 'pending' }] },
        },
      ]),
    ),
    ['step one'],
  );
  assert.deepEqual(searchableBlocks({ id: 'n', kind: 'notice', text: 'notice', level: 'info', timestamp: null }), [
    'notice',
  ]);
  assert.deepEqual(searchableBlocks({ id: 'r', kind: 'recap', text: '**recap**', timestamp: null }), ['recap']);
  // The compact summary only mounts once opened.
  assert.deepEqual(
    searchableBlocks({ id: 'c', kind: 'compact', trigger: 'auto', summary: 'summary', timestamp: null }),
    [],
  );
  assert.deepEqual(
    searchableBlocks({
      id: 'p',
      kind: 'plan',
      timestamp: null,
      plan: { scope: 's', items: [{ content: 'step one', status: 'pending' }] },
    }),
    ['s', 'step one'],
  );
  assert.deepEqual(searchableBlocks({ id: 'w', kind: 'wrap_up', recap: 'recap', ask: 'ask', timestamp: null }), [
    'recap',
    'ask',
  ]);
  assert.deepEqual(
    searchableBlocks({
      id: 'q',
      kind: 'question',
      timestamp: null,
      questions: [
        {
          question: 'Pick one',
          header: 'H',
          multiSelect: false,
          options: [{ label: 'A', description: 'first' }],
        },
      ],
      answers: { 'Pick one': 'A' },
    }),
    [],
  );
  assert.deepEqual(searchableBlocks({ id: 'i', kind: 'internal', type: 'x', text: 'raw', timestamp: null }), []);
});

test('itemSearchBlocks keeps item identity on each block', () => {
  assert.deepEqual(itemSearchBlocks(user('hello', 'u9')), [{ itemId: 'u9', text: 'hello' }]);
});

test('collectFindIndexMatches matches case-insensitively and numbers ordinals per rendered row', () => {
  const rows = [
    {
      rowKey: 'r-0',
      blocks: [
        { itemId: 'u1', text: 'Needle here, needle again' },
        { itemId: 'a1', text: 'second item NEEDLE' },
      ],
    },
    {
      rowKey: 'r-1',
      blocks: [
        { itemId: 'a2', text: 'no match' },
        { itemId: 'a2', text: 'NEEDLE in another block' },
      ],
    },
    { rowKey: 'r-2', blocks: [{ itemId: 'u2', text: 'nothing' }] },
  ];
  const matches = collectFindIndexMatches(rows, '  needle  ');
  assert.equal(matches.length, 4);
  assert.deepEqual(
    matches.map((match) => [
      match.key,
      match.rowKey,
      match.itemId,
      match.blockIndex,
      match.at,
      match.length,
      match.ordinal,
    ]),
    [
      ['r-0:0', 'r-0', 'u1', 0, 0, 6, 0],
      ['r-0:1', 'r-0', 'u1', 0, 13, 6, 1],
      ['r-0:2', 'r-0', 'a1', 1, 12, 6, 2],
      ['r-1:0', 'r-1', 'a2', 1, 0, 6, 0],
    ],
  );
  assert.deepEqual(collectFindIndexMatches(rows, '   '), []);
  // A match cannot span two blocks.
  assert.deepEqual(
    collectFindIndexMatches(
      [
        {
          rowKey: 'r',
          blocks: [
            { itemId: null, text: 'foo' },
            { itemId: null, text: 'bar' },
          ],
        },
      ],
      'foobar',
    ),
    [],
  );
  // Non-overlapping occurrences advance by the query length.
  const repeated = collectFindIndexMatches([{ rowKey: 'r', blocks: [{ itemId: null, text: 'aaaa' }] }], 'aa');
  assert.deepEqual(
    repeated.map((match) => match.at),
    [0, 2],
  );
});

test('collectFindIndexMatches keeps ordinals continuous when items share one rendered row key', () => {
  // Regression: two assistant items in one turn both map to the same rendered
  // row key; the second item's first match must be ordinal 1, not 0.
  const rows = [
    { rowKey: 'turn:t-1', blocks: [{ itemId: 'a-1', text: 'first NEEDLE here' }] },
    { rowKey: 'turn:t-1', blocks: [{ itemId: 'a-2', text: 'second NEEDLE here' }] },
  ];
  const matches = collectFindIndexMatches(rows, 'needle');
  assert.deepEqual(
    matches.map((match) => [match.key, match.itemId, match.ordinal]),
    [
      ['turn:t-1:0', 'a-1', 0],
      ['turn:t-1:1', 'a-2', 1],
    ],
  );
});

test('collectFindIndexMatches caps the result count', () => {
  const rows = Array.from({ length: 20 }, (_, index) => ({
    rowKey: `r-${index}`,
    blocks: [{ itemId: `i-${index}`, text: 'x '.repeat(100) }],
  }));
  const limited = collectFindIndexMatches(rows, 'x', 10);
  assert.equal(limited.length, 10);
  assert.equal(limited[9]!.rowKey, 'r-0');
  assert.equal(limited[9]!.ordinal, 9);
  const all = collectFindIndexMatches(rows, 'x', MAX_FIND_MATCHES);
  assert.equal(all.length, MAX_FIND_MATCHES);
  assert.equal(all[MAX_FIND_MATCHES - 1]!.rowKey, 'r-4');
});

test('turnSearchBlocks follows the fold: hidden process is not counted, the closing answer is', () => {
  const items = [
    {
      itemId: 'a1',
      item: assistant([
        { kind: 'thinking', text: 'secret thought NEEDLE', done: true },
        { kind: 'tool', id: 't1', name: 'Read', input: { file_path: '/repo/NEEDLE.ts' }, result: 'NEEDLE result' },
        { kind: 'text', text: 'closing **answer** NEEDLE' },
      ]),
    },
  ];
  const standard = turnSearchBlocks(items, { active: false, timeline: 'standard', foldedReplies: 'final' });
  assert.deepEqual(
    standard.map((block) => block.text),
    ['closing answer NEEDLE'],
  );
  assert.equal(collectFindIndexMatches([{ rowKey: 'turn:t-1', blocks: standard }], 'secret').length, 0);

  const detailed = turnSearchBlocks(items, { active: false, timeline: 'detailed', foldedReplies: 'final' });
  // Detailed keeps the turn open, but thinking/tool rows stay closed disclosures.
  assert.deepEqual(
    detailed.map((block) => block.text),
    ['closing answer NEEDLE'],
  );

  // A stopped turn cannot be folded; its prose still shows.
  const aborted = turnSearchBlocks(items, {
    active: false,
    aborted: true,
    timeline: 'standard',
    foldedReplies: 'final',
  });
  assert.deepEqual(
    aborted.map((block) => block.text),
    ['closing answer NEEDLE'],
  );
});

test('turnSearchBlocks keeps only the closing answer when folded, all prose when kept', () => {
  const items = [
    {
      itemId: 'a1',
      item: assistant(
        [
          { kind: 'text', text: 'commentary NEEDLE' },
          { kind: 'text', text: 'final answer NEEDLE' },
        ],
        'a1',
        { phase: 'commentary' },
      ),
    },
    {
      itemId: 'a2',
      item: assistant([{ kind: 'text', text: 'closing answer NEEDLE' }], 'a2', { phase: 'final_answer' }),
    },
  ];
  const folded = turnSearchBlocks(items, { active: false, timeline: 'standard', foldedReplies: 'final' });
  assert.deepEqual(
    folded.map((block) => block.text),
    ['closing answer NEEDLE'],
  );
  const all = turnSearchBlocks(items, { active: false, timeline: 'standard', foldedReplies: 'all' });
  assert.deepEqual(
    all.map((block) => block.text),
    ['commentary NEEDLE', 'final answer NEEDLE', 'closing answer NEEDLE'],
  );
});

test('turnSearchBlocks counts wrap-ups and dividers, and ignores closed compact summaries', () => {
  const items = [
    { itemId: 'u1', item: user('steer NEEDLE', 'u1') },
    {
      itemId: 'c1',
      item: { id: 'c1', kind: 'compact', trigger: 'manual', summary: 'compact NEEDLE', timestamp: null } as Item,
    },
    {
      itemId: 'a1',
      item: assistant([{ kind: 'text', text: 'answer NEEDLE' }], 'a1'),
    },
    {
      itemId: 'w1',
      item: { id: 'w1', kind: 'wrap_up', recap: 'recap NEEDLE', ask: 'ask NEEDLE', timestamp: null } as Item,
    },
  ];
  const blocks = turnSearchBlocks(items, { active: false, timeline: 'standard', foldedReplies: 'final' });
  assert.deepEqual(
    blocks.map((block) => block.text),
    ['steer NEEDLE', 'answer NEEDLE', 'recap NEEDLE', 'ask NEEDLE'],
  );
});

test('turnSearchBlocks includes TodoWrite rows only when the process body is open', () => {
  const items = [
    {
      itemId: 'a1',
      item: assistant(
        [
          { kind: 'text', text: 'answer NEEDLE' },
          {
            kind: 'tool',
            id: 't1',
            name: 'TodoWrite',
            input: { todos: [{ content: 'todo NEEDLE', status: 'pending' }] },
          },
        ],
        'a1',
      ),
    },
  ];
  const folded = turnSearchBlocks(items, { active: false, timeline: 'standard', foldedReplies: 'final' });
  assert.equal(collectFindIndexMatches([{ rowKey: 'turn:t', blocks: folded }], 'todo').length, 0);
  const live = turnSearchBlocks(items, { active: true, timeline: 'standard', foldedReplies: 'final' });
  assert.equal(collectFindIndexMatches([{ rowKey: 'turn:t', blocks: live }], 'todo').length, 1);
});

test('turnSearchBlocks indexes peer messages inside a turn as markdown text', () => {
  const items = [
    { itemId: 'a1', item: assistant([{ kind: 'text', text: '开头' }], 'a1') },
    {
      itemId: 'peer1',
      item: {
        id: 'peer1',
        kind: 'agent_message',
        text: '**子代理** 汇报 PEERNEEDLE',
        fromName: 'scout',
        source: 'subagent',
        timestamp: null,
        turnId: 't1',
      } as Item,
    },
    { itemId: 'a2', item: assistant([{ kind: 'text', text: '结尾' }], 'a2') },
  ];
  const blocks = turnSearchBlocks(items, { active: false, timeline: 'standard', foldedReplies: 'final' });
  assert.ok(blocks.some((entry) => entry.text === '子代理 汇报 PEERNEEDLE'));
  assert.equal(collectFindIndexMatches([{ rowKey: 'turn:t1', blocks }], 'peerneedle').length, 1);
});

test('turnSearchBlocks indexes card content but not card titles, matching the DOM collector', () => {
  const items = [
    { itemId: 'a1', item: assistant([{ kind: 'text', text: '回答 WRAPNEEDLE' }], 'a1') },
    {
      itemId: 'n1',
      item: {
        id: 'n1',
        kind: 'notice',
        level: 'info',
        code: 'goal_met',
        detail: 'NOTICENEEDLE',
        text: 'fallback',
        timestamp: null,
      } as Item,
    },
    {
      itemId: 'p1',
      item: {
        id: 'p1',
        kind: 'plan',
        timestamp: null,
        plan: { scope: '范围 PLANNEEDLE', items: [{ content: '步骤 PLANNEEDLE', status: 'pending' }] },
      } as Item,
    },
    {
      itemId: 'w1',
      item: {
        id: 'w1',
        kind: 'wrap_up',
        recap: '小结正文 WRAPNEEDLE',
        ask: '追问 WRAPNEEDLE',
        timestamp: null,
      } as Item,
    },
  ];
  const blocks = turnSearchBlocks(items, { active: false, timeline: 'detailed', foldedReplies: 'final' });
  assert.deepEqual(
    blocks.map((entry) => entry.text),
    [
      '回答 WRAPNEEDLE',
      '目标已达成：NOTICENEEDLE',
      '范围 PLANNEEDLE',
      '步骤 PLANNEEDLE',
      '小结正文 WRAPNEEDLE',
      '追问 WRAPNEEDLE',
    ],
  );
  const row = { rowKey: 'turn:t-1', blocks };
  // Card titles ("计划", "小结") and counts are chrome and are not indexed.
  assert.equal(collectFindIndexMatches([row], '计划').length, 0);
  assert.equal(collectFindIndexMatches([row], '小结').length, 1);
  assert.equal(collectFindIndexMatches([row], '0/1').length, 0);
  const wrap = collectFindIndexMatches([row], 'WRAPNEEDLE');
  assert.deepEqual(
    wrap.map((match) => [match.ordinal, match.blockIndex]),
    [
      [0, 0],
      [1, 4],
      [2, 5],
    ],
  );
  const plan = collectFindIndexMatches([row], 'PLANNEEDLE');
  assert.deepEqual(
    plan.map((match) => [match.ordinal, match.blockIndex]),
    [
      [0, 2],
      [1, 3],
    ],
  );
});

test('turnSearchBlocks counts the changes card note after the timeline and before wrap-ups', () => {
  const items = [
    { itemId: 'a1', item: assistant([{ kind: 'text', text: '回答 CHANGENEEDLE' }], 'a1') },
    {
      itemId: 'w1',
      item: {
        id: 'w1',
        kind: 'wrap_up',
        recap: '小结 CHANGENEEDLE',
        ask: '追问',
        timestamp: null,
      } as Item,
    },
  ];
  const changes: TurnChanges = {
    turnId: 't-1',
    files: [{ path: 'src/a.ts', status: 'modified', additions: 1, deletions: 1 }],
    total: 1,
    additions: 1,
    deletions: 1,
    partial: ['opaque-tool', 'interrupted', 'binary'],
  };
  const blocks = turnSearchBlocks(items, {
    active: false,
    timeline: 'detailed',
    foldedReplies: 'final',
    changes,
  });
  // The opaque tool reason is hidden; the rest join with ` · `.
  assert.deepEqual(
    blocks.map((entry) => entry.text),
    ['回答 CHANGENEEDLE', '本轮被中断，列表可能不完整 · 二进制文件只显示统计', '小结 CHANGENEEDLE', '追问'],
  );
  // DOM order puts the card note before wrap-ups, so the ordinal follows it.
  const matches = collectFindIndexMatches([{ rowKey: 'turn:t-1', blocks }], 'CHANGENEEDLE');
  assert.deepEqual(
    matches.map((match) => [match.ordinal, match.blockIndex]),
    [
      [0, 0],
      [1, 2],
    ],
  );

  // A card with no files renders nothing, so the note is not visible either.
  const emptyFiles = turnSearchBlocks(items, {
    active: false,
    timeline: 'detailed',
    foldedReplies: 'final',
    changes: { ...changes, files: [], total: 0, partial: ['interrupted'] },
  });
  assert.deepEqual(
    emptyFiles.map((entry) => entry.text),
    ['回答 CHANGENEEDLE', '小结 CHANGENEEDLE', '追问'],
  );
  // Only hidden reasons leave no note.
  const opaqueOnly = turnSearchBlocks(items, {
    active: false,
    timeline: 'detailed',
    foldedReplies: 'final',
    changes: { ...changes, partial: ['opaque-tool'] },
  });
  assert.deepEqual(
    opaqueOnly.map((entry) => entry.text),
    ['回答 CHANGENEEDLE', '小结 CHANGENEEDLE', '追问'],
  );
});

test('transcriptNoticeBlocks localizes the client notice rows', () => {
  assert.deepEqual(transcriptNoticeBlocks('notice:history'), [
    { itemId: null, text: '更早的消息已被运行时在压缩时删除，无法显示' },
  ]);
  assert.deepEqual(transcriptNoticeBlocks('notice:interrupt'), [{ itemId: null, text: '上次生成因服务端重启中断' }]);
  const history = collectFindIndexMatches(
    [{ rowKey: 'notice:history', blocks: transcriptNoticeBlocks('notice:history') }],
    '更早的消息',
  );
  assert.deepEqual(
    history.map((match) => [match.key, match.rowKey, match.ordinal]),
    [['notice:history:0', 'notice:history', 0]],
  );
});

test('turnSearchBlocks keeps only the tail process body open when an earlier group has a stale running flag', () => {
  const items = [
    {
      itemId: 'a1',
      item: assistant(
        [
          {
            kind: 'tool',
            id: 't1',
            name: 'TodoWrite',
            input: { todos: [{ content: 'stale NEEDLE', status: 'pending' }] },
            running: true,
          },
        ],
        'a1',
      ),
    },
    {
      itemId: 'c1',
      item: { id: 'c1', kind: 'compact', trigger: 'auto', summary: '', timestamp: null } as Item,
    },
    {
      itemId: 'a2',
      item: assistant([{ kind: 'tool', id: 't2', name: 'Read', input: {}, running: false }], 'a2'),
    },
  ];
  const blocks = turnSearchBlocks(items, { active: true, timeline: 'standard', foldedReplies: 'final' });
  assert.equal(collectFindIndexMatches([{ rowKey: 'turn:t', blocks }], 'stale').length, 0);
});
