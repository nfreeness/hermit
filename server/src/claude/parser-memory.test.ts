import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { writeDenseTextTranscript, writeSyntheticTranscript } from '../read-model/bench/fixture.js';
import { MAX_SESSION_UNIT_CHARS } from '../search/extract.js';

const serverRoot = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
const parserUrl = pathToFileURL(path.join(serverRoot, 'src/claude/parser.ts')).href;
const moduleUrls = {
  changes: pathToFileURL(path.join(serverRoot, 'src/claude/changes.ts')).href,
  store: pathToFileURL(path.join(serverRoot, 'src/claude/store.ts')).href,
  subagents: pathToFileURL(path.join(serverRoot, 'src/claude/subagents.ts')).href,
  backend: pathToFileURL(path.join(serverRoot, 'src/claude/backend.ts')).href,
  sessionIndex: pathToFileURL(path.join(serverRoot, 'src/read-model/session-index.ts')).href,
};

function runNode(args: string[], timeoutMs = 60_000) {
  return spawnSync(process.execPath, args, { cwd: serverRoot, encoding: 'utf8', timeout: timeoutMs });
}

test('a 50MB transcript parses in a 128MB heap in both index modes', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-parser-memory-'));
  try {
    const file = path.join(root, 'large.jsonl');
    writeSyntheticTranscript(file, 50 * 1024 * 1024, 7);
    const script = path.join(root, 'parse.mjs');
    fs.writeFileSync(
      script,
      `import { parseForIndex } from ${JSON.stringify(parserUrl)};
const [file, collect] = process.argv.slice(2);
const result = parseForIndex(file, 'memory', collect === 'true');
console.log(JSON.stringify({
  messages: result.summary.messageCount,
  units: result.units?.length ?? 0,
  substantive: result.substantive,
}));
`,
    );
    for (const collect of [false, true]) {
      const child = runNode(['--max-old-space-size=128', '--import', 'tsx', script, file, String(collect)]);
      assert.equal(child.status, 0, `${child.stderr || child.stdout}`.slice(-2000));
      const output = JSON.parse(child.stdout.trim().split('\n').at(-1)!) as {
        messages: number;
        units: number;
        substantive: boolean;
      };
      assert.ok(output.messages > 0);
      assert.equal(output.substantive, true);
      if (collect) assert.ok(output.units > 0);
      else assert.equal(output.units, 0);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a cached detail read falls back to streaming after a 60MB append', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-parser-append-'));
  try {
    const file = path.join(root, 'append.jsonl');
    const rows = [
      {
        type: 'user',
        sessionId: 'append',
        cwd: '/tmp/append',
        uuid: 'u1',
        timestamp: '2026-10-31T10:00:00.000Z',
        message: { role: 'user', content: 'start' },
      },
      {
        type: 'assistant',
        sessionId: 'append',
        cwd: '/tmp/append',
        uuid: 'a1',
        parentUuid: 'u1',
        timestamp: '2026-10-31T10:00:01.000Z',
        message: { id: 'm1', model: 'claude-sonnet-5-5', content: [{ type: 'text', text: 'ok' }] },
      },
    ];
    fs.writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
    const script = path.join(root, 'append.mjs');
    fs.writeFileSync(
      script,
      `import fs from 'node:fs';
import { parseSessionFile } from ${JSON.stringify(parserUrl)};
const [file, id] = process.argv.slice(2);
const first = parseSessionFile(file, id, true);
const fd = fs.openSync(file, 'a');
const payload = 'x'.repeat(1024 * 1024);
for (let index = 0; index < 60; index += 1) {
  const row = JSON.stringify({
    type: 'system',
    subtype: 'noise',
    uuid: 'noise-' + index,
    timestamp: '2026-10-31T10:00:10.000Z',
    data: payload,
  });
  fs.writeSync(fd, row + '\\n');
}
fs.closeSync(fd);
const second = parseSessionFile(file, id, true);
console.log(JSON.stringify({
  firstMessages: first.summary.messageCount,
  secondMessages: second.summary.messageCount,
  items: second.items.length,
  maxRSS: process.resourceUsage().maxRSS,
}));
`,
    );
    const child = runNode(['--max-old-space-size=128', '--import', 'tsx', script, file, 'append']);
    assert.equal(child.status, 0, `${child.stderr || child.stdout}`.slice(-2000));
    const output = JSON.parse(child.stdout.trim().split('\n').at(-1)!) as {
      firstMessages: number;
      secondMessages: number;
      items: number;
    };
    assert.equal(output.firstMessages, 2);
    assert.equal(output.secondMessages, 2);
    assert.equal(output.items, 2);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function writeContentSizedTranscript(file: string, rows: number, bodyChars: number): void {
  const chunks: string[] = [];
  let written = 0;
  for (let index = 0; index < rows; index += 1) {
    const timestamp = new Date(Date.parse('2026-01-01T00:00:00.000Z') + index * 1000).toISOString();
    const isUser = index % 2 === 0;
    const uuid = `r-${index}`;
    const body = `${isUser ? 'u' : 'a'}`.repeat(bodyChars);
    const row = isUser
      ? {
          type: 'user',
          sessionId: 'sized',
          cwd: '/tmp/sized',
          uuid,
          ...(index > 0 ? { parentUuid: `r-${index - 1}` } : {}),
          timestamp,
          message: { role: 'user', content: body },
        }
      : {
          type: 'assistant',
          sessionId: 'sized',
          cwd: '/tmp/sized',
          uuid,
          parentUuid: `r-${index - 1}`,
          timestamp,
          message: {
            id: `m-${index}`,
            model: 'claude-sonnet-5-5',
            content: [{ type: 'text', text: body }],
          },
        };
    const line = `${JSON.stringify(row)}\n`;
    chunks.push(line);
    written += Buffer.byteLength(line, 'utf8');
    if (chunks.length >= 500) {
      fs.appendFileSync(file, chunks.join(''));
      chunks.length = 0;
    }
  }
  if (chunks.length > 0) fs.appendFileSync(file, chunks.join(''));
  assert.ok(written > 4 * 1024 * 1024, `fixture is above the streaming threshold: ${written}`);
}

test('dense text transcripts parse within a 128MB heap at 96MB and 205MB', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-parser-dense-'));
  try {
    const script = path.join(root, 'dense.mjs');
    fs.writeFileSync(
      script,
      `import { parseForIndex } from ${JSON.stringify(parserUrl)};
const [file, collect] = process.argv.slice(2);
const result = parseForIndex(file, 'dense', collect === 'true');
const units = result.units ?? [];
console.log(JSON.stringify({
  messages: result.summary.messageCount,
  substantive: result.substantive,
  units: units.length,
  chars: units.reduce((sum, unit) => sum + unit.text.length, 0),
  maxUnit: units.reduce((max, unit) => Math.max(max, unit.text.length), 0),
  truncated: result.unitsTruncated === true,
  dropped: result.unitsDropped ?? 0,
  skipped: result.skippedLongLines ?? 0,
  maxRSS: process.resourceUsage().maxRSS,
}));
`,
    );
    for (const sizeMB of [96, 205]) {
      const file = path.join(root, `dense-${sizeMB}.jsonl`);
      const written = writeDenseTextTranscript(file, sizeMB * 1024 * 1024, { seed: sizeMB });
      assert.ok(written >= sizeMB * 1024 * 1024);
      for (const collect of [false, true]) {
        const child = runNode(['--max-old-space-size=128', '--import', 'tsx', script, file, String(collect)], 180_000);
        assert.equal(
          child.status,
          0,
          `${sizeMB}MB collect=${collect}: ${`${child.stderr || child.stdout}`.slice(-2000)}`,
        );
        const output = JSON.parse(child.stdout.trim().split('\n').at(-1)!) as {
          messages: number;
          substantive: boolean;
          units: number;
          chars: number;
          maxUnit: number;
          truncated: boolean;
          dropped: number;
          skipped: number;
        };
        assert.ok(output.messages > 0);
        assert.equal(output.substantive, true);
        assert.equal(output.skipped, 0);
        if (collect) {
          assert.ok(output.units > 0);
          assert.ok(output.chars <= MAX_SESSION_UNIT_CHARS, `chars ${output.chars}`);
          assert.ok(output.maxUnit <= 50_000);
          assert.equal(output.truncated, true);
          assert.ok(output.dropped > 0);
        } else {
          assert.equal(output.units, 0);
          assert.equal(output.chars, 0);
          assert.equal(output.truncated, false);
        }
      }
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a single 16MB line parses cleanly within a 128MB heap', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-parser-bigline-'));
  try {
    const file = path.join(root, 'bigline.jsonl');
    const small = (uuid: string, parent: string | null, text: string) =>
      JSON.stringify({
        type: 'user',
        sessionId: 'bigline',
        cwd: '/tmp/bigline',
        uuid,
        ...(parent ? { parentUuid: parent } : {}),
        timestamp: '2026-01-01T00:00:00.000Z',
        message: { role: 'user', content: text },
      });
    const before = small('u1', null, 'before the big line');
    const after = small('u3', 'u2', 'after the big line');
    const targetLineBytes = 16 * 1024 * 1024;
    const template = JSON.stringify({
      type: 'user',
      sessionId: 'bigline',
      cwd: '/tmp/bigline',
      uuid: 'u2',
      parentUuid: 'u1',
      timestamp: '2026-01-01T00:00:01.000Z',
      message: { role: 'user', content: '' },
    });
    const bodyLength = targetLineBytes - Buffer.byteLength(template, 'utf8');
    assert.ok(bodyLength > 0);
    const big = template.replace('"content":""', `"content":${JSON.stringify('z'.repeat(bodyLength))}`);
    assert.equal(Buffer.byteLength(big, 'utf8'), targetLineBytes);
    fs.writeFileSync(
      file,
      `${before}
${big}
${after}
`,
    );
    const script = path.join(root, 'bigline.mjs');
    fs.writeFileSync(
      script,
      `import { parseForIndex } from ${JSON.stringify(parserUrl)};
const [file, collect] = process.argv.slice(2);
const result = parseForIndex(file, 'bigline', collect === 'true');
const units = result.units ?? [];
console.log(JSON.stringify({
  messages: result.summary.messageCount,
  substantive: result.substantive,
  units: units.length,
  chars: units.reduce((sum, unit) => sum + unit.text.length, 0),
  skipped: result.skippedLongLines ?? 0,
  maxRSS: process.resourceUsage().maxRSS,
}));
`,
    );
    for (const collect of [false, true]) {
      const child = runNode(['--max-old-space-size=128', '--import', 'tsx', script, file, String(collect)], 120_000);
      assert.equal(child.status, 0, `collect=${collect}: ${`${child.stderr || child.stdout}`.slice(-2000)}`);
      const output = JSON.parse(child.stdout.trim().split('\n').at(-1)!) as {
        messages: number;
        substantive: boolean;
        units: number;
        chars: number;
        skipped: number;
      };
      assert.equal(output.messages, 3);
      assert.equal(output.substantive, true);
      assert.equal(output.skipped, 0);
      if (collect) {
        assert.ok(output.units > 0);
        assert.ok(output.chars <= MAX_SESSION_UNIT_CHARS + 50_000);
      } else {
        assert.equal(output.units, 0);
      }
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('side-path readers stay within a 128MB heap on a dense 40MB transcript', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-parser-side-path-'));
  try {
    const projectDir = path.join(root, 'claude', 'projects', '-tmp-dense');
    const id = 'dense-77';
    const file = path.join(projectDir, `${id}.jsonl`);
    const written = writeDenseTextTranscript(file, 40 * 1024 * 1024, { seed: 77 });
    assert.ok(written >= 40 * 1024 * 1024);
    const fd = fs.openSync(file, 'r');
    const tail = Buffer.alloc(256 * 1024);
    fs.readSync(fd, tail, 0, tail.length, fs.fstatSync(fd).size - tail.length);
    fs.closeSync(fd);
    const lastLine = tail.toString('utf8').trim().split('\n').at(-1)!;
    const lastDense = (JSON.parse(lastLine) as { uuid: string }).uuid;
    const jsonRows = (rows: unknown[]) => rows.map((row) => `${JSON.stringify(row)}\n`).join('');
    fs.appendFileSync(
      file,
      jsonRows([
        {
          type: 'user',
          sessionId: id,
          cwd: '/tmp/dense',
          uuid: 'edit-1',
          parentUuid: lastDense,
          timestamp: '2026-01-02T00:00:00.000Z',
          promptId: 'p-edit',
          message: {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: 'ok' }],
          },
          toolUseResult: {
            filePath: '/tmp/dense-edit.txt',
            oldString: 'old',
            newString: 'new',
            structuredPatch: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['-old', '+new'] }],
          },
        },
        {
          type: 'user',
          sessionId: id,
          cwd: '/tmp/dense',
          uuid: 'launch-1',
          parentUuid: 'edit-1',
          timestamp: '2026-01-02T00:00:01.000Z',
          message: {
            role: 'user',
            content: `Running in the background as @agent-a\n<forked-skill-launch>${JSON.stringify({
              agentId: 'agent-a',
              skillName: 'review',
            })}</forked-skill-launch>`,
          },
        },
      ]),
    );
    const subagentDir = path.join(projectDir, id, 'subagents');
    fs.mkdirSync(subagentDir, { recursive: true });
    fs.writeFileSync(
      path.join(subagentDir, 'agent-agent-a.jsonl'),
      jsonRows([
        {
          type: 'user',
          sessionId: id,
          cwd: '/tmp/dense',
          uuid: 'au1',
          timestamp: '2026-01-02T00:00:02.000Z',
          message: { role: 'user', content: 'do the work' },
        },
        {
          type: 'assistant',
          sessionId: id,
          cwd: '/tmp/dense',
          uuid: 'aa1',
          parentUuid: 'au1',
          timestamp: '2026-01-02T00:00:05.000Z',
          message: {
            id: 'am1',
            model: 'claude-sonnet-5-5',
            usage: { input_tokens: 10, output_tokens: 5 },
            content: [{ type: 'text', text: 'done' }],
          },
        },
      ]),
    );
    fs.writeFileSync(
      path.join(subagentDir, 'agent-agent-a.meta.json'),
      JSON.stringify({ description: 'work', finished: true }),
    );
    const script = path.join(root, 'side.mjs');
    fs.writeFileSync(
      script,
      `import path from 'node:path';
const [root, file, id, atUuid] = process.argv.slice(2);
process.env.HOME = path.join(root, 'home');
process.env.HERMIT_STATE_DIR = path.join(root, 'state');
process.env.CLAUDE_CONFIG_DIR = path.join(root, 'claude');
await import(${JSON.stringify(moduleUrls.backend)});
const { __seedSessionIndexForTests } = await import(${JSON.stringify(moduleUrls.sessionIndex)});
__seedSessionIndexForTests([{ backend: 'claude-code', id, file }]);
const { agentFileChanges } = await import(${JSON.stringify(moduleUrls.changes)});
const { resolveForkPoint } = await import(${JSON.stringify(moduleUrls.store)});
const { listSubagents } = await import(${JSON.stringify(moduleUrls.subagents)});
const changes = agentFileChanges(file, null);
const fork = resolveForkPoint(id, atUuid);
const subagents = listSubagents(id);
console.log(JSON.stringify({
  changes: changes.map((change) => change.path),
  fork,
  subagents: subagents.length,
  subagentMessages: subagents[0]?.messageCount,
  maxRSS: process.resourceUsage().maxRSS,
}));
`,
    );
    const child = runNode(
      ['--max-old-space-size=128', '--import', 'tsx', script, root, file, id, 'dense-77-9'],
      120_000,
    );
    assert.equal(child.status, 0, `${child.stderr || child.stdout}`.slice(-2000));
    const output = JSON.parse(child.stdout.trim().split('\n').at(-1)!) as {
      changes: string[];
      fork: string | null;
      subagents: number;
      subagentMessages: number;
    };
    assert.deepEqual(output.changes, ['/tmp/dense-edit.txt']);
    assert.equal(output.fork, 'dense-77-9');
    assert.equal(output.subagents, 1);
    assert.equal(output.subagentMessages, 2);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('quadrupling body content parses within the heap cap and retains bounded memory', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-parser-scale-'));
  try {
    const small = path.join(root, 'small.jsonl');
    const large = path.join(root, 'large.jsonl');
    // Same row count; the large file has four times the text per row.
    writeContentSizedTranscript(small, 6_000, 1_024);
    writeContentSizedTranscript(large, 6_000, 4_096);
    const script = path.join(root, 'scale.mjs');
    fs.writeFileSync(
      script,
      `import { parseForIndex } from ${JSON.stringify(parserUrl)};
const [file, collect] = process.argv.slice(2);
const result = parseForIndex(file, 'scale', collect === 'true');
global.gc();
global.gc();
const memory = process.memoryUsage();
console.log(JSON.stringify({
  messages: result.summary.messageCount,
  heapUsed: memory.heapUsed,
  external: memory.external,
  arrayBuffers: memory.arrayBuffers,
  maxRSS: process.resourceUsage().maxRSS,
}));
`,
    );
    // Peak RSS spans separate Node/tsx processes and includes loader baseline
    // and V8 GC timing, so it can drift 40MB+ under load while retained memory
    // stays flat. Assert the real constraint instead: both files parse inside
    // the 128MB heap and GC-retained memory does not grow with the 4x body.
    const retainedLimitMiB = 4;
    for (const collect of ['false', 'true']) {
      const retained: Array<{ heapUsed: number; external: number; arrayBuffers: number; maxRSS: number }> = [];
      for (const file of [small, large]) {
        const child = runNode(['--expose-gc', '--max-old-space-size=128', '--import', 'tsx', script, file, collect]);
        assert.equal(child.status, 0, `${child.stderr || child.stdout}`.slice(-2000));
        const output = JSON.parse(child.stdout.trim().split('\n').at(-1)!) as {
          messages: number;
          heapUsed: number;
          external: number;
          arrayBuffers: number;
          maxRSS: number;
        };
        assert.ok(output.messages > 0);
        retained.push(output);
      }
      const [smallRetained, largeRetained] = retained as [(typeof retained)[number], (typeof retained)[number]];
      const mib = (bytes: number) => bytes / 1024 / 1024;
      const heapDelta = Math.abs(mib(largeRetained.heapUsed) - mib(smallRetained.heapUsed));
      assert.ok(
        heapDelta < retainedLimitMiB,
        `collect=${collect}: retained heap grew by ${heapDelta.toFixed(1)}MB (${mib(smallRetained.heapUsed).toFixed(1)} -> ${mib(largeRetained.heapUsed).toFixed(1)}MB)`,
      );
      const externalDelta = Math.abs(mib(largeRetained.external) - mib(smallRetained.external));
      assert.ok(
        externalDelta < retainedLimitMiB,
        `collect=${collect}: retained external memory grew by ${externalDelta.toFixed(1)}MB (${mib(smallRetained.external).toFixed(1)} -> ${mib(largeRetained.external).toFixed(1)}MB)`,
      );
      const arrayBuffersDelta = Math.abs(mib(largeRetained.arrayBuffers) - mib(smallRetained.arrayBuffers));
      assert.ok(
        arrayBuffersDelta < retainedLimitMiB,
        `collect=${collect}: retained arrayBuffers grew by ${arrayBuffersDelta.toFixed(1)}MB (${mib(smallRetained.arrayBuffers).toFixed(1)} -> ${mib(largeRetained.arrayBuffers).toFixed(1)}MB)`,
      );
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
