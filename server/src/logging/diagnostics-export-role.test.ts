import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runDiagnosticsExport, type DiagnosticsExportOptions } from './diagnostics-export.js';

const root = mkdtempSync(path.join(os.tmpdir(), 'hermit-diagnostics-role-'));
test.after(() => rmSync(root, { recursive: true, force: true }));

function line(ts: string, msg: string, role?: string): string {
  return `${JSON.stringify({
    ts,
    level: 'info',
    msg,
    bindings: { module: 'server', ...(role ? { role } : {}) },
  })}\n`;
}

async function exportEntries(
  options: Omit<DiagnosticsExportOptions, 'generatedAt' | 'instance' | 'logLevel' | 'write'>,
) {
  const written: string[] = [];
  const manifest = await runDiagnosticsExport({
    ...options,
    generatedAt: '2026-03-01T00:00:00.000Z',
    instance: { port: 8787, pid: 1, owner: 'cli', buildId: '', bootId: 'boot', stateDir: root },
    logLevel: { base: { source: 'default', default: 'info', modules: {} }, override: null },
    write: async (value) => {
      written.push(value);
    },
  });
  const entries = written
    .slice(1)
    .map(
      (value) => JSON.parse(value) as { source: string; ts: string; msg: string; bindings: Record<string, unknown> },
    );
  return { manifest, entries };
}

function writeLog(file: string, content: string, mtimeMs: number): void {
  writeFileSync(file, content);
  utimesSync(file, new Date(mtimeMs), new Date(mtimeMs));
}

function emptyLogFiles(dir: string): Record<'server' | 'client' | 'desktop', string> {
  const logsDir = path.join(dir, 'logs');
  mkdirSync(logsDir, { recursive: true });
  return {
    server: path.join(logsDir, 'server.jsonl'),
    client: path.join(logsDir, 'client.jsonl'),
    desktop: path.join(logsDir, 'desktop.log'),
  };
}

function writeRoleFixtures(): { logsDir: string; files: Record<'server' | 'client' | 'desktop', string> } {
  const dir = mkdtempSync(path.join(root, 'case-'));
  const logsDir = path.join(dir, 'logs');
  mkdirSync(logsDir, { recursive: true });
  const files = {
    server: path.join(logsDir, 'server.jsonl'),
    client: path.join(logsDir, 'client.jsonl'),
    desktop: path.join(logsDir, 'desktop.log'),
  };
  writeFileSync(path.join(logsDir, 'api-api1.jsonl'), line('2026-01-01T00:00:03.000Z', 'api_three', 'api'));
  writeFileSync(path.join(logsDir, 'api-api1.jsonl.1'), line('2026-01-01T00:00:00.000Z', 'api_old', 'api'));
  writeFileSync(
    path.join(logsDir, 'supervisor-sup1.jsonl'),
    line('2026-01-01T00:00:04.000Z', 'supervisor_four', 'supervisor'),
  );
  writeFileSync(path.join(logsDir, 'runner-run1.jsonl'), line('2026-01-01T00:00:02.000Z', 'runner_two', 'runner'));
  writeFileSync(
    files.server,
    line('2026-01-01T00:00:01.000Z', 'legacy_one') + line('2026-01-01T00:00:05.000Z', 'legacy_two'),
  );
  return { logsDir, files };
}

test('legacy export reads only server.jsonl; supervised export adds api/supervisor/runner role logs and rotations', async () => {
  const { logsDir, files } = writeRoleFixtures();

  const legacy = await exportEntries({ sources: ['server'], files, keep: 1 });
  assert.deepEqual(
    legacy.entries.map((entry) => entry.msg),
    ['legacy_one', 'legacy_two'],
  );
  assert.equal(legacy.manifest.sources.server.entries, 2);

  const supervised = await exportEntries({ sources: ['server'], files, keep: 1, serverRoleLogDir: logsDir });
  assert.deepEqual(
    supervised.entries.map((entry) => entry.msg),
    ['api_old', 'legacy_one', 'runner_two', 'api_three', 'supervisor_four', 'legacy_two'],
  );
  assert.ok(supervised.entries.every((entry) => entry.source === 'server'));
  assert.equal(supervised.manifest.sources.server.entries, 6);
  assert.equal(supervised.manifest.sources.server.truncated, false);
  assert.equal(supervised.manifest.sources.server.available, true);
  assert.equal(supervised.manifest.sources.client.available, false);
});

