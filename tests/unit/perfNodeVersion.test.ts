import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  checkPerfNodeVersion,
  enforcePerfNodeVersion,
  normalizeNodeVersion,
} from '../../scripts/perf-node-version.mjs';

function fixture(nodeVersion: string | null, budgetNode: string | null) {
  const dir = mkdtempSync(path.join(tmpdir(), 'hermit-perf-node-'));
  const nodeVersionFile = path.join(dir, '.node-version');
  const budgetsFile = path.join(dir, 'perf-budgets.json');
  if (nodeVersion !== null) writeFileSync(nodeVersionFile, `${nodeVersion}\n`);
  if (budgetNode !== null) {
    writeFileSync(budgetsFile, `${JSON.stringify({ environment: { node: budgetNode } })}\n`);
  }
  return {
    dir,
    nodeVersionFile,
    budgetsFile,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

test('normalizeNodeVersion accepts v-prefixed and bare semver only', () => {
  assert.equal(normalizeNodeVersion('v22.19.0'), '22.19.0');
  assert.equal(normalizeNodeVersion('22.19.0\n'), '22.19.0');
  assert.equal(normalizeNodeVersion('22.19'), null);
  assert.equal(normalizeNodeVersion(null), null);
});

test('checkPerfNodeVersion passes when current Node matches .node-version and budgets environment.node', () => {
  const files = fixture('22.19.0', 'v22.19.0');
  try {
    const result = checkPerfNodeVersion({
      current: 'v22.19.0',
      nodeVersionFile: files.nodeVersionFile,
      budgetsFile: files.budgetsFile,
    });
    assert.equal(result.ok, true);
    assert.equal(result.message, null);
    assert.equal(result.required, '22.19.0');
    assert.equal(result.budgetsNode, '22.19.0');
  } finally {
    files.cleanup();
  }
});

test('checkPerfNodeVersion fails with actionable message on wrong Node (e.g. Node 26 vs 22.19 baseline)', () => {
  const files = fixture('22.19.0', 'v22.19.0');
  try {
    const result = checkPerfNodeVersion({
      current: 'v26.13.0',
      nodeVersionFile: files.nodeVersionFile,
      budgetsFile: files.budgetsFile,
    });
    assert.equal(result.ok, false);
    assert.match(result.message ?? '', /v26\.13\.0/);
    assert.match(result.message ?? '', /22\.19\.0/);
    assert.match(result.message ?? '', /PATH="\$PWD\/tmp\/node22\/bin:\$PATH"/);
    assert.match(result.message ?? '', /未采样/);
  } finally {
    files.cleanup();
  }
});

test('enforcePerfNodeVersion exits 1 and writes the message to stderr on mismatch', () => {
  const files = fixture('22.19.0', 'v22.19.0');
  try {
    const exits: number[] = [];
    const lines: string[] = [];
    const result = enforcePerfNodeVersion(
      {
        current: 'v24.0.0',
        nodeVersionFile: files.nodeVersionFile,
        budgetsFile: files.budgetsFile,
      },
      { exit: (code) => exits.push(code), stderr: (line) => lines.push(line) },
    );
    assert.equal(result.ok, false);
    assert.deepEqual(exits, [1]);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /v24\.0\.0/);
    assert.match(lines[0], /22\.19\.0/);
  } finally {
    files.cleanup();
  }
});

test('checkPerfNodeVersion fails when .node-version and budgets environment.node disagree', () => {
  const files = fixture('22.19.0', 'v24.0.0');
  try {
    const result = checkPerfNodeVersion({
      current: 'v22.19.0',
      nodeVersionFile: files.nodeVersionFile,
      budgetsFile: files.budgetsFile,
    });
    assert.equal(result.ok, false);
    assert.match(result.message ?? '', /冻结基线配置不一致/);
    assert.match(result.message ?? '', /22\.19\.0/);
    assert.match(result.message ?? '', /24\.0\.0/);
  } finally {
    files.cleanup();
  }
});

test('checkPerfNodeVersion fails closed when .node-version or budgets environment.node is missing', () => {
  const missingNode = fixture(null, 'v22.19.0');
  const missingBudgetNode = fixture('22.19.0', null);
  writeFileSync(missingBudgetNode.budgetsFile, '{}\n');
  try {
    const a = checkPerfNodeVersion({
      current: 'v22.19.0',
      nodeVersionFile: missingNode.nodeVersionFile,
      budgetsFile: missingNode.budgetsFile,
    });
    assert.equal(a.ok, false);
    assert.match(a.message ?? '', /missing \.node-version/);
    const b = checkPerfNodeVersion({
      current: 'v22.19.0',
      nodeVersionFile: missingBudgetNode.nodeVersionFile,
      budgetsFile: missingBudgetNode.budgetsFile,
    });
    assert.equal(b.ok, false);
    assert.match(b.message ?? '', /environment\.node/);
  } finally {
    missingNode.cleanup();
    missingBudgetNode.cleanup();
  }
});

test('repository .node-version and frozen budgets environment.node agree with each other', () => {
  const result = checkPerfNodeVersion({ current: 'v24.24.0' });
  assert.equal(result.ok, true, result.message ?? '');
  assert.equal(result.required, '24.24.0');
  assert.equal(result.budgetsNode, '24.24.0');
});
