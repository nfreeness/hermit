import assert from 'node:assert/strict';
import test from 'node:test';
import type { AgentBackendInfo, Item } from '@hermit/protocol';
import {
  offersPlanHandoff,
  PlanHandoffFailure,
  planHandoffText,
  runPlanHandoff,
} from '../../web/src/utils/planHandoff.ts';

const info = (backend: 'claude-code' | 'codex', features: AgentBackendInfo['features']): AgentBackendInfo => ({
  backend,
  available: true,
  permissionModes: [],
  features,
  builtinPromptIds: [],
});

const backends = [info('claude-code', ['fork']), info('codex', ['planHandoff', 'fork'])];

function assistant(id: string, texts: string[], turnId?: string): Item {
  return {
    kind: 'assistant',
    id,
    timestamp: null,
    blocks: texts.map((text) => ({ kind: 'text', text })),
    ...(turnId ? { turnId } : {}),
  };
}

function plan(id: string, steps: string[], turnId?: string): Item {
  return {
    kind: 'plan',
    id,
    timestamp: null,
    plan: { scope: 'codex', items: steps.map((content) => ({ content, status: 'pending' })) },
    ...(turnId ? { turnId } : {}),
  };
}

function user(id: string, turnId: string): Item {
  return { kind: 'user', id, timestamp: null, text: '下一件事', turnId };
}

test('a plan snapshot becomes a markdown list', () => {
  assert.deepEqual(planHandoffText([assistant('a1', ['计划正文']), plan('p1', ['定位', '修复'])]), {
    markdown: '1. 定位\n2. 修复',
    sourceId: 'p1',
    steps: 2,
    turnId: null,
  });
});

test('the runtime markdown is sent unchanged instead of being renumbered', () => {
  const item: Item = {
    kind: 'plan',
    id: 'p1',
    timestamp: null,
    plan: {
      scope: 'codex',
      markdown: '# 修复\n1. 定位\n2. 修复',
      items: [
        { content: '定位', status: 'pending' },
        { content: '修复', status: 'pending' },
      ],
    },
  };
  assert.deepEqual(planHandoffText([item]), {
    markdown: '# 修复\n1. 定位\n2. 修复',
    sourceId: 'p1',
    steps: 2,
    turnId: null,
  });
});

test('assistant prose is never a plan', () => {
  // A turn that talked about work reads the same as one that planned it, so a
  // prose fallback would re-offer an old reply as a plan.
  assert.equal(planHandoffText([assistant('a1', ['较早的回复']), assistant('a2', ['  计划正文  '])]), null);
  // An empty plan snapshot carries nothing to approve either.
  assert.equal(planHandoffText([assistant('a1', ['计划正文']), plan('p1', [])]), null);
});

test('no plan item means no card', () => {
  assert.equal(planHandoffText([]), null);
  assert.equal(planHandoffText([assistant('a1', ['  '])]), null);
  assert.equal(planHandoffText([plan('p1', ['  '])]), null);
});

test('only the latest turn can offer a plan', () => {
  // An approved plan stays in the transcript; a new turn with nothing in it
  // must not offer that plan again.
  assert.equal(planHandoffText([plan('p1', ['定位'], 'turn-1'), user('u2', 'turn-2')]), null);
  // The latest turn's own plan wins over the older one.
  assert.deepEqual(planHandoffText([plan('p1', ['旧计划'], 'turn-1'), plan('p2', ['新计划'], 'turn-2')]), {
    markdown: '1. 新计划',
    sourceId: 'p2',
    steps: 1,
    turnId: 'turn-2',
  });
  // A latest turn with only prose has nothing to approve.
  assert.equal(planHandoffText([assistant('a1', ['旧回复'], 'turn-1'), assistant('a2', ['本轮说明'], 'turn-2')]), null);
});

const baseGate = {
  backends,
  backend: 'codex',
  chatMode: 'plan',
  sessionId: 'session-1',
  busy: false,
  text: { markdown: '1. 定位', sourceId: 'p1', steps: 1, turnId: 'turn-1' },
} as const;

test('the card appears only when capability, mode, idle state and text all agree', () => {
  assert.equal(offersPlanHandoff({ ...baseGate }), true);
  // A runtime that does not hand approval to the client (Claude's own card).
  assert.equal(offersPlanHandoff({ ...baseGate, backend: 'claude-code' }), false);
  // An unanswered capability list is the Claude baseline, which does not
  // declare this handoff.
  assert.equal(offersPlanHandoff({ ...baseGate, backends: null }), false);
  assert.equal(offersPlanHandoff({ ...baseGate, backends: undefined }), false);
  // Not planning, busy, or nothing to approve.
  assert.equal(offersPlanHandoff({ ...baseGate, chatMode: 'normal' }), false);
  assert.equal(offersPlanHandoff({ ...baseGate, busy: true }), false);
  assert.equal(offersPlanHandoff({ ...baseGate, text: null }), false);
  // A draft has no session whose mode can be exited.
  assert.equal(offersPlanHandoff({ ...baseGate, sessionId: null }), false);
});

test('approval asks for the prompt, exits plan, then sends that prompt', async () => {
  const calls: string[] = [];
  const prompt = await runPlanHandoff({
    prepare: async () => {
      calls.push('prepare');
      return { prompt: '  已批准的计划提示词  ' };
    },
    exitPlan: () => {
      calls.push('exit');
    },
    send: (value) => {
      calls.push(`send:${value}`);
      return true;
    },
  });
  assert.equal(prompt, '已批准的计划提示词');
  assert.deepEqual(calls, ['prepare', 'exit', 'send:已批准的计划提示词']);
});

test('a failed step stops the sequence instead of sending', async () => {
  let exited = false;
  let sent = false;
  await assert.rejects(
    runPlanHandoff({
      prepare: async () => ({ prompt: '   ' }),
      exitPlan: () => {
        exited = true;
      },
      send: () => {
        sent = true;
        return true;
      },
    }),
    (error) => error instanceof PlanHandoffFailure && error.reason === 'empty_prompt',
  );
  assert.equal(exited, false);
  assert.equal(sent, false);

  await assert.rejects(
    runPlanHandoff({
      prepare: async () => ({ prompt: '计划' }),
      exitPlan: () => {
        throw new Error('mode switch failed');
      },
      send: () => {
        sent = true;
        return true;
      },
    }),
    /mode switch failed/,
  );
  assert.equal(sent, false);

  await assert.rejects(
    runPlanHandoff({
      prepare: async () => ({ prompt: '计划' }),
      exitPlan: () => {},
      send: () => false,
    }),
    (error) => error instanceof PlanHandoffFailure && error.reason === 'disconnected',
  );
});
