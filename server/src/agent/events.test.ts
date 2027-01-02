import assert from 'node:assert/strict';
import test from 'node:test';

import { parseInformational, parseSessionInit } from './events.js';

/**
 * Skill-first sessions are titled by Hermit through the CLI's control request,
 * and the trigger depends on the canonical skill list the init message carries.
 * A missing or malformed list must degrade to "not a skill", never crash.
 */

const base = {
  session_id: 's-1',
  cwd: '/tmp/project',
  commands: [],
  agents: [],
};

test('reads skills from the init message', () => {
  const parsed = parseSessionInit({ ...base, skills: ['humanizer', 'pdf'] }, 'run-1');
  assert.deepEqual(parsed?.info.skills, ['humanizer', 'pdf']);
});

test('missing or malformed skills become an empty list', () => {
  assert.deepEqual(parseSessionInit(base, 'run-1')?.info.skills, []);
  assert.deepEqual(parseSessionInit({ ...base, skills: ['ok', 42, '', null] }, 'run-1')?.info.skills, ['ok']);
  assert.deepEqual(parseSessionInit({ ...base, skills: 'humanizer' }, 'run-1')?.info.skills, []);
});

test('an init without a session id or cwd is ignored', () => {
  assert.equal(parseSessionInit({ ...base, session_id: undefined }, 'run-1'), null);
  assert.equal(parseSessionInit({ ...base, cwd: '' }, 'run-1'), null);
});

test('informational feedback becomes a notice', () => {
  const parsed = parseInformational(
    {
      type: 'system',
      subtype: 'informational',
      content: 'Stop says: probe hook warning',
      level: 'notice',
      uuid: 'u-1',
    },
    'run-1',
  );
  assert.equal(parsed?.event.type, 'notice');
  if (parsed?.event.type !== 'notice') return;
  assert.equal(parsed.event.runId, 'run-1');
  assert.equal(parsed.event.item.text, 'Stop says: probe hook warning');
  assert.equal(parsed.event.item.level, 'info');
  assert.equal(parsed.event.item.id, 'u-1');
});

test('warnings keep their level and info-level lines stay out', () => {
  const warning = parseInformational(
    { type: 'system', subtype: 'informational', content: 'blocked', level: 'warning', uuid: 'u-2' },
    'run-1',
  );
  assert.equal(warning?.event.type, 'notice');
  if (warning?.event.type === 'notice') assert.equal(warning.event.item.level, 'warning');
  assert.equal(
    parseInformational(
      { type: 'system', subtype: 'informational', content: 'status', level: 'info', uuid: 'u-3' },
      'run-1',
    ),
    null,
  );
});

test('cross-session delivery warnings stay hidden from the live stream', () => {
  for (const content of [
    "Cross-session message expired without approval (recipient: @peer-project-d3). It was never approved, so it wasn't delivered and nothing is waiting in that session. Claude was told.",
    "Cross-session message held by the receiving session (recipient: @peer-project-d3). Claude in that session hasn't seen it.",
    'Cross-session message released after approval (recipient: @peer-project-d3). It was approved and released to that session.',
  ]) {
    assert.equal(
      parseInformational(
        {
          type: 'system',
          subtype: 'informational',
          content,
          level: 'warning',
          uuid: 'u-peer-delivery',
        },
        'run-1',
      ),
      null,
    );
  }
});

test('empty or malformed informational lines are ignored', () => {
  assert.equal(
    parseInformational(
      { type: 'system', subtype: 'informational', content: '  ', level: 'notice', uuid: 'u-4' },
      'run-1',
    ),
    null,
  );
  assert.equal(
    parseInformational({ type: 'system', subtype: 'informational', content: 'x', level: 'notice' }, 'run-1'),
    null,
  );
  assert.equal(
    parseInformational(
      { type: 'system', subtype: 'hook_success', content: 'x', level: 'notice', uuid: 'u-5' },
      'run-1',
    ),
    null,
  );
  assert.equal(
    parseInformational(
      { type: 'system', subtype: 'informational', content: 'x', level: 'toString', uuid: 'u-6' },
      'run-1',
    ),
    null,
  );
});
