import assert from 'node:assert/strict';
import test from 'node:test';
import {
  liveProcessGroupIndex,
  processGroupLive,
  summarizeProcess,
  type ProcessEntry,
} from '../../web/src/utils/processActivity.ts';
import { toolCategory } from '../../web/src/utils/tools.ts';

const bash = (description: string, running = false): ProcessEntry => ({
  kind: 'tool',
  name: 'Bash',
  input: { command: 'echo hi', description },
  running,
});

test('tool names map to the activity that owns their icon and title', () => {
  assert.equal(toolCategory('Bash'), 'commands');
  assert.equal(toolCategory('Read'), 'read');
  assert.equal(toolCategory('MultiEdit'), 'edit');
  assert.equal(toolCategory('Write'), 'write');
  assert.equal(toolCategory('Grep'), 'search');
  assert.equal(toolCategory('Glob'), 'search');
  assert.equal(toolCategory('WebSearch'), 'webSearch');
  assert.equal(toolCategory('WebFetch'), 'webFetch');
  assert.equal(toolCategory('Agent'), 'subagents');
  assert.equal(toolCategory('TodoWrite'), 'plan');
  assert.equal(toolCategory('mcp__some__tool'), 'tools');
});

test('a closed group names its work in the past tense, without counts', () => {
  const summary = summarizeProcess(
    [
      { kind: 'thinking', text: '先看调用方' },
      bash('跑测试'),
      { kind: 'tool', name: 'Read', input: { file_path: '/tmp/a.ts' } },
      bash('构建'),
    ],
    false,
    true,
  );
  assert.equal(summary.activity, 'commands');
  assert.equal(summary.title, '执行了命令并已读取文件');
});

test('equal counts keep the order the work first appeared in', () => {
  const summary = summarizeProcess(
    [{ kind: 'tool', name: 'Read', input: { file_path: '/tmp/a.ts' } }, bash('跑测试')],
    false,
    false,
  );
  assert.equal(summary.title, '已读取文件并执行了命令');
});

test('a shared completion prefix stays on the first of two labels', () => {
  const summary = summarizeProcess(
    [
      { kind: 'tool', name: 'Read', input: { file_path: '/tmp/a.ts' } },
      { kind: 'tool', name: 'Grep', input: { pattern: 'foo' } },
    ],
    false,
    false,
  );
  assert.equal(summary.title, '已读取文件并搜索代码');
});

test('the closed title stops at three kinds and marks the rest', () => {
  const summary = summarizeProcess(
    [
      bash('一'),
      bash('二'),
      bash('三'),
      bash('四'),
      { kind: 'tool', name: 'Read', input: { file_path: '/tmp/a.ts' } },
      { kind: 'tool', name: 'Read', input: { file_path: '/tmp/b.ts' } },
      { kind: 'tool', name: 'Read', input: { file_path: '/tmp/c.ts' } },
      { kind: 'tool', name: 'Edit', input: { file_path: '/tmp/a.ts' } },
      { kind: 'tool', name: 'Edit', input: { file_path: '/tmp/b.ts' } },
      { kind: 'tool', name: 'Grep', input: { pattern: 'foo' } },
    ],
    false,
    false,
  );
  assert.equal(summary.title, '执行了命令，已读取文件，修改了文件等');
});

test('reasoning alone titles the group; beside tools it does not compete', () => {
  const alone = summarizeProcess([{ kind: 'thinking', text: '先看调用方' }], false, false);
  assert.equal(alone.activity, 'thinking');
  assert.equal(alone.icon, 'group');
  assert.equal(alone.title, '已完成分析');

  const beside = summarizeProcess([{ kind: 'thinking', text: '先看调用方' }, bash('跑测试')], false, false);
  assert.equal(beside.title, '执行了命令');
});

test('a settled group leads with the group glyph whatever it did', () => {
  // The header stands for the whole run: repeating a category glyph would make
  // it read as one more row instead of the fold above them.
  const single = summarizeProcess([bash('一'), bash('二')], false, false);
  assert.equal(single.activity, 'commands');
  assert.equal(single.icon, 'group');

  const mixed = summarizeProcess(
    [bash('一'), { kind: 'tool', name: 'Read', input: { file_path: '/tmp/a.ts' } }],
    false,
    false,
  );
  assert.equal(mixed.activity, 'commands');
  assert.equal(mixed.icon, 'group');
});

