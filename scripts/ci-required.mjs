#!/usr/bin/env node
/**
 * CI `required` 汇总门禁的判定逻辑：按 `changes` 的范围标志检查每个 job
 * 的 `needs.<job>.result`，避免 job 名繁多导致分支保护必需检查跟着拆分
 * 变动，也避免某个应跑的 job 被跳过却显示成功。
 *
 * 输入（环境变量）：
 *   NEEDS_JSON        `${{ toJSON(needs) }}`
 *   EVENT_NAME        `github.event_name`
 *   RUN_UNIT          changes.outputs.run_unit
 *   RUN_SERVER_TESTS  changes.outputs.run_server_tests
 *   RUN_WEB_BUILD     changes.outputs.run_web_build
 *   RUN_E2E           changes.outputs.run_e2e
 *
 * 任一 job failure/cancelled/timed_out 直接失败；按范围应跑的 job 必须
 * success，不应跑的允许 skipped（也允许 success）。
 */

import { pathToFileURL } from 'node:url';

const FAILED = new Set(['failure', 'cancelled', 'timed_out']);

export function verifyRequired(needs, { eventName, runUnit, runServerTests, runWebBuild, runE2e }) {
  const expected = [
    ['changes', 'success'],
    ['static', 'success'],
    ['tests', runUnit || runServerTests ? 'success' : 'skipped'],
    ['build', runWebBuild ? 'success' : 'skipped'],
    ['e2e', runE2e ? 'success' : 'skipped'],
    ['pr-title', eventName === 'pull_request' ? 'success' : 'skipped'],
  ];
  const problems = [];
  for (const [name, want] of expected) {
    const result = needs?.[name]?.result ?? 'missing';
    if (FAILED.has(result)) {
      problems.push(`${name}: ${result}`);
    } else if (want === 'success' && result !== 'success') {
      problems.push(`${name}: 期望 success，实际 ${result}`);
    } else if (result !== 'success' && result !== 'skipped') {
      problems.push(`${name}: 未知结果 ${result}`);
    }
  }
  return problems;
}

function main() {
  let needs;
  try {
    needs = JSON.parse(process.env.NEEDS_JSON || '{}');
  } catch (error) {
    console.error(`无法解析 NEEDS_JSON：${error.message}`);
    process.exit(1);
  }
  const problems = verifyRequired(needs, {
    eventName: process.env.EVENT_NAME || '',
    runUnit: process.env.RUN_UNIT === 'true',
    runServerTests: process.env.RUN_SERVER_TESTS === 'true',
    runWebBuild: process.env.RUN_WEB_BUILD === 'true',
    runE2e: process.env.RUN_E2E === 'true',
  });
  for (const [name, entry] of Object.entries(needs)) {
    console.log(`${name}: ${entry?.result ?? 'missing'}`);
  }
  if (problems.length > 0) {
    console.error(`\n✗ required 未通过：\n  ${problems.join('\n  ')}`);
    process.exit(1);
  }
  console.log('\n✓ required 通过');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
