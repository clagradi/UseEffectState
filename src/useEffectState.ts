import { useEffect, useMemo, useRef, useState } from 'react';
import { depsEqual } from './internal/deps';
import { useCommitPhaseEffect } from './internal/environment';
import { reportError } from './internal/errors';
import { isPromiseLike } from './internal/run';
import { useRunFactory } from './internal/useRunFactory';
import type { DependencyList, EffectTaskScope } from './types';

export type EffectStateStatus = 'idle' | 'pending' | 'success' | 'error';

/**
 * The function run by `useEffectState`: its return value (or resolved value)
 * becomes `data`. The scope deliberately does not depend on `T`, so TypeScript
 * infers `T` from the return type even when the task destructures its scope.
 */
export type EffectStateTask<T> = (scope: EffectTaskScope) => T | PromiseLike<T>;

/**
 * Blocks inference from a position, so `T` is inferred from the task's return
 * type only (works on every TypeScript version, unlike the `NoInfer` intrinsic).
 */
type NoInferFrom<T> = [T][T extends unknown ? 0 : never];

export interface UseEffectStateOptions<T> {
  /**
   * Maximum wait for each async result, in milliseconds. A timeout aborts
   * the run, cleans up and stores a TimeoutError without clearing data.
   * Only positive finite numbers enable it. Sampled when the task starts.
   */
  timeoutMs?: number | undefined;
  /**
   * When `false`, the task does not run: a run in flight is aborted, `reload()`
   * does nothing and `pending` becomes `idle`. Defaults to `true`; any other
   * value goes through `Boolean()`, so `enabled: items.length` is safe.
   */
  enabled?: boolean | undefined;
  /**
   * `data` while there is no outcome for the current deps (status `pending` or
   * `idle`). Captured when the hook enters new deps (mount and every deps
   * change), so a value derived from props stays right for the deps it belongs
   * to. With it, `data` is typed `T` instead of `T | undefined`.
   */
  placeholderData?: NoInferFrom<T> | undefined;
  /**
   * When deps change, keep the data on screen (marked `isPlaceholderData`)
   * until the run for the new deps settles, instead of switching to
   * `placeholderData`. Never carries data into `idle`. Defaults to `false`.
   */
  keepPreviousData?: boolean | undefined;
}

export type SetEffectStateData<T, TData = T | undefined> = (
  value: T | ((previous: TData) => T)
) => void;

interface EffectStateControls<T, TData> {
  /**
   * Runs the task again with the same deps: the run in flight is aborted at the
   * next commit and `isRunning` stays `true` until the new run settles. Restarts
   * from idle as pending, otherwise keeps the current outcome. Does nothing while
   * disabled. Do not call it during render.
   */
  readonly reload: () => void;
  /**
   * Stops an in-flight run at the next commit. With no outcome yet, returns
   * to idle. A refresh keeps its previous result or error. Start again with
   * reload(), different deps, or by disabling and re-enabling the hook.
   */
  readonly cancel: () => void;
  /**
   * Replaces `data` locally (for example an optimistic update): status becomes
   * `'success'`. Does not stop a run in flight, whose outcome replaces the
   * value when it settles; pause runs with `enabled` while saving.
   */
  readonly setData: SetEffectStateData<T, TData>;
}

/**
 * The state returned by `useEffectState`, narrowed by `status`. `TData` is the
 * type of `data` when there is no outcome for the current deps: `T | undefined`,
 * or `T` with a `placeholderData`.
 */
export type EffectState<T, TData = T | undefined> = EffectStateControls<T, TData> &
  (
    | {
        readonly status: 'idle';
        readonly data: TData;
        readonly error: undefined;
        readonly isRunning: false;
        readonly isPlaceholderData: boolean;
      }
    | {
        readonly status: 'pending';
        readonly data: TData;
        readonly error: undefined;
        readonly isRunning: true;
        readonly isPlaceholderData: boolean;
      }
    | {
        readonly status: 'success';
        readonly data: T;
        readonly error: undefined;
        readonly isRunning: boolean;
        readonly isPlaceholderData: false;
      }
    | {
        readonly status: 'error';
        readonly data: TData;
        readonly error: unknown;
        readonly isRunning: boolean;
        readonly isPlaceholderData: boolean;
      }
  );

