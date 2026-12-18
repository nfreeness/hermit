import type { Item } from '@hermit/protocol';
import type { SnapshotChannel } from './clientStoreChannels';
import type { RunsStore } from './runsStore';
import type { TranscriptStore } from './transcriptStore';
import { resolveViewRowItem, type ViewRow } from './rowDesc';

/**
 * Subscription channel for one or more merged view rows.
 *
 * Each row subscribes only to the transcript item and run item that supply its
 * content. The snapshot resolves each row once and keeps the previous array and
 * resolved item references while its source items are unchanged, so a token
 * delta on one row never touches any other row and never re-runs the merge for
 * unchanged rows.
 */
interface RowCacheEntry {
  detail: Item | undefined;
  live: Item | undefined;
  resolved: Item | undefined;
  questionTools: ReadonlySet<string>;
}

const compositeChannels = new WeakMap<
  object,
  {
    transcript: TranscriptStore;
    runs: RunsStore;
    questionTools: ReadonlySet<string>;
    channel: SnapshotChannel<(Item | undefined)[]>;
  }
>();

export function viewRowsChannel(
  transcript: TranscriptStore,
  runs: RunsStore,
  rows: readonly ViewRow[],
  questionTools: ReadonlySet<string>,
): SnapshotChannel<(Item | undefined)[]> {
  const existing = compositeChannels.get(rows);
  if (
    existing &&
    existing.transcript === transcript &&
    existing.runs === runs &&
    existing.questionTools === questionTools
  ) {
    return existing.channel;
  }
  const entries: RowCacheEntry[] = new Array(rows.length);
  let snapshot: (Item | undefined)[] | null = null;
  const channel: SnapshotChannel<(Item | undefined)[]> = {
    subscribe: (listener) => {
      const offs: Array<() => void> = [];
      for (const row of rows) {
        if (row.detailId) offs.push(transcript.subscribeItem(row.detailId, listener));
        if (row.liveRunId && row.liveItemId) offs.push(runs.subscribeItem(row.liveRunId, row.liveItemId, listener));
      }
      return () => {
        for (const off of offs) off();
      };
    },
    getSnapshot: () => {
      let changed = snapshot === null;
      for (let i = 0; i < rows.length; i += 1) {
        const row = rows[i] as ViewRow;
        const detail = row.detailId ? transcript.getItem(row.detailId) : undefined;
        const live = row.liveRunId && row.liveItemId ? runs.getItem(row.liveRunId, row.liveItemId) : undefined;
        const cached = entries[i];
        if (cached && cached.detail === detail && cached.live === live && cached.questionTools === questionTools) {
          continue;
        }
        const resolved = resolveViewRowItem(row, detail, live, questionTools);
        entries[i] = { detail, live, resolved, questionTools };
        changed = true;
      }
      if (changed || snapshot === null) {
        snapshot = entries.map((entry) => entry.resolved);
      }
      return snapshot;
    },
  };
  compositeChannels.set(rows, { transcript, runs, questionTools, channel });
  return channel;
}

const singleChannels = new WeakMap<
  ViewRow,
  {
    transcript: TranscriptStore;
    runs: RunsStore;
    questionTools: ReadonlySet<string>;
    channel: SnapshotChannel<Item | undefined>;
  }
>();

/** Subscription channel for one row (single-row host components). */
export function viewRowChannel(
  transcript: TranscriptStore,
  runs: RunsStore,
  row: ViewRow,
  questionTools: ReadonlySet<string>,
): SnapshotChannel<Item | undefined> {
  const existing = singleChannels.get(row);
  if (
    existing &&
    existing.transcript === transcript &&
    existing.runs === runs &&
    existing.questionTools === questionTools
  ) {
    return existing.channel;
  }
  let snapshot: Item | undefined = undefined;
  let hasSnapshot = false;
  let cachedDetail: Item | undefined;
  let cachedLive: Item | undefined;
  const channel: SnapshotChannel<Item | undefined> = {
    subscribe: (listener) => {
      const offs: Array<() => void> = [];
      if (row.detailId) offs.push(transcript.subscribeItem(row.detailId, listener));
      if (row.liveRunId && row.liveItemId) offs.push(runs.subscribeItem(row.liveRunId, row.liveItemId, listener));
      return () => {
        for (const off of offs) off();
      };
    },
    getSnapshot: () => {
      const detail = row.detailId ? transcript.getItem(row.detailId) : undefined;
      const live = row.liveRunId && row.liveItemId ? runs.getItem(row.liveRunId, row.liveItemId) : undefined;
      if (hasSnapshot && detail === cachedDetail && live === cachedLive) return snapshot;
      cachedDetail = detail;
      cachedLive = live;
      snapshot = resolveViewRowItem(row, detail, live, questionTools);
      hasSnapshot = true;
      return snapshot;
    },
  };
  singleChannels.set(row, { transcript, runs, questionTools, channel });
  return channel;
}
