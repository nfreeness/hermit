import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import type { CodexMcpServerInfo, SkillRef } from '@hermit/protocol';
import { InventoryStore, type InventorySource, type InventoryRefreshReason } from './inventory.js';

/**
 * The inventory is the only skill read point and the source both the extension
 * page and the composer consume. These cover the cache window, a manual
 * refresh, failure keeping the last list, persistence across a restart, and the
 * project filter that separates two cwds.
 */

const TTL = 1_000;

function skill(name: string, project?: string): SkillRef {
  return {
    name,
    ...(project ? { path: `${project}/.agents/skills/${name}/SKILL.md`, scope: 'repo' } : {}),
    enabled: true,
  };
}

function mcpServer(name: string): CodexMcpServerInfo {
  return {
    name,
    pluginId: null,
    transport: 'http',
    endpoint: `https://${name}.test`,
    runtimeStatus: 'connected',
    authStatus: 'oAuth',
    tools: [],
    toolsError: null,
    enabled: true,
  };
}

function makeStore(file: string | null = null) {
  let now = 1_000_000;
  const store = new InventoryStore({ file, ttlMs: TTL, now: () => now });
  return {
    store,
    advance(ms: number) {
      now += ms;
    },
  };
}

function makeSource(initial: SkillRef[]) {
  let reads = 0;
  let data = initial;
  let failure: Error | null = null;
  let fingerprint = 'binary:1:home';
  const reasons: InventoryRefreshReason[] = [];
  const source: InventorySource = {
    backend: 'codex',
    fingerprint: () => fingerprint,
    async read(request) {
      reads += 1;
      reasons.push(request.reason);
      if (failure) throw failure;
      return { skills: data, commands: [], mcpServers: [] };
    },
  };
  return {
    source,
    reasons,
    reads: () => reads,
    setData(next: SkillRef[]) {
      data = next;
    },
    fail(error: Error | null) {
      failure = error;
    },
    setFingerprint(next: string) {
      fingerprint = next;
    },
  };
}

/** Let a scheduled background refresh settle. */
async function flush(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
}

test('a backend has exactly one file with the runtime read methods', () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const hits: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.name.endsWith('.ts') || entry.name.endsWith('.test.ts')) continue;
      const text = fs.readFileSync(full, 'utf8');
      if (text.includes('skills/list') || text.includes('mcpServerStatus/list')) {
        hits.push(path.relative(root, full).split(path.sep).join('/'));
      }
    }
  };
  walk(root);
  assert.deepEqual(hits, ['codex/inventory.ts']);
});

test('a read inside the TTL reuses one snapshot; a forced read replaces it', async () => {
  const { store, advance } = makeStore();
  const fake = makeSource([skill('release', '/repo')]);
  store.registerSource(fake.source);

  const first = await store.read('codex', '/repo');
  advance(TTL - 1);
  const second = await store.read('codex', '/repo');
  assert.equal(fake.reads(), 1);
  assert.equal(second, first);

  const forced = await store.read('codex', '/repo', { force: true });
  assert.equal(fake.reads(), 2);
  assert.notEqual(forced, first);
  assert.deepEqual(
    forced.skills.map((entry) => entry.name),
    ['release'],
  );
});

test('an expired snapshot is returned at once and refreshed behind the answer', async () => {
  const { store, advance } = makeStore();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let reads = 0;
  const source: InventorySource = {
    backend: 'codex',
    fingerprint: () => 'fp',
    async read() {
      reads += 1;
      // The refresh hangs until the test releases it: if the read waited for
      // the refresh, awaiting the answer below would never settle.
      if (reads === 2) await gate;
      return { skills: [skill(reads === 1 ? 'old' : 'new', '/repo')], commands: [] };
    },
  };
  store.registerSource(source);
  await store.read('codex', '/repo');

  advance(TTL);
  const answer = await store.read('codex', '/repo');
  assert.deepEqual(
    answer.skills.map((entry) => entry.name),
    ['old'],
  );

  release();
  await flush();
  assert.deepEqual(
    store.peek('codex', '/repo')?.skills.map((entry) => entry.name),
    ['new'],
  );
});

