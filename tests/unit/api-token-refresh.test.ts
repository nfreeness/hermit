import assert from 'node:assert/strict';
import test from 'node:test';

// api.ts reads `window.hermitDesktop` at call time; the Node test supplies a
// minimal shell bridge in place of a browser window.
const scope = globalThis as unknown as Record<string, unknown>;
const previousWindow = scope.window;

interface ShellState {
  token: string;
  refresh: () => string;
}
let shell: ShellState = { token: '', refresh: () => '' };

Reflect.set(globalThis, 'window', {
  get hermitDesktop() {
    return {
      getToken: () => shell.token,
      refreshToken: () => shell.refresh(),
    };
  },
});

const { getToken, onTokenChange, refreshDesktopToken, setToken } = await import('../../web/src/api.ts');

test.after(() => {
  if (previousWindow === undefined) Reflect.deleteProperty(globalThis, 'window');
  else Reflect.set(globalThis, 'window', previousWindow);
});

test('refreshDesktopToken notifies after a rotation and listeners see the new token', () => {
  let notified = 0;
  let tokenInListener = '';
  onTokenChange(() => {
    notified += 1;
    tokenInListener = getToken();
  });
  shell = { token: 'old-token', refresh: () => '' };
  shell.refresh = () => {
    shell.token = 'new-token';
    return 'new-token';
  };
  const beforeNotify = notified;
  assert.equal(refreshDesktopToken(), 'new-token');
  assert.equal(notified, beforeNotify + 1);
  assert.equal(tokenInListener, 'new-token', 'the previous token was read before the shell rotated');
  assert.equal(getToken(), 'new-token');
});

test('refreshDesktopToken stays quiet when the token is unchanged or empty', () => {
  let notified = 0;
  const listener = () => {
    notified += 1;
  };
  onTokenChange(listener);
  const baseline = notified;

  shell = { token: 'same', refresh: () => 'same' };
  assert.equal(refreshDesktopToken(), 'same');
  assert.equal(notified, baseline);

  shell = { token: 'old', refresh: () => '' };
  assert.equal(refreshDesktopToken(), null);
  assert.equal(notified, baseline + 1, 'losing a token is a change');

  // Now the old token is already empty; an empty read is no change.
  shell = { token: '', refresh: () => '' };
  // Clear any desktop override left by nothing above; getToken() is ''.
  assert.equal(getToken(), '');
  assert.equal(refreshDesktopToken(), null);
  assert.equal(notified, baseline + 1);
});

test('refreshDesktopToken returns null without notifying when the shell throws', () => {
  let notified = 0;
  const listener = () => {
    notified += 1;
  };
  onTokenChange(listener);
  const baseline = notified;
  shell = {
    token: 'kept',
    refresh: () => {
      throw new Error('key file unreadable');
    },
  };
  assert.equal(refreshDesktopToken(), null);
  assert.equal(notified, baseline);
  assert.equal(getToken(), 'kept');
});

test('setToken through the desktop bridge notifies only on change and sets the window override', () => {
  let notified = 0;
  const listener = () => {
    notified += 1;
  };
  onTokenChange(listener);
  const baseline = notified;
  shell = { token: 'shell-token', refresh: () => 'shell-token' };
  assert.equal(getToken(), 'shell-token');

  assert.equal(setToken('paired-token'), true);
  assert.equal(notified, baseline + 1);
  assert.equal(getToken(), 'paired-token', 'the window override wins over the shell key');

  assert.equal(setToken('paired-token'), true);
  assert.equal(notified, baseline + 1, 'same value does not notify');

  assert.equal(setToken(''), true);
  assert.equal(notified, baseline + 2);
  assert.equal(getToken(), '');
});
