import assert from 'node:assert/strict';
import test from 'node:test';
import { BACKEND_FEATURES, isBackendFeature } from '@hermit/protocol';
import {
  allHarnesses,
  effortAllowedForBackend,
  featuresFor,
  listBackends,
  registerHarness,
  runtimeInfoFor,
  supportsFeature,
  type Harness,
} from './registry.js';

// 后端在模块被 import 时自行注册；契约测试针对真实的注册表。
await import('../claude/backend.js');
const { codexHarness } = await import('../codex/backend.js');

test('能力清单本身没有重复项', () => {
  assert.equal(new Set(BACKEND_FEATURES).size, BACKEND_FEATURES.length);
});

test('每个已注册 harness 都声明了合法且不重复的能力', () => {
  const harnesses = allHarnesses();
  assert.ok(harnesses.length >= 2);
  for (const harness of harnesses) {
    assert.ok(harness.features.length > 0, `${harness.backend} 没有声明任何能力`);
    assert.equal(new Set(harness.features).size, harness.features.length, `${harness.backend} 的能力声明有重复`);
    for (const feature of harness.features) {
      assert.ok(isBackendFeature(feature), `${harness.backend} 声明了未知能力 ${String(feature)}`);
    }
  }
});

test('featuresFor 与 supportsFeature 读取注册表', () => {
  assert.equal(supportsFeature('claude-code', 'fork'), true);
  // 分叉、压缩、目标、改名与删除都已接上 app-server。
  assert.equal(supportsFeature('codex', 'fork'), true);
  assert.equal(supportsFeature('codex', 'compact'), true);
  assert.equal(supportsFeature('codex', 'goal'), true);
  assert.equal(supportsFeature('codex', 'rename'), true);
  assert.equal(supportsFeature('codex', 'delete'), true);
  assert.ok(featuresFor('codex').includes('extensions'));
  // 计划批准由客户端交接，是 Codex 声明的独立能力位。
  assert.equal(supportsFeature('codex', 'planHandoff'), true);
  assert.equal(supportsFeature('claude-code', 'planHandoff'), false);
  const info = listBackends().find((backend) => backend.backend === 'codex');
  assert.deepEqual(info?.features, featuresFor('codex'));
});

test('消息级分叉与 goal 的驱动方式按后端声明', () => {
  const codex = listBackends().find((backend) => backend.backend === 'codex');
  const claude = listBackends().find((backend) => backend.backend === 'claude-code');
  // Codex 的 rollout 没有消息链，切点是回合 id；目标是运行时自己续跑。
  assert.equal(codex?.forkCut, 'turnId');
  assert.equal(codex?.goalControl, 'native');
  // 缺省就是 Claude 的基线：chainUuid 与对话内命令。
  assert.equal(claude?.forkCut ?? 'chainUuid', 'chainUuid');
  assert.equal(claude?.goalControl ?? 'slash', 'slash');
});

test('没有消费入口的能力不声明', () => {
  const claude = featuresFor('claude-code') as string[];
  const codex = featuresFor('codex') as string[];
  // 计划步骤没有协议、读模型或 UI 形状；Claude 的 TodoWrite 是工具卡。
  assert.equal(claude.includes('planSteps'), false);
  assert.equal(codex.includes('planSteps'), false);
  // 客户端交接另立能力位，Claude 的 ExitPlanMode 卡不走它。
  assert.equal(codex.includes('planHandoff'), true);
  assert.equal(claude.includes('planHandoff'), false);
  // 快速模式属于 settings / ModelInfo.supportsFastMode，不是后端能力。
  assert.equal(isBackendFeature('serviceTier'), false);
  assert.equal(claude.includes('serviceTier'), false);
  assert.equal(codex.includes('serviceTier'), false);
  // 读侧形状与能力列表不占能力位：它们按数据渲染，没有入口开关。
  for (const feature of ['cost', 'tokens', 'contextUsage', 'nativeTitle', 'questionCard']) {
    assert.equal(isBackendFeature(feature), false, feature);
  }
  // Claude 接上了、Codex 没有的入口。
  for (const feature of ['questionChat', 'sideQuestion']) {
    assert.equal(claude.includes(feature), true, feature);
    assert.equal(codex.includes(feature), false, feature);
  }
  // 目标两边都接了：Claude 在对话里跑，Codex 由运行时自动续跑。
  assert.equal(claude.includes('goal'), true);
  assert.equal(codex.includes('goal'), true);
  // 编辑重发两边都接了：Claude 按消息续写，Codex 按回合截断。
  assert.equal(claude.includes('editResend'), true);
  assert.equal(codex.includes('editResend'), true);
  // 对照：Claude 确实接上了这些入口，避免上面的断言因为列表为空而通过。
  assert.equal(claude.includes('compact'), true);
  assert.equal(codex.includes('compact'), true);
});

