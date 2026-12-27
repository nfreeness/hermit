import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

/** The store reads the state directory at import time, so point it first. */
const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-devices-test-'));
process.env.HERMIT_STATE_DIR = stateDir;
process.env.HERMIT_CONFIG_FILE = path.join(stateDir, 'config.json');

const {
  DEVICES_FILE,
  addDevice,
  describeIdentity,
  describeUserAgent,
  sanitizeLabel,
  deviceById,
  labelFromUserAgent,
  listDevices,
  rememberDeviceOrigin,
  removeDevice,
  renameDevice,
  resolveDeviceToken,
  touchDevice,
} = await import('./devices.js');

test.after(async () => {
  // Device mutations queue best-effort audit lines asynchronously; let the
  // audit writer finish before removing the temporary state directory.
  const { flushAudit } = await import('./audit.js');
  await flushAudit();
  fs.rmSync(stateDir, { recursive: true, force: true });
});

test('a paired device resolves by its token and never stores the token', async () => {
  const added = await addDevice('iPhone · Safari');
  assert.ok(added);
  const { device, token } = added;
  assert.equal(device.label, 'iPhone · Safari');
  assert.equal((await resolveDeviceToken(token))?.id, device.id);
  assert.equal(await resolveDeviceToken('not-a-token'), null);

  const raw = fs.readFileSync(DEVICES_FILE, 'utf8');
  assert.equal(raw.includes(token), false, 'the token must not be written to disk');
  assert.match(raw, /"hash": "[0-9a-f]{64}"/);
});

test('the pairing label is frozen so a later agent change is not read as a rename', async () => {
  const added = await addDevice('iPhone · Safari', {
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Version/17.0 Mobile/15E148 Safari/604.1',
  });
  assert.ok(added);
  assert.equal(added.device.autoLabel, 'iPhone · Safari');
  // A later connection rewrites the stored user agent…
  await rememberDeviceOrigin(added.device.id, {
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Version/17.0 Safari/605.1.15',
  });
  // …but the default stays what pairing assigned, so the display can still
  // correct it without mistaking the device for one the owner renamed.
  assert.equal((await deviceById(added.device.id))?.autoLabel, 'iPhone · Safari');
});

test('each device gets its own key', async () => {
  const first = await addDevice('Mac · Chrome');
  const second = await addDevice('Android · Chrome');
  assert.ok(first && second);
  assert.notEqual(first.device.id, second.device.id);
  assert.notEqual(first.token, second.token);
  assert.equal((await resolveDeviceToken(first.token))?.id, first.device.id);
  assert.equal((await resolveDeviceToken(second.token))?.id, second.device.id);
});

test('rename keeps the key, refuses an empty label', async () => {
  const added = await addDevice('设备');
  assert.ok(added);
  const { device, token } = added;
  const renamed = await renameDevice(device.id, '  客厅的 iPad  ');
  assert.equal(renamed?.label, '客厅的 iPad');
  // The owner's choice is recorded as such, even if it happens to equal the
  // default text: a later agent change must not replace it.
  assert.equal(renamed?.renamed, true);
  assert.equal((await resolveDeviceToken(token))?.label, '客厅的 iPad');
  assert.equal(await renameDevice(device.id, '   '), null);
});

test('revoking removes exactly one key', async () => {
  const kept = await addDevice('keep');
  const gone = await addDevice('gone');
  assert.ok(kept && gone);
  assert.ok(await removeDevice(gone.device.id));
  assert.equal(await resolveDeviceToken(gone.token), null);
  assert.equal((await resolveDeviceToken(kept.token))?.id, kept.device.id);
  assert.equal(await removeDevice(gone.device.id), null);
});

test('a corrupt file fails closed instead of throwing', async () => {
  fs.writeFileSync(DEVICES_FILE, '{not json');
  assert.deepEqual(await listDevices(), []);
  // The next write repairs the file rather than failing forever.
  const repaired = await addDevice('after corruption');
  assert.ok(repaired);
  assert.equal((await deviceById(repaired.device.id))?.label, 'after corruption');
});

test('labels are single-line and bounded', async () => {
  assert.equal(sanitizeLabel('a\nb\tc'), 'a b c');
  assert.equal(sanitizeLabel('x'.repeat(100)).length, 40);
  // A right-to-left override must not let one device impersonate another.
  assert.equal(sanitizeLabel('Mac‮ · Chrome'), 'Mac · Chrome');
  assert.equal(sanitizeLabel('i​Phone'), 'i Phone');
});

test('pairing records where the device came from', async () => {
  const added = await addDevice('phone', {
    address: '100.101.102.103',
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Safari/604.1',
    local: false,
  });
  assert.ok(added);
  const stored = await deviceById(added.device.id);
  assert.equal(stored?.address, '100.101.102.103');
  assert.match(stored?.userAgent ?? '', /iPhone/);
  assert.equal(stored?.local, false);
});

