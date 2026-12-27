#!/usr/bin/env node
/**
 * 本机并行跑全量 e2e（阻塞档，排除 `@quarantine`）。
 *
 * 每个分片是一个独立的 Playwright 进程，自带 server、Vite 与沙箱目录：
 * 端口从分片专用起始端口（:8890 / :5180）依次递增，避开单跑 e2e 的默认
 * :8898 / :5174 与 worktree dev 的 8901–8999 / 5201–5299；沙箱与产物写到
 * `tmp/e2e-sandbox-shard-<n>`、`tmp/e2e-results-shard-<n>`，Vite 缓存也按片
 * 隔离（`HERMIT_VITE_CACHE_DIR`）。默认 4 片；重试跟随 `CI`（置 1 时首次失败
 * 重试一次并被 flaky reporter 点名）。多片并行时若有分片未通过，等所有分片
 * 结束后把失败用例逐片串行（单 worker）复跑确认，串行仍失败才阻塞；单片重跑
 * 用 `pnpm test:e2e <spec>`。
 *
 * 用法：
 *   node scripts/e2e-sharded.mjs                  # 默认 4 片
 *   node scripts/e2e-sharded.mjs --shards 2
 *   node scripts/e2e-sharded.mjs tests/e2e/scroll-position.spec.ts
 *
 * 环境变量：HERMIT_E2E_SHARDS、HERMIT_E2E_API_PORT / HERMIT_E2E_WEB_PORT
 * 可覆盖分片数与非冲突的起始端口；HERMIT_URL 与分片不兼容（各片必须自带
 * 隔离栈），会被拒绝。
 */

import { spawn } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';

const DEFAULT_SHARDS = 4;
const repoRoot = process.cwd();

if (!existsSync(path.join(repoRoot, 'playwright.config.ts'))) {
  fail('请在仓库根目录运行（找不到 playwright.config.ts）。');
}
if (process.env.HERMIT_URL) {
  fail('分片各起独立沙箱，不能配合 HERMIT_URL 指向已有实例；单跑一条用 `pnpm test:e2e`。');
}

let shards = Number(process.env.HERMIT_E2E_SHARDS) || DEFAULT_SHARDS;
const forwarded = [];
const args = process.argv.slice(2);
for (let index = 0; index < args.length; index += 1) {
  const arg = args[index];
  if (arg === '--shards') {
    shards = Number(args[index + 1]);
    index += 1;
  } else if (arg.startsWith('--shards=')) {
    shards = Number(arg.slice('--shards='.length));
  } else {
    forwarded.push(arg);
  }
}
if (!Number.isInteger(shards) || shards < 1 || shards > 8) {
  fail('--shards 需要 1–8 的整数。');
}

const baseApiPort = parsePort(process.env.HERMIT_E2E_API_PORT, 8890, 'HERMIT_E2E_API_PORT');
const baseWebPort = parsePort(process.env.HERMIT_E2E_WEB_PORT, 5180, 'HERMIT_E2E_WEB_PORT');
if (baseApiPort + shards - 1 > 65_535 || baseWebPort + shards - 1 > 65_535) {
  fail(
    `分片端口超出 65535：api ${baseApiPort}–${baseApiPort + shards - 1}，web ${baseWebPort}–${baseWebPort + shards - 1}`,
  );
}

const startedAt = Date.now();
const children = new Set();
let interrupted = null;
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    interrupted = signal;
    for (const child of children) child.kill(signal);
  });
}

const results = await Promise.all(Array.from({ length: shards }, (_, index) => runShard(index)));

if (!interrupted && shards > 1) {
  const failedInParallel = results.filter((result) => result.code !== 0);
  if (failedInParallel.length > 0) {
    console.log(`\n== 并行阶段 ${failedInParallel.length}/${shards} 片未通过；所有分片结束后串行复跑失败用例确认`);
    for (const result of failedInParallel) {
      if (interrupted) break;
      const failedTests = readFailedTests(result.resultsDir);
      if (failedTests.length === 0) {
        console.log(`  分片 ${result.index + 1}/${shards} 没有可串行复跑的失败用例，保留失败。`);
        continue;
      }
      const confirm = await runShard(result.index, { lastFailed: true, resultsDir: result.resultsDir });
      result.confirm = confirm;
      if (confirm.code === 0) result.code = 0;
    }
  }
}