test('Codex 不声明没有分类器的 auto 模式', () => {
  const modes = listBackends().find((backend) => backend.backend === 'codex')?.permissionModes ?? [];
  assert.equal(modes.includes('auto'), false);
  // dontAsk 是真实映射（把请求转成拒绝），保留。
  assert.ok(modes.includes('dontAsk'));
});

test('注册缺 features 的 harness 必须失败，且不破坏已有注册', () => {
  const fake = { ...codexHarness, features: undefined } as unknown as Harness;
  assert.throws(() => registerHarness(fake), /features/);
  assert.equal(supportsFeature('codex', 'compact'), true);
});

test('注册缺内置提示词声明的 harness 必须失败，已有注册不受影响', () => {
  const missing = { ...codexHarness, builtinPrompts: undefined } as unknown as Harness;
  assert.throws(() => registerHarness(missing), /builtin prompts/);

  const duplicate = {
    ...codexHarness,
    builtinPrompts: [
      { id: 'runtime_default', kind: 'none' },
      { id: 'runtime_default', kind: 'none' },
    ],
  } as unknown as Harness;
  assert.throws(() => registerHarness(duplicate), /duplicate builtin prompt/);

  const unknownKind = {
    ...codexHarness,
    builtinPrompts: [{ id: 'runtime_default', kind: 'append' }],
  } as unknown as Harness;
  assert.throws(() => registerHarness(unknownKind), /invalid builtin prompt kind/);
  assert.deepEqual(listBackends().find((backend) => backend.backend === 'codex')?.builtinPromptIds, [
    'runtime_default',
  ]);
});

test('注册未知或重复的能力必须失败', () => {
  const unknown = { ...codexHarness, features: ['not-a-feature'] } as unknown as Harness;
  assert.throws(() => registerHarness(unknown), /unknown feature/);
  const duplicate = {
    ...codexHarness,
    features: ['compact', 'compact'],
  } as unknown as Harness;
  assert.throws(() => registerHarness(duplicate), /duplicate feature/);
  assert.equal(supportsFeature('codex', 'compact'), true);
});

test('注册缺 availability 的 harness 必须失败', () => {
  const missing = { ...codexHarness, availability: undefined } as unknown as Harness;
  assert.throws(() => registerHarness(missing), /availability/);
  assert.equal(supportsFeature('codex', 'compact'), true);
});

test('可用性声明映射到 /api/backends 与 RuntimeInfo', () => {
  const unavailable = {
    ...codexHarness,
    availability: () => ({ available: false, reason: '本机没有 codex' }),
  } as unknown as Harness;
  registerHarness(unavailable);
  assert.equal(listBackends().find((backend) => backend.backend === 'codex')?.available, false);
  assert.equal(runtimeInfoFor('codex').available, false);
  // 还原真实声明，避免影响同一进程里的其他用例。
  registerHarness(codexHarness);
});

test('推理档位按后端声明的词汇校验', () => {
  // Claude Code 的 SDK 只认这五个。
  assert.equal(effortAllowedForBackend('claude-code', 'max'), true);
  assert.equal(effortAllowedForBackend('claude-code', 'ultra'), false);
  // Codex 没有固定词汇，目录里的名字原样通过。
  assert.equal(effortAllowedForBackend('codex', 'ultra'), true);
  assert.equal(effortAllowedForBackend('codex', 'none'), true);
  // 任何后端都只收合法 token；null 表示不覆盖。
  assert.equal(effortAllowedForBackend('codex', 'not a level'), false);
  assert.equal(effortAllowedForBackend('codex', null), true);
  assert.equal(effortAllowedForBackend('claude-code', undefined), true);
});
