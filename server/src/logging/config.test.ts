import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { parseLogLevelSpec } from '@hermit/protocol';
import { Logger } from './logger.js';

const root = mkdtempSync(path.join(os.tmpdir(), 'hermit-log-config-'));
process.env.HERMIT_STATE_DIR = root;
delete process.env.HERMIT_LOG_LEVEL;
const {
  DEFAULT_DIAGNOSTIC_MODULES,
  LogLevelController,
  clearLogLevelOverride,
  getLogLevelStatus,
  loadLogLevelBaseline,
  setLogLevelOverride,
} = await import('./config.js');
type LogLevelChangeEvent = import('./config.js').LogLevelChangeEvent;
test.after(() => rmSync(root, { recursive: true, force: true }));

let fileCounter = 0;
function tempConfig(content: string): string {
  fileCounter += 1;
  const file = path.join(root, `config-${fileCounter}.json`);
  writeFileSync(file, content);
  return file;
}

const baseFile = { source: 'file' as const, default: 'info' as const, modules: { ws: 'warn' as const } };

test('parseLogLevelSpec parses levels, modules, case, whitespace and later wins', () => {
  assert.deepEqual(parseLogLevelSpec('debug'), { config: { default: 'debug', modules: {} }, warnings: [] });
  assert.deepEqual(parseLogLevelSpec(' INFO , WS=Debug , run=warn '), {
    config: { default: 'info', modules: { ws: 'debug', run: 'warn' } },
    warnings: [],
  });
  assert.deepEqual(parseLogLevelSpec('debug,info'), { config: { default: 'info', modules: {} }, warnings: [] });
  assert.deepEqual(parseLogLevelSpec('info,ws=debug,ws=error'), {
    config: { default: 'info', modules: { ws: 'error' } },
    warnings: [],
  });
  assert.deepEqual(parseLogLevelSpec(''), { config: { default: 'info', modules: {} }, warnings: [] });
  assert.deepEqual(parseLogLevelSpec('   '), { config: { default: 'info', modules: {} }, warnings: [] });
});

test('parseLogLevelSpec rejects unknown modules, bad levels and desktop', () => {
  const result = parseLogLevelSpec('info,ws=loud,x=y=debug,desktop=debug');
  assert.deepEqual(result.config, { default: 'info', modules: {} });
  assert.equal(result.warnings.length, 3);
  assert.ok(result.warnings.some((warning) => warning.includes('ws=loud')));
  assert.ok(result.warnings.some((warning) => warning.includes('x=y=debug')));
  assert.ok(result.warnings.some((warning) => warning.includes('desktop=debug')));
  assert.ok(result.warnings.every((warning) => warning.length <= 200));
});

test('parseLogLevelSpec keeps valid directives and warns about rejected ones', () => {
  const result = parseLogLevelSpec('info,ws=loud,run=debug');
  assert.deepEqual(result.config, { default: 'info', modules: { run: 'debug' } });
  assert.equal(result.warnings.length, 1);
  assert.match(result.warnings[0] ?? '', /ws=loud/);
});

test('parseLogLevelSpec caps directives at 32', () => {
  const directives = [...Array.from({ length: 32 }, () => 'ws=debug'), 'run=debug'];
  const result = parseLogLevelSpec(directives.join(','));
  assert.equal(result.config.modules.ws, 'debug');
  assert.equal(result.config.modules.run, undefined);
  assert.equal(result.warnings.length, 1);
  assert.match(result.warnings[0] ?? '', /32/);
});

test('baseline prefers a non-empty env value and ignores the file', () => {
  const file = tempConfig(JSON.stringify({ version: 1, default: 'error', modules: { ws: 'debug' } }));
  const result = loadLogLevelBaseline({ env: 'info,run=debug', file });
  assert.deepEqual(result, {
    base: { source: 'env', default: 'info', modules: { run: 'debug' } },
    warnings: [],
  });
});

test('an empty env value falls back to the config file', () => {
  const file = tempConfig(JSON.stringify({ version: 1, default: 'warn', modules: { ws: 'debug' } }));
  const empty = loadLogLevelBaseline({ env: '', file });
  assert.deepEqual(empty, {
    base: { source: 'file', default: 'warn', modules: { ws: 'debug' } },
    warnings: [],
  });
  const spaced = loadLogLevelBaseline({ env: '   ', file });
  assert.equal(spaced.base.source, 'file');
  assert.equal(spaced.base.default, 'warn');
});