test('supervised role logs share the server byte cap and keep the newest bytes', async () => {
  const { logsDir, files } = writeRoleFixtures();
  // Each line is ~110 bytes; a 260-byte budget cannot hold all six entries.
  const capped = await exportEntries({
    sources: ['server'],
    files,
    keep: 1,
    serverRoleLogDir: logsDir,
    maxBytesPerSource: 260,
    maxTotalBytes: 10_000,
  });
  assert.equal(capped.manifest.sources.server.truncated, true);
  assert.ok(capped.manifest.sources.server.entries > 0);
  assert.ok(capped.manifest.sources.server.entries < 6);
  const msgs = capped.entries.map((entry) => entry.msg);
  assert.ok(msgs.includes('legacy_two'));
  assert.equal(msgs.includes('api_old'), false);
  const times = capped.entries.map((entry) => Date.parse(entry.ts));
  assert.deepEqual(
    times,
    [...times].sort((left, right) => left - right),
  );
});

test('role log discovery tolerates a missing directory, picks runner logs and ignores unrelated files', async () => {
  const dir = mkdtempSync(path.join(root, 'role-discovery-'));
  const files = emptyLogFiles(dir);
  writeLog(files.server, line('2026-01-01T00:00:01.000Z', 'legacy_only'), 1_000);

  const missingDir = path.join(dir, 'logs-missing');
  const withMissing = await exportEntries({ sources: ['server'], files, serverRoleLogDir: missingDir });
  assert.deepEqual(
    withMissing.entries.map((entry) => entry.msg),
    ['legacy_only'],
  );
  assert.equal(withMissing.manifest.sources.server.available, true);
  assert.equal(withMissing.manifest.sources.server.truncated, false);

  const emptyDir = path.join(dir, 'logs-empty');
  mkdirSync(emptyDir);
  writeFileSync(path.join(emptyDir, 'runner-run1.jsonl'), line('2026-01-01T00:00:02.000Z', 'runner_two'));
  writeFileSync(path.join(emptyDir, 'notes.txt'), 'not a log');
  const withEmpty = await exportEntries({ sources: ['server'], files, serverRoleLogDir: emptyDir });
  assert.deepEqual(
    withEmpty.entries.map((entry) => entry.msg),
    ['legacy_only', 'runner_two'],
  );
  assert.equal(withEmpty.manifest.sources.server.entries, 2);
  assert.equal(withEmpty.manifest.sources.server.available, true);
});

const DAY_MS = 24 * 60 * 60 * 1000;

