import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { guardStdio } from './stdio.js';

test('a broken console stream reports once and swallows later errors', () => {
  const stdout = new EventEmitter();
  const stderr = new EventEmitter();
  const errors: NodeJS.ErrnoException[] = [];
  guardStdio([stdout, stderr], (error) => errors.push(error));

  const epipe = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
  stdout.emit('error', epipe);
  stderr.emit('error', epipe);
  stdout.emit('error', epipe);

  assert.deepEqual(errors, [epipe]);
});

test('an error event with no listener still throws', () => {
  // Baseline for the guard: the same emit without it is what became the
  // uncaughtException loop.
  const stream = new EventEmitter();
  assert.throws(() => stream.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })), /EPIPE/);
});
