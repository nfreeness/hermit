import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BUILTIN_RUNTIMES,
  type BuiltinRuntime,
  type Capabilities,
  type ExtensionItem,
  type ExtensionModuleView,
  type GenericExtensionItem,
  type InputPart,
  type InputProfile,
  type LowerInput,
  type ReadModelProfile,
  type RuntimeId,
  type RuntimeInfo,
  type SkillRef,
} from '@hermit/protocol';

/*
 * Shape-only contract tests: every check here is either a compile-time
 * exhaustion (the consumer must handle every declared value) or a runtime
 * assertion over constructed literals. Nothing depends on an implementation
 * that does not exist yet.
 */

/** Compile-time exhaustiveness: a new declaration token must be handled here. */
function assertNever(value: never): never {
  throw new Error(`unhandled declaration: ${String(value)}`);
}

const skill: SkillRef = {
  name: 'review',
  path: '/repo/.claude/skills/review/SKILL.md',
  scope: 'user',
  enabled: true,
  userInvocable: true,
  modelInvocable: true,
};

const input: InputProfile = {
  command: 'leading-slash',
  skill: { sigil: '/', leadingOnly: true, multiple: 'first', fidelity: 'text-token' },
  file: { reference: 'at-path', injectsContent: false, spaces: 'quoted' },
  session: { injection: 'prompt-context' },
};

const readModel: ReadModelProfile = {
  transcript: 'native-jsonl',
  history: 'native',
  title: { source: 'appended-line', lineTypes: ['ai-title', 'custom-title'] },
  externalSessions: true,
  resume: 'native',
};

const runtime: RuntimeInfo = {
  id: 'acp:demo-agent',
  label: 'Demo agent',
  icon: 'agent',
  available: true,
  adapter: 'acp',
  permissionModes: ['default', 'plan'],
  features: ['compact'],
  builtinPromptIds: [],
  input,
  modelSwitch: 'draft-only',
  effortSwitch: 'none',
  readModel,
  depth: { input: 'commands', inventory: 'none', control: 'none', live: 'none' },
};

function adapterFamily(adapter: RuntimeInfo['adapter']): string {
  switch (adapter) {
    case 'native-sdk':
      return 'sdk';
    case 'app-server':
      return 'app-server';
    case 'acp':
      return 'acp';
    case 'cli-json':
      return 'cli';
    default:
      return assertNever(adapter);
  }
}

test('a runtime is declared, not branched on by backend name', () => {
  assert.equal(adapterFamily(runtime.adapter), 'acp');
  assert.equal(runtime.readModel?.title.source, 'appended-line');
  assert.equal(runtime.effortSwitch, 'none');
  assert.equal(runtime.input.skill.multiple, 'first');

  // The protocol boundary accepts any runtime id...
  const custom: RuntimeId = 'custom:agent';
  assert.equal(custom, 'custom:agent');

  // ...while internal assembly keeps the closed builtin list.
  const builtins = [...BUILTIN_RUNTIMES] satisfies BuiltinRuntime[];
  assert.deepEqual(builtins, ['claude-code', 'codex']);

  // @ts-expect-error a custom runtime is not a built-in
  const notBuiltin: BuiltinRuntime = custom;
  void notBuiltin;
});

test('commands and skills are declared sides of one capability payload', () => {
  const capabilities: Capabilities = {
    cwd: '/repo',
    models: [],
    commands: [{ name: 'compact', execution: 'server', availability: 'palette', requires: 'compact' }],
    skills: [skill],
    agents: [],
    updatedAt: null,
  };

  assert.equal(capabilities.commands[0]?.execution, 'server');
  assert.equal(capabilities.commands[0]?.availability, 'palette');
  assert.equal(capabilities.skills?.[0]?.name, 'review');
  // Legacy records may omit skills; absent must stay distinguishable from none.
  const legacy: Capabilities = { cwd: '/repo', models: [], commands: [], agents: [], updatedAt: null };
  assert.equal(legacy.skills, undefined);
});

const parts: InputPart[] = [
  { kind: 'command', name: 'compact', start: 0, end: 8 },
  { kind: 'skill', name: 'review', path: skill.path, start: 9, end: 16 },
  { kind: 'file', path: '/repo/src/app.ts', start: 17, end: 34 },
  { kind: 'session', sessionId: 'session-1', label: 'previous', start: 35, end: 45 },
];

function partOffset(part: InputPart): number {
  switch (part.kind) {
    case 'command':
    case 'skill':
    case 'file':
    case 'session':
      return part.start;
    default:
      return assertNever(part);
  }
}

test('a submitted draft lowers to parts with offsets', async () => {
  // Test double for the declared seam; the real lowering lives in an adapter.
  const lower: LowerInput = (request) => ({ text: request.draft.text, parts: request.draft.parts ?? [] });
  const lowered = await lower({
    draft: { text: '/compact /review @/repo/src/app.ts #previous', parts },
    runtime,
    cwd: '/repo',
    commands: [{ name: 'compact', execution: 'server' }],
    skills: [skill],
  });

  assert.deepEqual(lowered.parts.map(partOffset), [0, 9, 17, 35]);
  assert.equal(lowered.text, '/compact /review @/repo/src/app.ts #previous');
  assert.equal(lowered.unsupported, undefined);
});

const genericItem: GenericExtensionItem = {
  kind: 'generic',
  id: 'lsp:typescript',
  title: 'TypeScript',
  subtitle: 'language server',
  status: 'running',
  enabled: true,
};

const knownSkillItem: ExtensionItem = { kind: 'skill', id: 'review', title: 'Review', skill };

const moduleView: ExtensionModuleView = {
  id: 'skills',
  label: 'Skills',
  kind: 'skills',
  items: [knownSkillItem, genericItem],
  actions: [{ id: 'toggle', target: 'item', writes: true }],
  source: 'runtime',
  generatedAt: '2026-12-01T00:00:00.000Z',
  stale: true,
  error: { code: 'inventory_stale', message: 'showing the last snapshot' },
};

function itemLabel(item: ExtensionItem): string {
  switch (item.kind) {
    case 'plugin':
      return item.title;
    case 'skill':
      return item.skill.name;
    case 'hook':
      return item.title;
    case 'mcp':
      return item.title;
    case 'generic':
      return `${item.providerKind ?? 'generic'}:${item.title}`;
    default:
      return assertNever(item);
  }
}

test('an unknown extension kind keeps a shape and stays discriminable', () => {
  assert.equal(itemLabel(genericItem), 'generic:TypeScript');
  assert.equal(itemLabel(knownSkillItem), 'review');
  assert.equal(moduleView.items.length, 2);
  assert.equal(moduleView.actions[0]?.target, 'item');
  assert.equal(moduleView.stale, true);

  // @ts-expect-error unknown kinds use the shaped fallback, never a bare object
  const bareItem: ExtensionItem = { kind: 'lsp', id: 'typescript', title: 'TypeScript' };
  void bareItem;
});
