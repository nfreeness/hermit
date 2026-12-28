import { useSyncExternalStore } from 'react';
import type { Item, SessionSummary } from '@hermit/protocol';
import type { EditAnchor, RunView, RunsState } from './runs';
import type { RunsDataSlice, RunsMetaIndex, RunStructure } from './runsStore';
import type { TranscriptMeta, TranscriptStructure } from './transcriptStore';
import type { LiveRowRef, ViewRow } from './rowDesc';
import { useClientStores } from './clientStoreContext';
import {
  runActivityChannel,
  runChannel,
  runIdForSessionChannel,
  runItemChannel,
  runMetaChannel,
  runStructureChannel,
  runsMetaIndexChannel,
  runsSliceChannel,
  sessionEntityChannel,
  sessionLiveRowsChannel,
  sessionOrderChannel,
  transcriptItemChannel,
  transcriptMetaChannel,
  transcriptOrderChannel,
  transcriptStructureChannel,
} from './clientStoreChannels';
import { viewRowChannel, viewRowsChannel } from './viewRowChannels';

/**
 * Fine-grained production hooks over the per-window client stores.
 *
 * Components subscribe to the smallest domain they render: one session row
 * reads its own entity, structural list consumers read the structure snapshot,
 * transcript rows read one item, and runs consumers read one slice/run/item.
 * An unrelated entity or slice update never notifies them and never
 * materializes a full array or top-level snapshot.
 */

export function useSessionEntity(id: string | null): SessionSummary | undefined {
  const { sessions } = useClientStores();
  const key = id ?? '';
  const channel = sessionEntityChannel(sessions, key);
  const value = useSyncExternalStore(channel.subscribe, channel.getSnapshot, channel.getSnapshot);
  return id ? value : undefined;
}

/**
 * Structure subscription without storing the materialized array in React
 * state: the hook's external-store value is the store's primitive epoch and
 * the array is read fresh during render. Keeping the array out of hook state
 * and props means an alternate fiber cannot hold the previous snapshot alive.
 */
export function useSessionStructureVersion(): number {
  const { sessions: store } = useClientStores();
  return useSyncExternalStore(store.subscribeStructure, store.getStructureEpoch, store.getStructureEpoch);
}

export function useSessionStructureSnapshot(): SessionSummary[] {
  useSessionStructureVersion();
  const { sessions: store } = useClientStores();
  return store.getStructureSnapshot();
}

export function useSessionOrderIds(): readonly string[] {
  const { sessions } = useClientStores();
  const channel = sessionOrderChannel(sessions);
  return useSyncExternalStore(channel.subscribe, channel.getSnapshot, channel.getSnapshot);
}

export function useTranscriptMeta(): TranscriptMeta | null {
  const { transcript } = useClientStores();
  const channel = transcriptMetaChannel(transcript);
  return useSyncExternalStore(channel.subscribe, channel.getSnapshot, channel.getSnapshot);
}

export function useTranscriptStructure(): TranscriptStructure | null {
  const { transcript } = useClientStores();
  const channel = transcriptStructureChannel(transcript);
  return useSyncExternalStore(channel.subscribe, channel.getSnapshot, channel.getSnapshot);
}

export function useRunsMetaIndex(): RunsMetaIndex {
  const { runs } = useClientStores();
  const channel = runsMetaIndexChannel(runs);
  return useSyncExternalStore(channel.subscribe, channel.getSnapshot, channel.getSnapshot);
}

/** Structural live rows for one session (latest run, or runs from an edit anchor). */
export function useSessionLiveRows(
  sessionId: string | null,
  runId: string | null,
  anchor: EditAnchor | null,
): readonly LiveRowRef[] {
  const { runs } = useClientStores();
  const channel = sessionLiveRowsChannel(runs, sessionId ?? '', runId, anchor);
  return useSyncExternalStore(channel.subscribe, channel.getSnapshot, channel.getSnapshot);
}

export function useRunStructure(runId: string | null): RunStructure | null {
  const { runs } = useClientStores();
  const channel = runStructureChannel(runs, runId ?? '');
  const value = useSyncExternalStore(channel.subscribe, channel.getSnapshot, channel.getSnapshot);
  return runId ? value : null;
}

export function useRunActivity(runId: string | null): string | null {
  const { runs } = useClientStores();
  const channel = runActivityChannel(runs, runId ?? '');
  const value = useSyncExternalStore(channel.subscribe, channel.getSnapshot, channel.getSnapshot);
  return runId ? value : null;
}

export function useSessionRunActivity(sessionId: string | null): string | null {
  const runId = useRunIdForSession(sessionId);
  return useRunActivity(runId ?? null);
}