test('a missing config file is the default with no warnings', () => {
  const result = loadLogLevelBaseline({ env: '', file: path.join(root, 'missing.json') });
  assert.deepEqual(result, {
    base: { source: 'default', default: 'info', modules: {} },
    warnings: [],
  });
});

test('a corrupt or invalid config file falls back to the default and reports warnings', () => {
  const cases = [
    '{not json',
    '[]',
    JSON.stringify({ version: 2, default: 'info', modules: {} }),
    JSON.stringify({ version: 1, modules: {} }),
    JSON.stringify({ version: 1, default: 'loud', modules: {} }),
    JSON.stringify({ version: 1, default: 'info', modules: [] }),
    JSON.stringify({ version: 1, default: 'info', modules: { desktop: 'debug' } }),
    JSON.stringify({ version: 1, default: 'info', modules: { ws: 'loud' } }),
  ];
  for (const content of cases) {
    const result = loadLogLevelBaseline({ env: '', file: tempConfig(content) });
    assert.equal(result.base.source, 'file', content);
    assert.equal(result.base.default, 'info', content);
    assert.deepEqual(result.base.modules, {}, content);
    assert.ok(result.warnings.length > 0, content);
    assert.ok(
      result.warnings.every((warning) => warning.length <= 200),
      content,
    );
  }
});

test('invalid env directives warn while valid ones still apply', () => {
  const result = loadLogLevelBaseline({
    env: 'info,ws=loud,x=y=debug',
    file: tempConfig(JSON.stringify({ version: 1, default: 'error', modules: { ws: 'debug' } })),
  });
  assert.equal(result.base.source, 'env');
  assert.deepEqual(result.base.modules, {});
  assert.equal(result.warnings.length, 2);
});

test('controller resolves override module > override default > base module > base default', () => {
  const controller = new LogLevelController({
    base: { source: 'file', default: 'info', modules: { ws: 'warn', run: 'debug' } },
  });
  assert.equal(controller.effective('ws'), 'warn');
  assert.equal(controller.effective('run'), 'debug');
  assert.equal(controller.effective('http'), 'info');

  controller.setOverride({ default: 'error', modules: { ws: 'debug' }, ttlSeconds: 60 });
  assert.equal(controller.effective('ws'), 'debug');
  assert.equal(controller.effective('run'), 'error');
  assert.equal(controller.effective('http'), 'error');
  const status = controller.getStatus();
  assert.deepEqual(status.effective, { default: 'error', modules: { ws: 'debug' } });
  assert.equal(status.override?.default, 'error');
  assert.deepEqual(status.override?.modules, { ws: 'debug' });
  assert.equal(typeof status.override?.expiresAt, 'string');
  controller.dispose();
});

test('controller applies a partial module override and reports effective state', () => {
  const controller = new LogLevelController({ base: baseFile });
  const before = controller.getStatus();
  assert.equal(before.override, null);
  assert.deepEqual(before.effective, { default: 'info', modules: { ws: 'warn' } });

  controller.setOverride({ modules: { client: 'debug' }, ttlSeconds: 60 });
  const status = controller.getStatus();
  assert.equal(status.override?.default, undefined);
  assert.deepEqual(status.override?.modules, { client: 'debug' });
  assert.equal(controller.effective('ws'), 'warn');
  assert.equal(controller.effective('client'), 'debug');
  assert.deepEqual(status.effective, { default: 'info', modules: { ws: 'warn', client: 'debug' } });
  controller.dispose();
});

test('controller emits diagnostic, reset and expired changes', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000_000 });
  const events: LogLevelChangeEvent[] = [];
  const controller = new LogLevelController({ base: baseFile, onChange: (event) => events.push(event) });

  const status = controller.setOverride({ modules: { ws: 'debug' }, ttlSeconds: 30 });
  assert.equal(status.override?.expiresAt, new Date(1_000_000_000 + 30_000).toISOString());
  assert.deepEqual(
    events.map((event) => event.reason),
    ['diagnostic'],
  );
  assert.deepEqual(events[0].base, baseFile);
  assert.deepEqual(events[0].override?.modules, { ws: 'debug' });

  controller.clearOverride();
  assert.equal(controller.getStatus().override, null);
  assert.equal(events.at(-1)?.reason, 'reset');
  assert.equal(events.at(-1)?.override, null);

  controller.setOverride({ default: 'debug', ttlSeconds: 30 });
  t.mock.timers.tick(29_999);
  assert.equal(controller.getStatus().override?.default, 'debug');
  t.mock.timers.tick(1);
  const last = events.at(-1);
  assert.equal(last?.reason, 'expired');
  assert.equal(last?.override, null);
  assert.equal(controller.getStatus().override, null);
  assert.equal(controller.effective('ws'), 'warn');
  t.mock.timers.reset();
});

