import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { zstdCompressSync } from 'node:zlib';
import type { ReadModelProfile } from '@hermit/protocol';
import {
  __appendCursorForTests,
  __resetAppendCursorsForTests,
  classifyAppend,
  classifyAppendAsync,
  forgetAppendCursor,
  noteParsedSize,
} from './freshness.js';

/**
 * The watcher judges every write from the bytes appended since the last
 * observation. These tests pin the three answers it can give and the cursor
 * rules that keep a restart or a rewritten file from being skipped.
 */

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-freshness-'));

test.after(() => fs.rmSync(root, { recursive: true, force: true }));

const CLAUDE: ReadModelProfile = {
  transcript: 'native-jsonl',
  history: 'native',
  title: { source: 'appended-line', lineTypes: ['custom-title', 'ai-title'] },
  externalSessions: true,
  resume: 'native',
};

const CODEX: ReadModelProfile = {
  transcript: 'rollout',
  history: 'native',
  title: { source: 'first-user-message' },
  externalSessions: false,
  resume: 'adapter',
};

let counter = 0;

function fileWith(body: string): { id: string; file: string } {
  counter += 1;
  const id = `freshness-${counter}`;
  const file = path.join(root, `${id}.jsonl`);
  fs.writeFileSync(file, body);
  return { id, file };
}

function append(file: string, text: string): void {
  fs.appendFileSync(file, text);
}

function line(row: unknown): string {
  return `${JSON.stringify(row)}\n`;
}

test.beforeEach(() => __resetAppendCursorsForTests());

test('an unknown position is never silently skipped', () => {
  const { id, file } = fileWith(line({ type: 'user', message: { content: 'hello' } }));
  assert.equal(classifyAppend(id, file, CLAUDE), 'unknown');
});

test('ordinary conversation bytes are content and advance the cursor', () => {
  const { id, file } = fileWith(line({ type: 'session_meta' }));
  noteParsedSize(id, file, fs.statSync(file).size);
  const before = __appendCursorForTests(id);
  append(file, line({ type: 'user', message: { content: 'first prompt' } }));
  assert.equal(classifyAppend(id, file, CLAUDE), 'content');
  assert.ok((__appendCursorForTests(id) ?? 0) > (before ?? 0));
});

test('an appended title row needs a full parse', () => {
  const { id, file } = fileWith(line({ type: 'user', message: { content: 'first prompt' } }));
  noteParsedSize(id, file, fs.statSync(file).size);
  append(file, line({ type: 'ai-title', aiTitle: 'Generated title' }));
  assert.equal(classifyAppend(id, file, CLAUDE, true), 'metadata');
});

test('a half-written title row waits for its newline', () => {
  const { id, file } = fileWith(line({ type: 'user', message: { content: 'first prompt' } }));
  noteParsedSize(id, file, fs.statSync(file).size);
  const partial = JSON.stringify({ type: 'custom-title', customTitle: 'Renamed' });
  append(file, partial.slice(0, 10));
  const before = __appendCursorForTests(id);
  assert.equal(classifyAppend(id, file, CLAUDE, true), 'content');
  // The incomplete bytes stay unconsumed, so the finished row is not missed.
  assert.equal(__appendCursorForTests(id), before);
  append(file, `${partial.slice(10)}\n`);
  assert.equal(classifyAppend(id, file, CLAUDE, true), 'metadata');
});

test('a first-message runtime only looks for its first message once', () => {
  const { id, file } = fileWith(line({ type: 'session_meta' }));
  noteParsedSize(id, file, fs.statSync(file).size);
  append(file, line({ type: 'event_msg', payload: { type: 'user_message', message: 'hi' } }));
  assert.equal(classifyAppend(id, file, CODEX, false), 'metadata');
  // Once a title exists, later messages cannot change it.
  append(file, line({ type: 'event_msg', payload: { type: 'user_message', message: 'again' } }));
  assert.equal(classifyAppend(id, file, CODEX, true), 'content');
});

test('a runtime with no title source ignores content and metadata alike', () => {
  const profile: ReadModelProfile = { ...CLAUDE, title: { source: 'none' } };
  const { id, file } = fileWith(line({ type: 'user', message: { content: 'hi' } }));
  append(file, line({ type: 'ai-title', aiTitle: 'ignored' }));
  assert.equal(classifyAppend(id, file, profile, false), 'content');
});

test('a packed transcript is never judged from a byte cursor', () => {
  const id = `freshness-packed-${++counter}`;
  const file = path.join(root, `${id}.jsonl.zst`);
  fs.writeFileSync(file, zstdCompressSync(Buffer.from(line({ type: 'session_meta' }))));
  noteParsedSize(id, file, fs.statSync(file).size);
  // Its decompressed positions do not line up with the archive's bytes, so the
  // caller must read it whole; an incremental scan would inspect garbage.
  assert.equal(classifyAppend(id, file, CODEX, true), 'unknown');
  assert.equal(classifyAppend(id, file, CLAUDE, true), 'unknown');
});

test('a shrunk or replaced file is unknown, not a stale cursor', () => {
  const { id, file } = fileWith(line({ type: 'user', message: { content: 'a' } }));
  noteParsedSize(id, file, fs.statSync(file).size);
  fs.writeFileSync(file, line({ type: 'user', message: { content: 'a' } }).slice(0, 5));
  assert.equal(classifyAppend(id, file, CLAUDE), 'unknown');
  // A different id/path is a different transcript.
  const other = fileWith(line({ type: 'user', message: { content: 'b' } }));
  noteParsedSize(other.id, other.file, fs.statSync(other.file).size);
  const replacement = path.join(root, 'replaced.jsonl');
  fs.writeFileSync(replacement, line({ type: 'user', message: { content: 'c' } }));
  assert.equal(classifyAppend(other.id, replacement, CLAUDE), 'unknown');
  forgetAppendCursor(other.id);
  assert.equal(__appendCursorForTests(other.id), null);
});

test('async append classification shares the same cursor and decision rules', async () => {
  const { id, file } = fileWith(line({ type: 'user', message: { content: 'first prompt' } }));
  assert.equal(await classifyAppendAsync(id, file, CLAUDE), 'unknown');
  noteParsedSize(id, file, fs.statSync(file).size);
  append(file, line({ type: 'user', message: { content: 'next' } }));
  assert.equal(await classifyAppendAsync(id, file, CLAUDE), 'content');
  append(file, line({ type: 'ai-title', aiTitle: 'Generated title' }));
  assert.equal(await classifyAppendAsync(id, file, CLAUDE, true), 'metadata');
  // The sync reader sees the cursor advanced by the async reader.
  append(file, line({ type: 'user', message: { content: 'third' } }));
  assert.equal(classifyAppend(id, file, CLAUDE, true), 'content');

  const packed = `freshness-packed-async-${++counter}`;
  const packedFile = path.join(root, `${packed}.jsonl.zst`);
  fs.writeFileSync(packedFile, zstdCompressSync(Buffer.from(line({ type: 'session_meta' }))));
  assert.equal(await classifyAppendAsync(packed, packedFile, CODEX, true), 'unknown');
});
