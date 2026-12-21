import assert from 'node:assert/strict';
import test from 'node:test';
import { LOG_SCOPES, parseLogLevelSpec } from '../../packages/protocol/src/index.ts';
import { DESKTOP_LOG_SCOPES, parseLogLevelSpec as parseDesktopLogLevelSpec } from '../../desktop/electron/logLevel.ts';

test('server and desktop parsers agree on common inputs', () => {
  const inputs = [
    '',
    '   ',
    'debug',
    ' INFO , WS=Debug ',
    'info,ws=debug,run=debug',
    'info,debug,warn',
    'loud',
    'ws=loud',
    'ws=',
    '=debug',
    'unknown=debug',
    'x=y=debug',
    'info,ws=loud,x=y=debug',
    'info,ws=debug,ws=warn',
    'http=debug,terminal=warn,costs=error,read-model=debug,client=info,state=warn,server=debug',
    Array.from({ length: 33 }, (_, index) => `ws=${index % 2 === 0 ? 'debug' : 'info'}`).join(','),
    `ws=${'x'.repeat(300)}`,
  ];
  for (const input of inputs) {
    assert.deepEqual(parseDesktopLogLevelSpec(input), parseLogLevelSpec(input), input);
  }
});

test('every server scope is accepted by both parsers', () => {
  const spec = LOG_SCOPES.map((scope) => `${scope}=debug`).join(',');
  const server = parseLogLevelSpec(spec);
  const desktop = parseDesktopLogLevelSpec(spec);
  assert.deepEqual(server.warnings, []);
  assert.deepEqual(desktop.warnings, []);
  assert.deepEqual(server.config, desktop.config);
  assert.deepEqual(Object.keys(server.config.modules).sort(), [...LOG_SCOPES].sort());
});

test('desktop is a desktop-only scope', () => {
  assert.equal((LOG_SCOPES as readonly string[]).includes('desktop'), false);
  assert.deepEqual(DESKTOP_LOG_SCOPES, [...LOG_SCOPES, 'desktop']);

  const server = parseLogLevelSpec('info,desktop=debug,ws=info');
  assert.equal(server.config.modules.desktop, undefined);
  assert.equal(server.config.modules.ws, 'info');
  assert.equal(server.warnings.length, 1);
  assert.match(server.warnings[0] ?? '', /desktop=debug/);

  const desktop = parseDesktopLogLevelSpec('info,desktop=debug,ws=info');
  assert.equal(desktop.config.modules.desktop, 'debug');
  assert.equal(desktop.config.modules.ws, 'info');
  assert.deepEqual(desktop.warnings, []);
});

test('warnings stay within 200 characters', () => {
  const result = parseLogLevelSpec(`ws=${'x'.repeat(400)}`);
  assert.equal(result.warnings.length, 1);
  assert.ok((result.warnings[0] ?? '').length <= 200);
});