test('a live group names the running call and its target', () => {
  const summary = summarizeProcess([bash('跑测试', true)], true, true);
  assert.equal(summary.activity, 'commands');
  assert.equal(summary.icon, 'commands');
  assert.equal(summary.title, '正在运行命令 · 跑测试');
});

test('live detail is the newest running call, not an older one', () => {
  const summary = summarizeProcess(
    [bash('旧命令', true), { kind: 'tool', name: 'Read', input: { file_path: '/tmp/a.ts' }, running: true }],
    true,
    true,
  );
  assert.equal(summary.activity, 'read');
  assert.equal(summary.title, '正在读取文件 · a.ts');
});

test('concise hides the live target but keeps the running name', () => {
  const summary = summarizeProcess([bash('跑测试', true)], true, false);
  assert.equal(summary.title, '正在运行命令');
});

test('thinking never names the live step, running or settled', () => {
  // Reasoning text is what the model tells itself, not a step name. Using it
  // made the header repeat raw prose and repaint with every finished paragraph.
  const besideATool = summarizeProcess(
    [
      { kind: 'thinking', text: '先看调用方\n\n再看测试\n' },
      { kind: 'tool', name: 'Read', input: { file_path: '/tmp/a.ts' } },
    ],
    true,
    true,
  );
  assert.equal(besideATool.activity, 'thinking');
  assert.equal(besideATool.title, '正在思考');

  const alone = summarizeProcess([{ kind: 'thinking', text: '先看调用方' }], true, true);
  assert.equal(alone.title, '正在思考');
});

test('a live group with no running call has no detail', () => {
  const summary = summarizeProcess(
    [
      { kind: 'thinking', text: '先看调用方' },
      { kind: 'tool', name: 'Read', input: { file_path: '/tmp/a.ts' } },
    ],
    true,
    true,
  );
  assert.equal(summary.title, '正在思考');
});

test('a live group with no visible model output names the wait', () => {
  // The last call settled and the run's stream has not delivered the next
  // message yet: the title claims a wait instead of reasoning it cannot show.
  const summary = summarizeProcess(
    [
      { kind: 'thinking', text: '先看调用方' },
      { kind: 'tool', name: 'Read', input: { file_path: '/tmp/a.ts' } },
    ],
    true,
    true,
    true,
  );
  assert.equal(summary.activity, 'thinking');
  assert.equal(summary.title, '等待模型响应');
});

test('a running call outranks the model wait', () => {
  const summary = summarizeProcess([bash('跑测试', true)], true, true, true);
  assert.equal(summary.title, '正在运行命令 · 跑测试');
});

test('a running call with no target is named by its tool name', () => {
  const summary = summarizeProcess([{ kind: 'tool', name: 'mcp__some__tool', input: {}, running: true }], true, true);
  assert.equal(summary.title, '正在调用工具 · mcp__some__tool');
});

test('a long live target is clipped to one line', () => {
  const summary = summarizeProcess([bash('x'.repeat(400), true)], true, true);
  const detail = summary.title.split(' · ')[1] ?? '';
  assert.equal(Array.from(detail).length, 160);
  assert.ok(detail.endsWith('…'));
});

test('a settled subagent or background task joins the run as its own kind of work', () => {
  const agents = summarizeProcess([{ kind: 'activity', activityKind: 'agent' }], false, false);
  assert.equal(agents.activity, 'subagents');
  assert.equal(agents.title, '已协调子代理');

  // Two background tasks outrank one subagent, and the first-appearance order
  // breaks the tie between the two labels.
  const mixed = summarizeProcess(
    [
      { kind: 'activity', activityKind: 'task' },
      { kind: 'activity', activityKind: 'agent' },
      { kind: 'activity', activityKind: 'task' },
    ],
    false,
    false,
  );
  assert.equal(mixed.activity, 'commands');
  assert.equal(mixed.title, '执行了命令并已协调子代理');
});

test('a monitor or workflow keeps the category its row shows', () => {
  const monitor = summarizeProcess([{ kind: 'activity', activityKind: 'monitor' }], false, false);
  assert.equal(monitor.activity, 'monitor');
  assert.equal(monitor.icon, 'group');
  assert.equal(monitor.title, '已监视');

  const workflow = summarizeProcess([{ kind: 'activity', activityKind: 'workflow' }], false, false);
  assert.equal(workflow.activity, 'workflow');
  assert.equal(workflow.icon, 'group');
  assert.equal(workflow.title, '已运行工作流');
});