/** What one render asks for. */
interface Slot<T> {
  readonly deps: DependencyList;
  readonly enabled: boolean;
  readonly keep: boolean;
  readonly placeholder: T | undefined;
}

interface State<T> {
  /** The deps and `enabled` this state belongs to. */
  readonly deps: DependencyList;
  readonly enabled: boolean;
  readonly status: EffectStateStatus;
  readonly data: T | undefined;
  readonly error: unknown;
  /** `data` is a stand-in (placeholder or other deps' data), not an outcome for `deps`. */
  readonly placeholder: boolean;
  /** A run whose outcome will be applied is in flight (or starts in this commit). */
  readonly running: boolean;
  /** A cancelled run stays stopped across unrelated renders and Activity reveals. */
  readonly cancelled: boolean;
  /** Placeholder captured on entry, even when keeping the previous key's data. */
  readonly idleData: T | undefined;
  /** Incremented by `reload()`; part of the effect's dependencies. */
  readonly reloads: number;
}

function start<T>(state: State<T>): State<T> {
  return {
    ...state,
    enabled: true,
    cancelled: false,
    running: true,
    status: state.status === 'idle' ? 'pending' : state.status
  };
}

function stop<T>(state: State<T>, reason: 'cancel' | 'disable'): State<T> {
  // Manual cancellation leaves the hook enabled so reload() can restart it.
  const stopped = {
    ...state,
    enabled: reason !== 'disable',
    cancelled: reason === 'cancel',
    running: false
  };
  if (state.status !== 'pending') return stopped;

  // A previous key's result must never leak into idle.
  return {
    ...stopped,
    status: 'idle',
    data: state.idleData,
    placeholder: state.idleData !== undefined
  };
}

/** Brings `state` to what `slot` asks for. Pure; returns `state` itself when nothing changes. */
function adopt<T>(state: State<T>, slot: Slot<T>): State<T> {
  if (depsEqual(state.deps, slot.deps)) {
    if (state.enabled === slot.enabled) return state;
    return slot.enabled ? start(state) : stop(state, 'disable');
  }

  const data =
    slot.enabled && slot.keep && state.data !== undefined ? state.data : slot.placeholder;

  return {
    deps: slot.deps,
    enabled: slot.enabled,
    status: slot.enabled ? 'pending' : 'idle',
    data,
    error: undefined,
    placeholder: data !== undefined,
    running: slot.enabled,
    cancelled: false,
    idleData: slot.placeholder,
    reloads: state.reloads
  };
}

/**
 * Runs an async task as an effect and keeps its result in state.
 *
 * Same run semantics as `useEffectTask` (per-run AbortSignal, LIFO cleanups,
 * stale outcomes ignored), plus `status`, `data`, `error`, `isRunning`,
 * `isPlaceholderData`, `reload()`, `cancel()` and `setData()`. When `deps` change, the
 * hook is `pending` in that very render, so a previous result is never shown
 * as the result for new deps. Deps are compared with `Object.is` like
 * `useEffect`'s: a dependency recreated on every render makes React stop with
 * "Too many re-renders".
 *
 * @example
 * const user = useEffectState(async ({ signal }) => {
 *   const response = await fetch(`/api/users/${id}`, { signal });
 *   return (await response.json()) as User;
 * }, [id]);
 */
