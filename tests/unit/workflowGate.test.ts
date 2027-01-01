import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

/**
 * The workflow gate is itself part of verification: a change that can weaken
 * the check that judges it must be visible. These run the real hook with a
 * synthetic transcript so the Stop and commit paths keep working together.
 */

const repo = process.cwd();
const gate = path.join(repo, 'scripts/verify-gate.mjs');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-gate-test-'));
// The commit gate reads the staged file list; use an empty repository so the
// test cannot depend on what the developer happens to have staged.
const gitRoot = path.join(root, 'git');
fs.mkdirSync(gitRoot, { recursive: true });
spawnSync('git', ['init', '-q'], { cwd: gitRoot });
// A real main branch so the no-refspec push check can resolve HEAD.
spawnSync('git', ['-C', gitRoot, 'symbolic-ref', 'HEAD', 'refs/heads/main']);
spawnSync(
  'git',
  [
    '-C',
    gitRoot,
    '-c',
    'user.email=gate@example.com',
    '-c',
    'user.name=gate-test',
    'commit',
    '-q',
    '--allow-empty',
    '-m',
    'init',
  ],
  { encoding: 'utf8' },
);
let transcriptCount = 0;

test.after(() => fs.rmSync(root, { recursive: true, force: true }));

function user(text: string) {
  return { type: 'user', isSidechain: false, message: { content: [{ type: 'text', text }] } };
}

function metaUser(text: string) {
  return {
    type: 'user',
    isMeta: true,
    sourceToolUseID: 'tool-meta',
    message: { content: [{ type: 'text', text }] },
  };
}

function toolCall(name: string, input: Record<string, unknown>, id: string) {
  return { type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } };
}

function toolResult(id: string, isError = false) {
  return { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: isError }] } };
}

function runStop(entries: unknown[], mode: string, cwd = repo): string {
  const file = path.join(root, `transcript-${transcriptCount++}.jsonl`);
  fs.writeFileSync(file, `${entries.map((entry) => JSON.stringify(entry)).join('\n')}\n`);
  const result = spawnSync(process.execPath, [gate, '--host', 'claude'], {
    input: JSON.stringify({ hook_event_name: 'Stop', transcript_path: file, cwd }),
    encoding: 'utf8',
    env: { ...process.env, HERMIT_INFRA_GATE: mode },
  });
  return result.stdout.trim();
}

function runGeneric(event: Record<string, unknown>, mode: string): string {
  const result = spawnSync(process.execPath, [gate, '--host', 'generic'], {
    input: JSON.stringify(event),
    encoding: 'utf8',
    env: { ...process.env, HERMIT_INFRA_GATE: mode },
  });
  return result.stdout.trim();
}

function runPreTool(command: string, cwd = repo): string {
  const result = spawnSync(process.execPath, [gate, '--host', 'claude'], {
    input: JSON.stringify({
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command },
      cwd,
    }),
    encoding: 'utf8',
  });
  return result.stdout.trim();
}

test('observe mode reports a package.json edit without blocking', () => {
  const output = runStop(
    [user('update scripts'), toolCall('Edit', { file_path: path.join(repo, 'package.json') }, 't1')],
    'observe',
  );
  const parsed = JSON.parse(output);
  assert.match(parsed.systemMessage, /验证基础设施/);
  assert.match(parsed.systemMessage, /package\.json/);
  assert.equal(parsed.decision, undefined);
});

test('the merge gate script is verification infrastructure', () => {
  // scripts/merge-to-main.mjs can skip CI and merge, so editing it must be
  // visible to the same gate that watches the other verification scripts.
  const output = runStop(
    [user('relax the merge gate'), toolCall('Edit', { file_path: path.join(repo, 'scripts/merge-to-main.mjs') }, 't1')],
    'observe',
  );
  const parsed = JSON.parse(output);
  assert.match(parsed.systemMessage ?? parsed.reason ?? '', /merge-to-main\.mjs/);
});

test('off mode stays silent for verification-infrastructure edits', () => {
  const output = runStop(
    [user('update scripts'), toolCall('Edit', { file_path: path.join(repo, 'package.json') }, 't1')],
    'off',
  );
  assert.equal(output, '');
});

