import assert from 'node:assert/strict';
import test from 'node:test';
import {
  isPersistentAllow,
  permissionAskMeta,
  persistedAllowUpdates,
  sanitizePermissionReason,
} from './permission-ask.js';

const rule = { type: 'addRules', behavior: 'allow', destination: 'session' };

test('an ask with a suggested rule keeps the persistent allow choice', () => {
  assert.equal(permissionAskMeta({ suggestions: [rule] }).canPersistAllow, true);
  assert.equal(permissionAskMeta({ suggestions: [rule], suppressAlwaysAllowRule: false }).canPersistAllow, true);
});

test('a bypass-immune safety check never offers a persistent allow', () => {
  // The dangerous-removal ask that reaches the host despite bypassPermissions:
  // no suggested rule, and the CLI marks the reason as a safety check.
  const meta = permissionAskMeta({
    suggestions: [],
    decisionReasonType: 'safetyCheck',
    decisionReason: 'Dangerous rm operation not ruled out',
  });
  assert.equal(meta.canPersistAllow, false);
  assert.equal(meta.decisionReason, 'Dangerous rm operation not ruled out');
});

test('the safety-check type alone suppresses the choice even with suggestions', () => {
  assert.equal(permissionAskMeta({ suggestions: [rule], decisionReasonType: 'safetyCheck' }).canPersistAllow, false);
});

test('a compound ask whose reason text comes from a nested check suppresses the choice', () => {
  // The wire type stays `subcommandResults` when a safety check is nested; the
  // wrapper has no text of its own, so a reason means a nested check produced it.
  assert.equal(
    permissionAskMeta({
      suggestions: [rule],
      decisionReasonType: 'subcommandResults',
      decisionReason: 'This command uses the `&` background operator',
    }).canPersistAllow,
    false,
  );
  // Without nested text there is nothing to be cautious about.
  assert.equal(
    permissionAskMeta({ suggestions: [rule], decisionReasonType: 'subcommandResults' }).canPersistAllow,
    true,
  );
  // Only ANSI in the reason is not nested text either.
  assert.equal(
    permissionAskMeta({
      suggestions: [rule],
      decisionReasonType: 'subcommandResults',
      decisionReason: '\u001b[31m\u001b[0m',
    }).canPersistAllow,
    true,
  );
});

test('a nested outside-reads check suppresses the choice without any reason text', () => {
  assert.equal(
    permissionAskMeta({ suggestions: [rule], decisionReasonCode: 'outside_reads_blocked' }).canPersistAllow,
    false,
  );
});

test('an organization ask ceiling cannot be lifted by a persisted rule', () => {
  assert.equal(
    permissionAskMeta({ suggestions: [rule], decisionReasonCode: 'org_ask_ceiling' }).canPersistAllow,
    false,
  );
});

test('an ask that forbids a broader rule suppresses the choice', () => {
  assert.equal(permissionAskMeta({ suggestions: [rule], suppressAlwaysAllowRule: true }).canPersistAllow, false);
});

test('no suggestions means nothing to persist, matching the CLI', () => {
  assert.equal(permissionAskMeta({}).canPersistAllow, false);
  assert.equal(permissionAskMeta({ suggestions: undefined }).canPersistAllow, false);
  assert.equal(permissionAskMeta({ suggestions: 'nope' }).canPersistAllow, false);
});

test('the reason is cleaned and omitted when there is none', () => {
  assert.deepEqual(permissionAskMeta({ suggestions: [] }), { canPersistAllow: false });
  assert.equal(sanitizePermissionReason('\u001b[31mDangerous\u001b[0m rm\noperation '), 'Dangerous rm\noperation');
  assert.equal(sanitizePermissionReason('  \u0007  '), '');
  assert.equal(sanitizePermissionReason(undefined), '');
  assert.equal(sanitizePermissionReason({ text: 'not a string' }), '');
});

test('C1 controls, bidi marks and a dangling escape never reach the card', () => {
  assert.equal(sanitizePermissionReason('a\u009bb\u202ec\u2066d\u200be'), 'abcde');
  assert.equal(sanitizePermissionReason('left\u001b'), 'left');
  assert.equal(sanitizePermissionReason('osc \u001b]8;;http://x'), 'osc');
  assert.equal(sanitizePermissionReason('c1 \u009d0;title\u009c done'), 'c1  done');
  assert.equal(sanitizePermissionReason('c1 \u009d0;title'), 'c1');
});

test('a long reason is truncated by code point, not by UTF-16 unit', () => {
  const reason = sanitizePermissionReason('x'.repeat(700));
  assert.equal(Array.from(reason).length, 601);
  assert.ok(reason.endsWith('…'));

  const emoji = sanitizePermissionReason('🙂'.repeat(700));
  assert.equal(Array.from(emoji).length, 601);
  assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(emoji));
});