test('a runtime push invalidates and refreshes both views', async () => {
  const { store } = makeStore();
  const fake = makeSource([skill('before', '/repo')]);
  store.registerSource(fake.source);
  await store.read('codex', '/repo');
  fake.setData([skill('after', '/repo')]);

  store.invalidate('codex', 'skills');
  assert.equal(store.peek('codex', '/repo')?.stale, true);
  // The stale projection is still readable for the composer/extension page.
  assert.deepEqual(
    store.peekSkills('codex', '/repo')?.map((entry) => entry.name),
    ['before'],
  );

  await flush();
  assert.deepEqual(
    store.peekSkills('codex', '/repo')?.map((entry) => entry.name),
    ['after'],
  );
  assert.deepEqual(fake.reasons, ['missing', 'skills-changed']);
});

test('a failed refresh keeps the last snapshot and marks it stale', async () => {
  const { store } = makeStore();
  const fake = makeSource([skill('kept', '/repo')]);
  store.registerSource(fake.source);
  await store.read('codex', '/repo');

  fake.fail(new Error('app-server exited'));
  store.invalidate('codex', 'skills');
  await flush();

  const after = await store.read('codex', '/repo');
  assert.equal(after.stale, true);
  assert.equal(after.error?.code, 'inventory_read_failed');
  assert.match(after.error?.message ?? '', /app-server exited/);
  assert.deepEqual(
    after.skills.map((entry) => entry.name),
    ['kept'],
  );
});