test('a record written before the source was kept still loads', async () => {
  // The fields are additive: an older devices.json has no address or agent.
  const added = await addDevice('old');
  assert.ok(added);
  const file = JSON.parse(fs.readFileSync(DEVICES_FILE, 'utf8'));
  for (const device of file.devices) {
    delete device.address;
    delete device.userAgent;
    delete device.local;
  }
  fs.writeFileSync(DEVICES_FILE, JSON.stringify(file));
  const stored = await deviceById(added.device.id);
  assert.equal(stored?.address, null);
  assert.equal(stored?.userAgent, null);
  assert.equal(stored?.local, false);
});

test('a reconnect fills in what an older record never had', async () => {
  const added = await addDevice('old phone');
  assert.ok(added);
  const id = added.device.id;
  const file = JSON.parse(fs.readFileSync(DEVICES_FILE, 'utf8'));
  for (const device of file.devices) {
    if (device.id !== id) continue;
    device.address = null;
    device.userAgent = null;
    device.local = false;
  }
  fs.writeFileSync(DEVICES_FILE, JSON.stringify(file));

  await rememberDeviceOrigin(id, {
    address: '100.101.102.103',
    userAgent: 'Mozilla/5.0 (iPhone) Safari/604.1',
    local: false,
  });
  const stored = await deviceById(id);
  assert.equal(stored?.address, '100.101.102.103');
  assert.match(stored?.userAgent ?? '', /iPhone/);
});

test('a long-lived socket gets its last-seen time at close, not at open', async () => {
  const added = await addDevice('phone');
  assert.ok(added);
  const id = added.device.id;
  // Opening writes once and starts the per-device throttle.
  await touchDevice(id);

  // Pretend the socket has been open for an hour: that is the only stamp an
  // open-time write leaves behind.
  const file = JSON.parse(fs.readFileSync(DEVICES_FILE, 'utf8'));
  const hourAgo = new Date(Date.now() - 3_600_000).toISOString();
  for (const device of file.devices) if (device.id === id) device.lastSeenAt = hourAgo;
  fs.writeFileSync(DEVICES_FILE, JSON.stringify(file));

  // Closing passes a shorter floor, so the disconnect is what the list shows.
  await touchDevice(id, 0);
  const closedAt = (await deviceById(id))?.lastSeenAt ?? '';
  assert.ok(Date.now() - Date.parse(closedAt) < 5_000);
});

test('an iPad that calls itself a Mac is named by the tailnet', async () => {
  // iPadOS Safari requests desktop sites by default and sends this UA.
  const macSafari = describeUserAgent(
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.7.2 Safari/605.1.15',
  );
  assert.deepEqual(describeIdentity(macSafari, 'iOS'), {
    autoLabel: 'iPad · Safari',
    platform: 'iPad',
    browser: 'Safari',
  });
  // The tailnet is the tie-breaker, not a replacement: a real Mac stays a Mac.
  assert.equal(describeIdentity(macSafari, 'macos').autoLabel, 'Mac · Safari');
  assert.equal(describeIdentity(macSafari, null).autoLabel, 'Mac · Safari');
  // An iPhone UA already names itself; the peer OS adds nothing.
  const iphoneSafari = describeUserAgent(
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1',
  );
  assert.equal(describeIdentity(iphoneSafari, 'iOS').autoLabel, 'iPhone · Safari');
  assert.deepEqual(describeIdentity(null, 'iOS'), {
    autoLabel: '',
    platform: null,
    browser: null,
  });
});

test('user agents become a short, non-fingerprinting label', async () => {
  assert.equal(
    labelFromUserAgent(
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1',
    ),
    'iPhone · Safari',
  );
  assert.equal(
    labelFromUserAgent('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/130.0 Safari/537.36'),
    'Mac · Chrome',
  );
  assert.equal(labelFromUserAgent(null), '');
  // An agent neither part recognizes leaves the label empty for the client.
  assert.deepEqual(describeUserAgent('curl/8.7.1'), {
    platform: null,
    browser: null,
  });
  // The list shows the two parts beside the name when the owner renamed it.
  assert.deepEqual(
    describeUserAgent('Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 Chrome/130.0 Mobile Safari/537.36'),
    { platform: 'Android', browser: 'Chrome' },
  );
  // The native shells append their own token after the WebView's UA; the
  // device list should say "Hermit App", not Chrome or Safari.
  assert.deepEqual(
    describeUserAgent(
      'Mozilla/5.0 (Linux; Android 12; ALN-AL00) AppleWebKit/537.36 Chrome/114.0 Mobile Safari/537.36 HermitApp/0.1.0',
    ),
    { platform: 'Android', browser: 'Hermit App' },
  );
  assert.deepEqual(
    describeUserAgent(
      'Mozilla/5.0 (iPad; CPU OS 18_7 like Mac OS X) AppleWebKit/605.1.15 Safari/604.1 HermitApp/0.1.0',
    ),
    { platform: 'iPad', browser: 'Hermit App' },
  );
});

