import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { checkDeps, workspacePackageDirs } from '../../scripts/ensure-deps.mjs';

function writeJson(file: string, value: unknown) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

function createWorkspace() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'hermit-ensure-deps-'));
  writeFileSync(path.join(root, 'pnpm-workspace.yaml'), 'packages:\n  - web\n  - packages/*\n');
  writeJson(path.join(root, 'package.json'), { name: 'root' });
  writeJson(path.join(root, 'web', 'package.json'), {
    name: 'web',
    dependencies: { '@hermit/export': 'workspace:*', react: '^19.0.0' },
  });
  writeJson(path.join(root, 'packages', 'export', 'package.json'), {
    name: '@hermit/export',
    dependencies: { '@hermit/protocol': 'workspace:*' },
  });
  writeJson(path.join(root, 'packages', 'protocol', 'package.json'), { name: '@hermit/protocol' });
  writeFileSync(path.join(root, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n');
  mkdirSync(path.join(root, 'node_modules', '.pnpm'), { recursive: true });
  writeFileSync(path.join(root, 'node_modules', '.pnpm', 'lock.yaml'), 'lockfileVersion: 9\n');
  const link = (pkg: string, name: string, target: string) => {
    const file = path.join(root, pkg, 'node_modules', name);
    mkdirSync(path.dirname(file), { recursive: true });
    symlinkSync(target, file);
  };
  link('web', '@hermit/export', '../../../packages/export');
  link('packages/export', '@hermit/protocol', '../../../protocol');
  return root;
}

test('workspacePackageDirs expands literal dirs and package globs', () => {
  const root = createWorkspace();
  try {
    const dirs = workspacePackageDirs(root)
      .map((dir) => path.relative(root, dir))
      .sort();
    assert.deepEqual(dirs, ['', 'packages/export', 'packages/protocol', 'web']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('checkDeps passes when lockfile matches and workspace links exist', () => {
  const root = createWorkspace();
  try {
    assert.deepEqual(checkDeps(root), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('checkDeps reports a lockfile changed after install', () => {
  const root = createWorkspace();
  try {
    writeFileSync(path.join(root, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n# updated\n');
    const problems = checkDeps(root);
    assert.equal(problems.length, 1);
    assert.match(problems[0] ?? '', /pnpm-lock\.yaml/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('checkDeps reports a missing workspace dependency link', () => {
  const root = createWorkspace();
  try {
    rmSync(path.join(root, 'web', 'node_modules', '@hermit', 'export'));
    const problems = checkDeps(root);
    assert.deepEqual(problems, ['web 缺少 workspace 依赖 @hermit/export 的链接']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('checkDeps reports missing node_modules', () => {
  const root = createWorkspace();
  try {
    rmSync(path.join(root, 'node_modules'), { recursive: true, force: true });
    assert.deepEqual(checkDeps(root), ['node_modules 不存在或不完整']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