test('multi-base export keeps the newest rotated segment ahead of a stale gen0 base file', async () => {
  const dir = mkdtempSync(path.join(root, 'mtime-order-'));
  const files = emptyLogFiles(dir);
  const logsDir = path.dirname(files.server);
  const now = Math.floor(Date.now() / 1000) * 1000;
  const oldContent =
    line('2026-01-01T00:00:00.000Z', 'api_old_a', 'api') + line('2026-01-01T00:00:01.000Z', 'api_old_b', 'api');
  const rotatedContent =
    line('2026-01-01T00:00:04.000Z', 'api_cur_rotated_a', 'api') +
    line('2026-01-01T00:00:05.000Z', 'api_cur_rotated_b', 'api');
  const activeContent = line('2026-01-01T00:00:06.000Z', 'api_cur_active', 'api');
  const supervisorContent = line('2026-01-01T00:00:07.000Z', 'sup_cur_active', 'supervisor');
  writeLog(path.join(logsDir, 'api-old.jsonl'), oldContent, now - 5 * DAY_MS);
  writeLog(path.join(logsDir, 'api-cur.jsonl.1'), rotatedContent, now - 60_000);
  writeLog(path.join(logsDir, 'api-cur.jsonl'), activeContent, now);
  writeLog(path.join(logsDir, 'supervisor-cur.jsonl'), supervisorContent, now);

  const budget =
    Buffer.byteLength(activeContent) + Buffer.byteLength(supervisorContent) + Buffer.byteLength(rotatedContent);
  const result = await exportEntries({
    sources: ['server'],
    files,
    keep: 1,
    serverRoleLogDir: logsDir,
    maxBytesPerSource: budget,
    maxTotalBytes: 10_000,
  });
  const msgs = result.entries.map((entry) => entry.msg);
  assert.ok(msgs.includes('api_cur_rotated_a'));
  assert.ok(msgs.includes('api_cur_rotated_b'));
  assert.ok(msgs.includes('api_cur_active'));
  assert.ok(msgs.includes('sup_cur_active'));
  assert.equal(msgs.includes('api_old_a'), false);
  assert.equal(msgs.includes('api_old_b'), false);
  assert.equal(result.manifest.sources.server.truncated, true);
  assert.equal(result.manifest.sources.server.available, true);
  const times = result.entries.map((entry) => Date.parse(entry.ts));
  assert.deepEqual(
    times,
    [...times].sort((left, right) => left - right),
  );
});

test('mixed legacy and role bases prefer the newer rotated role segment over a stale legacy file', async () => {
  const dir = mkdtempSync(path.join(root, 'legacy-mix-'));
  const files = emptyLogFiles(dir);
  const logsDir = path.dirname(files.server);
  const now = Math.floor(Date.now() / 1000) * 1000;
  const legacyContent =
    line('2026-01-01T00:00:00.000Z', 'legacy_old_a') + line('2026-01-01T00:00:01.000Z', 'legacy_old_b');
  const rotatedContent =
    line('2026-01-01T00:00:04.000Z', 'rotated_new_a', 'api') + line('2026-01-01T00:00:05.000Z', 'rotated_new_b', 'api');
  const activeContent = line('2026-01-01T00:00:06.000Z', 'api_active_new', 'api');
  const supervisorContent = line('2026-01-01T00:00:07.000Z', 'supervisor_active_new', 'supervisor');
  writeLog(files.server, legacyContent, now - 5 * DAY_MS);
  writeLog(path.join(logsDir, 'api-cur.jsonl.1'), rotatedContent, now - 60_000);
  writeLog(path.join(logsDir, 'api-cur.jsonl'), activeContent, now);
  writeLog(path.join(logsDir, 'supervisor-cur.jsonl'), supervisorContent, now);

  const budget =
    Buffer.byteLength(activeContent) + Buffer.byteLength(supervisorContent) + Buffer.byteLength(rotatedContent);
  const result = await exportEntries({
    sources: ['server'],
    files,
    keep: 1,
    serverRoleLogDir: logsDir,
    maxBytesPerSource: budget,
    maxTotalBytes: 10_000,
  });
  const msgs = result.entries.map((entry) => entry.msg);
  assert.ok(msgs.includes('rotated_new_a'));
  assert.ok(msgs.includes('rotated_new_b'));
  assert.ok(msgs.includes('api_active_new'));
  assert.ok(msgs.includes('supervisor_active_new'));
  assert.equal(msgs.includes('legacy_old_a'), false);
  assert.equal(msgs.includes('legacy_old_b'), false);
  assert.equal(result.manifest.sources.server.truncated, true);
});

test('single-base rotation keeps the newest generations within the byte budget', async () => {
  const dir = mkdtempSync(path.join(root, 'single-base-'));
  const files = emptyLogFiles(dir);
  const now = Math.floor(Date.now() / 1000) * 1000;
  const gen2 = line('2026-01-01T00:00:00.000Z', 'server_gen2');
  const gen1 = line('2026-01-01T00:00:01.000Z', 'server_gen1');
  const active = line('2026-01-01T00:00:02.000Z', 'server_active');
  writeLog(`${files.server}.2`, gen2, now - 120_000);
  writeLog(`${files.server}.1`, gen1, now - 60_000);
  writeLog(files.server, active, now);

  const budget = Buffer.byteLength(active) + Buffer.byteLength(gen1);
  const result = await exportEntries({
    sources: ['server'],
    files,
    keep: 2,
    maxBytesPerSource: budget,
    maxTotalBytes: 10_000,
  });
  assert.deepEqual(
    result.entries.map((entry) => entry.msg),
    ['server_gen1', 'server_active'],
  );
  assert.equal(result.manifest.sources.server.truncated, true);
});

