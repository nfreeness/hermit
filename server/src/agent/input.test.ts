import assert from 'node:assert/strict';
import test from 'node:test';
import type { CommandInfo, LowerInputRequest, SkillRef } from '@hermit/protocol';
import { formatSessionReferenceMention } from '@hermit/protocol/session-reference';
import { localCommandName, lowerComposerInput } from './input.js';
import { registerHarness, runtimeInfoFor } from './registry.js';

function declare(
  backend: 'claude-code' | 'codex' | 'test-runtime',
  features: string[],
  input: LowerInputRequest['runtime']['input'],
  goalControl?: 'slash' | 'native',
): void {
  registerHarness({
    backend,
    features,
    ...(goalControl ? { goalControl } : {}),
    builtinPrompts: [{ id: 'none', kind: 'none' }],
    input,
    availability: () => ({ available: true }),
    startRun: () => {
      throw new Error('not used');
    },
    transcript: {} as never,
    scan: () => ({ files: [], unreadableDirs: new Set<string>(), readable: true }),
    rootReadable: () => true,
    hasSession: () => false,
    transcriptFile: () => null,
  } as never);
}

const codexInput = {
  command: 'leading-slash' as const,
  skill: { sigil: '$' as const, leadingOnly: false, multiple: 'all' as const, fidelity: 'native-item' as const },
  file: { reference: 'at-path' as const, injectsContent: false, spaces: 'quoted' as const },
  session: { injection: 'prompt-context' as const, channel: 'user-text' },
  nativeAliases: ['$'],
};
const claudeInput = {
  command: 'leading-slash' as const,
  skill: { sigil: '/' as const, leadingOnly: true, multiple: 'first' as const, fidelity: 'text-token' as const },
  file: { reference: 'at-path' as const, injectsContent: true, spaces: 'quoted' as const },
  session: { injection: 'prompt-context' as const, channel: 'UserPromptSubmit' },
};

declare('codex', ['compact'], codexInput, 'native');
declare('claude-code', ['compact', 'goal'], claudeInput);

const skills: SkillRef[] = [
  { name: 'alpha', path: '/skills/alpha/SKILL.md', enabled: true },
  { name: 'beta', path: '/skills/beta/SKILL.md', enabled: true },
];
const commands: CommandInfo[] = [{ name: 'compact' }, { name: 'goal' }];

function lower(backend: 'claude-code' | 'codex', text: string, parts?: LowerInputRequest['draft']['parts']) {
  return lowerComposerInput({
    draft: { text, ...(parts ? { parts } : {}) },
    runtime: runtimeInfoFor(backend),
    cwd: '/work',
    sessionId: null,
    commands,
    skills,
  });
}

test('an unknown slash command stays ordinary text', () => {
  const result = lower('codex', '/does-not-exist 解释一下');
  assert.equal(result.text, '/does-not-exist 解释一下');
  assert.deepEqual(result.parts, []);
  assert.equal(result.unsupported, undefined);
});

test('Codex receives every skill as a structured part', () => {
  const result = lower('codex', '/alpha /beta 比较这两个技能');
  assert.deepEqual(
    result.parts.filter((part) => part.kind === 'skill').map((part) => part.name),
    ['alpha', 'beta'],
  );
  // A native item replaces the token, so the runtime does not resolve the same
  // name twice. The transcript rebuilds the sigils from the parts.
  assert.equal(result.text, '比较这两个技能');
});

test('the Codex $ alias is resolved and removed, with word boundaries', () => {
  const resolved = lower('codex', 'use $alpha here');
  assert.equal(resolved.text, 'use  here');
  assert.deepEqual(
    resolved.parts.map((part) => (part.kind === 'skill' ? `${part.name}@${part.path}` : part.kind)),
    ['alpha@/skills/alpha/SKILL.md'],
  );

  const home = lower('codex', 'echo $HOME and $5');
  assert.equal(home.text, 'echo $HOME and $5');
  assert.deepEqual(home.parts, []);
});

test('$ is never a Claude Code sigil', () => {
  const result = lower('claude-code', '$alpha do this');
  assert.deepEqual(result.parts, []);
  assert.equal(result.text, '$alpha do this');
});

