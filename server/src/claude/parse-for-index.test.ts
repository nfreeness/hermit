import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

/**
 * The worker's entry point must not fill the in-process caches: a corpus scan
 * would otherwise leave one parsed transcript per worker in memory for the
 * lifetime of the process.
 */
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-parse-index-'));
process.env.HOME = path.join(root, 'home');
process.env.HERMIT_STATE_DIR = path.join(root, 'state');
process.env.CLAUDE_CONFIG_DIR = path.join(root, 'claude');
const projectDir = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', '-tmp-index');
fs.mkdirSync(projectDir, { recursive: true });

const {
  configureParserCache,
  parseForIndex,
  parseSessionFile,
  __cachedSummaryKeyForTests,
  __transcriptWeightForTests,
} = await import('./parser.js');

test.after(() => fs.rmSync(root, { recursive: true, force: true }));

function transcript(id: string): string {
  const rows = [
    {
      type: 'user',
      sessionId: id,
      cwd: '/tmp/index',
      uuid: 'u1',
      timestamp: '2026-10-31T10:00:00.000Z',
      message: { role: 'user', content: 'explain the read model' },
    },
    {
      type: 'assistant',
      sessionId: id,
      cwd: '/tmp/index',
      uuid: 'a1',
      parentUuid: 'u1',
      timestamp: '2026-10-31T10:00:05.000Z',
      message: {
        id: 'msg_1',
        model: 'claude-sonnet-5-5',
        content: [{ type: 'text', text: 'it projects the transcripts' }],
      },
    },
  ];
  const file = path.join(projectDir, `${id}.jsonl`);
  fs.writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
  return file;
}

test('parseForIndex returns summary and text without touching either cache', () => {
  const file = transcript('index-1');
  const result = parseForIndex(file, 'index-1', true);

  assert.equal(result.summary.id, 'index-1');
  assert.equal(result.summary.messageCount, 2);
  assert.equal(result.summary.preview, 'it projects the transcripts');
  assert.equal(result.substantive, true);
  assert.deepEqual(
    result.units?.map((unit) => unit.text),
    ['explain the read model', 'it projects the transcripts'],
  );
  assert.equal(__cachedSummaryKeyForTests('index-1'), null);
  assert.equal(__transcriptWeightForTests(file), null);

  // The hooks are live: the cached path does populate them once a budget is
  // configured (main-thread caches default to zero).
  configureParserCache({ bytes: 128 * 1024 * 1024, transcriptEntries: 8, detailEntries: 8, summaryEntries: 64 });
  parseSessionFile(file, 'index-1');
  assert.notEqual(__cachedSummaryKeyForTests('index-1'), null);
  assert.notEqual(__transcriptWeightForTests(file), null);
});

test('the declared title source decides whether an appended title row wins', () => {
  const id = 'index-title-source';
  const file = path.join(projectDir, `${id}.jsonl`);
  const rows = [
    {
      type: 'user',
      sessionId: id,
      cwd: '/tmp/index',
      uuid: 'u1',
      timestamp: '2026-10-31T10:00:00.000Z',
      message: { role: 'user', content: 'explain the read model' },
    },
    {
      type: 'ai-title',
      sessionId: id,
      aiTitle: 'Generated title',
      uuid: 't1',
      timestamp: '2026-10-31T10:00:06.000Z',
    },
  ];
  fs.writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);

  // Claude Code: an explicit title row wins over the first prompt.
  assert.equal(parseForIndex(file, id, false, false, 'appended-line').summary.title, 'Generated title');
  // A first-message runtime reads the same bytes but ignores that row.
  assert.equal(parseForIndex(file, id, false, false, 'first-user-message').summary.title, 'explain the read model');
  // A runtime with no title source supplies none.
  assert.equal(parseForIndex(file, id, false, false, 'none').summary.title, '');
});

test('a mention previews as the label the bubble shows', async () => {
  const { formatSessionReferenceMention } = await import('@hermit/protocol/session-reference');
  const mention = formatSessionReferenceMention({ sessionId: 's-1', label: '路径问题处理' });
  const id = 'index-mention';
  const file = path.join(projectDir, `${id}.jsonl`);
  fs.writeFileSync(
    file,
    `${JSON.stringify({
      type: 'user',
      sessionId: id,
      cwd: '/tmp/index',
      uuid: 'u1',
      timestamp: '2026-10-31T10:00:00.000Z',
      message: { role: 'user', content: `${mention} 看一下` },
    })}\n`,
  );

  const result = parseForIndex(file, id, true);
  assert.equal(result.summary.preview, '@路径问题处理 看一下');
  // A first message that mentions a session titles the row with its label,
  // not the wire token.
  assert.equal(result.summary.title, '@路径问题处理 看一下');
});
