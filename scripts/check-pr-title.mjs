#!/usr/bin/env node
/**
 * PR 标题校验。
 *
 * 仓库以 squash 合并，PR 标题会成为 main 上的最终提交信息，所以它必须符合
 * `type(scope): 描述`。这里只校验机械可判定的前缀：外部贡献者可以用英文写
 * 描述（见 CONTRIBUTING.md），中文由维护者合并时统一。
 *
 * 用法：
 *   PR_TITLE='fix(web): 修复窄屏拖拽' node scripts/check-pr-title.mjs
 *   node scripts/check-pr-title.mjs 'docs: 补充 CI 说明'
 */
const TYPES = 'feat|fix|docs|refactor|test|chore|perf|build|ci|style|revert';
const PATTERN = new RegExp(`^(${TYPES})(\\([^)]+\\))?!?: \\S`);
/** Merge、Revert 和 autosquash 由 git 生成，不要求项目格式。 */
const EXEMPT = /^(Revert|fixup!|squash!)/;

const title = (process.argv[2] ?? process.env.PR_TITLE ?? '').trim();

if (!title) {
  fail('没有拿到 PR 标题：传入参数或设置 PR_TITLE 环境变量。');
}

if (EXEMPT.test(title) || PATTERN.test(title)) {
  process.exit(0);
}

fail(
  [
    `PR 标题不符合格式：${title}`,
    `要求：type(scope): 描述，type 用 ${TYPES.split('|').join('/')}。`,
    '示例：feat(web): 支持会话分叉 / fix(server): 修复鉴权绕过。',
    '外部贡献者可以用英文描述；合并时维护者会统一成中文。',
  ].join('\n'),
);

function fail(message) {
  if (process.env.GITHUB_ACTIONS === 'true') {
    console.log(`::error::${message.replace(/\n/g, '%0A')}`);
  }
  console.error(message);
  process.exit(1);
}