test('Claude keeps only the first skill, as its profile declares', () => {
  const result = lower('claude-code', '/alpha /beta 做两件事');
  assert.deepEqual(
    result.parts.filter((part) => part.kind === 'skill').map((part) => part.name),
    ['alpha'],
  );
  assert.equal(result.text, '/alpha /beta 做两件事');
});

test('files and session mentions are recognized without rewriting the text', () => {
  const mention = formatSessionReferenceMention({ sessionId: 'sess-1', label: '另一个会话' });
  const text = `@notes.txt ${mention} 看看 @folder/file.md`;
  const result = lower('claude-code', text);
  assert.equal(result.text, text);
  assert.deepEqual(
    result.parts.map((part) => part.kind),
    ['file', 'session', 'file'],
  );
  const session = result.parts.find((part) => part.kind === 'session');
  assert.equal(session && session.kind === 'session' ? session.sessionId : null, 'sess-1');
});

test('the same @ path declaration means no inline content on Codex', () => {
  const codex = lower('codex', '@notes.txt read it');
  const claude = lower('claude-code', '@notes.txt read it');
  assert.equal(codex.parts[0]?.kind, 'file');
  assert.equal(claude.parts[0]?.kind, 'file');
  // The profile carries the difference; the token itself is identical.
  assert.equal(runtimeInfoFor('codex').input.file.injectsContent, false);
  assert.equal(runtimeInfoFor('claude-code').input.file.injectsContent, true);
});

test('a file token ends where the shared grammar ends', () => {
  const result = lower('claude-code', '看 @src/app.ts，然后改');
  assert.equal(result.text, '看 @src/app.ts，然后改');
  const file = result.parts.find((part) => part.kind === 'file');
  assert.deepEqual(file, { kind: 'file', path: 'src/app.ts', start: 2, end: 13 });
});

test('a command the runtime cannot execute is reported, not sent as text', () => {
  const result = lower('codex', '/goal 测试通过');
  assert.equal(result.unsupported?.code, 'goal_unsupported');
});

test('a bare goal command is refused before it reaches the model or the CLI', () => {
  // A goal setter needs a condition on both runtimes: native would hand the
  // command to the model, and the transcript-reading CLI would only print its
  // current status. This catches the command typed by hand or sent around the UI.
  declare('codex', ['compact', 'goal'], codexInput, 'native');
  assert.equal(lower('codex', '/goal').unsupported?.code, 'goal_condition_missing');
  assert.equal(lower('codex', '/goal   ').unsupported?.code, 'goal_condition_missing');
  assert.equal(lower('codex', '/goal resume').unsupported, undefined);
  assert.equal(lower('codex', '/goal 修复登录').unsupported, undefined);
  assert.equal(lower('claude-code', '/goal').unsupported?.code, 'goal_condition_missing');
  assert.equal(lower('claude-code', '  /goal  ').unsupported?.code, 'goal_condition_missing');
  assert.equal(lower('claude-code', '/goal\t\n').unsupported?.code, 'goal_condition_missing');
  assert.equal(lower('claude-code', '/goal clear').unsupported, undefined);
  assert.equal(lower('claude-code', '/goal 修复登录').unsupported, undefined);
  // Ordinary messages that merely mention `/goal` are not the command.
  assert.equal(lower('claude-code', '请解释 /goal 的用法').unsupported, undefined);
  assert.equal(lower('claude-code', '/goals 看看').unsupported, undefined);
});

test('only a real local command is recognized by name', () => {
  assert.equal(localCommandName('/goal 修复登录'), 'goal');
  assert.equal(localCommandName('  /compact 保留公开接口'), 'compact');
  assert.equal(localCommandName('/goal'), 'goal');
  assert.equal(localCommandName('/goals'), null);
  assert.equal(localCommandName('/humanizer 看看'), null);
  assert.equal(localCommandName('请 /goal 修复'), null);
});

test('client parts are trusted but still checked against the inventory', () => {
  const result = lower('codex', '$alpha 做这件事', [
    { kind: 'skill', name: 'alpha', start: 0, end: 6 },
    { kind: 'skill', name: 'ghost', start: 0, end: 6 },
  ]);
  assert.deepEqual(
    result.parts.filter((part) => part.kind === 'skill').map((part) => part.name),
    ['alpha'],
  );
  // The client's offset is used to remove the sigil from the native-item text.
  assert.equal(result.text, '做这件事');
});
