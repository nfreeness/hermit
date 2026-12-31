import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Logger } from './logging/logger.js';
import { PROTOCOL_V2_ENV, protocolV2Enabled, resetProtocolV2FlagForTests } from './protocol-flag.js';

function readLines(file: string): Array<{ msg: string; data?: Record<string, unknown> }> {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { msg: string; data?: Record<string, unknown> });
}

test('HERMIT_PROTOCOL_V2 is boolean, defaults off and logs invalid values once', async () => {
  resetProtocolV2FlagForTests();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-protocol-flag-'));
  const logFile = path.join(dir, 'flag.jsonl');
  const log = new Logger({ file: logFile, level: 'debug', scope: 'server', console: false });
  try {
    assert.equal(PROTOCOL_V2_ENV, 'HERMIT_PROTOCOL_V2');
    assert.equal(protocolV2Enabled(log, {}), false);
    assert.equal(protocolV2Enabled(log, { HERMIT_PROTOCOL_V2: undefined }), false);
    for (const value of ['0', 'false', '', '  ']) {
      assert.equal(protocolV2Enabled(log, { HERMIT_PROTOCOL_V2: value }), false, JSON.stringify(value));
    }
    for (const value of ['1', 'true', ' TRUE ', 'True']) {
      assert.equal(protocolV2Enabled(log, { HERMIT_PROTOCOL_V2: value }), true, JSON.stringify(value));
    }

    for (const value of ['yes', '2', 'on']) {
      assert.equal(protocolV2Enabled(log, { HERMIT_PROTOCOL_V2: value }), false, JSON.stringify(value));
      assert.equal(protocolV2Enabled(log, { HERMIT_PROTOCOL_V2: value }), false, 'repeat stays off');
    }
    await log.flush();
    const invalid = readLines(logFile).filter((line) => line.msg === 'feature_flag_invalid');
    assert.equal(invalid.length, 3, 'one log line per distinct invalid value');
    assert.deepEqual(
      invalid.map((line) => line.data),
      [
        { flag: PROTOCOL_V2_ENV, value: 'yes' },
        { flag: PROTOCOL_V2_ENV, value: '2' },
        { flag: PROTOCOL_V2_ENV, value: 'on' },
      ],
    );

    resetProtocolV2FlagForTests();
    assert.equal(protocolV2Enabled(log, { HERMIT_PROTOCOL_V2: 'yes' }), false);
    await log.flush();
    assert.equal(readLines(logFile).filter((line) => line.msg === 'feature_flag_invalid').length, 4);
  } finally {
    resetProtocolV2FlagForTests();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
