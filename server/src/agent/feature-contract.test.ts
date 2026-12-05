import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { BACKEND_FEATURES } from '@hermit/protocol';
import { FEATURE_CONTRACT, type ContractEntry } from './feature-contract.js';
import { allHarnesses } from './registry.js';

// 后端在模块被 import 时自行注册；契约测试针对真实的注册表。
await import('../claude/backend.js');
await import('../codex/backend.js');

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));

function read(entry: ContractEntry): string {
  return readFileSync(path.resolve(ROOT, entry.file), 'utf8');
}

function assertEntry(entry: ContractEntry, owner: string): void {
  const source = read(entry);
  assert.ok(source.includes(entry.marker), `${owner} 的实现标记已消失：${entry.file} 里找不到 ${entry.marker}`);
}

test('每个能力位都登记了消费点与实现入口', () => {
  assert.deepEqual(
    Object.keys(FEATURE_CONTRACT).sort(),
    [...BACKEND_FEATURES].sort(),
    '能力位清单与契约表必须一一对应',
  );
});

test('能力位的消费点仍在代码里', () => {
  for (const [feature, contract] of Object.entries(FEATURE_CONTRACT)) {
    assertEntry(contract.consumer, `${feature} 的消费点`);
  }
});

test('声明了能力位的后端必须有对应实现入口', () => {
  for (const harness of allHarnesses()) {
    for (const feature of harness.features) {
      const contract = FEATURE_CONTRACT[feature];
      const entry = contract.implementations[harness.backend] ?? contract.shared;
      assert.ok(entry, `${harness.backend} 声明了 ${feature}，但没有登记实现入口`);
      assertEntry(entry, `${harness.backend} 的 ${feature}`);
    }
  }
});
