import assert from 'node:assert/strict';
import test from 'node:test';
import type { AccountPreferences, ConfigRecoveryInfo, DeviceDefaults, Preferences } from '@hermit/protocol';
import { PreferenceSync, type PreferenceSyncHost } from '../../web/src/state/preferenceSync.ts';

function prefs(revision: number, extra: Partial<Preferences> = {}): Preferences {
  return { preferencesRevision: revision, preferencesEpoch: 'e1', ...extra };
}

function account(extra: Partial<AccountPreferences> = {}): AccountPreferences {
  return {
    preferencesRevision: 5,
    preferencesEpoch: 'e1',
    sessionSortMode: 'updated',
    pinnedOrder: [],
    ...extra,
  };
}

class FakeHost implements PreferenceSyncHost {
  account: AccountPreferences | null = null;
  devices: DeviceDefaults[] = [];
  configRecovery: ConfigRecoveryInfo | null = null;
  errors: string[] = [];
  refreshSessionsCalls = 0;
  fetchPreferences: () => Promise<Preferences> = async () => prefs(5);

  commitAccount(next: AccountPreferences | null): void {
    this.account = next;
  }
  adoptDeviceDefaults(device: DeviceDefaults): void {
    this.devices.push(device);
  }
  setConfigRecovery(next: ConfigRecoveryInfo | null): void {
    this.configRecovery = next;
  }
  reportError(message: string): void {
    this.errors.push(message);
  }
  refreshSessions(): void {
    this.refreshSessionsCalls += 1;
  }
}

async function flush(turns = 4): Promise<void> {
  for (let i = 0; i < turns; i += 1) await Promise.resolve();
}

test('a failure refetch at the same revision still rolls back the optimistic edit', async () => {
  const host = new FakeHost();
  const baseline = account();
  host.fetchPreferences = async () => prefs(5, { sessionSortMode: 'updated', pinnedOrder: [] });
  const sync = new PreferenceSync(host);
  sync.applyServerPreferences(baseline);
  assert.deepEqual(host.account, baseline);

  const ticket = sync.beginPreferenceWrite({
    optimistic: (current) => (current ? { ...current, sessionSortMode: 'manual', pinnedOrder: ['moved'] } : current),
  });
  sync.refreshPreferencesOnFailure(ticket);
  sync.endPreferenceWrite(ticket);
  assert.equal(host.account?.sessionSortMode, 'manual', 'optimistic edit applies immediately');
  await flush();

  assert.equal(host.account?.sessionSortMode, 'updated', 'same-revision refetch is authoritative');
  assert.deepEqual(host.account?.pinnedOrder, []);
  assert.deepEqual(host.account, baseline);
});

test('write failure plus failed preference refetch restores the pre-write account', async () => {
  const host = new FakeHost();
  const baseline = account();
  host.fetchPreferences = async () => {
    throw new Error('preferences unavailable');
  };
  const sync = new PreferenceSync(host);
  sync.applyServerPreferences(baseline);

  const result = await sync.runPreferenceWrite({
    request: async () => {
      throw new Error('write failed');
    },
    optimistic: (current) => (current ? { ...current, sessionSortMode: 'manual' } : current),
    failureMessage: null,
  });
  assert.equal(result.ok, false);
  assert.deepEqual(host.account, baseline, 'rollback must use the snapshot captured before the optimistic edit');
  assert.deepEqual(host.errors, []);
});

test('write failure with a same-revision refetch rolls back to the server snapshot', async () => {
  const host = new FakeHost();
  const baseline = account();
  host.fetchPreferences = async () => prefs(5, { sessionSortMode: 'updated', pinnedOrder: [] });
  const sync = new PreferenceSync(host);
  sync.applyServerPreferences(baseline);

  const result = await sync.runPreferenceWrite({
    request: async () => {
      throw new Error('write failed');
    },
    optimistic: (current) => (current ? { ...current, pinnedOrder: ['s1'] } : current),
    failureMessage: null,
  });
  assert.equal(result.ok, false);
  assert.deepEqual(host.account, baseline);
});

