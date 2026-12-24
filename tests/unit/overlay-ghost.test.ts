import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createGhostDisposer,
  createGhostRegistry,
  createGhostSlot,
  type GhostHandle,
  type OverlayGhostKind,
} from '../../web/src/components/ui/overlayGhost.ts';

function fakeHandle(kind: OverlayGhostKind, log: string[], name: string): GhostHandle & { disposed: number } {
  const handle = {
    kind,
    disposed: 0,
    dispose() {
      handle.disposed += 1;
      log.push(name);
    },
  };
  return handle;
}

test('a kind registry clears only older ghosts of that kind', () => {
  const log: string[] = [];
  const registry = createGhostRegistry();
  const dialog = fakeHandle('dialog', log, 'dialog');
  const popover = fakeHandle('popover', log, 'popover');
  const sheet = fakeHandle('sheet', log, 'sheet');
  registry.add(dialog);
  registry.add(popover);
  registry.add(sheet);
  assert.deepEqual(registry.live('dialog'), [dialog]);
  assert.deepEqual(registry.live('popover'), [popover]);
  assert.deepEqual(registry.live('sheet'), [sheet]);

  registry.clearKind('popover');
  assert.deepEqual(log, ['popover']);
  assert.equal(popover.disposed, 1);
  assert.equal(dialog.disposed, 0);
  assert.equal(sheet.disposed, 0);
  assert.deepEqual(registry.live('popover'), []);
  // Clearing an empty kind and clearing twice never calls dispose again.
  registry.clearKind('popover');
  assert.deepEqual(log, ['popover']);

  registry.release(dialog);
  registry.clearKind('dialog');
  assert.equal(dialog.disposed, 0);
  assert.equal(sheet.disposed, 0);
});

test('a slot clears its own ghost and same-kind ghosts on setup, leaving other kinds alone', () => {
  const log: string[] = [];
  const registry = createGhostRegistry();
  const oldDialog = fakeHandle('dialog', log, 'old-dialog');
  registry.add(oldDialog);
  const oldPopover = fakeHandle('popover', log, 'old-popover');
  registry.add(oldPopover);

  const slot = createGhostSlot(registry, 'dialog');
  slot.reset();
  assert.deepEqual(log, ['old-dialog']);
  assert.equal(oldPopover.disposed, 0);
  assert.deepEqual(registry.live('popover'), [oldPopover]);

  const own = fakeHandle('dialog', log, 'own');
  slot.attach(own);
  assert.equal(slot.current(), own);
  assert.deepEqual(registry.live('dialog'), [own]);

  // StrictMode-style second setup clears the slot's own ghost before reuse.
  slot.reset();
  assert.equal(own.disposed, 1);
  assert.deepEqual(registry.live('dialog'), []);
  assert.equal(slot.current(), null);
  assert.equal(oldPopover.disposed, 0);

  // Repeated unmount cleanup (attach(null) or repeated dispose) is harmless.
  slot.attach(null);
  slot.disposeOwn();
  assert.deepEqual(log, ['old-dialog', 'own']);
});

test('the cleanup disposer runs cancel, clearTimer and remove at most once', () => {
  const calls: string[] = [];
  const dispose = createGhostDisposer({
    cancel: () => calls.push('cancel'),
    clearTimer: () => calls.push('clearTimer'),
    remove: () => calls.push('remove'),
  });
  dispose();
  dispose();
  dispose();
  assert.deepEqual(calls, ['cancel', 'clearTimer', 'remove']);

  // A dispose step that throws is contained: the rest still run, and repeat
  // calls never run anything again.
  let cancels = 0;
  let timers = 0;
  let removes = 0;
  const throwing = createGhostDisposer({
    cancel: () => {
      cancels += 1;
      throw new Error('already cancelled');
    },
    clearTimer: () => {
      timers += 1;
    },
    remove: () => {
      removes += 1;
    },
  });
  assert.doesNotThrow(() => throwing());
  assert.doesNotThrow(() => throwing());
  assert.equal(cancels, 1);
  assert.equal(timers, 1);
  assert.equal(removes, 1);
});