test('the projection survives a restart and is keyed by the runtime fingerprint', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-inventory-'));
  const file = path.join(dir, 'inventory.json');
  try {
    const first = makeStore(file);
    const source = makeSource([skill('persisted', '/repo')]);
    first.store.registerSource(source.source);
    await first.store.read('codex', '/repo');
    assert.ok(fs.existsSync(file));

    const second = makeStore(file);
    const spy = makeSource([]);
    second.store.registerSource(spy.source);
    assert.deepEqual(
      second.store.peekSkills('codex', '/repo')?.map((entry) => entry.name),
      ['persisted'],
    );
    await second.store.read('codex', '/repo');
    assert.equal(spy.reads(), 0, 'a cold start with a matching fingerprint does not wait');

    const changed = makeStore(file);
    const newer = makeSource([]);
    newer.setFingerprint('binary:2:home');
    changed.store.registerSource(newer.source);
    assert.equal(changed.store.peek('codex', '/repo')?.stale, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('two cwds are separate views of the same source', async () => {
  const { store } = makeStore();
  const source: InventorySource = {
    backend: 'codex',
    fingerprint: () => 'fp',
    async read(request) {
      const cwd = request.cwd ?? '';
      return { skills: cwd ? [skill(cwd.endsWith('a') ? 'a-only' : 'b-only', cwd)] : [], commands: [] };
    },
  };
  store.registerSource(source);
  await store.read('codex', '/repo/a');
  // `/repo/a` and `/repo/ab` are different projects even though one is a
  // prefix of the other.
  await store.read('codex', '/repo/ab');
  assert.deepEqual(
    store.peekSkills('codex', '/repo/a')?.map((entry) => entry.name),
    ['a-only'],
  );
  assert.deepEqual(
    store.peekSkills('codex', '/repo/ab')?.map((entry) => entry.name),
    ['b-only'],
  );
});

test('the overview is one machine-wide read, kept apart from per-cwd views', async () => {
  const { store } = makeStore();
  const requests: { overview: boolean; cwds: string[] }[] = [];
  const source: InventorySource = {
    backend: 'codex',
    fingerprint: () => 'fp',
    async read(request) {
      requests.push({ overview: request.overview, cwds: [...request.cwds] });
      const dirs = request.cwds;
      return {
        skills: dirs.map((dir) => skill(path.basename(dir), dir)),
        commands: [],
      };
    },
  };
  store.registerSource(source);
  store.setDirectories(['/repo/a', '/repo/b']);

  await store.read('codex', null, { overview: true });
  assert.deepEqual(
    store.peekOverview('codex')?.skills.map((entry) => entry.name),
    ['a', 'b'],
  );
  assert.deepEqual(requests.at(-1), { overview: true, cwds: ['/repo/a', '/repo/b'] });

  // A conversation switch reads only its own directory and must not replace
  // the machine-wide page snapshot.
  await store.read('codex', '/repo/a');
  assert.deepEqual(
    store.peekSkills('codex', '/repo/a')?.map((entry) => entry.name),
    ['a'],
  );
  assert.deepEqual(
    store.peekOverview('codex')?.skills.map((entry) => entry.name),
    ['a', 'b'],
  );

  // A project list change is a different scope: the read waits for a fresh
  // scan instead of reporting the old rows as a failed refresh.
  store.setDirectories(['/repo/a', '/repo/b', '/repo/c']);
  const changed = await store.read('codex', null, { overview: true });
  assert.equal(changed.stale, false);
  assert.deepEqual(
    changed.skills.map((entry) => entry.name),
    ['a', 'b', 'c'],
  );
  assert.deepEqual(requests.at(-1), { overview: true, cwds: ['/repo/a', '/repo/b', '/repo/c'] });
  await flush();
  assert.deepEqual(
    store.peekOverview('codex')?.skills.map((entry) => entry.name),
    ['a', 'b', 'c'],
  );
});

test('a failed scope-change scan keeps the old rows and reports the error', async () => {
  const { store } = makeStore();
  let fail = false;
  const source: InventorySource = {
    backend: 'codex',
    fingerprint: () => 'fp',
    async read(request) {
      if (fail) throw new Error('app-server exited');
      return {
        skills: request.cwds.map((dir) => skill(path.basename(dir), dir)),
        commands: [],
      };
    },
  };
  store.registerSource(source);
  store.setDirectories(['/repo/a']);
  await store.read('codex', null, { overview: true });

  fail = true;
  store.setDirectories(['/repo/a', '/repo/b']);
  const after = await store.read('codex', null, { overview: true });
  assert.equal(after.stale, true);
  assert.equal(after.error?.code, 'inventory_read_failed');
  assert.deepEqual(
    after.skills.map((entry) => entry.name),
    ['a'],
  );
  assert.deepEqual(after.cwds, ['/repo/a', '/repo/b']);
});

test('a manual MCP refresh after a project change re-scans skills for the new scope', async () => {
  const { store } = makeStore();
  const requests: string[][] = [];
  const source: InventorySource = {
    backend: 'codex',
    fingerprint: () => 'fp',
    async read(request) {
      requests.push(request.cwds);
      return {
        skills: request.cwds.map((dir) => skill(path.basename(dir), dir)),
        commands: [],
      };
    },
  };
  store.registerSource(source);
  store.setDirectories(['/repo/a']);
  await store.read('codex', null, { overview: true });

  store.setDirectories(['/repo/a', '/repo/b']);
  const refreshed = await store.read('codex', null, {
    overview: true,
    force: true,
    sections: 'mcp',
  });
  assert.deepEqual(requests, [['/repo/a'], ['/repo/a', '/repo/b']]);
  assert.equal(refreshed.stale, false);
  assert.deepEqual(refreshed.cwds, ['/repo/a', '/repo/b']);
  assert.deepEqual(
    refreshed.skills.map((entry) => entry.name),
    ['a', 'b'],
  );
});

test('a project change during the first scan waits for the current scope', async () => {
  const { store } = makeStore();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const requested: string[][] = [];
  const source: InventorySource = {
    backend: 'codex',
    fingerprint: () => 'fp',
    async read(request) {
      requested.push(request.cwds);
      if (request.cwds.length === 1) await gate;
      return {
        skills: request.cwds.map((dir) => skill(path.basename(dir), dir)),
        commands: [],
      };
    },
  };
  store.registerSource(source);
  store.setDirectories(['/repo/a']);
  const first = store.read('codex', null, { overview: true });
  store.setDirectories(['/repo/a', '/repo/b']);
  const second = store.read('codex', null, { overview: true });
  await new Promise((resolve) => setImmediate(resolve));
  release();
  const [oldScope, currentScope] = await Promise.all([first, second]);
  assert.deepEqual(requested, [['/repo/a'], ['/repo/a', '/repo/b']]);
  assert.deepEqual(oldScope.cwds, ['/repo/a']);
  assert.equal(currentScope.stale, false);
  assert.deepEqual(currentScope.cwds, ['/repo/a', '/repo/b']);
  assert.deepEqual(
    currentScope.skills.map((entry) => entry.name),
    ['a', 'b'],
  );
});

test('concurrent reads after a project change share one current-scope scan', async () => {
  const { store } = makeStore();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const requested: string[][] = [];
  const source: InventorySource = {
    backend: 'codex',
    fingerprint: () => 'fp',
    async read(request) {
      requested.push(request.cwds);
      if (request.cwds.includes('/repo/b')) await gate;
      return {
        skills: request.cwds.map((dir) => skill(path.basename(dir), dir)),
        commands: [],
      };
    },
  };
  store.registerSource(source);
  store.setDirectories(['/repo/a']);
  await store.read('codex', null, { overview: true });

  store.setDirectories(['/repo/a', '/repo/b']);
  const first = store.read('codex', null, { overview: true });
  const second = store.read('codex', null, { overview: true });
  await new Promise((resolve) => setImmediate(resolve));
  release();
  const [one, two] = await Promise.all([first, second]);
  assert.deepEqual(requested, [['/repo/a'], ['/repo/a', '/repo/b']]);
  assert.equal(one.stale, false);
  assert.equal(two.stale, false);
  assert.deepEqual(
    two.skills.map((entry) => entry.name),
    ['a', 'b'],
  );
});

test('an invalidation during an in-flight refresh is applied after it', async () => {
  const { store } = makeStore();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let reads = 0;
  const source: InventorySource = {
    backend: 'codex',
    fingerprint: () => 'fp',
    async read() {
      reads += 1;
      if (reads === 1) {
        await gate;
        return { skills: [skill('before')], commands: [] };
      }
      return { skills: [skill('after')], commands: [] };
    },
  };
  store.registerSource(source);

  const first = store.read('codex', '/repo');
  store.invalidate('codex', 'skills');
  release();
  await first;
  await flush();

  assert.equal(reads, 2);
  assert.equal(store.peek('codex', '/repo')?.stale, false);
  assert.deepEqual(
    store.peekSkills('codex', '/repo')?.map((entry) => entry.name),
    ['after'],
  );
});

test('a manual read during an in-flight read issues a real forced read', async () => {
  const { store } = makeStore();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const forced: boolean[] = [];
  let reads = 0;
  const source: InventorySource = {
    backend: 'codex',
    fingerprint: () => 'fp',
    async read(request) {
      reads += 1;
      forced.push(request.force);
      if (reads === 1) {
        await gate;
        return { skills: [skill('first')], commands: [] };
      }
      return { skills: [skill('forced')], commands: [] };
    },
  };
  store.registerSource(source);

  const first = store.read('codex', '/repo');
  const manual = store.read('codex', '/repo', { force: true });
  release();
  await Promise.all([first, manual]);

  assert.equal(reads, 2);
  assert.deepEqual(forced, [false, true]);
  assert.deepEqual(
    store.peekSkills('codex', '/repo')?.map((entry) => entry.name),
    ['forced'],
  );
});

test('the first skill read returns before a hanging live section', async () => {
  const { store } = makeStore();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const source: InventorySource = {
    backend: 'codex',
    fingerprint: () => 'fp',
    async read() {
      return { skills: [skill('fast')], commands: [] };
    },
    async readLive() {
      await gate;
      return { mcpServers: [mcpServer('docs')] };
    },
  };
  store.registerSource(source);

  const answer = await Promise.race([
    store.read('codex', '/repo'),
    new Promise<null>((resolve) => {
      const timer = setTimeout(() => resolve(null), 100);
      timer.unref?.();
    }),
  ]);
  assert.ok(answer, 'the skill read must not wait for MCP');
  assert.deepEqual(
    answer.skills.map((entry) => entry.name),
    ['fast'],
  );
  assert.equal(answer.stale, false);
  assert.equal(answer.mcpServers.length, 0);

  release();
  await flush();
  assert.deepEqual(
    store.peek('codex', '/repo')?.mcpServers.map((entry) => entry.name),
    ['docs'],
  );
});

test('a live failure keeps the skill rows and does not mark them stale', async () => {
  const { store } = makeStore();
  const source: InventorySource = {
    backend: 'codex',
    fingerprint: () => 'fp',
    async read() {
      return { skills: [skill('usable')], commands: [] };
    },
    async readLive() {
      throw new Error('MCP status timed out');
    },
  };
  store.registerSource(source);

  await store.read('codex', '/repo');
  await flush();
  const after = store.peek('codex', '/repo');
  assert.equal(after?.stale, false);
  assert.deepEqual(
    after?.skills.map((entry) => entry.name),
    ['usable'],
  );
  assert.match(after?.mcpError ?? '', /MCP status timed out/);
});

test('a late live result merges without replacing newer skills', async () => {
  const { store } = makeStore();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let liveReads = 0;
  const source: InventorySource = {
    backend: 'codex',
    fingerprint: () => 'fp',
    async read() {
      return { skills: [skill('current')], commands: [] };
    },
    async readLive() {
      liveReads += 1;
      if (liveReads === 1) await gate;
      return { mcpServers: [mcpServer(`mcp-${liveReads}`)] };
    },
  };
  store.registerSource(source);
  const emitted: string[] = [];
  store.onChange((snapshot) => emitted.push(`${snapshot.skills.length}:${snapshot.mcpServers.length}`));

  await store.read('codex', '/repo');
  await flush();
  release();
  await flush();
  assert.deepEqual(emitted, ['1:0', '1:1']);
  assert.deepEqual(
    store.peek('codex', '/repo')?.skills.map((entry) => entry.name),
    ['current'],
  );
  assert.deepEqual(
    store.peek('codex', '/repo')?.mcpServers.map((entry) => entry.name),
    ['mcp-1'],
  );
});

test('an MCP invalidation during a live read is applied after it', async () => {
  const { store } = makeStore();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let liveReads = 0;
  const source: InventorySource = {
    backend: 'codex',
    fingerprint: () => 'fp',
    async read() {
      return { skills: [skill('stable')], commands: [] };
    },
    async readLive() {
      liveReads += 1;
      if (liveReads === 1) await gate;
      return { mcpServers: [mcpServer(liveReads === 1 ? 'before' : 'after')] };
    },
  };
  store.registerSource(source);

  await store.read('codex', '/repo');
  await flush();
  store.invalidate('codex', 'mcp');
  release();
  await flush();

  assert.equal(liveReads, 2);
  assert.equal(store.peek('codex', '/repo')?.stale, false);
  assert.deepEqual(
    store.peek('codex', '/repo')?.mcpServers.map((entry) => entry.name),
    ['after'],
  );
});

test('a failed skill refresh keeps a live row merged while it was in flight', async () => {
  const { store } = makeStore();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let skillReads = 0;
  let liveReads = 0;
  const source: InventorySource = {
    backend: 'codex',
    fingerprint: () => 'fp',
    async read() {
      skillReads += 1;
      if (skillReads === 2) {
        await gate;
        throw new Error('skills refresh failed');
      }
      return { skills: [skill('old')], commands: [] };
    },
    async readLive() {
      liveReads += 1;
      return { mcpServers: [mcpServer(`mcp-${liveReads}`)] };
    },
  };
  store.registerSource(source);

  await store.read('codex', '/repo');
  await flush();
  store.invalidate('codex', 'skills');
  await flush();
  // The skills read is still in flight; a live read lands meanwhile.
  store.invalidate('codex', 'mcp');
  await flush();
  assert.deepEqual(
    store.peek('codex', '/repo')?.mcpServers.map((entry) => entry.name),
    ['mcp-2'],
  );

  release();
  await flush();
  const after = store.peek('codex', '/repo');
  assert.equal(after?.stale, true);
  assert.deepEqual(
    after?.skills.map((entry) => entry.name),
    ['old'],
  );
  // The failed skills refresh must not roll the live row back to mcp-1.
  assert.deepEqual(
    after?.mcpServers.map((entry) => entry.name),
    ['mcp-2'],
  );
});

test('a forced read waits for a fresh live section', async () => {
  const { store } = makeStore();
  let liveReads = 0;
  const source: InventorySource = {
    backend: 'codex',
    fingerprint: () => 'fp',
    async read() {
      return { skills: [skill('skills')], commands: [] };
    },
    async readLive() {
      liveReads += 1;
      return { mcpServers: [mcpServer(`mcp-${liveReads}`)] };
    },
  };
  store.registerSource(source);

  const first = await store.read('codex', '/repo');
  assert.equal(first.mcpServers.length, 0, 'the first answer does not wait for MCP');
  await flush();
  assert.deepEqual(
    store.peek('codex', '/repo')?.mcpServers.map((entry) => entry.name),
    ['mcp-1'],
  );

  const forced = await store.read('codex', '/repo', { force: true });
  assert.equal(liveReads, 2);
  assert.deepEqual(
    forced.mcpServers.map((entry) => entry.name),
    ['mcp-2'],
  );
  assert.equal(forced.stale, false);
});

function makeSectionSource() {
  let skillReads = 0;
  let liveReads = 0;
  const source: InventorySource = {
    backend: 'codex',
    fingerprint: () => 'fp',
    async read() {
      skillReads += 1;
      return { skills: [skill('usable')], commands: [] };
    },
    async readLive() {
      liveReads += 1;
      return { mcpServers: [mcpServer(`live-${liveReads}`)] };
    },
  };
  return {
    source,
    reset() {
      skillReads = 0;
      liveReads = 0;
    },
    skillReads: () => skillReads,
    liveReads: () => liveReads,
  };
}

test('a skills invalidation refreshes skills only, not the live section', async () => {
  const { store } = makeStore();
  const fake = makeSectionSource();
  store.registerSource(fake.source);

  await store.read('codex', '/repo');
  await flush();
  fake.reset();

  store.invalidate('codex', 'skills');
  await flush();

  assert.equal(fake.skillReads(), 1);
  assert.equal(fake.liveReads(), 0);
  assert.equal(store.peek('codex', '/repo')?.stale, false);
});

test('an MCP invalidation refreshes the live section only, not skills', async () => {
  const { store } = makeStore();
  const fake = makeSectionSource();
  store.registerSource(fake.source);

  await store.read('codex', '/repo');
  await flush();
  fake.reset();

  store.invalidate('codex', 'mcp');
  await flush();

  assert.equal(fake.skillReads(), 0);
  assert.equal(fake.liveReads(), 1);
  assert.equal(store.peek('codex', '/repo')?.stale, false);
});

test('a module-targeted manual refresh reads only the requested section', async () => {
  const { store } = makeStore();
  const fake = makeSectionSource();
  store.registerSource(fake.source);

  await store.read('codex', '/repo');
  await flush();
  fake.reset();

  await store.read('codex', '/repo', { force: true, sections: 'skills' });
  assert.equal(fake.skillReads(), 1);
  assert.equal(fake.liveReads(), 0);

  fake.reset();
  await store.read('codex', '/repo', { force: true, sections: 'mcp' });
  assert.equal(fake.skillReads(), 0);
  assert.equal(fake.liveReads(), 1);
  assert.deepEqual(
    store.peek('codex', '/repo')?.mcpServers.map((entry) => entry.name),
    ['live-1'],
  );
});
