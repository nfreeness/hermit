import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const script = path.join(process.cwd(), 'scripts/check-doc-links.mjs');

function run(files: Record<string, string>): { status: number | null; stderr: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-doc-links-'));
  try {
    for (const [name, content] of Object.entries(files)) {
      const file = path.join(root, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content);
    }
    const result = spawnSync(process.execPath, [script, '--root', root], { encoding: 'utf8' });
    return { status: result.status, stderr: result.stderr ?? '' };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('accepts relative files, heading anchors and ignores code examples', () => {
  const result = run({
    'a.md': [
      '# 标题',
      '',
      '见 [b](./docs/b.md#2-数据位置) 和 [本节](#标题)。',
      '',
      '```md',
      '[示例](./missing.md)',
      '```',
      '',
      '`[行内](./missing-too.md)`',
    ].join('\n'),
    'docs/b.md': '# B\n\n## 2. 数据位置\n',
  });
  assert.equal(result.status, 0, result.stderr);
});

test('reports missing files and heading anchors', () => {
  const result = run({
    'a.md': '# A\n\n[缺失文件](./missing.md) [缺失锚点](./b.md#nope)\n',
    'b.md': '# B\n',
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /missing\.md/);
  assert.match(result.stderr, /#nope/);
});