console.log(`\n== 分片 e2e 结果（${shards} 片，墙钟 ${seconds(Date.now() - startedAt)}s）`);
for (const result of results) {
  const outcome = result.confirm
    ? result.confirm.code === 0
      ? '并行失败，串行复跑通过'
      : `并行失败，串行复跑${failedOutcome(result.confirm)}`
    : result.code === 0
      ? '通过'
      : failedOutcome(result);
  const confirmTime = result.confirm ? ` · 复跑 ${seconds(result.confirm.ms)}s` : '';
  console.log(
    `  shard ${result.index + 1}/${shards}：${outcome} · ${seconds(result.ms)}s${confirmTime} · api:${result.apiPort} web:${result.webPort}`,
  );
}

if (interrupted) {
  console.error(`\n✗ 收到 ${interrupted}，已中止所有分片。`);
  process.exit(130);
}
const failed = results.filter((result) => result.code !== 0);
if (failed.length > 0) {
  console.error(`\n✗ ${failed.length}/${shards} 片失败；单条重跑用 \`pnpm test:e2e <spec>\`。`);
  process.exit(1);
}
console.log(`\n✓ ${shards} 片全部通过。`);

function failedOutcome(result) {
  return result.signal ? `失败（${result.signal}）` : `失败（exit ${result.code}）`;
}

function readFailedTests(resultsDir) {
  try {
    const last = JSON.parse(readFileSync(path.join(resultsDir, '.last-run.json'), 'utf8'));
    return Array.isArray(last.failedTests) ? last.failedTests : [];
  } catch {
    return [];
  }
}

function runShard(index, { lastFailed = false, resultsDir: givenResultsDir } = {}) {
  const apiPort = baseApiPort + index;
  const webPort = baseWebPort + index;
  const sandboxDir = path.join(repoRoot, 'tmp', `e2e-sandbox-shard-${index + 1}`);
  const resultsDir = givenResultsDir ?? path.join(repoRoot, 'tmp', `e2e-results-shard-${index + 1}`);
  if (!lastFailed) rmSync(resultsDir, { recursive: true, force: true });
  const command = [
    'exec',
    'playwright',
    'test',
    '--shard',
    `${index + 1}/${shards}`,
    '--grep-invert',
    '@quarantine',
    '--output',
    resultsDir,
  ];
  if (lastFailed) command.push('--last-failed');
  command.push(...forwarded);
  const env = {
    ...process.env,
    HERMIT_E2E_API_PORT: String(apiPort),
    HERMIT_E2E_WEB_PORT: String(webPort),
    HERMIT_E2E_SANDBOX_DIR: sandboxDir,
    HERMIT_E2E_FLAKY_DIR: resultsDir,
    HERMIT_VITE_CACHE_DIR: path.join(repoRoot, 'tmp', `vite-cache-shard-${index + 1}`),
  };
  const started = Date.now();
  const prefix = lastFailed ? `[e2e confirm ${index + 1}/${shards}] ` : `[e2e ${index + 1}/${shards}] `;

  return new Promise((resolve) => {
    let finished = false;
    const finish = (code, signal) => {
      if (finished) return;
      finished = true;
      children.delete(child);
      resolve({ index, apiPort, webPort, resultsDir, code: code ?? 1, signal, ms: Date.now() - started });
    };
    const child = spawn('pnpm', command, {
      cwd: repoRoot,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.add(child);
    prefixLines(child.stdout, process.stdout, prefix);
    prefixLines(child.stderr, process.stderr, prefix);
    child.on('error', (error) => {
      console.error(`${prefix}启动失败：${error.message}`);
      finish(1, null);
    });
    child.on('close', (code, signal) => finish(code, signal));
  });
}

function prefixLines(stream, out, prefix) {
  let buffer = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk) => {
    buffer += chunk;
    const lines = buffer.split('\n');
    buffer = lines.pop() ?? '';
    for (const line of lines) out.write(`${prefix}${line}\n`);
  });
  stream.on('end', () => {
    if (buffer) out.write(`${prefix}${buffer}\n`);
  });
}

function parsePort(raw, fallback, name) {
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 65_535) {
    fail(`${name} 不是有效端口：${raw}`);
  }
  return value;
}

function seconds(ms) {
  return (ms / 1000).toFixed(1);
}

function fail(message) {
  console.error(`✗ ${message}`);
  process.exit(1);
}
