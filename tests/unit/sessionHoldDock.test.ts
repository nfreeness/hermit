import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import type { SessionControl } from '@hermit/protocol';
import { controlIdentity, sessionHoldView } from '../../web/src/utils/sessionControl.ts';

const root = join(import.meta.dirname, '../..');
const dockSource = readFileSync(join(root, 'web/src/components/SessionHoldDock.tsx'), 'utf8');

const runningBackground: SessionControl = {
  holder: 'background',
  phase: 'running',
  action: 'stop',
  revision: 'rev-1',
  fork: { mode: 'last-completed-turn', token: 'tok-1' },
};

test('the dock renders the shared view model, phase and state markers', () => {
  assert.match(dockSource, /sessionHoldView\(control, \{ confirming, pending \}\)/);
  assert.match(dockSource, /className="session-hold-card" data-phase=\{view\.phase\} data-state=\{state\}/);
  assert.match(dockSource, /className="session-hold-copy"/);
  assert.match(dockSource, /className="session-hold-title">\{view\.title\}/);
  assert.match(dockSource, /className="session-hold-sub">\{view\.description\}/);
  assert.match(dockSource, /className="session-hold-actions"/);
  // Every state resets the inline confirmation when the server control changes.
  assert.match(dockSource, /const identity = controlIdentity\(control\)/);
  assert.match(
    dockSource,
    /useEffect\(\(\) => \{\s*setConfirming\(null\);\s*setForkBusy\(false\);\s*\}, \[identity\]\)/,
  );
  // A pending request closes confirm and shows the processing button instead.
  assert.match(dockSource, /if \(pending\) setConfirming\(null\)/);
  assert.match(dockSource, /const state = pending \? 'processing' : confirming \? 'confirm' : 'main'/);
});

test('the dock offers stop/release/confirm and fork with the shared tooltip only', () => {
  assert.match(dockSource, /if \(id === 'stop'\) \{\s*setConfirming\('stop'\)/);
  assert.match(dockSource, /if \(id === 'release'\) \{\s*setConfirming\('release'\)/);
  assert.match(dockSource, /if \(id === 'cancel'\) \{\s*setConfirming\(null\)/);
  assert.match(dockSource, /if \(id === 'confirm-stop'\) \{\s*setConfirming\(null\);\s*onStop\(\)/);
  assert.match(dockSource, /if \(id === 'confirm-release'\) \{\s*setConfirming\(null\);\s*onRelease\(\)/);
  assert.match(dockSource, /if \(id === 'fork'\) \{\s*const fork = view\.fork;\s*if \(!fork \|\| forkBusy\) return/);
  assert.match(dockSource, /import \{ Tip \} from '\.\/ui\/Tooltip'/);
  assert.match(dockSource, /<Tip key=\{action\.id\} text=\{view\.forkTooltip\} side="top" wide>/);
  // Fork renders only when the view model exposes a plan and tooltip.
  assert.match(dockSource, /if \(action\.id === 'fork' && view\.forkTooltip\)/);
  assert.doesNotMatch(dockSource, /\btitle=/);
  assert.match(dockSource, /\{action\.spinner && <span className="spinner" aria-hidden="true" \/>\}/);
  // Every dock action stays a secondary button; no solid primary fill inside the composer.
  assert.match(dockSource, /variant="ghost"/);
  assert.doesNotMatch(dockSource, /variant=\{action\.variant\}|danger-btn/);
});

test('the dock model strips fork actions from confirm and processing steps', () => {
  const confirming = sessionHoldView(runningBackground, { confirming: 'stop' });
  assert.equal(confirming.fork, null);
  assert.equal(confirming.forkTooltip, null);
  const processing = sessionHoldView(runningBackground, { pending: 'stop', confirming: 'stop' });
  assert.equal(processing.fork, null);
  assert.equal(processing.forkTooltip, null);
  assert.deepEqual(
    processing.actions.map((action) => action.id),
    ['processing'],
  );
  // A fork-only change still produces a different identity, resetting the dock.
  const next = { ...runningBackground, fork: { mode: 'full' as const, token: 'tok-2' } };
  assert.notEqual(controlIdentity(runningBackground), controlIdentity(next));
});
