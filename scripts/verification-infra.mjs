/**
 * 判定哪些路径属于“验证基础设施”：改到它们时，最省力的“修绿”方式往往是
 * 放宽检查本身，而不是修代码。
 *
 * 这份清单是唯一事实源：Stop 门禁从这里导入，docs/REVIEW.md 指向这里，
 * 不再各自维护一份路径列表。改这个文件本身也属于验证基础设施改动。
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
