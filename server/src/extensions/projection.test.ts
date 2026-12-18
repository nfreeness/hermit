import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { ExtensionsSnapshot } from '@hermit/protocol';
import {
  MAX_PROJECTION_ENTRIES,
  overviewProjectionContext,
  readExtensionProjection,
  writeExtensionProjection,
} from './projection.js';

/**
 * The projection is the cold-start paint. Its key must follow the scan's
 * canonical projects (not every merge alias the current session carries), and
 * the file must stay small: stale identities and old scopes are dropped.
 */

function snapshot(generatedAt: string): ExtensionsSnapshot {
  return {
    backend: 'claude-code',
    available: true,
    unavailableReason: null,
    readOnly: false,
    notes: [],
    modules: ['plugins'],
    moduleViews: [
      {
        id: 'plugins',
        label: 'Plugins',
        kind: 'plugins',
        items: [],
        actions: [],
        source: 'file',
        generatedAt,
        groups: [],
      },
    ],
    actions: { toggle: true, uninstall: true, readSkill: true, reloadMcp: false },
    generatedAt,
    timeZone: 'UTC',
    claude: { generatedAt },
    codex: null,
  } as unknown as ExtensionsSnapshot;
}

function tempFile(): { file: string; cleanup: () => void } {
  const dir = mkdtempSync(path.join(tmpdir(), 'hermit-projection-'));
  return {
    file: path.join(dir, 'extensions.json'),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

const overview = (cwd: string | null, cwds: string[]) => ({ cwd, overview: true, cwds });

test('alias churn keeps the projection key and the full seed payload', () => {
  const { file, cleanup } = tempFile();
  try {
    // The scan walks the canonical project list; the request also carries every
    // merge alias seen in sessions, which changes without changing the scan.
    const canonical = ['/repo'];
    const before = overviewProjectionContext(overview('/conversation/a', ['/repo', '/repo-wt']), canonical);
    const after = overviewProjectionContext(overview('/conversation/b', ['/repo', '/repo-other-wt']), canonical);

    writeExtensionProjection('claude-code', before, 'fingerprint', snapshot('first'), { file });

    // This is what the seed path answers: the whole snapshot, not just the
    // container, so an old client still finds its `claude` payload.
    const hit = readExtensionProjection('claude-code', after, 'fingerprint', { file });
    assert.equal(hit?.generatedAt, 'first');
    assert.deepEqual(hit?.modules, ['plugins']);
    assert.deepEqual((hit as unknown as { claude: { generatedAt: string } }).claude, { generatedAt: 'first' });
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as {
      entries: Record<string, { snapshot: { claude: unknown } }>;
    };
    assert.deepEqual(Object.values(parsed.entries)[0]?.snapshot.claude, { generatedAt: 'first' });

    // A canonical project set change is a different scan and misses as before.
    const moved = overviewProjectionContext(overview(null, ['/repo']), ['/repo', '/other-repo']);
    assert.equal(readExtensionProjection('claude-code', moved, 'fingerprint', { file }), null);
  } finally {
    cleanup();
  }
});

test('the projection drops old scopes and superseded fingerprints', () => {
  const { file, cleanup } = tempFile();
  try {
    const contexts = Array.from({ length: MAX_PROJECTION_ENTRIES + 3 }, (_, index) =>
      overviewProjectionContext(overview(null, []), [`/project-${index}`]),
    );
    for (const [index, context] of contexts.entries()) {
      writeExtensionProjection('claude-code', context, 'fingerprint', snapshot(`scan-${index}`), { file });
    }

    const parsed = JSON.parse(readFileSync(file, 'utf8')) as { entries: Record<string, unknown> };
    assert.equal(Object.keys(parsed.entries).length, MAX_PROJECTION_ENTRIES);
    assert.equal(readExtensionProjection('claude-code', contexts[0], 'fingerprint', { file }), null);
    assert.equal(
      readExtensionProjection('claude-code', contexts.at(-1) as (typeof contexts)[number], 'fingerprint', { file })
        ?.generatedAt,
      `scan-${MAX_PROJECTION_ENTRIES + 2}`,
    );

    // A changed config/home replaces the old identity's entries instead of
    // accumulating one set per machine state.
    writeExtensionProjection('claude-code', contexts[0], 'new-fingerprint', snapshot('new'), { file });
    assert.equal(readExtensionProjection('claude-code', contexts[1], 'fingerprint', { file }), null);
    assert.equal(readExtensionProjection('claude-code', contexts[0], 'new-fingerprint', { file })?.generatedAt, 'new');
  } finally {
    cleanup();
  }
});

test('a changed source version is not painted from the projection', () => {
  const { file, cleanup } = tempFile();
  try {
    const context = { ...overview(null, ['/repo']), version: 'v1' };
    writeExtensionProjection('claude-code', context, 'fingerprint', snapshot('v1-scan'), { file });
    assert.equal(readExtensionProjection('claude-code', context, 'fingerprint', { file })?.generatedAt, 'v1-scan');

    const changed = { ...context, version: 'v2' };
    assert.equal(readExtensionProjection('claude-code', changed, 'fingerprint', { file }), null);
    writeExtensionProjection('claude-code', changed, 'fingerprint', snapshot('v2-scan'), { file });
    assert.equal(readExtensionProjection('claude-code', changed, 'fingerprint', { file })?.generatedAt, 'v2-scan');
  } finally {
    cleanup();
  }
});