export function useEffectState<T>(
  task: EffectStateTask<T>,
  deps: DependencyList,
  options: Omit<UseEffectStateOptions<T>, 'placeholderData'> & {
    placeholderData: NoInferFrom<T>;
  }
): EffectState<T, T>;
export function useEffectState<T>(
  task: EffectStateTask<T>,
  deps: DependencyList,
  options?: UseEffectStateOptions<T>
): EffectState<T>;
export function useEffectState<T>(
  task: EffectStateTask<T>,
  deps: DependencyList,
  options?: UseEffectStateOptions<T>
): EffectState<T> {
  const enabled = options?.enabled === undefined ? true : Boolean(options.enabled);
  const slot: Slot<T> = {
    deps,
    enabled,
    keep: options?.keepPreviousData === true,
    placeholder: options?.placeholderData as T | undefined
  };

  // What the latest *committed* render asks for (never a discarded render).
  const committedRef = useRef(slot);

  useCommitPhaseEffect(() => {
    committedRef.current = slot;
  });

  const [state, setState] = useState<State<T>>(() => ({
    deps,
    enabled,
    status: enabled ? 'pending' : 'idle',
    data: slot.placeholder,
    error: undefined,
    placeholder: slot.placeholder !== undefined,
    running: enabled,
    cancelled: false,
    idleData: slot.placeholder,
    reloads: 0
  }));

  // Render-time sync, React's documented "adjusting state when a prop changes"
  // pattern: React re-renders right away with the adopted state and discards
  // the update together with this render if the render itself is discarded.
  // So no frame ever shows an outcome that belongs to other deps.
  let view = state;
  if (state.enabled !== enabled || !depsEqual(state.deps, deps)) {
    view = adopt(state, slot);
    setState(view);
  }

  const reloads = view.reloads;
  const shouldRun = enabled && !view.cancelled;
  const runDeps = [...deps, shouldRun, reloads];
  const createRun = useRunFactory(runDeps);

  useEffect(() => {
    if (!shouldRun) {
      return undefined;
    }

    // A no-op (React bails out) unless this is a restart with the same deps:
    // StrictMode's second mount or an <Activity> reveal.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setState((current) => {
      const next = adopt(current, slot);
      // A child effect can queue cancel() before this effect runs.
      return next.cancelled || next.running ? next : { ...next, running: true };
    });

    const run = createRun((error) => {
      reportError(error, 'useEffectState cleanup failed', undefined, undefined);
    });

    // observe() filters stale errors, including the rejection caused by a
    // timeout. Values can arrive late because tasks may resolve to cleanups.
    const settle = (ok: boolean, value: unknown): void => {
      const committed = committedRef.current;
      if ((ok && !run.isActive()) || !committed.enabled || !depsEqual(committed.deps, deps)) {
        return;
      }

      setState((current) => {
        // A cancel or reload may already be queued in this React batch.
        if (current.cancelled || current.reloads !== reloads) return current;
        // The captured placeholder is no longer needed after the first outcome.
        const next = { ...adopt(current, committed), idleData: undefined, running: false };
        return ok
          ? { ...next, status: 'success', data: value as T, error: undefined, placeholder: false }
          : { ...next, status: 'error', error: value };
      });
    };

    try {
      const output = task(run.scope);

      if (isPromiseLike<T>(output)) {
        run.observe(
          output,
          options?.timeoutMs,
          (value) => settle(true, value),
          (error: unknown) => settle(false, error)
        );
      } else {
        settle(true, output);
      }
    } catch (error) {
      if (run.isActive()) settle(false, error);
    }

    return run.dispose;
    // React stores the latest committed effect callback, so `task` is always the
    // committed one; `deps` are the caller's.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, runDeps);

  // Stable for the lifetime of the component (state is never discarded).
  const [actions] = useState(() => ({
    reload: (): void => {
      const committed = committedRef.current;
      setState((current) => {
        const next = adopt(current, committed);
        return next.enabled ? { ...start(next), reloads: next.reloads + 1 } : current;
      });
    },
    cancel: (): void => {
      const committed = committedRef.current;
      setState((current) => {
        const next = adopt(current, committed);
        return next.running ? stop(next, 'cancel') : current;
      });
    },
    setData: (value: T | ((previous: T | undefined) => T)): void => {
      const committed = committedRef.current;
      setState((current) => {
        const next = adopt(current, committed);
        const data =
          typeof value === 'function' ? (value as (previous: T | undefined) => T)(next.data) : value;

        if (next === current && current.status === 'success' && Object.is(data, current.data)) {
          return current;
        }

        return { ...next, status: 'success', data, error: undefined, placeholder: false, idleData: undefined };
      });
    }
  }));

  return useMemo(
    () =>
      ({
        status: view.status,
        data: view.data,
        error: view.error,
        isRunning: view.running,
        isPlaceholderData: view.placeholder,
        reload: actions.reload,
        cancel: actions.cancel,
        setData: actions.setData
      }) as EffectState<T>,
    [view.status, view.data, view.error, view.running, view.placeholder, actions]
  );
}
