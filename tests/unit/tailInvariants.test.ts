import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import {
  CLIENT_CAPABILITIES,
  CLIENT_LOG_DATA_KEYS,
  CLIENT_LOG_EVENT_LEVELS,
  FRAME_CHUNKS_CAPABILITY,
  SERVER_CAPABILITIES,
  SESSION_BOUNDED_DETAIL_CAPABILITY,
  SESSION_ORIGIN_RUN_CAPABILITY,
  SESSION_STATE_WATCH_CAPABILITY,
  SESSION_TAIL_CAPABILITY,
  VIEW_SUBSCRIPTION_CAPABILITY,
  serverAdvertisedCapabilities,
} from '@hermit/protocol';

function source(path: string): string {
  return readFileSync(path, 'utf8');
}

function numericConst(path: string, name: string): number {
  const match = source(path).match(new RegExp(`export const ${name}\\s*=\\s*([0-9*\\s]+);`));
  const value = match?.[1];
  assert.ok(value, `${path} must declare ${name}`);
  return value
    .split('*')
    .map((part) => Number(part.trim()))
    .reduce((left, right) => left * right, 1);
}

const TAIL_RING_FILE = 'server/src/transcript/tail-ring.ts';
const TAIL_PROJECTION_FILE = 'server/src/transcript/tail-projection.ts';
const TAIL_WINDOW_FILE = 'server/src/transcript/tail-window.ts';
const STORE_FILE = 'server/src/read-model/store.ts';
const CLIENT_CACHE_FILE = 'web/src/state/sessionCacheCore.ts';

test('T27: hard window, ring, memory, SQLite and client budgets stay fixed', () => {
  assert.equal(numericConst(TAIL_WINDOW_FILE, 'TAIL_PROJECTION_MAX_BYTES'), 704 * 1024);
  assert.equal(numericConst(TAIL_WINDOW_FILE, 'TAIL_FRAME_MAX_BYTES'), 768 * 1024);
  assert.equal(numericConst(TAIL_PROJECTION_FILE, 'TAIL_CONN_DATA_LIMIT_BYTES'), 1024 * 1024);
  assert.equal(numericConst(TAIL_WINDOW_FILE, 'TAIL_SINGLE_ROW_MAX_BYTES'), 512 * 1024);
  assert.equal(numericConst(TAIL_WINDOW_FILE, 'TAIL_METADATA_MAX_BYTES'), 48 * 1024);

  assert.equal(numericConst(TAIL_RING_FILE, 'TAIL_RING_MAX_ROWS'), 1500);
  assert.equal(numericConst(TAIL_RING_FILE, 'TAIL_RING_MAX_BYTES'), 8 * 1024 * 1024);
  assert.equal(numericConst(TAIL_RING_FILE, 'TAIL_LIMIT'), 80);
  assert.equal(numericConst(TAIL_RING_FILE, 'TAIL_MAX_BYTES'), 128 * 1024);

  assert.equal(numericConst(TAIL_PROJECTION_FILE, 'TAIL_MEMORY_CACHE_MAX_BYTES'), 16 * 1024 * 1024);
  assert.equal(numericConst(TAIL_PROJECTION_FILE, 'TAIL_META_MEMORY_CACHE_MAX_BYTES'), 16 * 1024 * 1024);
  assert.equal(numericConst(STORE_FILE, 'STORE_TAIL_BUDGET_BYTES'), 64 * 1024 * 1024);
  assert.equal(numericConst(STORE_FILE, 'STORE_TAIL_META_BUDGET_BYTES'), 16 * 1024 * 1024);

  // Per-window soft caps are unchanged; only the client single-segment
  // hard bound moved to the 16x proof (client total and session count stay).
  assert.equal(numericConst(TAIL_WINDOW_FILE, 'TAIL_WINDOW_DESKTOP_LIMIT'), 400);
  assert.equal(numericConst(TAIL_WINDOW_FILE, 'TAIL_WINDOW_DESKTOP_MAX_BYTES'), 384 * 1024);
  assert.equal(numericConst(TAIL_WINDOW_FILE, 'TAIL_WINDOW_DEFAULT_LIMIT'), 80);
  assert.equal(numericConst(TAIL_WINDOW_FILE, 'TAIL_WINDOW_DEFAULT_MAX_BYTES'), 128 * 1024);

  assert.equal(numericConst(CLIENT_CACHE_FILE, 'TAIL_RECORD_SCHEMA'), 8);
  assert.equal(numericConst(CLIENT_CACHE_FILE, 'TAIL_SEGMENT_MAX_SESSIONS'), 80);
  assert.equal(numericConst(CLIENT_CACHE_FILE, 'TAIL_SEGMENT_MAX_BYTES'), 16 * 1024 * 1024);
  assert.equal(numericConst(CLIENT_CACHE_FILE, 'TAIL_SEGMENT_SINGLE_BYTES'), 12 * 1024 * 1024);
});

