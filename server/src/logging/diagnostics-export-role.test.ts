import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
  writeFileSync(path.join(logsDir, 'runner-run1.jsonl'), line('2026-01-01T00:00:02.000Z', 'runner_ignored', 'runner'));
  writeFileSync(
    files.server,
    line('2026-01-01T00:00:01.000Z', 'legacy_one') + line('2026-01-01T00:00:05.000Z', 'legacy_two'),
  );
  return { logsDir, files };
}

test('legacy export reads only server.jsonl; supervised export adds api/supervisor role logs and rotations', async () => {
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
    ['api_old', 'legacy_one', 'api_three', 'supervisor_four', 'legacy_two'],
  );
  assert.ok(supervised.entries.every((entry) => entry.source === 'server'));
  assert.equal(supervised.manifest.sources.server.entries, 5);
  assert.equal(supervised.manifest.sources.server.truncated, false);
  assert.equal(supervised.manifest.sources.server.available, true);
  assert.equal(supervised.manifest.sources.client.available, false);
});

test('supervised role logs share the server byte cap and keep the newest bytes', async () => {
  const { logsDir, files } = writeRoleFixtures();
  // Each line is ~110 bytes; a 260-byte budget cannot hold all five entries.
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
  assert.ok(capped.manifest.sources.server.entries < 5);
  const msgs = capped.entries.map((entry) => entry.msg);
  assert.ok(msgs.includes('legacy_two'));
  assert.equal(msgs.includes('api_old'), false);
  const times = capped.entries.map((entry) => Date.parse(entry.ts));
  assert.deepEqual(
    times,
    [...times].sort((left, right) => left - right),
  );
});