test('single-base equal mtimes keep the active file ahead of rotated generations', async () => {
  const dir = mkdtempSync(path.join(root, 'single-base-tie-'));
  const files = emptyLogFiles(dir);
  const now = Math.floor(Date.now() / 1000) * 1000;
  const gen1 = line('2026-01-01T00:00:01.000Z', 'server_gen1');
  const active = line('2026-01-01T00:00:02.000Z', 'server_active');
  writeLog(`${files.server}.1`, gen1, now);
  writeLog(files.server, active, now);

  const result = await exportEntries({
    sources: ['server'],
    files,
    keep: 1,
    maxBytesPerSource: Buffer.byteLength(active),
    maxTotalBytes: 10_000,
  });
  assert.deepEqual(
    result.entries.map((entry) => entry.msg),
    ['server_active'],
  );
  assert.equal(result.manifest.sources.server.truncated, true);
});

test('a rotated role segment newer by mtime still reads in append order', async () => {
  const dir = mkdtempSync(path.join(root, 'append-order-'));
  const files = emptyLogFiles(dir);
  const logsDir = path.dirname(files.server);
  const now = Math.floor(Date.now() / 1000) * 1000;
  const rotatedContent =
    line('2026-01-01T00:00:04.000Z', 'api_cur_rotated_a', 'api') +
    line('2026-01-01T00:00:05.000Z', 'api_cur_rotated_b', 'api');
  const activeContent = line('2026-01-01T00:00:06.000Z', 'api_cur_active', 'api');
  writeLog(path.join(logsDir, 'api-cur.jsonl'), activeContent, now - 60_000);
  writeLog(path.join(logsDir, 'api-cur.jsonl.1'), rotatedContent, now);

  const result = await exportEntries({
    sources: ['server'],
    files,
    keep: 1,
    serverRoleLogDir: logsDir,
  });
  assert.deepEqual(
    result.entries.map((entry) => entry.msg),
    ['api_cur_rotated_a', 'api_cur_rotated_b', 'api_cur_active'],
  );
  assert.equal(result.manifest.sources.server.truncated, false);
});

test('runner role logs are folded with rotation and keep append order within budget', async () => {
  const dir = mkdtempSync(path.join(root, 'runner-rotation-'));
  const files = emptyLogFiles(dir);
  const logsDir = path.dirname(files.server);
  const now = Math.floor(Date.now() / 1000) * 1000;
  const rotated = line('2026-01-01T00:00:01.000Z', 'runner_gen1', 'runner');
  const active = line('2026-01-01T00:00:02.000Z', 'runner_gen2', 'runner');
  writeLog(path.join(logsDir, 'runner-7.jsonl.1'), rotated, now - 60_000);
  writeLog(path.join(logsDir, 'runner-7.jsonl'), active, now);

  const full = await exportEntries({ sources: ['server'], files, keep: 1, serverRoleLogDir: logsDir });
  assert.deepEqual(
    full.entries.map((entry) => entry.msg),
    ['runner_gen1', 'runner_gen2'],
  );
  assert.equal(full.entries[0]?.bindings.role, 'runner');

  const capped = await exportEntries({
    sources: ['server'],
    files,
    keep: 1,
    serverRoleLogDir: logsDir,
    maxBytesPerSource: Buffer.byteLength(active),
    maxTotalBytes: 10_000,
  });
  assert.deepEqual(
    capped.entries.map((entry) => entry.msg),
    ['runner_gen2'],
  );
  assert.equal(capped.manifest.sources.server.truncated, true);
});
