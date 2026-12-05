import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  switchDefault,
  switchDefaultLabel,
  switchDefaultTip,
  switchShowsOn,
  switchUnsetLabel,
} from '../../web/src/components/settings/switch-defaults.ts';

const SETTINGS_SOURCE = new URL('../../web/src/components/settings/claude-code/schema.ts', import.meta.url);

/** Switches the CLI enables when the key is absent from every settings file. */
const DEFAULT_ON = [
  'alwaysThinkingEnabled',
  'attribution.sessionUrl',
  'autoCompactEnabled',
  'autoContinueAtUsageLimit',
  'autoMemoryEnabled',
  'autoScrollEnabled',
  'awaySummaryEnabled',
  'emojiCompletionEnabled',
  'fileCheckpointingEnabled',
  'idleCompaction',
  'includeCoAuthoredBy',
  'includeGitInstructions',
  'precomputeCompactionEnabled',
  'promptSuggestionEnabled',
  'remoteTools.allowUnattendedServing',
  'respectGitignore',
  'respondToBashCommands',
  'sandbox.allowUnsandboxedCommands',
  'showTurnDuration',
  'spinnerTipsEnabled',
  'switchModelsOnFlag',
  'terminalProgressBarEnabled',
  'terminalTitleFromRename',
  'todoFeatureEnabled',
  'totalTokensReminderAfterUserTurn',
  'useAutoModeDuringPlan',
  'wheelScrollAccelerationEnabled',
  'workflowKeywordTriggerEnabled',
].sort();

/** Switches whose default follows the account, plan, install or a server flag. */
const DEFAULT_DYNAMIC = [
  'autoDreamEnabled',
  'bashEditDiffEnabled',
  'channelsEnabled',
  'doneMeansMerged',
  'enableArtifact',
  'enableWorkflows',
  'remoteControlAtStartup',
  'showThinkingSummaries',
  'syncClaudeAiPlugins',
  'syncClaudeAiSkills',
].sort();

function annotatedSwitches(): { on: string[]; dynamic: string[]; both: string[] } {
  const source = readFileSync(SETTINGS_SOURCE, 'utf8');
  const keyAt: { key: string; at: number }[] = [];
  const re = /key: '([^']+)'/g;
  for (;;) {
    const match = re.exec(source);
    if (!match) break;
    keyAt.push({ key: match[1], at: match.index });
  }

  const on: string[] = [];
  const dynamic: string[] = [];
  const both: string[] = [];
  for (let i = 0; i < keyAt.length; i++) {
    const chunk = source.slice(keyAt[i].at, keyAt[i + 1]?.at ?? source.length);
    if (!/type: 'switch'/.test(chunk)) continue;
    const isOn = /defaultOn: true/.test(chunk);
    const isDynamic = /defaultDynamic: true/.test(chunk);
    if (isOn) on.push(keyAt[i].key);
    if (isDynamic) dynamic.push(keyAt[i].key);
    if (isOn && isDynamic) both.push(keyAt[i].key);
  }
  return { on: on.sort(), dynamic: dynamic.sort(), both };
}

test('switchDefault: explicit flags win, dynamic beats on', () => {
  assert.equal(switchDefault({ type: 'switch' }), 'off');
  assert.equal(switchDefault({ type: 'switch', defaultOn: true }), 'on');
  assert.equal(switchDefault({ type: 'switch', defaultDynamic: true }), 'dynamic');
  assert.equal(switchDefault({ type: 'switch', defaultOn: true, defaultDynamic: true }), 'dynamic');
});

test('switchShowsOn only claims on for a plain default-on switch', () => {
  assert.equal(switchShowsOn({ type: 'switch', defaultOn: true }), true);
  assert.equal(switchShowsOn({ type: 'switch', defaultDynamic: true }), false);
  assert.equal(switchShowsOn({ type: 'switch' }), false);
});

test('labels and tooltips describe an absent key, not a saved value', () => {
  assert.equal(switchDefaultLabel('on'), '默认开启');
  assert.equal(switchDefaultLabel('off'), '默认关闭');
  assert.equal(switchDefaultLabel('dynamic'), '未设置');
  const tip = switchDefaultTip('on');
  assert.match(tip, /Claude Code 原生默认/);
  assert.match(tip, /写入当前范围/);
  assert.equal(switchDefaultTip('off'), tip);
  const dynamicTip = switchDefaultTip('dynamic');
  assert.match(dynamicTip, /由账号决定/);
  assert.match(dynamicTip, /显式开启/);
  assert.notEqual(dynamicTip, tip);
  assert.equal(switchUnsetLabel({ type: 'switch', defaultOn: true }), '未设置（默认开启）');
  assert.equal(switchUnsetLabel({ type: 'switch' }), '未设置（默认关闭）');
  assert.equal(switchUnsetLabel({ type: 'switch', defaultDynamic: true }), '未设置（默认跟随账号）');
});

test('every switch in the settings page is annotated with its native default', () => {
  const { on, dynamic, both } = annotatedSwitches();
  assert.deepEqual(both, [], 'a switch must not be both default-on and dynamic');
  assert.deepEqual(on, DEFAULT_ON);
  assert.deepEqual(dynamic, DEFAULT_DYNAMIC);
});
