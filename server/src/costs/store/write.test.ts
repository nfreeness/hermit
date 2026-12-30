import assert from 'node:assert/strict';
import fs, { statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { SourceFileRef } from '../types.js';

/**
 * The writer is the only place a crash can leave a half-written file behind.
 * A checkpoint and its facts must move together: an error halfway through an
 * append has to leave the previous snapshot exactly as it was.
 */
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-cost-write-'));
process.env.HOME = path.join(root, 'home');
process.env.HERMIT_STATE_DIR = path.join(root, 'state');
process.env.CLAUDE_CONFIG_DIR = path.join(process.env.HOME, '.claude');

const projectDir = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', '-tmp-write');
fs.mkdirSync(projectDir, { recursive: true });

const { openWriter, fileRow } = await import('./schema.js');
const { applyFileFacts, appendFileFacts } = await import('./write.js');
const { parseClaudeCodeFile } = await import('../sources/claude-code/scan.js');

test.after(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function row(kind: 'user' | 'assistant', name: string): Record<string, unknown> {
  const base = { type: kind, uuid: name, timestamp: new Date().toISOString(), cwd: '/repo/write' };
  if (kind === 'user') return { ...base, message: { role: 'user', content: [{ type: 'text', text: 'hi' }] } };
  return {
    ...base,
    message: {
      id: `msg_${name}`,
      model: 'claude-haiku-4-5',
      usage: { input_tokens: 1_000_000, output_tokens: 0 },
      content: [{ type: 'text', text: 'ok' }],
    },
  };
}

function ref(file: string): SourceFileRef {
  const stat = statSync(file, { bigint: true });
  return {
    path: file,
    mtimeMs: Math.round(Number(stat.mtimeMs)),
    ctimeMs: Math.round(Number(stat.ctimeMs)),
    ino: stat.ino.toString(),
    size: Number(stat.size),
  };
}

test('an appended relocation row replaces the stored project path', async () => {
  const file = path.join(projectDir, 'relocated.jsonl');
  fs.writeFileSync(file, `${JSON.stringify(row('user', 'reloc-a0'))}\n`);
  const first = ref(file);
  const batch = await parseClaudeCodeFile(first);
  assert.ok(batch);
  const db = openWriter();
  try {
    applyFileFacts(db, 'claude-code', first, batch, 1);
    const before = fileRow(db, 'claude-code', file);
    assert.ok(before);
    assert.equal(before.project_path, '/repo/write');

    fs.appendFileSync(
      file,
      `${JSON.stringify({ type: 'relocated', relocatedCwd: '/repo/target' })}\n${JSON.stringify(row('assistant', 'reloc-a1'))}\n`,
    );
    const second = ref(file);
    const suffix = await parseClaudeCodeFile(second, {
      startOffset: batch.consumedBytes,
      eventBase: batch.events.length,
      expectedPrefixHash: batch.prefixHash,
    });
    assert.ok(suffix);
    appendFileFacts(db, 'claude-code', second, suffix, before.parser_version + 1, batch.events.length, 'price', 1);

    const after = fileRow(db, 'claude-code', file);
    assert.equal(after?.project_path, '/repo/target');
  } finally {
    db.close();
  }
});

test('a failure in the middle of an append rolls the checkpoint back', async () => {
  const file = path.join(projectDir, 'atomic.jsonl');
  fs.writeFileSync(file, `${JSON.stringify(row('user', 'a0'))}\n${JSON.stringify(row('assistant', 'a1'))}\n`);
  const first = ref(file);
  const batch = await parseClaudeCodeFile(first);
  assert.ok(batch);

  const db = openWriter();
  try {
    applyFileFacts(db, 'claude-code', first, batch, 1);
    const before = fileRow(db, 'claude-code', file);
    assert.ok(before);
    const count = (): number => Number((db.prepare('SELECT COUNT(*) AS n FROM file_events').get() as { n: number }).n);
    const eventsBefore = count();

    fs.appendFileSync(file, `${JSON.stringify(row('assistant', 'a2'))}\n`);
    const second = ref(file);
    const suffix = await parseClaudeCodeFile(second, {
      startOffset: batch.consumedBytes,
      eventBase: batch.events.length,
      expectedPrefixHash: batch.prefixHash,
    });
    assert.ok(suffix);
    assert.equal(suffix.resumed, true);
    // A value the STRICT schema cannot store: the insert fails after the
    // checkpoint upsert has already run inside the transaction.
    (suffix.events[0].tokens as { input: unknown }).input = 'not-a-number';

    assert.throws(
      () =>
        appendFileFacts(db, 'claude-code', second, suffix, before.parser_version + 1, batch.events.length, 'price', 1),
      /datatype mismatch|cannot store/i,
    );

    const after = fileRow(db, 'claude-code', file);
    assert.equal(after?.parsed_offset, before.parsed_offset);
    assert.equal(after?.event_count, before.event_count);
    assert.equal(after?.size, before.size);
    assert.equal(count(), eventsBefore);
  } finally {
    db.close();
  }
});
