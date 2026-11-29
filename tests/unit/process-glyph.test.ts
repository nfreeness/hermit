import assert from 'node:assert/strict';
import test from 'node:test';
import { ACTIVITY_GLYPH, KIND_GLYPH, glyphOf } from '../../web/src/components/process/processGlyph.ts';

test('a task kind and its header category draw the same glyph', () => {
  // The two vocabularies name the same work; the header must not show a
  // different glyph than the row below it.
  assert.equal(KIND_GLYPH.agent, ACTIVITY_GLYPH.subagents);
  assert.equal(KIND_GLYPH.command, ACTIVITY_GLYPH.commands);
  assert.equal(KIND_GLYPH.task, ACTIVITY_GLYPH.commands);
  assert.equal(KIND_GLYPH.monitor, ACTIVITY_GLYPH.monitor);
  assert.equal(KIND_GLYPH.workflow, ACTIVITY_GLYPH.workflow);
});

test('reasoning, the todo list and a settled group each name one glyph', () => {
  assert.equal(ACTIVITY_GLYPH.thinking, 'thinking');
  assert.equal(ACTIVITY_GLYPH.plan, 'plan');
  assert.equal(glyphOf('group'), 'group');
});
