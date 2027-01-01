import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

/**
 * 自托管 Mac 只跑定时/手动重型门禁；PR 与合并 CI 必须留在托管 runner。
 * workflow 的触发条件是流程约束，改错不会让任何代码测试失败，所以在
 * 这里直接锁住关键形态。
 */

const root = process.cwd();
const ci = fs.readFileSync(path.join(root, '.github/workflows/ci.yml'), 'utf8');
const desktop = fs.readFileSync(path.join(root, '.github/workflows/perf-desktop.yml'), 'utf8');

function jobBlock(yaml: string, name: string): string {
  const lines = yaml.split('\n');
  const start = lines.indexOf(`  ${name}:`);
  assert.ok(start >= 0, `找不到 job ${name}`);
  let end = lines.length;
  for (let index = start + 1; index < lines.length; index += 1) {
    if (/^ {2}[A-Za-z0-9_-]+:/.test(lines[index])) {
      end = index;
      break;
    }
  }
  return lines.slice(start, end).join('\n');
}

test('perf-gate 只在每日定时或显式 perf 输入时触发', () => {
  const block = jobBlock(ci, 'perf-gate');
  assert.match(block, /github\.event_name == 'schedule'/);
  assert.match(block, /github\.event_name == 'workflow_dispatch' && inputs\.perf/);
  assert.doesNotMatch(block, /pull_request/);
  assert.doesNotMatch(block, /run_perf/);
  assert.match(ci, /^ {6}perf:\n {8}description: .*性能门禁/m);
});

test('desktop-gate 去掉 PR 触发，保留定时与手动', () => {
  assert.doesNotMatch(desktop, /pull_request:/);
  assert.doesNotMatch(desktop, /pull_request\./);
  assert.match(desktop, /^ {2}schedule:/m);
  assert.match(desktop, /^ {2}workflow_dispatch:/m);
});

test('scope 步骤保留重命名的旧路径，避免移动协议或检查脚本后漏跑', () => {
  assert.match(jobBlock(ci, 'scope'), /git diff --name-only --no-renames/);
});

test('verify 失败时立即取消同组平台并跳过 e2e，不空跑', () => {
  const verify = jobBlock(ci, 'verify');
  const e2e = jobBlock(ci, 'e2e');
  assert.match(verify, /fail-fast: true/);
  assert.match(e2e, /needs: \[scope, verify\]/);
  assert.match(e2e, /needs\.verify\.result != 'failure'/);
  assert.match(e2e, /needs\.verify\.result != 'cancelled'/);
});
