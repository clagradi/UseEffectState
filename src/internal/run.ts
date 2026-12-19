import type { EffectTaskCleanup, EffectTaskScope } from '../types';
import { abortReasonOf, createAbortError } from './errors';

/** The largest delay `setTimeout` supports before it overflows and fires immediately. */
const MAX_TIMEOUT = 2_147_483_647;

/** The abort reason of every run's signal: identifiable across runtimes and polyfills. */
const RUN_ENDED = 'The effect run ended.';

export interface Run {
  readonly scope: EffectTaskScope;
  readonly signal: AbortSignal;
  /** False as soon as the owner replaces the run, even before passive cleanup. */
  isActive(): boolean;
  /**
   * Registers a cleanup. Cleanups run in reverse registration order (LIFO) when
   * the run is disposed; registering after disposal runs the cleanup at once.
   */
  addCleanup(cleanup: EffectTaskCleanup): void;
  /**
   * Observe the task's promise until it settles or times out. Always deliver
   * late values (a task may return a cleanup), but only report current errors.
   */
  observe<T>(
    promise: PromiseLike<T>,
    timeoutMs: number | undefined,
    fulfill: (value: T) => void,
    reject: (error: unknown) => void
  ): void;
  /** Ends the run: marks it inactive, aborts the signal, then runs the cleanups. Idempotent. */
  dispose(): void;
}

export function isPromiseLike<T>(value: unknown): value is PromiseLike<T> {
  return (
    value !== null &&
    (typeof value === 'object' || typeof value === 'function') &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

const noop = (): void => undefined;

/** Chain long delays. At most one timer is live, even between chunks. */
function schedule(ms: number, done: () => void): () => void {
  let timer: ReturnType<typeof setTimeout>;
  const next = (): void => {
    const delay = Math.min(ms, MAX_TIMEOUT);
    ms -= delay;
    timer = setTimeout(ms > 0 ? next : done, delay);
  };
  next();
  return () => clearTimeout(timer);
}

/**
 * Creates one run of a task: its own AbortController, cleanup stack and the
 * scope object handed to user code. Framework-agnostic; the hooks decide when
 * a run starts and when it is disposed.
 *
 * @param reportCleanupError receives errors thrown by cleanups (never swallowed).
 * @param isCurrent whether the committed owner still asks for this run.
 */
export function createRun(
  runId: number,
  reportCleanupError: (error: unknown) => void,
  isCurrent: () => boolean = () => true
): Run {
  const controller = new AbortController();
  const signal = controller.signal;
  // One entry per registration, so the same function can be registered twice.
  const cleanups: Array<{ fn: EffectTaskCleanup }> = [];
  let disposed = false;

  const isActive = (): boolean => !disposed && isCurrent();

  const runCleanup = (cleanup: EffectTaskCleanup): void => {
    try {
      const output: unknown = cleanup();
      if (isPromiseLike(output)) {
        // A void-returning callback may still be async. Disposal stays synchronous,
        // while a later rejection follows the same error path as a thrown cleanup.
        Promise.resolve(output).catch(reportCleanupError);
      }
    } catch (error) {
      reportCleanupError(error);
    }
  };

  const onCleanup = (cleanup: EffectTaskCleanup): (() => void) => {
    if (typeof cleanup !== 'function') {
      return noop;
    }

    if (disposed) {
      runCleanup(cleanup);
      return noop;
    }

    const entry = { fn: cleanup };
    cleanups.push(entry);

    // Runs the cleanup now (at most once) and unregisters it. Returning it from a
    // concise task (`({ onCleanup }) => onCleanup(fn)`) therefore still runs fn
    // exactly once when the run ends.
    return () => {
      const index = cleanups.indexOf(entry);
      if (index !== -1) {
        cleanups.splice(index, 1);
        runCleanup(cleanup);
      }
    };
  };

  const dispose = (reason?: Error): void => {
    if (disposed) {
      return;
    }

    disposed = true;
    controller.abort(reason ?? createAbortError(RUN_ENDED));

    while (cleanups.length > 0) {
      runCleanup((cleanups.pop() as { fn: EffectTaskCleanup }).fn);
    }
  };

  const observe: Run['observe'] = (output, timeoutMs, fulfill, reject) => {
    const promise = Promise.resolve(output);
    let clear = noop;

    if (timeoutMs !== undefined && timeoutMs > 0 && Number.isFinite(timeoutMs)) {
      // The timer belongs only to async setup. On settlement, unregister it
      // without disposing the resources the task successfully established.
      clear = onCleanup(
        schedule(timeoutMs, () => {
          if (!isActive()) return;
          const error = new Error(`The effect task timed out after ${timeoutMs} ms.`);
          error.name = 'TimeoutError';
          dispose(error);
          // A cleanup can synchronously unmount or replace this owner.
          if (isCurrent()) reject(error);
        })
      );
    }

    promise.then(
      (value) => {
        clear();
        fulfill(value);
      },
      (error: unknown) => {
        clear();
        if (isActive()) reject(error);
      }
    );
  };

  const sleep = (ms: number): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      if (signal.aborted) {
        reject(abortReasonOf(signal));
        return;
      }

      const delay = Math.max(Number(ms) || 0, 0);
      const finish = (): void => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      };
      const clear = delay === Infinity ? noop : schedule(delay, finish);
      const onAbort = (): void => {
        clear();
        reject(abortReasonOf(signal));
      };

      signal.addEventListener('abort', onAbort, { once: true });
    });

  const scope: EffectTaskScope = {
    signal,
    runId,
    isActive,
    commit: (fn) => {
      if (isActive()) {
        fn();
      }
    },
    onCleanup,
    sleep
  };

  return {
    scope,
    signal,
    isActive,
    addCleanup: (cleanup) => {
      onCleanup(cleanup);
    },
    observe,
    dispose
  };
}