test('a relative .claude path is still verification infrastructure', () => {
  const output = runStop(
    [user('edit the skill'), toolCall('Edit', { file_path: '.claude/skills/verify/SKILL.md' }, 't1')],
    'observe',
  );
  const parsed = JSON.parse(output);
  assert.match(parsed.systemMessage, /\.claude\/skills\/verify\/SKILL\.md/);
});

test('synthetic skill output does not reset the turn', () => {
  const output = runStop(
    [
      user('update scripts'),
      toolCall('Edit', { file_path: path.join(repo, 'package.json') }, 't1'),
      metaUser('skill instructions'),
    ],
    'observe',
  );
  const parsed = JSON.parse(output);
  assert.match(parsed.systemMessage, /package\.json/);
});

test('enforce mode blocks an infrastructure edit until tests run', () => {
  const output = runStop(
    [user('update scripts'), toolCall('Edit', { file_path: path.join(repo, 'package.json') }, 't1')],
    'enforce',
  );
  const parsed = JSON.parse(output);
  assert.equal(parsed.decision, 'block');
  assert.match(parsed.reason, /verify-infra enforce/);
});

test('enforce mode accepts a successful test command after the edit', () => {
  const output = runStop(
    [
      user('update scripts'),
      toolCall('Edit', { file_path: path.join(repo, 'package.json') }, 't1'),
      toolCall('Bash', { command: 'pnpm test:unit' }, 't2'),
      toolResult('t2'),
    ],
    'enforce',
  );
  assert.equal(output, '');
});

test('a typecheck does not count as running a changed test', () => {
  // The article's failure mode: weakening a test and making the gate green
  // with a command that only compiles it.
  const output = runStop(
    [
      user('relax a test'),
      toolCall('Edit', { file_path: path.join(repo, 'tests/unit/olderAnchor.test.ts') }, 't1'),
      toolCall('Bash', { command: 'pnpm typecheck:tests' }, 't2'),
      toolResult('t2'),
    ],
    'enforce',
  );
  const parsed = JSON.parse(output);
  assert.equal(parsed.decision, 'block');
  assert.match(parsed.reason, /olderAnchor\.test\.ts/);
});

test('tsc or web build alone does not satisfy pnpm check', () => {
  // 格式与 lint 不在 typecheck/build 里；漏跑 pnpm check 上次把 4 个 Biome error 带进了 CI。
  const output = runStop(
    [
      user('tweak the header'),
      toolCall('Edit', { file_path: path.join(repo, 'web/src/App.tsx') }, 't1'),
      toolCall('Bash', { command: 'pnpm -C web exec tsc --noEmit' }, 't2'),
      toolResult('t2'),
    ],
    'off',
  );
  const parsed = JSON.parse(output);
  assert.equal(parsed.decision, 'block');
  assert.match(parsed.reason, /pnpm check/);
});

test('a successful pnpm check after the last code edit satisfies the check gate', () => {
  const output = runStop(
    [
      user('tweak the header'),
      toolCall('Edit', { file_path: path.join(repo, 'web/src/App.tsx') }, 't1'),
      toolCall('Bash', { command: 'pnpm -C web exec tsc --noEmit' }, 't2'),
      toolResult('t2'),
      toolCall('Bash', { command: 'pnpm check' }, 't3'),
      toolResult('t3'),
      toolCall('Bash', { command: 'pnpm perf:gate' }, 't4'),
      toolResult('t4'),
    ],
    'off',
  );
  assert.equal(output, '');
});

test('pnpm check:docs does not satisfy pnpm check', () => {
  const output = runStop(
    [
      user('change the resolver'),
      toolCall('Edit', { file_path: path.join(repo, 'server/src/claude/view.ts') }, 't1'),
      toolCall('Bash', { command: 'pnpm test:server' }, 't2'),
      toolResult('t2'),
      toolCall('Bash', { command: 'pnpm check:docs' }, 't3'),
      toolResult('t3'),
    ],
    'off',
  );
  const parsed = JSON.parse(output);
  assert.equal(parsed.decision, 'block');
  assert.match(parsed.reason, /pnpm check/);
});