test('the persistent choice is named by where its rule would land', () => {
  const ruleAt = (destination: string) => ({ ...rule, destination });
  assert.equal(permissionAskMeta({ suggestions: [ruleAt('session')] }).persistScope, 'session');
  assert.equal(permissionAskMeta({ suggestions: [ruleAt('localSettings')] }).persistScope, 'project');
  assert.equal(permissionAskMeta({ suggestions: [ruleAt('projectSettings')] }).persistScope, 'project');
  assert.equal(permissionAskMeta({ suggestions: [ruleAt('userSettings')] }).persistScope, 'user');
  // A mixed set takes the widest scope it would write.
  assert.equal(permissionAskMeta({ suggestions: [ruleAt('session'), ruleAt('userSettings')] }).persistScope, 'user');
  // Session- and CLI-scoped rules are not written to disk, so on their own
  // they still last only this session.
  assert.equal(permissionAskMeta({ suggestions: [ruleAt('cliArg')] }).persistScope, 'session');
  assert.equal(permissionAskMeta({ suggestions: [ruleAt('session'), ruleAt('cliArg')] }).persistScope, 'session');
  assert.equal(permissionAskMeta({ suggestions: [{ type: 'addRules', behavior: 'allow' }] }).persistScope, 'session');
  assert.equal(permissionAskMeta({ suggestions: [ruleAt('session')] }).canPersistAllow, true);
  // No persistent choice means no scope for the card to name.
  assert.equal(
    permissionAskMeta({ suggestions: [ruleAt('session')], decisionReasonType: 'safetyCheck' }).persistScope,
    undefined,
  );
});

test('the answer path only writes rules the card offered', () => {
  assert.equal(persistedAllowUpdates(false, true, [rule]), undefined);
  assert.equal(persistedAllowUpdates(true, false, [rule]), undefined);
  assert.equal(persistedAllowUpdates(true, true, undefined), undefined);
  assert.equal(persistedAllowUpdates(true, true, []), undefined);
  assert.deepEqual(persistedAllowUpdates(true, true, [rule]), [rule]);
});

test('suggestions that only tighten permissions never offer a persistent allow', () => {
  const update = (type: string, behavior?: string) => ({
    type,
    behavior,
    destination: 'projectSettings',
  });
  assert.equal(permissionAskMeta({ suggestions: [update('addRules', 'deny')] }).canPersistAllow, false);
  assert.equal(permissionAskMeta({ suggestions: [update('removeRules', 'allow')] }).canPersistAllow, false);
  assert.equal(permissionAskMeta({ suggestions: [update('removeDirectories')] }).canPersistAllow, false);
  // Removing a deny rule grants access, so it is a valid persistent choice.
  assert.equal(permissionAskMeta({ suggestions: [update('removeRules', 'deny')] }).canPersistAllow, true);
  // A mix still has a grant, and the grant names the scope.
  const mixed = permissionAskMeta({
    suggestions: [update('addRules', 'allow'), update('addRules', 'deny')],
  });
  assert.equal(mixed.canPersistAllow, true);
  assert.equal(mixed.persistScope, 'project');
});

test('the recorded classification follows where the rule lands', () => {
  const at = (destination: string) => ({ type: 'addRules', behavior: 'allow', destination });
  assert.equal(isPersistentAllow(undefined), false);
  assert.equal(isPersistentAllow([]), false);
  assert.equal(isPersistentAllow(['nope']), false);
  assert.equal(isPersistentAllow([at('session')]), false);
  assert.equal(isPersistentAllow([at('cliArg')]), false);
  assert.equal(isPersistentAllow([at('localSettings')]), true);
  assert.equal(isPersistentAllow([at('session'), at('userSettings')]), true);
});

test('every Unicode format character is stripped, including ALM and soft hyphen', () => {
  assert.equal(sanitizePermissionReason(`a\u061cb\u00adc\u180ed\u2061e\u{e0001}f`), 'abcdef');
});

test('truncation stops at a grapheme boundary', () => {
  const accent = `e\u0301`;
  const reason = sanitizePermissionReason(accent.repeat(700));
  const points = Array.from(reason);
  assert.equal(points.length, 601);
  assert.equal(points.at(-2), `\u0301`);
  assert.equal(points.at(-1), '…');
});

test('the tightening filter matches the CLI for every update type', () => {
  const update = (type: string, behavior?: string) => ({
    type,
    behavior,
    destination: 'session',
  });
  // Not tightening: replaceRules counts whatever its behavior, and setMode /
  // addDirectories / unknown types count too.
  assert.equal(permissionAskMeta({ suggestions: [update('replaceRules', 'deny')] }).canPersistAllow, true);
  assert.equal(permissionAskMeta({ suggestions: [update('replaceRules')] }).canPersistAllow, true);
  assert.equal(permissionAskMeta({ suggestions: [update('setMode')] }).canPersistAllow, true);
  assert.equal(permissionAskMeta({ suggestions: [update('addDirectories')] }).canPersistAllow, true);
  assert.equal(permissionAskMeta({ suggestions: [update('mystery')] }).canPersistAllow, true);
});

test('a tightening update does not make a session grant permanent', () => {
  const at = (destination: string, behavior: string) => ({
    type: 'addRules',
    behavior,
    destination,
  });
  // The card says "this session" (only the grant is a session rule), so the
  // deny rule that lands in user settings must not flip the classification.
  assert.equal(isPersistentAllow([at('session', 'allow'), at('userSettings', 'deny')]), false);
  // A persistent grant still wins.
  assert.equal(isPersistentAllow([at('userSettings', 'allow'), at('session', 'deny')]), true);
  assert.equal(isPersistentAllow([{ type: 'addRules' }]), false);
  assert.equal(isPersistentAllow([null]), false);
});