export interface SessionRunSignal {
  /** A turn is being worked on (the run has not paused or ended). */
  activeTurn: boolean;
  /**
   * Live background tasks the runtime still owns for this session's run. An
   * ended run may keep them when its runtime leaves background work open.
   */
  backgroundTasks: number;
  /** A local send is in flight before the server knows the run. */
  sending: boolean;
}

const NO_RUN_SIGNAL: SessionRunSignal = Object.freeze({ activeTurn: false, backgroundTasks: 0, sending: false });

/**
 * Per-row run signal for the list's hover card: whether a turn is active and
 * how many background tasks are live. Subscribes to the run's metadata only,
 * so streamed tokens do not re-render the row for this.
 */
export function useSessionRunSignal(sessionId: string | null): SessionRunSignal {
  const runId = useRunIdForSession(sessionId);
  const meta = useRunMeta(runId ?? null);
  if (!meta) return NO_RUN_SIGNAL;
  const backgroundTasks = meta.backgroundTasks ?? 0;
  const activeTurn = !meta.ended && !meta.paused;
  const sending = meta.delivery === 'sending';
  if (!activeTurn && backgroundTasks === 0 && !sending) return NO_RUN_SIGNAL;
  return { activeTurn, backgroundTasks, sending };
}

/** One merged view row resolved to its current Item (per-row subscription). */
export function useViewRowItem(row: ViewRow | null, questionTools: ReadonlySet<string>): Item | undefined {
  const { transcript, runs } = useClientStores();
  const empty = useEmptyRow();
  const target = row ?? empty;
  const channel = viewRowChannel(transcript, runs, target, questionTools);
  const value = useSyncExternalStore(channel.subscribe, channel.getSnapshot, channel.getSnapshot);
  return row ? value : undefined;
}

/** A group of merged view rows (a turn) resolved to current Items. */
export function useViewRowItems(
  rows: readonly ViewRow[],
  questionTools: ReadonlySet<string>,
): readonly (Item | undefined)[] {
  const { transcript, runs } = useClientStores();
  const channel = viewRowsChannel(transcript, runs, rows, questionTools);
  return useSyncExternalStore(channel.subscribe, channel.getSnapshot, channel.getSnapshot);
}

let emptyRow: ViewRow | null = null;
function useEmptyRow(): ViewRow {
  if (!emptyRow) {
    emptyRow = {
      key: '',
      desc: {
        id: '',
        kind: 'notice',
        turnId: null,
        messageId: null,
        timestamp: null,
        local: false,
        text: null,
        toolUseId: null,
        questionSig: null,
        toolIds: [],
        otherBlocks: 0,
        hasImages: false,
      },
      detailId: null,
      liveRunId: null,
      liveItemId: null,
      merged: null,
    };
  }
  return emptyRow;
}

export function useTranscriptOrderIds(): readonly string[] {
  const { transcript } = useClientStores();
  const channel = transcriptOrderChannel(transcript);
  return useSyncExternalStore(channel.subscribe, channel.getSnapshot, channel.getSnapshot);
}

export function useTranscriptItem(id: string | null): Item | undefined {
  const { transcript } = useClientStores();
  const channel = transcriptItemChannel(transcript, id ?? '');
  const value = useSyncExternalStore(channel.subscribe, channel.getSnapshot, channel.getSnapshot);
  return id ? value : undefined;
}

export function useRunMeta(runId: string | null): Omit<RunView, 'items'> | undefined {
  const { runs } = useClientStores();
  const channel = runMetaChannel(runs, runId ?? '');
  const value = useSyncExternalStore(channel.subscribe, channel.getSnapshot, channel.getSnapshot);
  return runId ? value : undefined;
}

export function useRun(runId: string | null): RunView | undefined {
  const { runs } = useClientStores();
  const channel = runChannel(runs, runId ?? '');
  const value = useSyncExternalStore(channel.subscribe, channel.getSnapshot, channel.getSnapshot);
  return runId ? value : undefined;
}

export function useRunItem(runId: string | null, itemId: string | null): Item | undefined {
  const { runs } = useClientStores();
  const channel = runItemChannel(runs, runId ?? '', itemId ?? '');
  const value = useSyncExternalStore(channel.subscribe, channel.getSnapshot, channel.getSnapshot);
  return runId && itemId ? value : undefined;
}

export function useRunIdForSession(sessionId: string | null): string | undefined {
  const { runs } = useClientStores();
  const channel = runIdForSessionChannel(runs, sessionId ?? '');
  const value = useSyncExternalStore(channel.subscribe, channel.getSnapshot, channel.getSnapshot);
  return sessionId ? value : undefined;
}

export function useRunsSlice<S extends RunsDataSlice>(slice: S): RunsState[S] {
  const { runs } = useClientStores();
  const channel = runsSliceChannel(runs, slice);
  return useSyncExternalStore(channel.subscribe, channel.getSnapshot, channel.getSnapshot);
}
