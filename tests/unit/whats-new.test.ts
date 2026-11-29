import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { parseChangelog, readSeenVersion, selectWhatsNew, writeSeenVersion } from '../../desktop/electron/whatsNew.ts';

const CHANGELOG = `# 变更日志

说明文字不应该被当成某个版本的内容。

## [Unreleased]

- 还没发布的条目。

## [0.2.0] - 2026-12-01

### 新增

- 会话：支持分叉。

## [0.1.1] - 2026-11-20

### 修复

- 重连后刷新子代理列表。

## [0.1.0] - 2026-11-18

首个公开版本。
`;

test('changelog parsing keeps version bodies and drops non-releases', () => {
  const entries = parseChangelog(CHANGELOG);
  assert.deepEqual(
    entries.map((entry) => entry.version),
    ['0.2.0', '0.1.1', '0.1.0'],
  );
  assert.equal(entries[0].date, '2026-12-01');
  assert.match(entries[0].body, /### 新增/);
  assert.match(entries[0].body, /支持分叉/);
  assert.doesNotMatch(entries[0].body, /还没发布/);
  assert.equal(entries[2].body, '首个公开版本。');
});

test('a version heading without a body is not a release entry', () => {
  const entries = parseChangelog('## [0.3.0] - 2026-12-02\n\n## [0.2.0] - 2026-12-01\n\n- 实际内容\n');
  assert.deepEqual(
    entries.map((entry) => entry.version),
    ['0.2.0'],
  );
});

test('selection covers everything after the seen version up to the current one', () => {
  const entries = parseChangelog(CHANGELOG);
  assert.deepEqual(
    selectWhatsNew(entries, '0.1.0', '0.2.0').map((entry) => entry.version),
    ['0.2.0', '0.1.1'],
  );
  assert.deepEqual(
    selectWhatsNew(entries, '0.1.1', '0.2.0').map((entry) => entry.version),
    ['0.2.0'],
  );
  assert.deepEqual(selectWhatsNew(entries, '0.2.0', '0.2.0'), []);
});

test('an unknown seen version still selects the versions up to current', () => {
  const entries = parseChangelog(CHANGELOG);
  assert.deepEqual(
    selectWhatsNew(entries, '0.0.9', '0.1.0').map((entry) => entry.version),
    ['0.1.0'],
  );
});

test('a downgrade or a missing current entry shows nothing', () => {
  const entries = parseChangelog(CHANGELOG);
  assert.deepEqual(selectWhatsNew(entries, '0.2.0', '0.1.0'), []);
  assert.deepEqual(selectWhatsNew(entries, '0.1.0', '0.3.0'), [
    { version: '0.2.0', date: '2026-12-01', body: '### 新增\n\n- 会话：支持分叉。' },
    { version: '0.1.1', date: '2026-11-20', body: '### 修复\n\n- 重连后刷新子代理列表。' },
  ]);
});

test('selection sorts newest first even when the file is out of order', () => {
  const entries = parseChangelog('## [0.1.1] - 2026-11-20\n\n- 修复\n\n## [0.2.0] - 2026-12-01\n\n- 新增\n');
  assert.deepEqual(
    selectWhatsNew(entries, '0.1.0', '0.2.0').map((entry) => entry.version),
    ['0.2.0', '0.1.1'],
  );
});

test('the seen marker survives a round trip and ignores a corrupt file', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'hermit-whats-new-'));
  const file = path.join(dir, 'update-state.json');
  try {
    assert.equal(readSeenVersion(file), null);
    writeSeenVersion(file, '0.2.0');
    assert.equal(readSeenVersion(file), '0.2.0');
    assert.match(readFileSync(file, 'utf8'), /"lastSeenVersion": "0\.2\.0"/);

    writeFileSync(file, '{not json');
    assert.equal(readSeenVersion(file), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
