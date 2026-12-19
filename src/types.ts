/**
 * The dependency array of the hooks: compared item by item with `Object.is`,
 * like `useEffect`'s. Same shape as React's `DependencyList`, declared here so
 * the published types do not depend on `@types/react`.
 */
export type DependencyList = readonly unknown[];

/** A cleanup function registered for a run. */
export type EffectTaskCleanup = () => void;

/**
 * Everything a task needs to behave correctly while it runs.
 *
 * Members are plain functions (not methods), so destructuring them is safe:
 * `({ signal, commit, onCleanup }) => ...`.
 *
 * A *run* starts when the effect fires (mount, deps change, reload) and ends
 * when it is disposed (deps change, reload, cancellation, unmount, or the hook is disabled).
 */
export interface EffectTaskScope {
  /**
   * Aborted when this run ends, with an `AbortError` ("The effect run ended.")
   * as its reason, or a `TimeoutError` when `timeoutMs` expires. Pass it to
   * `fetch` and other abortable APIs.
   */
  readonly signal: AbortSignal;
  /** Sequential id of this run within the hook instance (1, 2, 3, ...). */
  readonly runId: number;
  /** False as soon as a new commit replaces the run, even before passive cleanup. */
  readonly isActive: () => boolean;
  /**
   * Runs `fn` only if this run is still active, so stale async work can never
   * overwrite newer state.
   */
  readonly commit: (fn: () => void) => void;
  /**
   * Registers a cleanup for this run. Cleanups run in reverse order of
   * registration (LIFO) when the run ends; registering after the run ended runs
   * it immediately. Returns a function that runs this cleanup early (at most
   * once) and unregisters it, for resources released before the run ends.
   * Async cleanups start in the same order. Rejections are reported without
   * waiting for cleanup to finish.
   */
  readonly onCleanup: (fn: EffectTaskCleanup) => () => void;
  /**
   * Resolves after `ms` milliseconds, or rejects with the abort reason as soon
   * as the run ends, which stops the task at that `await`. `await sleep(300)`
   * at the start of a task debounces it; `sleep(Infinity)` waits for the end.
   */
  readonly sleep: (ms: number) => Promise<void>;
}
