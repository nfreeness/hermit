import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

/**
 * A fork keeps the parent's plan file under the parent's slug while the
 * transcript moves to a fresh slug, so `ExitPlanMode` arrives with an empty
 * plan. Recovery reads only `plans/*.md` and only what the transcript points
 * at. `plan-file.ts` reads CLAUDE_CONFIG_DIR at import time, so the env has to
 * be set before the module graph loads.
 */
const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-plan-file-'));
const configDir = path.join(stateDir, 'claude');
const projectDir = path.join(configDir, 'projects', '-private-tmp-hermit-plan');
const plansDir = path.join(configDir, 'plans');
fs.mkdirSync(projectDir, { recursive: true });
fs.mkdirSync(plansDir, { recursive: true });
process.env.HERMIT_STATE_DIR = stateDir;
process.env.CLAUDE_CONFIG_DIR = configDir;

const { exitPlanInput, recoverPlanForSession, resolvePlanPayload } = await import('./plan-file.js');
// Transcript files resolve through the harness registry, as at server boot.
await import('./backend.js');
const { __seedSessionIndexForTests } = await import('../read-model/session-index.js');

test.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

const PLAN_TEXT = '# Plan\n\n- recover the plan\n- hand it back on approval\n';

function writeTranscript(id: string, rows: unknown[]): void {
  const body = rows.map((row) => JSON.stringify(row)).join('\n');
  const file = path.join(projectDir, `${id}.jsonl`);
  fs.writeFileSync(file, `${body}\n`);
  __seedSessionIndexForTests([{ backend: 'claude-code', id, file }]);
}

function attachmentRow(id: string, planFilePath: string, slug?: string): unknown {
  return {
    sessionId: id,
    slug,
    type: 'attachment',
    attachment: { type: 'plan_mode', reminderType: 'full', planFilePath, planExists: false },
  };
}

function messageRow(id: string, slug: string): unknown {
  return { sessionId: id, slug, type: 'assistant', message: { role: 'assistant', content: [] } };
}

test('recovers the parent plan file a fork still points at', () => {
  const id = 'plan-fixture-fork';
  const parentPlan = path.join(plansDir, 'parent-slug.md');
  fs.writeFileSync(parentPlan, PLAN_TEXT);
  writeTranscript(id, [attachmentRow(id, parentPlan, 'parent-slug'), messageRow(id, 'fork-slug')]);

  const recovered = recoverPlanForSession(id);
  assert.equal(recovered?.plan, PLAN_TEXT);
  assert.equal(recovered?.planFilePath, parentPlan);
});

test('falls back past a fork attachment whose file does not exist', () => {
  // A fork copies the parent's plan attachments and adds its own `plan_mode`
  // row for the fresh slug. That newest row points at a file the CLI could
  // never create, so recovery has to keep walking back to the parent's plan.
  const id = 'plan-fixture-chain';
  const parentPlan = path.join(plansDir, 'chain-parent.md');
  fs.writeFileSync(parentPlan, PLAN_TEXT);
  writeTranscript(id, [
    attachmentRow(id, parentPlan),
    attachmentRow(id, path.join(plansDir, 'chain-fork.md'), 'chain-fork'),
  ]);

  const recovered = recoverPlanForSession(id);
  assert.equal(recovered?.plan, PLAN_TEXT);
  assert.equal(recovered?.planFilePath, parentPlan);
});

test('falls back to <plans>/<transcript slug>.md without an attachment', () => {
  const id = 'plan-fixture-slug';
  const planFile = path.join(plansDir, 'current-slug.md');
  fs.writeFileSync(planFile, PLAN_TEXT);
  writeTranscript(id, [messageRow(id, 'older-slug'), messageRow(id, 'current-slug')]);

  assert.equal(recoverPlanForSession(id)?.plan, PLAN_TEXT);
});

test('skips an empty or missing attachment file and tries the slug', () => {
  const id = 'plan-fixture-empty';
  const emptyPlan = path.join(plansDir, 'empty-parent.md');
  fs.writeFileSync(emptyPlan, '   \n');
  fs.writeFileSync(path.join(plansDir, 'alive-slug.md'), PLAN_TEXT);
  writeTranscript(id, [attachmentRow(id, emptyPlan, 'parent'), messageRow(id, 'alive-slug')]);

  assert.equal(recoverPlanForSession(id)?.plan, PLAN_TEXT);
});

test('never reads a plan file outside the plans directory', () => {
  const id = 'plan-fixture-outside';
  const outside = path.join(stateDir, 'outside.md');
  fs.writeFileSync(outside, PLAN_TEXT);
  writeTranscript(id, [attachmentRow(id, outside, 'no-slug-file')]);

  assert.equal(recoverPlanForSession(id), null);
});

test('returns null when the transcript has no plan to point at', () => {
  const id = 'plan-fixture-none';
  writeTranscript(id, [messageRow(id, 'plain-slug')]);

  assert.equal(recoverPlanForSession(id), null);
});

test('resolvePlanPayload recovers only when the CLI sent no plan', () => {
  const id = 'plan-fixture-payload';
  fs.writeFileSync(path.join(plansDir, 'payload-slug.md'), PLAN_TEXT);
  writeTranscript(id, [messageRow(id, 'payload-slug')]);

  assert.deepEqual(resolvePlanPayload(id, '', undefined), {
    plan: PLAN_TEXT,
    planFilePath: path.join(plansDir, 'payload-slug.md'),
  });
  assert.deepEqual(resolvePlanPayload(id, 'inline plan', '/tmp/inline.md'), {
    plan: 'inline plan',
    planFilePath: '/tmp/inline.md',
  });
  assert.deepEqual(resolvePlanPayload(undefined, '', undefined), { plan: '' });
});

test('resolvePlanPayload keeps a planFilePath the CLI did send', () => {
  const id = 'plan-fixture-payload-path';
  fs.writeFileSync(path.join(plansDir, 'payload-path-slug.md'), PLAN_TEXT);
  writeTranscript(id, [messageRow(id, 'payload-path-slug')]);

  assert.equal(
    resolvePlanPayload(id, '', '/Users/example/.claude/plans/given.md').planFilePath,
    '/Users/example/.claude/plans/given.md',
  );
});

test('exitPlanInput hands the plan back without dropping the tool input', () => {
  assert.deepEqual(exitPlanInput({ allowedPrompts: ['Bash'] }, { plan: PLAN_TEXT, planFilePath: '/p.md' }), {
    allowedPrompts: ['Bash'],
    plan: PLAN_TEXT,
    planFilePath: '/p.md',
  });
  assert.deepEqual(exitPlanInput({}, { plan: PLAN_TEXT }), { plan: PLAN_TEXT });
});
