/**
 * Stop 门禁的验证基础设施观察范围：改到这些路径时，最省力的“修绿”方式
 * 往往是放宽检查本身，而不是修代码，因此默认 observe 提醒。
 *
 * 这份清单包含测试与测试配置，是 Stop 的宽口径提醒范围；它不等同于
 * docs/DEVELOPMENT.md 的高风险分档：普通测试的新增/修改跟随被测代码分档，
 * 只有改门禁/CI/构建与测试配置或放宽断言才升级。改这个文件本身也在观察范围。
 *
 * 只做路径匹配，不读文件内容；调用方负责把路径统一成 `/` 分隔。
 */

export const INFRA_PATTERNS = [
  { label: 'package.json', test: /(^|\/)package\.json$/ },
  { label: 'pnpm-workspace.yaml', test: /(^|\/)pnpm-workspace\.yaml$/ },
  { label: 'tsconfig*.json', test: /(^|\/)tsconfig[^/]*\.json$/ },
  { label: 'biome.json(c)', test: /(^|\/)biome\.jsonc?$/ },
  { label: 'vite.config.*', test: /(^|\/)vite\.config\.[^/]+$/ },
  { label: 'lingui.config.*', test: /(^|\/)lingui\.config\.[^/]+$/ },
  { label: 'playwright.config.*', test: /(^|\/)playwright\.config\.[^/]+$/ },
  { label: '.github/workflows/**', test: /(^|\/)\.github\/workflows\// },
  { label: '.claude/**', test: /(^|\/)\.claude\// },
  {
    label: 'scripts/e2e-*, check-*, ci-*, merge-*, view-corpus, verify-gate, verification-infra',
    test: /(^|\/)scripts\/(e2e-|check-|ci-|merge-|view-corpus|verify-gate|verification-infra)/,
  },
  { label: 'tests/**', test: /(^|\/)tests\// },
  { label: '*.test.*', test: /\.test\.(ts|tsx|js|jsx|mjs|cjs)$/ },
];

/**
 * `tmp/` 和 `reference/` 里的同名文件不是项目的验证基础设施；Stop 门禁本来
 * 就不检查这两个目录，分类器在这里保持一致，避免制造误报。
 */
const OUTSIDE_VERIFICATION = [
  /(^|\/)node_modules\//,
  /(^|\/)tmp\//,
  /(^|\/)artifacts\//,
  /(^|\/)test-results\//,
  /(^|\/)playwright-report\//,
  /(^|\/)blob-report\//,
  /(^|\/)dist\//,
  /(^|\/)reference\//,
];

export function isVerificationInfra(filePath) {
  const normalized = String(filePath).replace(/\\/g, '/');
  if (OUTSIDE_VERIFICATION.some((test) => test.test(normalized))) return false;
  return INFRA_PATTERNS.some(({ test }) => test.test(normalized));
}