test('the app marker survives the stored user agent being cut short', async () => {
  // Chrome on the Mate 60 Pro WebView: long enough that the trailing marker
  // falls past the stored copy's limit.
  const ua =
    'Mozilla/5.0 (Linux; Android 12; ALN-AL00 Build/HUAWEIALN-AL00; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/114.0.5735.196 Mobile Safari/537.36 HermitApp/0.1.0';
  const added = await addDevice(labelFromUserAgent(ua), { userAgent: ua });
  assert.ok(added);
  // The diagnostic copy is truncated…
  assert.equal(added.device.userAgent?.includes('HermitApp/'), false);
  // …but the list reads the identity parsed from the full header.
  assert.deepEqual(describeIdentity(added.device, null), {
    autoLabel: 'Android · Hermit App',
    platform: 'Android',
    browser: 'Hermit App',
  });
});

test('a later connect refreshes identity from the full header, not the stored copy', async () => {
  const chrome =
    'Mozilla/5.0 (Linux; Android 12; ALN-AL00 Build/HUAWEIALN-AL00; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/114.0.5735.196 Mobile Safari/537.36';
  const added = await addDevice(labelFromUserAgent(chrome), { userAgent: chrome });
  assert.ok(added);
  assert.equal((await deviceById(added.device.id))?.browser, 'Chrome');

  await rememberDeviceOrigin(added.device.id, { userAgent: `${chrome} HermitApp/0.1.0` });
  const stored = await deviceById(added.device.id);
  assert.ok(stored);
  assert.equal(stored.userAgent?.includes('HermitApp/'), false);
  assert.deepEqual(describeIdentity(stored, null), {
    autoLabel: 'Android · Hermit App',
    platform: 'Android',
    browser: 'Hermit App',
  });
});

test('a record from before parsed identity falls back to its stored user agent', async () => {
  const ua = 'Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 Chrome/130.0 Mobile Safari/537.36';
  const added = await addDevice(labelFromUserAgent(ua), { userAgent: ua });
  assert.ok(added);
  // Simulate a file written before `platform` / `browser` existed.
  const file = JSON.parse(fs.readFileSync(DEVICES_FILE, 'utf8'));
  const record = file.devices.find((device: { id: string }) => device.id === added.device.id);
  delete record.platform;
  delete record.browser;
  fs.writeFileSync(DEVICES_FILE, JSON.stringify(file));

  const stored = await deviceById(added.device.id);
  assert.ok(stored);
  assert.equal(stored.platform, 'Android');
  assert.equal(stored.browser, 'Chrome');
  assert.equal(describeIdentity(stored, null).autoLabel, 'Android · Chrome');
});

test('a temporarily unreadable file is never replaced by one new device', async () => {
  const added = await addDevice('先存在的设备');
  assert.ok(added);
  const before = fs.readFileSync(DEVICES_FILE, 'utf8');

  // Force the next load past the mtime cache, then make the read fail the way
  // an ACL change or fd pressure would. `load()` returns an empty list for
  // that; saving it would erase every key on disk. The timestamp has to differ
  // from the write: same-millisecond utimes keeps the cache key and the test
  // would pass without ever reading the file.
  fs.chmodSync(DEVICES_FILE, 0o000);
  const later = new Date(Date.now() + 5_000);
  try {
    fs.utimesSync(DEVICES_FILE, later, later);
    await assert.rejects(() => addDevice('新设备'), /暂时无法加载/);
  } finally {
    fs.chmodSync(DEVICES_FILE, 0o600);
  }

  assert.equal(fs.readFileSync(DEVICES_FILE, 'utf8'), before);
  assert.equal((await resolveDeviceToken(added.token))?.id, added.device.id);
});

test('concurrent device mutations are serialized and none is lost', async () => {
  const added = await Promise.all([addDevice('c1'), addDevice('c2'), addDevice('c3')]);
  assert.ok(added.every((item) => item !== null));
  const listed = await listDevices();
  for (const item of added) {
    assert.ok(item);
    assert.ok(listed.some((device) => device.id === item.device.id));
  }
  const renamed = await Promise.all(
    added.map((item) => renameDevice(item!.device.id, `renamed-${item!.device.label}`)),
  );
  assert.ok(renamed.every((device) => device?.renamed === true));
  for (const item of added) await removeDevice(item!.device.id);
  assert.equal(
    (await listDevices()).some((device) => device.label.startsWith('renamed-c')),
    false,
  );
});