test('pnpm check before the last edit does not count', () => {
  const output = runStop(
    [
      user('tweak the header twice'),
      toolCall('Edit', { file_path: path.join(repo, 'web/src/App.tsx') }, 't1'),
      toolCall('Bash', { command: 'pnpm check' }, 't2'),
      toolResult('t2'),
      toolCall('Edit', { file_path: path.join(repo, 'web/src/App.tsx') }, 't3'),
    ],
    'off',
  );
  const parsed = JSON.parse(output);
  assert.equal(parsed.decision, 'block');
  assert.match(parsed.reason, /pnpm check/);
});

test('a command without a tool result is not verification', () => {
  // The transcript can end between a Bash call and its result (interrupt,
  // permission denial, half-written last line). The old gate required a
  // result; a missing one must not be read as success.
  const output = runStop(
    [
      user('change the view'),
      toolCall('Edit', { file_path: path.join(repo, 'server/src/claude/view.ts') }, 't1'),
      toolCall('Bash', { command: 'pnpm test:server' }, 't2'),
    ],
    'off',
  );
  const parsed = JSON.parse(output);
  assert.equal(parsed.decision, 'block');
  assert.match(parsed.reason, /server/);
});

test('the documented view:corpus command counts as infrastructure verification', () => {
  const output = runStop(
    [
      user('update the corpus check'),
      toolCall('Edit', { file_path: path.join(repo, 'package.json') }, 't1'),
      toolCall('Bash', { command: 'pnpm -C server view:corpus' }, 't2'),
      toolResult('t2'),
    ],
    'enforce',
  );
  assert.equal(output, '');
});

test('tmp and reference files are not verification infrastructure', () => {
  for (const file of ['tmp/probe.test.ts', 'reference/example.test.ts']) {
    const output = runStop([user('scratch'), toolCall('Edit', { file_path: path.join(repo, file) }, 't1')], 'observe');
    assert.equal(output, '', file);
  }
});

test('the generic host warns on verification-infrastructure edits', () => {
  const output = runGeneric(
    {
      event: 'turn_end',
      cwd: repo,
      edits: [{ path: path.join(repo, 'package.json') }],
      commands: [],
    },
    'observe',
  );
  const parsed = JSON.parse(output);
  assert.equal(parsed.action, 'warn');
  assert.match(parsed.message, /verify-infra observe/);
});

test('the generic host blocks when tests did not succeed after the edit', () => {
  const output = runGeneric(
    {
      event: 'turn_end',
      cwd: repo,
      edits: [{ path: path.join(repo, 'package.json') }],
      commands: [{ command: 'pnpm verify', ok: false }],
    },
    'enforce',
  );
  const parsed = JSON.parse(output);
  assert.equal(parsed.action, 'block');
  assert.match(parsed.message, /verify-infra enforce/);
});

test('the generic host accepts a successful test run after the edit', () => {
  const output = runGeneric(
    {
      event: 'turn_end',
      cwd: repo,
      edits: [{ path: path.join(repo, 'package.json') }],
      commands: [{ command: 'pnpm test:unit', ok: true }],
    },
    'enforce',
  );
  assert.equal(JSON.parse(output).action, 'none');
});

test('the generic host does not treat an unstated result as success', () => {
  const output = runGeneric(
    {
      event: 'turn_end',
      cwd: repo,
      edits: [{ path: path.join(repo, 'package.json') }],
      commands: [{ command: 'pnpm test:unit' }],
    },
    'enforce',
  );
  const parsed = JSON.parse(output);
  assert.equal(parsed.action, 'block');
  assert.match(parsed.message, /verify-infra enforce/);
});

