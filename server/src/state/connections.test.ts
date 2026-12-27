import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

// connections.ts audits remote opens/closes; keep those lines out of ~/.hermit-ai.
const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-connections-test-'));
process.env.HERMIT_STATE_DIR = stateDir;

const {
  closeConnection,
  deviceConnections,
  hasVisibleViewer,
  isLiveConnection,
  onlineDevices,
  openConnection,
  setConnectionFocused,
  setConnectionViewing,
  setConnectionVisible,
  visibleDevices,
} = await import('./connections.js');
const { addDevice, deviceById, labelFromUserAgent } = await import('./devices.js');

test.after(async () => {
  const { flushAudit } = await import('./audit.js');
  await flushAudit();
  fs.rmSync(stateDir, { recursive: true, force: true });
});

async function waitForDevice(
  id: string,
  matches: (device: Awaited<ReturnType<typeof deviceById>>) => boolean,
): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (matches(await deviceById(id))) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`device ${id} was not persisted in time`);
}

test('a connection is registered while it is live', () => {
  const record = openConnection({
    kind: 'chat',
    deviceId: 'dev_live',
    address: '203.0.113.7',
    local: false,
    userAgent: 'phone',
  });

  const listed = deviceConnections('dev_live');
  assert.equal(listed.length, 1);
  assert.equal(listed[0]?.address, '203.0.113.7');
  assert.equal(listed[0]?.kind, 'chat');
  assert.equal(isLiveConnection(record), true);

  closeConnection(record);
  assert.equal(deviceConnections('dev_live').length, 0);
  // The hub still holds the socket until its close frame lands; a record that
  // left the registry must already refuse messages.
  assert.equal(isLiveConnection(record), false);
});

test('a connect updates the device identity from the full user agent', async () => {
  // The trailing marker falls past the 160-character copy kept on the device
  // record, so parsing the stored copy would read "Chrome" forever.
  const chrome =
    'Mozilla/5.0 (Linux; Android 12; ALN-AL00 Build/HUAWEIALN-AL00; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/114.0.5735.196 Mobile Safari/537.36';
  const added = await addDevice(labelFromUserAgent(chrome), { userAgent: chrome });
  assert.ok(added);
  assert.equal((await deviceById(added.device.id))?.browser, 'Chrome');

  const record = openConnection({
    kind: 'chat',
    deviceId: added.device.id,
    address: '203.0.113.7',
    local: false,
    userAgent: `${chrome} HermitApp/0.1.0`,
  });

  await waitForDevice(added.device.id, (device) => device?.browser === 'Hermit App');
  const device = await deviceById(added.device.id);
  assert.equal(device?.browser, 'Hermit App');
  assert.equal(device?.userAgent?.includes('HermitApp/'), false);
  closeConnection(record);
});

test('a backgrounded page is online but not in use', () => {
  const record = openConnection({
    kind: 'chat',
    deviceId: 'dev_background',
    address: '203.0.113.9',
    local: false,
    userAgent: 'phone',
  });

  // A socket that just opened counts as in front until the page says otherwise.
  assert.equal(visibleDevices().has('dev_background'), true);

  // Locked phone: the socket lives on, so the device is still online.
  setConnectionVisible(record, false);
  assert.equal(onlineDevices().has('dev_background'), true);
  assert.equal(visibleDevices().has('dev_background'), false);

  setConnectionVisible(record, true);
  assert.equal(visibleDevices().has('dev_background'), true);

  closeConnection(record);
  assert.equal(onlineDevices().has('dev_background'), false);
});

test('a viewer only counts while its page is visible and on that conversation', () => {
  const record = openConnection({
    kind: 'chat',
    address: null,
    local: true,
    userAgent: 'laptop',
  });

  setConnectionViewing(record, 'session-a');
  assert.equal(hasVisibleViewer('session-a'), true);
  assert.equal(hasVisibleViewer('session-b'), false);

  setConnectionVisible(record, false);
  assert.equal(hasVisibleViewer('session-a'), false);

  setConnectionVisible(record, true);
  setConnectionViewing(record, 'session-b');
  assert.equal(hasVisibleViewer('session-a'), false);
  assert.equal(hasVisibleViewer('session-b'), true);

  // A visible window that lost focus is still subscribed, but it is no longer
  // reading the conversation: a finished turn must still become unread.
  setConnectionFocused(record, false);
  assert.equal(hasVisibleViewer('session-b'), false);
  setConnectionFocused(record, true);
  assert.equal(hasVisibleViewer('session-b'), true);

  closeConnection(record);
  assert.equal(hasVisibleViewer('session-b'), false);
});

test('a socket that stopped answering is not a viewer', () => {
  const record = openConnection({
    kind: 'chat',
    address: null,
    local: true,
    userAgent: 'phone',
  });
  setConnectionViewing(record, 'session-c');
  assert.equal(hasVisibleViewer('session-c'), true);

  // The hub keeps a silent socket for 70s; during that window it cannot be
  // treated as someone reading the conversation.
  record.lastSeen = Date.now() - 70_001;
  assert.equal(hasVisibleViewer('session-c'), false);

  closeConnection(record);
});

test('the registry stays bounded and closes what it evicts', () => {
  const closed: string[] = [];
  openConnection({
    kind: 'terminal',
    deviceId: 'dev_oldest',
    address: '203.0.113.7',
    local: false,
    userAgent: null,
    close: () => closed.push('oldest'),
  });
  // One more than the cap, all from the same device: its own oldest socket is
  // the one that has to go.
  for (let index = 0; index < 200; index += 1) {
    openConnection({
      kind: 'chat',
      deviceId: 'dev_oldest',
      address: '203.0.113.7',
      local: false,
      userAgent: null,
    });
  }

  assert.deepEqual(closed, ['oldest']);
  assert.equal(deviceConnections('dev_oldest').length, 200);
  for (const record of deviceConnections('dev_oldest')) closeConnection(record);
});

test('a flood from one device does not evict another device', () => {
  const kept = openConnection({
    kind: 'terminal',
    deviceId: 'dev_keep',
    address: '203.0.113.8',
    local: false,
    userAgent: null,
  });
  for (let index = 0; index < 200; index += 1) {
    openConnection({
      kind: 'chat',
      deviceId: 'dev_flood',
      address: '203.0.113.9',
      local: false,
      userAgent: null,
    });
  }

  // The newcomer's own sockets pay for the flood (one of them is evicted to
  // stay at the cap); the older device keeps its session and its shell.
  assert.equal(deviceConnections('dev_keep').length, 1);
  assert.equal(deviceConnections('dev_flood').length, 199);

  closeConnection(kept);
  for (const record of deviceConnections('dev_flood')) closeConnection(record);
});
