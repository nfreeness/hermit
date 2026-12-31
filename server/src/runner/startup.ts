/**
 * Boot gate for the Runner outbox.
 *
 * The outbox consumer must not be created (it touches the generation's outbox
 * files) and no drain handler may run before the single-instance guard passed
 * and state initialization completed (`initializeAppState` starts the
 * external-state watcher). Index marks the gate ready only after both, and
 * starts the consumer from the listen callback so an early call can never
 * read or write runner state ahead of boot.
 */
export class OutboxBootGate {
  private ready = false;
  private pending: Array<() => void> = [];

  isReady(): boolean {
    return this.ready;
  }

  /** Marks guard + state initialization complete and runs queued starts. */
  markReady(): void {
    if (this.ready) return;
    this.ready = true;
    const starts = this.pending;
    this.pending = [];
    for (const start of starts) start();
  }

  /**
   * Registers the outbox start. Runs immediately when boot is ready,
   * otherwise it waits for `markReady()`.
   */
  start(startOutbox: () => void): void {
    if (this.ready) {
      startOutbox();
      return;
    }
    this.pending.push(startOutbox);
  }
}
