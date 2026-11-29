import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseForkedSkillLaunches, stripLaunchRecords } from './subagents.js';
import { isSubagentFrame } from '../agent/events.js';

const launcher = (payload: object) =>
  `Running in the background as @code-review\n<forked-skill-launch>${JSON.stringify(payload)}</forked-skill-launch>`;

test('a background skill announces itself with a launch record', () => {
  const launches = parseForkedSkillLaunches(
    launcher({ agentId: 'a3b4', skillName: 'code-review', description: '/code-review feat/x' }),
  );
  assert.deepEqual(launches, [{ agentId: 'a3b4', skillName: 'code-review', description: '/code-review feat/x' }]);
});

test('a launch record without an agent or a skill is ignored', () => {
  assert.deepEqual(parseForkedSkillLaunches('<forked-skill-launch>{"agentId":"a"}</forked-skill-launch>'), []);
  assert.deepEqual(parseForkedSkillLaunches('<forked-skill-launch>not json</forked-skill-launch>'), []);
  assert.deepEqual(parseForkedSkillLaunches('no launch here'), []);
});

test('the notice shows the sentence, never the record', () => {
  const text = launcher({ agentId: 'a3b4', skillName: 'code-review' });
  assert.equal(stripLaunchRecords(text), 'Running in the background as @code-review');
});

test('a message from inside a subagent is not part of the turn', () => {
  assert.equal(isSubagentFrame({ type: 'assistant', parent_tool_use_id: 'toolu_1' }), true);
  assert.equal(isSubagentFrame({ type: 'user', parent_tool_use_id: 'toolu_1' }), true);
  assert.equal(isSubagentFrame({ type: 'stream_event', parent_tool_use_id: 'toolu_1' }), true);
  assert.equal(isSubagentFrame({ type: 'assistant', parent_tool_use_id: null }), false);
  assert.equal(isSubagentFrame({ type: 'assistant', parent_tool_use_id: '' }), false);
  // The system events that describe the task itself still reach the turn.
  assert.equal(isSubagentFrame({ type: 'system', subtype: 'task_started', parent_tool_use_id: 'x' }), false);
});
