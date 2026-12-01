import { mkdirSync, writeFileSync } from 'node:fs';
import type { Reporter, TestCase, TestResult } from '@playwright/test/reporter';

/** Escape a value for a GitHub Actions workflow-command message. */
function escapeAnnotation(value: string): string {
  return value.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
}

/**
 * Name the tests that only passed on a retry.
 *
 * CI runs with `retries: 1` so one timing race does not paint the whole run
 * red, but that also means a flaky test exits 0. The list reporter prints the
 * count; this reporter names each one and, on GitHub, leaves a warning
 * annotation on the run so the flake stays visible instead of being counted
 * as a pass.
 */
export default class FlakyReporter implements Reporter {
  private readonly entries: string[] = [];

  onTestEnd(test: TestCase, result: TestResult): void {
    if (result.status !== 'passed' || result.retry === 0) return;
    const { file, line } = test.location;
    this.entries.push(`${file}:${line} › ${test.title}`);
  }

  onEnd(): void {
    if (this.entries.length === 0) return;
    // The artifact is the history: one line per test that needed a retry, kept
    // with the run so the list can be compared across days.
    mkdirSync('test-results', { recursive: true });
    writeFileSync('test-results/flaky.txt', `${this.entries.join('\n')}\n`);
    for (const entry of this.entries) {
      const message = `重试后才通过：${entry}`;
      console.log(process.env.GITHUB_ACTIONS ? `::warning title=e2e flaky::${escapeAnnotation(message)}` : message);
    }
    console.log(`\n${this.entries.length} 条用例首次失败、重试后通过：按 flake 排期修，不算已修复。`);
  }
}
