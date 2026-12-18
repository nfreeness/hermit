/**
 * In-process FIFO queue for shared-file writers.
 *
 * The file lock in `withFileLock` orders writers across processes; this queue
 * orders them inside one process so concurrent requests do not spin on the
 * lock or interleave read-modify-write cycles. A task failure settles only its
 * own promise; later tasks still run in arrival order.
 */
export class SerialTaskQueue {
  private tail: Promise<unknown> = Promise.resolve();
  private waiting = 0;

  run<T>(task: () => T | Promise<T>): Promise<T> {
    this.waiting += 1;
    const result = this.tail.then(task, task);
    this.tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result.finally(() => {
      this.waiting -= 1;
    });
  }

  /** Test/diagnostics hook: tasks queued or running. */
  get pending(): number {
    return this.waiting;
  }
}