test('T27: single tail variant and negotiated capabilities stay explicit', () => {
  // `tail=1` is the only variant; the negotiated capabilities are advertised
  // only after hello, and internal evidence stays off the wire.
  assert.deepEqual(
    [...CLIENT_CAPABILITIES],
    ['resync', FRAME_CHUNKS_CAPABILITY, SESSION_TAIL_CAPABILITY, VIEW_SUBSCRIPTION_CAPABILITY],
  );
  assert.deepEqual(
    [...SERVER_CAPABILITIES],
    [
      'resync',
      FRAME_CHUNKS_CAPABILITY,
      SESSION_TAIL_CAPABILITY,
      VIEW_SUBSCRIPTION_CAPABILITY,
      SESSION_ORIGIN_RUN_CAPABILITY,
      'server_stop',
    ],
  );
  // Optional additive capabilities stay out of the frozen 0.2.4 baseline and
  // are advertised by current servers for negotiation after hello.
  assert.deepEqual(
    [...serverAdvertisedCapabilities(1)],
    [...SERVER_CAPABILITIES, SESSION_BOUNDED_DETAIL_CAPABILITY, SESSION_STATE_WATCH_CAPABILITY],
  );

  const productionRoots = ['packages/protocol/src', 'server/src', 'web/src'];
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if ((entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) && !entry.name.includes('.test.')) {
        files.push(path);
      }
    }
  };
  for (const root of productionRoots) walk(root);
  const forbidden = ['windowKey', 'window_key', 'tailVariant', 'session_tail_v2'];
  for (const file of files) {
    const source = readFileSync(file, 'utf8');
    for (const token of forbidden) {
      assert.equal(source.includes(token), false, `${file} must not contain ${token}`);
    }
  }

  // Ring truncation evidence is an internal certification input, not a wire
  // field on protocol messages.
  const protocol = readFileSync('packages/protocol/src/index.ts', 'utf8');
  for (const field of ['untrackedTruncation', 'droppedTurnIds', 'droppedVisibleUser', 'droppedUntaggedVisibleUser']) {
    assert.equal(protocol.includes(field), false, `protocol must not expose ${field}`);
  }

  // General before pagination stays on its own path, separate from the tail window.
  const pipeline = readFileSync('server/src/transcript/detail-pipeline.ts', 'utf8');
  assert.ok(
    pipeline.includes(
      'if (pageQuery.before || pageQuery.limit !== null || pageQuery.maxBytes !== null || pageQuery.around)',
    ),
  );
  assert.ok(pipeline.includes('resolvePageWindow(pageSource, pageQuery)'));
});

test('T26: client log whitelist carries the new open and prefetch events at fixed levels', () => {
  assert.equal(CLIENT_LOG_EVENT_LEVELS.session_open_failed, 'warn');
  assert.equal(CLIENT_LOG_EVENT_LEVELS.session_open_offline, 'warn');
  assert.equal(CLIENT_LOG_EVENT_LEVELS.older_prefetch_stopped, 'info');
  assert.equal(CLIENT_LOG_EVENT_LEVELS.session_restore_stopped, 'info');
  assert.equal(Object.keys(CLIENT_LOG_EVENT_LEVELS).filter((msg) => msg.startsWith('session_open_')).length, 2);
  for (const key of ['reason', 'pages', 'rows', 'budgetPages', 'budgetRows']) {
    assert.ok((CLIENT_LOG_DATA_KEYS as readonly string[]).includes(key), `client log data key ${key}`);
  }
});
