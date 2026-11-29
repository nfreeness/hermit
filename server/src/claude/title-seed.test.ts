import assert from 'node:assert/strict';
import test from 'node:test';

import { parseSkillInvocation, skillTitleSeed } from './title-seed.js';

/**
 * The CLI titles a new session from one seed. A message-first skill row is
 * rejected by its own parser, so Hermit rebuilds the seed from the text it
 * sent. These cases pin the shapes the runner can hold: the client's raw
 * `/name args`, the tagged transcript row, and the near-misses that must not
 * trigger a request.
 */

const skills = new Set(['humanizer', 'pdf', 'discord:access', 'code-review']);

test('parses the client text Hermit actually sends', () => {
  assert.deepEqual(parseSkillInvocation('/humanizer 检查用量分析页面的文案'), {
    name: 'humanizer',
    args: '检查用量分析页面的文案',
  });
  assert.deepEqual(parseSkillInvocation('  /pdf  '), { name: 'pdf', args: '' });
  assert.deepEqual(parseSkillInvocation('/discord:access me@example.com'), {
    name: 'discord:access',
    args: 'me@example.com',
  });
});

test('parses the message-first transcript row', () => {
  const row = [
    '<command-message>humanizer</command-message>',
    '<command-name>/humanizer</command-name>',
    '<command-args>检查文案</command-args>',
  ].join('\n');
  assert.deepEqual(parseSkillInvocation(row), { name: 'humanizer', args: '检查文案' });
});

test('ignores a name-first row: the CLI titles those itself', () => {
  const row = [
    '<command-name>/goal</command-name>',
    '<command-message>goal</command-message>',
    '<command-args>ship it</command-args>',
  ].join('\n');
  assert.equal(parseSkillInvocation(row), null);
});

test('rejects pasted tags with anything else around them', () => {
  const row = [
    'look at this',
    '<command-message>humanizer</command-message>',
    '<command-name>/humanizer</command-name>',
    '<command-args>检查文案</command-args>',
  ].join('\n');
  assert.equal(parseSkillInvocation(row), null);
});

test('rejects plain text and markup', () => {
  assert.equal(parseSkillInvocation('just some text'), null);
  assert.equal(parseSkillInvocation('<b>html</b>'), null);
  assert.equal(parseSkillInvocation('   '), null);
});

test('builds the seed from arguments', () => {
  assert.equal(skillTitleSeed({ text: '/humanizer 检查文案', skills }), 'humanizer 检查文案');
});

test('collapses newlines in multi-line arguments', () => {
  assert.equal(
    skillTitleSeed({ text: '/humanizer 第一行\n\n第二行\t第三行', skills }),
    'humanizer 第一行 第二行 第三行',
  );
});

test('falls back to the command description when there are no arguments', () => {
  assert.equal(
    skillTitleSeed({
      text: '/pdf',
      skills,
      description: 'Use this skill whenever the user wants to do anything with PDF files.',
    }),
    'pdf Use this skill whenever the user wants to do anything with PDF files.',
  );
});

test('never fires for a name outside the skill list', () => {
  assert.equal(skillTitleSeed({ text: '/model opus', skills }), null);
  assert.equal(skillTitleSeed({ text: '/clear', skills }), null);
  assert.equal(skillTitleSeed({ text: '/Users/example/Projects/Hermit', skills }), null);
});

test('returns null when the seed would be shorter than the CLI floor', () => {
  assert.equal(skillTitleSeed({ text: '/pdf', skills }), null);
  // A short name plus a short description is still too short.
  assert.equal(skillTitleSeed({ text: '/pdf', skills, description: 'PDFs' }), null);
  // One rule covers a short name with no arguments and no description.
  assert.equal(skillTitleSeed({ text: '/humanizer', skills }), 'humanizer skill');
});

test('caps very long seeds at 2000 code points', () => {
  const seed = skillTitleSeed({ text: `/humanizer ${'字'.repeat(5000)}`, skills });
  assert.equal([...(seed ?? '')].length, 2000);
  assert.ok(seed?.startsWith('humanizer 字'));
});

test('never splits a surrogate pair at the cap', () => {
  const seed = skillTitleSeed({ text: `/humanizer ${'😀'.repeat(3000)}`, skills });
  assert.ok(seed);
  assert.equal([...seed].length, 2000);
  assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(seed));
});

test('the seed is always plain: no tags, no leading slash', () => {
  for (const text of ['/humanizer 文案', '/pdf', '/discord:access me@example.com']) {
    const seed = skillTitleSeed({ text, skills, description: 'a long enough description' });
    if (seed === null) continue;
    assert.ok(!seed.startsWith('<'));
    assert.ok(!seed.startsWith('/'));
  }
});
