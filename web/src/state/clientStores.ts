import { resetStoreStats, type StoreStats } from './clientStore';
import { clearClientStoreChannels } from './clientStoreChannels';
import { RunsStore } from './runsStore';
import { SessionListStore } from './sessionStore';
import { TranscriptStore } from './transcriptStore';

export interface ClientStoreOptions {
  /** Enable structural copy counters and WeakRef generation tracking. */
  stats?: boolean;
}

/** One window's client stores. Never shared between windows or globally. */
export interface ClientStores {
  sessions: SessionListStore;
  transcript: TranscriptStore;
  runs: RunsStore;
  dispose: () => void;
  resetStats: () => void;
}

export function createClientStores(options: ClientStoreOptions = {}): ClientStores {
  const stats = options.stats === true;
  const sessions = new SessionListStore({ stats });
  const transcript = new TranscriptStore({ stats });
  const runs = new RunsStore({ stats });
  let disposed = false;
  return {
    sessions,
    transcript,
    runs,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      clearClientStoreChannels(sessions);
      clearClientStoreChannels(transcript);
      clearClientStoreChannels(runs);
      sessions.dispose();
      transcript.dispose();
      runs.dispose();
    },
    resetStats: () => {
      resetStoreStats(sessions.stats);
      resetStoreStats(transcript.stats);
      resetStoreStats(runs.stats);
    },
  };
}

/** All stats objects owned by a store set (for tests / diagnostics). */
export function clientStoreStats(stores: ClientStores): StoreStats[] {
  return [stores.sessions.stats, stores.transcript.stats, stores.runs.stats].filter(
    (stats): stats is StoreStats => stats !== null,
  );
}
