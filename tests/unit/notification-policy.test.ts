import assert from 'node:assert/strict';
import test from 'node:test';
import { decideNotification } from '../../desktop/electron/notificationPolicy.ts';

const base = {
  allowSound: true,
  allowSystem: true,
  force: false,
  front: false,
  watching: false,
};

test('a background app gets both the chime and the native toast', () => {
  assert.deepEqual(decideNotification(base), { sound: true, system: true });
});

test('a front window reading the conversation gets nothing', () => {
  assert.deepEqual(decideNotification({ ...base, front: true, watching: true }), {
    sound: false,
    system: false,
  });
});

test('a front window elsewhere still gets the chime but no toast', () => {
  assert.deepEqual(decideNotification({ ...base, front: true }), {
    sound: true,
    system: false,
  });
});

test('an app hidden to the tray is not a front window', () => {
  // The regression this guards: main used a focused-window helper that falls
  // back to a remembered window, so a hidden app looked focused forever.
  assert.deepEqual(decideNotification({ ...base, front: false, watching: false }), {
    sound: true,
    system: true,
  });
});

test('permission and sound switches are honoured', () => {
  assert.deepEqual(decideNotification({ ...base, allowSystem: false }), {
    sound: true,
    system: false,
  });
  assert.deepEqual(decideNotification({ ...base, allowSound: false }), {
    sound: false,
    system: true,
  });
});

test('a forced test notification ignores focus', () => {
  assert.deepEqual(decideNotification({ ...base, force: true, front: true, watching: true }), {
    sound: true,
    system: true,
  });
  assert.deepEqual(
    decideNotification({
      ...base,
      force: true,
      front: true,
      watching: true,
      allowSound: false,
      allowSystem: false,
    }),
    { sound: false, system: false },
  );
});