test('an answered question is one kind of work in the run', () => {
  const summary = summarizeProcess([{ kind: 'question', state: 'answered' }], false, false);
  assert.equal(summary.activity, 'questions');
  assert.equal(summary.icon, 'group');
  assert.equal(summary.title, '向你提出了问题');

  const mixed = summarizeProcess(
    [
      { kind: 'thinking', text: '先想一下' },
      { kind: 'question', state: 'answered' },
    ],
    false,
    false,
  );
  // Reasoning never competes with real work in the title, so the question is
  // the whole sentence even though it followed a thinking block.
  assert.equal(mixed.title, '向你提出了问题');
});

test('a waiting question outranks a running call in the live header', () => {
  const summary = summarizeProcess([bash('跑测试', true), { kind: 'question', state: 'waiting' }], true, true);
  assert.equal(summary.activity, 'questions');
  assert.equal(summary.icon, 'questions');
  assert.equal(summary.title, '等待你的操作');
});

test('an external writer blocked on the reader titles the live group in the second person', () => {
  const summary = summarizeProcess([bash('跑测试', true)], true, true, false, 'waiting');
  assert.equal(summary.activity, 'questions');
  assert.equal(summary.icon, 'questions');
  assert.equal(summary.title, '等待你处理');
});

test('an external writer generating between calls is replying, not waiting', () => {
  const summary = summarizeProcess([], true, false, true, 'replying');
  assert.equal(summary.activity, 'thinking');
  assert.equal(summary.icon, 'thinking');
  assert.equal(summary.title, '模型回复中');
});

test('a running call keeps its own title even on an external turn', () => {
  const summary = summarizeProcess([bash('跑测试', true)], true, true, true, 'replying');
  assert.equal(summary.title, '正在运行命令 · 跑测试');
});

test('a Hermit run keeps the waiting-for-the-model wording', () => {
  const summary = summarizeProcess([], true, false, true);
  assert.equal(summary.title, '等待模型响应');
});

test('the external live state does not affect a closed group', () => {
  const summary = summarizeProcess([bash('跑测试')], false, false, true, 'replying');
  assert.equal(summary.title, '执行了命令');
});

test('a paused turn keeps its process group settled, never “正在思考”', () => {
  const thinkingOnly: ProcessEntry[] = [{ kind: 'thinking', text: '先看调用方' }];
  const pausedTail = processGroupLive({ active: true, frozen: true, hasRunning: false, isTail: true });
  assert.equal(pausedTail, false);
  const pausedSummary = summarizeProcess(thinkingOnly, pausedTail, true);
  assert.equal(pausedSummary.activity, 'thinking');
  assert.equal(pausedSummary.icon, 'group');
  assert.equal(pausedSummary.title, '已完成分析');
  assert.ok(!pausedSummary.title.includes('正在思考'));

  const pausedRunning = processGroupLive({ active: true, frozen: true, hasRunning: true, isTail: true });
  assert.equal(pausedRunning, false);
  assert.equal(summarizeProcess([bash('跑测试', true)], pausedRunning, true).title, '执行了命令');

  // Working turns and external held turns (no frozen input) stay live.
  assert.equal(processGroupLive({ active: true, frozen: false, hasRunning: false, isTail: true }), true);
  assert.equal(processGroupLive({ active: true, frozen: false, hasRunning: false, isTail: false }), false);
  assert.equal(summarizeProcess(thinkingOnly, true, true).title, '正在思考');
});

test('a turn has at most one live process group: the tail group wins over stale running', () => {
  const staleTool = { kind: 'tool', block: { running: true } };
  const tailThinking = { kind: 'thinking' };
  // A compact divider separates the old group with a stale running flag from
  // the current tail group: only the tail group is live.
  const groups = [
    { kind: 'process', nodes: [staleTool] },
    { kind: 'node' },
    { kind: 'process', nodes: [tailThinking] },
  ];
  assert.equal(liveProcessGroupIndex(groups, 2), 2);
  // When the last visible group is prose, only the latest group with a really
  // running tool stays live (still just one).
  const withProse = [
    { kind: 'process', nodes: [staleTool] },
    { kind: 'process', nodes: [staleTool] },
    { kind: 'node' },
  ];
  assert.equal(liveProcessGroupIndex(withProse, 2), 1);
  // No running tool and no process tail: no live group.
  const settled = [{ kind: 'process', nodes: [{ kind: 'tool', block: { running: false } }] }, { kind: 'node' }];
  assert.equal(liveProcessGroupIndex(settled, 1), -1);
  assert.equal(liveProcessGroupIndex(groups, -1), -1);
});
