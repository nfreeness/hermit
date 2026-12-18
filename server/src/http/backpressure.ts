import type { Response } from 'express';

/**
 * Backpressure waits for chunked responses.
 *
 * Express' compression middleware overrides `res.on('drain')` to forward the
 * listener to its zlib transform stream, but `res.once` / `res.off` still act
 * on the response object. Registering `res.once('drain', ...)` per chunk
 * therefore leaves one listener behind on the Brotli/Gzip stream every time
 * backpressure occurs and eventually triggers MaxListenersExceededWarning.
 * One shared listener per response (attached lazily and only once) avoids both
 * the leak and the warning while keeping the same backpressure semantics.
 */
interface DrainWaiter {
  resolve: () => void;
  reject: (error: Error) => void;
}

interface DrainState {
  waiters: Set<DrainWaiter>;
  listener: (() => void) | null;
  closed: boolean;
}

const drainStates = new WeakMap<Response, DrainState>();

export class DrainAbortedError extends Error {
  constructor(message = 'response drain aborted') {
    super(message);
    this.name = 'DrainAbortedError';
  }
}

function stateFor(res: Response): DrainState {
  const state = drainStates.get(res);
  if (state) return state;
  const created: DrainState = { waiters: new Set(), listener: null, closed: false };
  drainStates.set(res, created);
  return created;
}

function ensureListener(res: Response, state: DrainState): void {
  if (state.listener) return;
  state.listener = () => {
    const waiters = [...state.waiters];
    state.waiters.clear();
    for (const waiter of waiters) waiter.resolve();
  };
  res.on('drain', state.listener);
  res.once('close', () => {
    state.closed = true;
    const waiters = [...state.waiters];
    state.waiters.clear();
    for (const waiter of waiters) waiter.reject(new DrainAbortedError('response closed'));
  });
}

/** Resolve when the response can accept more bytes (or reject on abort). */
export function waitForDrain(res: Response, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(new DrainAbortedError());
  if (res.destroyed || res.writableEnded) return Promise.reject(new DrainAbortedError('response closed'));
  const state = stateFor(res);
  if (state.closed) return Promise.reject(new DrainAbortedError('response closed'));
  ensureListener(res, state);
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      state.waiters.delete(waiter);
      signal?.removeEventListener('abort', onAbort);
      reject(new DrainAbortedError());
    };
    const waiter: DrainWaiter = {
      resolve: () => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        resolve();
      },
      reject: (error) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        reject(error);
      },
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    state.waiters.add(waiter);
  });
}