test('a verified runtime edit still warns when no perf gate ran', () => {
  const output = runStop(
    [
      user('change the resolver'),
      toolCall('Edit', { file_path: path.join(repo, 'server/src/claude/view.ts') }, 't1'),
      toolCall('Bash', { command: 'pnpm verify' }, 't2'),
      toolResult('t2'),
    ],
    'off',
  );
  const parsed = JSON.parse(output);
  assert.equal(parsed.decision, undefined);
  assert.match(parsed.systemMessage, /\[perf-gate\]/);
  assert.match(parsed.systemMessage, /pnpm perf:gate/);
  assert.match(parsed.systemMessage, /nightly/);
});

test('a successful perf gate command satisfies the perf warning', () => {
  const output = runStop(
    [
      user('change the resolver'),
      toolCall('Edit', { file_path: path.join(repo, 'server/src/claude/view.ts') }, 't1'),
      toolCall('Bash', { command: 'pnpm verify' }, 't2'),
      toolResult('t2'),
      toolCall('Bash', { command: 'pnpm perf:gate' }, 't3'),
      toolResult('t3'),
    ],
    'off',
  );
  assert.equal(output, '');
});

test('the generic host checks commit messages before a command runs', () => {
  const bad = runGeneric({ event: 'before_command', cwd: gitRoot, command: 'git commit -m "bad message"' }, 'observe');
  assert.equal(JSON.parse(bad).action, 'block');
  const good = runGeneric(
    { event: 'before_command', cwd: gitRoot, command: 'git commit -m "feat(web): 测试提交信息"' },
    'observe',
  );
  assert.equal(JSON.parse(good).action, 'none');
});

test('the code gate still blocks a server edit without verification', () => {
  const output = runStop(
    [user('change the resolver'), toolCall('Edit', { file_path: path.join(repo, 'server/src/claude/view.ts') }, 't1')],
    'off',
  );
  const parsed = JSON.parse(output);
  assert.equal(parsed.decision, 'block');
  assert.match(parsed.reason, /server/);
});

test('a worktree under .claude is still checked as code', () => {
  // worktree 位于主仓库的 .claude/worktrees 下。忽略规则按绝对路径子串判断
  // 时，整个 worktree 会被当成 Claude 配置目录，gate 返回空输出。
  const worktree = path.join(repo, '.claude/worktrees/demo');
  const output = runStop(
    [user('change the view'), toolCall('Edit', { file_path: path.join(worktree, 'server/src/claude/view.ts') }, 't1')],
    'off',
    worktree,
  );
  const parsed = JSON.parse(output);
  assert.equal(parsed.decision, 'block');
  assert.match(parsed.reason, /server/);
});

test('the project .claude directory is still ignored', () => {
  const output = runStop(
    [user('edit a scratch file'), toolCall('Edit', { file_path: path.join(repo, '.claude/notes.ts') }, 't1')],
    'off',
  );
  assert.equal(output, '');
});

test('pushing main directly is denied', () => {
  for (const command of ['git push origin main', 'git push origin HEAD:main', 'git push origin +main']) {
    const parsed = JSON.parse(runPreTool(command));
    assert.equal(parsed.hookSpecificOutput.permissionDecision, 'deny', command);
  }
});

test('a bare git push from main is denied', () => {
  const parsed = JSON.parse(runPreTool('git push', gitRoot));
  assert.equal(parsed.hookSpecificOutput.permissionDecision, 'deny');
});

test('pushing a feature branch is allowed', () => {
  assert.equal(runPreTool('git push -u origin ci/scoped-ci'), '');
});

test('a commit message mentioning push main is not a push', () => {
  assert.equal(runPreTool('git commit -m "docs: explain push main"', gitRoot), '');
});

test('the generic host blocks a direct push to main', () => {
  const output = runGeneric({ event: 'before_command', cwd: gitRoot, command: 'git push origin main' }, 'observe');
  assert.equal(JSON.parse(output).action, 'block');
});

test('commit messages keep the type(scope): description format', () => {
  const bad = JSON.parse(runPreTool('git commit -m "bad message"', gitRoot));
  assert.equal(bad.hookSpecificOutput.permissionDecision, 'deny');
  const good = runPreTool('git commit -m "feat(web): 测试提交信息"', gitRoot);
  assert.equal(good, '');
});
