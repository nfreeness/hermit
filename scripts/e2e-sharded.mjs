#!/usr/bin/env node
/**
 * 本机并行跑全量 e2e（阻塞档，排除 `@quarantine`）。
 *
 * 每个分片是一个独立的 Playwright 进程，自带 server、Vite 与沙箱目录：
 * 端口从分片专用起始端口（:8890 / :5180）依次递增，避开单跑 e2e 的默认
 * :8898 / :5174 与 worktree dev 的 8901–8999 / 5201–5299；沙箱与产物写到
 * `tmp/e2e-sandbox-shard-<n>`、`tmp/e2e-results-shard-<n>`，Vite 缓存也按片
 * 隔离（`HERMIT_VITE_CACHE_DIR`）。默认 4 片；重试跟随 `CI`（置 1 时首次失败
 * 重试一次并被 flaky reporter 点名），单片重跑用 `pnpm test:e2e <spec>`。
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
import { existsSync } from 'node:fs';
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

console.log(`\n== 分片 e2e 结果（${shards} 片，墙钟 ${seconds(Date.now() - startedAt)}s）`);
for (const result of results) {
  const outcome =
    result.code === 0 ? '通过' : result.signal ? `失败（${result.signal}）` : `失败（exit ${result.code}）`;
  console.log(
    `  shard ${result.index + 1}/${shards}：${outcome} · ${seconds(result.ms)}s · api:${result.apiPort} web:${result.webPort}`,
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

function runShard(index) {
  const apiPort = baseApiPort + index;
  const webPort = baseWebPort + index;
  const sandboxDir = path.join(repoRoot, 'tmp', `e2e-sandbox-shard-${index + 1}`);
  const resultsDir = path.join(repoRoot, 'tmp', `e2e-results-shard-${index + 1}`);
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
    ...forwarded,
  ];
  const env = {
    ...process.env,
    HERMIT_E2E_API_PORT: String(apiPort),
    HERMIT_E2E_WEB_PORT: String(webPort),
    HERMIT_E2E_SANDBOX_DIR: sandboxDir,
    HERMIT_E2E_FLAKY_DIR: resultsDir,
    HERMIT_VITE_CACHE_DIR: path.join(repoRoot, 'tmp', `vite-cache-shard-${index + 1}`),
  };
  const started = Date.now();
  const prefix = `[e2e ${index + 1}/${shards}] `;

  return new Promise((resolve) => {
    let finished = false;
    const finish = (code, signal) => {
      if (finished) return;
      finished = true;
      children.delete(child);
      resolve({ index, apiPort, webPort, code: code ?? 1, signal, ms: Date.now() - started });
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
