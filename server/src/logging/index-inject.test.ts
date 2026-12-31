import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const stateDir = mkdtempSync(path.join(os.tmpdir(), 'hermit-log-root-inject-'));
process.env.HERMIT_STATE_DIR = stateDir;

const { Logger } = await import('./logger.js');
const { createLogger, flushLogs, setRootLogger } = await import('./index.js');

test.after(() => {
  setRootLogger(null);
  rmSync(stateDir, { recursive: true, force: true });
});

test('an injected root logger receives createLogger children and flushLogs', async () => {
  const file = path.join(stateDir, 'injected.jsonl');
  setRootLogger(new Logger({ file, sequence: { value: 0 } }, { role: 'api', pid: 77 }));
  try {
    createLogger().info('root_line');
    createLogger({ sessionId: 's-1' }, 'ws').warn('child_line');
    await flushLogs();
    const lines = readFileSync(file, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { msg: string; bindings: Record<string, unknown> });
    assert.deepEqual(
      lines.map((line) => [line.msg, line.bindings.seq, line.bindings.role]),
      [
        ['root_line', 1, 'api'],
        ['child_line', 2, 'api'],
      ],
    );
  } finally {
    setRootLogger(null);
  }
});