test('a failed session preference refetch restores the baseline captured before the optimistic write', async () => {
  const host = new FakeHost();
  const baseline = account();
  host.fetchPreferences = async () => {
    throw new Error('offline');
  };
  const sync = new PreferenceSync(host);
  sync.applyServerPreferences(baseline);

  const ticket = sync.beginPreferenceWrite({
    optimistic: (current) =>
      current
        ? {
            ...current,
            pinnedOrder: [],
            sidebarSections: [{ id: 's', name: 'S', sessionIds: ['moved'] }],
          }
        : current,
  });
  sync.refreshPreferencesOnFailure(ticket);
  sync.endPreferenceWrite(ticket);
  await flush();

  assert.deepEqual(host.account, baseline);
});

test('a failure snapshot is deferred while a newer optimistic write owns the UI', async () => {
  const host = new FakeHost();
  const baseline = account();
  host.fetchPreferences = async () => prefs(5, { sessionSortMode: 'updated' });
  const sync = new PreferenceSync(host);
  sync.applyServerPreferences(baseline);

  const first = sync.beginPreferenceWrite({
    optimistic: (current) => (current ? { ...current, sessionSortMode: 'manual' } : current),
  });
  const second = sync.beginPreferenceWrite({
    optimistic: (current) => (current ? { ...current, sessionSortMode: 'manual', pinnedOrder: ['newest'] } : current),
  });
  sync.refreshPreferencesOnFailure(first);
  sync.endPreferenceWrite(first);
  await flush();
  assert.equal(host.account?.sessionSortMode, 'manual', 'newer optimistic edit stays visible');
  assert.deepEqual(host.account?.pinnedOrder, ['newest']);

  sync.settlePreferenceWrite(second, prefs(6, { sessionSortMode: 'manual', pinnedOrder: ['newest'] }));
  sync.endPreferenceWrite(second);
  assert.equal(host.account?.preferencesRevision, 6);
  assert.deepEqual(host.account?.pinnedOrder, ['newest']);
});

test('a failure refetch that lands after a newer write settled still rolls back', async () => {
  const host = new FakeHost();
  let resolveFetch!: (value: Preferences) => void;
  host.fetchPreferences = () =>
    new Promise<Preferences>((resolve) => {
      resolveFetch = resolve;
    });
  const sync = new PreferenceSync(host);
  sync.applyServerPreferences(account());

  const failed = sync.beginPreferenceWrite({
    optimistic: (current) => (current ? { ...current, sessionSortMode: 'manual' } : current),
  });
  sync.refreshPreferencesOnFailure(failed);
  sync.endPreferenceWrite(failed);
  // A later ticket opens and closes before the failed ticket's refetch lands.
  const other = sync.beginPreferenceWrite();
  sync.endPreferenceWrite(other);
  resolveFetch(prefs(5, { sessionSortMode: 'updated', pinnedOrder: [] }));
  await flush();

  assert.equal(host.account?.sessionSortMode, 'updated');
});

test('a rejected refetch keeps a higher-revision snapshot flushed when the ticket ends', async () => {
  const host = new FakeHost();
  let rejectFetch!: (error: Error) => void;
  host.fetchPreferences = () =>
    new Promise<Preferences>((_resolve, reject) => {
      rejectFetch = reject;
    });
  const sync = new PreferenceSync(host);
  sync.applyServerPreferences(account());

  const ticket = sync.beginPreferenceWrite({
    optimistic: (current) => (current ? { ...current, sessionSortMode: 'manual' } : current),
  });
  // Another window's snapshot arrives while pending and stays deferred.
  const remote = prefs(6, { sessionSortMode: 'updated', pinnedOrder: ['remote'] });
  sync.applyServerPreferences(remote, 'external');
  sync.refreshPreferencesOnFailure(ticket);
  sync.endPreferenceWrite(ticket);
  // Ending the ticket flushes the deferred snapshot before the refetch rejects.
  assert.equal(host.account?.preferencesRevision, 6);
  assert.deepEqual(host.account?.pinnedOrder, ['remote']);

  rejectFetch(new Error('offline'));
  await flush();
  assert.equal(host.account?.preferencesRevision, 6, 'rejected refetch must not roll back a newer snapshot');
  assert.deepEqual(host.account?.pinnedOrder, ['remote']);
});

