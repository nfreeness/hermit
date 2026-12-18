import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';

const { gitRouter, gitCacheStats, invalidateGitCache } = await import('./git.js');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-git-route-'));
const repo = path.join(root, 'repo');
fs.mkdirSync(repo, { recursive: true });
const git = (args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
git(['init', '-q', '-b', 'main']);
git(['config', 'user.email', 'test@example.com']);
git(['config', 'user.name', 'Test']);
fs.writeFileSync(path.join(repo, 'a.txt'), 'old\n');
git(['add', 'a.txt']);
git(['commit', '-q', '-m', 'init']);

const app = express();
app.use(
  gitRouter({
    knownProjectPaths: () => new Set([repo]),
  } as never),
);
const server = app.listen(0);
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

test.after(() => {
  server.closeAllConnections();
  server.close();
  invalidateGitCache();
  fs.rmSync(root, { recursive: true, force: true });
});

test('status is not stale after a working-tree edit and diff caches by file snapshot', async () => {
  const status1 = (await (await fetch(`${base}/git/status?cwd=${encodeURIComponent(repo)}`)).json()) as {
    isRepo: boolean;
    files: Array<{ path: string; status: string }>;
  };
  assert.equal(status1.isRepo, true);
  assert.deepEqual(status1.files, []);

  fs.writeFileSync(path.join(repo, 'a.txt'), 'changed\n');
  const status2 = (await (await fetch(`${base}/git/status?cwd=${encodeURIComponent(repo)}`)).json()) as {
    files: Array<{ path: string; status: string }>;
  };
  assert.ok(status2.files.some((file) => file.path === 'a.txt'));

  const diff1 = (await (await fetch(`${base}/git/diff?cwd=${encodeURIComponent(repo)}&path=a.txt`)).json()) as {
    diff: string;
    truncated: boolean;
  };
  assert.match(diff1.diff, /-old/);
  assert.match(diff1.diff, /\+changed/);
  const hitsBefore = gitCacheStats().hits;
  const diff2 = (await (await fetch(`${base}/git/diff?cwd=${encodeURIComponent(repo)}&path=a.txt`)).json()) as {
    diff: string;
  };
  assert.equal(diff2.diff, diff1.diff);
  assert.ok(gitCacheStats().hits > hitsBefore);

  // Changing the file changes its snapshot, so the cached diff is not reused.
  fs.writeFileSync(path.join(repo, 'a.txt'), 'changed-again\n');
  const diff3 = (await (await fetch(`${base}/git/diff?cwd=${encodeURIComponent(repo)}&path=a.txt`)).json()) as {
    diff: string;
  };
  assert.match(diff3.diff, /\+changed-again/);

  invalidateGitCache(repo);
  const diff4 = (await (await fetch(`${base}/git/diff?cwd=${encodeURIComponent(repo)}&path=a.txt`)).json()) as {
    diff: string;
  };
  assert.match(diff4.diff, /\+changed-again/);
});

/* --------------------------- shared inflight waits -------------------------- */

const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();

interface GitShim {
  log: string;
  restore: () => void;
}

/**
 * Put a slow `git` wrapper first on PATH so a request's shared command is
 * observably in flight while the test disconnects callers. The wrapper logs
 * starts, completions and SIGTERM cancellations, then forwards to real git.
 */
function installGitShim(delayMs: number): GitShim {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-git-shim-'));
  const log = path.join(dir, 'calls.log');
  const script = path.join(dir, 'shim.cjs');
  fs.writeFileSync(
    script,
    `const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const log = process.env.HERMIT_GIT_SHIM_LOG;
const real = process.env.HERMIT_GIT_SHIM_REAL;
process.on('SIGTERM', () => {
  fs.appendFileSync(log, 'canceled\\n');
  process.exit(143);
});
fs.appendFileSync(log, 'start ' + process.argv.slice(2).join(' ') + '\\n');
setTimeout(() => {
  const result = spawnSync(real, process.argv.slice(2), { stdio: 'inherit' });
  fs.appendFileSync(log, 'done\\n');
  process.exit(result.status ?? 1);
}, Number(process.env.HERMIT_GIT_SHIM_DELAY_MS || '300'));
`,
  );
  const wrapper = path.join(dir, 'git');
  fs.writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });
  const previous = {
    PATH: process.env.PATH,
    HERMIT_GIT_SHIM_LOG: process.env.HERMIT_GIT_SHIM_LOG,
    HERMIT_GIT_SHIM_REAL: process.env.HERMIT_GIT_SHIM_REAL,
    HERMIT_GIT_SHIM_DELAY_MS: process.env.HERMIT_GIT_SHIM_DELAY_MS,
  };
  process.env.PATH = `${dir}${path.delimiter}${previous.PATH ?? ''}`;
  process.env.HERMIT_GIT_SHIM_LOG = log;
  process.env.HERMIT_GIT_SHIM_REAL = realGit;
  process.env.HERMIT_GIT_SHIM_DELAY_MS = String(delayMs);
  return {
    log,
    restore() {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function waitForLog(log: string, needle: string, timeoutMs = 4000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const text = fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '';
    if (text.includes(needle)) return text;
    if (Date.now() >= deadline) throw new Error(`git shim log never contained ${JSON.stringify(needle)}: ${text}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function startGet(url: string): {
  req: http.ClientRequest;
  response: Promise<{ status: number; body: string }>;
} {
  const req = http.get(url);
  const response = new Promise<{ status: number; body: string }>((resolve, reject) => {
    req.on('response', (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        body += chunk;
      });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on('error', reject);
  });
  return { req, response };
}

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test('an inflight status request keeps serving when the first caller disconnects', async () => {
  const shim = installGitShim(400);
  try {
    invalidateGitCache();
    const url = `${base}/git/status?cwd=${encodeURIComponent(repo)}`;
    const first = startGet(url);
    await waitForLog(shim.log, 'start');
    const second = startGet(url);
    // Let the second request join the shared entry before the first leaves.
    await delay(100);
    first.response.catch(() => {});
    first.req.destroy();

    const result = await second.response;
    assert.equal(result.status, 200);
    const body = JSON.parse(result.body) as { isRepo: boolean; files: Array<{ path: string }> };
    assert.equal(body.isRepo, true);
    assert.ok(body.files.some((file) => file.path === 'a.txt'));

    const log = fs.readFileSync(shim.log, 'utf8');
    assert.equal((log.match(/^start /gm) ?? []).length, 1, 'both callers must share one git command');
    assert.ok(!log.includes('canceled'), 'a remaining waiter must keep the shared command alive');
  } finally {
    shim.restore();
  }
});

test('an inflight diff request keeps serving when the first caller disconnects', async () => {
  const shim = installGitShim(400);
  try {
    invalidateGitCache();
    fs.writeFileSync(path.join(repo, 'a.txt'), 'changed-for-inflight\n');
    const url = `${base}/git/diff?cwd=${encodeURIComponent(repo)}&path=a.txt`;
    const first = startGet(url);
    await waitForLog(shim.log, 'start');
    const second = startGet(url);
    await delay(100);
    first.response.catch(() => {});
    first.req.destroy();

    const result = await second.response;
    assert.equal(result.status, 200);
    const body = JSON.parse(result.body) as { diff: string };
    assert.match(body.diff, /\+changed-for-inflight/);

    const log = fs.readFileSync(shim.log, 'utf8');
    assert.equal((log.match(/^start /gm) ?? []).length, 1, 'both callers must share one git command');
    assert.ok(!log.includes('canceled'), 'a remaining waiter must keep the shared command alive');
  } finally {
    shim.restore();
  }
});

test('a shared git command is canceled once every caller disconnects', async () => {
  const shim = installGitShim(2_000);
  try {
    invalidateGitCache();
    const pending = startGet(`${base}/git/status?cwd=${encodeURIComponent(repo)}`);
    pending.response.catch(() => {});
    await waitForLog(shim.log, 'start');
    pending.req.destroy();

    const log = await waitForLog(shim.log, 'canceled');
    assert.ok(log.includes('canceled'), 'the subprocess must be terminated when no caller remains');
    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline && (gitCacheStats().inflight !== 0 || gitCacheStats().runner.active !== 0)) {
      await delay(20);
    }
    assert.equal(gitCacheStats().inflight, 0, 'the shared entry must be released');
    assert.equal(gitCacheStats().runner.active, 0, 'the runner slot must be released');
  } finally {
    shim.restore();
  }
});