test('a new override replaces the earlier expiry timer', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000_000 });
  const events: LogLevelChangeEvent[] = [];
  const controller = new LogLevelController({ base: baseFile, onChange: (event) => events.push(event) });
  controller.setOverride({ default: 'debug', ttlSeconds: 30 });
  controller.setOverride({ default: 'warn', ttlSeconds: 60 });
  t.mock.timers.tick(30_000);
  assert.equal(controller.getStatus().override?.default, 'warn');
  assert.deepEqual(
    events.map((event) => event.reason),
    ['diagnostic', 'diagnostic'],
  );
  t.mock.timers.tick(30_000);
  assert.equal(controller.getStatus().override, null);
  assert.equal(events.at(-1)?.reason, 'expired');
  t.mock.timers.reset();
});

test('controller validates ttlSeconds boundaries', () => {
  const controller = new LogLevelController({ base: baseFile });
  assert.equal(controller.setOverride({ default: 'debug', ttlSeconds: 30 }).override?.default, 'debug');
  assert.equal(controller.setOverride({ default: 'debug', ttlSeconds: 3600 }).override?.default, 'debug');
  for (const ttl of [29, 3601, 1.5, 0, -30, Number.NaN]) {
    assert.throws(() => controller.setOverride({ default: 'debug', ttlSeconds: ttl }), RangeError, String(ttl));
  }
  controller.dispose();
});

test('lifecycle lines still land when the logger floor is error', async (t) => {
  const file = path.join(root, 'lifecycle.jsonl');
  const log = new Logger({ file, level: 'error' });
  assert.doesNotThrow(() => log.info('dropped'));
  const warnings = loadLogLevelBaseline({
    env: '',
    file: tempConfig(JSON.stringify({ version: 1, default: 'loud' })),
  }).warnings;
  assert.ok(warnings.length > 0);
  log.logAlways('warn', 'log_config_invalid', { source: 'file', warnings });

  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000_000 });
  const controller = new LogLevelController({
    base: baseFile,
    onChange: (event) => {
      log.logAlways('info', 'log_level_changed', {
        reason: event.reason,
        base: event.base,
        override: event.override,
      });
    },
  });
  controller.setOverride({ default: 'error', ttlSeconds: 30 });
  controller.clearOverride();
  controller.setOverride({ default: 'error', ttlSeconds: 30 });
  t.mock.timers.tick(30_000);
  t.mock.timers.reset();
  log.logAlways('info', 'server_stopped', { reason: 'SIGTERM', uptimeMs: 100 });
  await log.flush();

  const entries = readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { msg: string; level: string; data?: Record<string, unknown> });
  assert.deepEqual(
    entries.map((entry) => entry.msg),
    [
      'log_config_invalid',
      'log_level_changed',
      'log_level_changed',
      'log_level_changed',
      'log_level_changed',
      'server_stopped',
    ],
  );
  assert.deepEqual(
    entries.filter((entry) => entry.msg === 'log_level_changed').map((entry) => entry.data?.reason),
    ['diagnostic', 'reset', 'diagnostic', 'expired'],
  );
  assert.equal(entries.at(-1)?.data?.reason, 'SIGTERM');
});

test('module singleton exposes the default preset and status', () => {
  assert.deepEqual(DEFAULT_DIAGNOSTIC_MODULES, { ws: 'debug', run: 'debug', client: 'debug' });
  const before = getLogLevelStatus();
  assert.equal(before.override, null);
  const after = setLogLevelOverride({ modules: { ws: 'debug' }, ttlSeconds: 30 });
  assert.deepEqual(after.override?.modules, { ws: 'debug' });
  const cleared = clearLogLevelOverride();
  assert.equal(cleared.override, null);
});