test('a rejected refetch keeps an external snapshot applied after the ticket ended', async () => {
  const host = new FakeHost();
  let rejectFetch!: (error: Error) => void;
  host.fetchPreferences = () =>
    new Promise<Preferences>((_resolve, reject) => {
      rejectFetch = reject;
    });
  const sync = new PreferenceSync(host);
  sync.applyServerPreferences(account());

  const ticket = sync.beginPreferenceWrite({
    optimistic: (current) => (current ? { ...current, sessionSortMode: 'manual' } : current),
  });
  sync.refreshPreferencesOnFailure(ticket);
  sync.endPreferenceWrite(ticket);
  const remote = prefs(6, { sessionSortMode: 'updated', pinnedOrder: ['remote'] });
  sync.applyServerPreferences(remote, 'external');
  assert.equal(host.account?.preferencesRevision, 6);

  rejectFetch(new Error('offline'));
  await flush();
  assert.equal(host.account?.preferencesRevision, 6);
  assert.deepEqual(host.account?.pinnedOrder, ['remote']);
});

test('two failed optimistic writes with failed refetches return to the server-confirmed baseline', async () => {
  const host = new FakeHost();
  const baseline = account();
  host.fetchPreferences = async () => {
    throw new Error('offline');
  };
  const sync = new PreferenceSync(host);
  sync.applyServerPreferences(baseline);

  const first = sync.beginPreferenceWrite({
    optimistic: (current) => (current ? { ...current, sessionSortMode: 'manual' } : current),
  });
  const second = sync.beginPreferenceWrite({
    optimistic: (current) => (current ? { ...current, pinnedOrder: ['moved'] } : current),
  });
  sync.refreshPreferencesOnFailure(first);
  sync.endPreferenceWrite(first);
  sync.refreshPreferencesOnFailure(second);
  sync.endPreferenceWrite(second);
  assert.equal(host.account?.sessionSortMode, 'manual');
  assert.deepEqual(host.account?.pinnedOrder, ['moved']);

  await flush();
  assert.deepEqual(host.account, baseline, 'rollback must not restore the other failed optimistic edit');
});

test('a finished passive ticket does not block the failed optimistic rollback', async () => {
  const host = new FakeHost();
  const baseline = account();
  host.fetchPreferences = async () => {
    throw new Error('offline');
  };
  const sync = new PreferenceSync(host);
  sync.applyServerPreferences(baseline);

  const failed = sync.beginPreferenceWrite({
    optimistic: (current) => (current ? { ...current, sessionSortMode: 'manual' } : current),
  });
  sync.refreshPreferencesOnFailure(failed);
  sync.endPreferenceWrite(failed);
  // A passive ticket such as remembering the permission mode advances seq.
  const passive = sync.beginPreferenceWrite();
  sync.endPreferenceWrite(passive);
  await flush();

  assert.deepEqual(host.account, baseline);
});

test('a rejected refetch does not roll back over a newer optimistic write in flight', async () => {
  const host = new FakeHost();
  let rejectFetch!: (error: Error) => void;
  host.fetchPreferences = () =>
    new Promise<Preferences>((_resolve, reject) => {
      rejectFetch = reject;
    });
  const sync = new PreferenceSync(host);
  sync.applyServerPreferences(account());

  const first = sync.beginPreferenceWrite({
    optimistic: (current) => (current ? { ...current, sessionSortMode: 'manual' } : current),
  });
  const second = sync.beginPreferenceWrite({
    optimistic: (current) => (current ? { ...current, pinnedOrder: ['moved'] } : current),
  });
  sync.refreshPreferencesOnFailure(first);
  sync.endPreferenceWrite(first);
  rejectFetch(new Error('offline'));
  await flush();
  assert.equal(host.account?.sessionSortMode, 'manual', 'newer optimistic edit stays visible');
  assert.deepEqual(host.account?.pinnedOrder, ['moved']);

  sync.settlePreferenceWrite(second, prefs(6, { sessionSortMode: 'updated', pinnedOrder: ['moved'] }));
  sync.endPreferenceWrite(second);
  assert.equal(host.account?.preferencesRevision, 6);
  assert.deepEqual(host.account?.pinnedOrder, ['moved']);
});
