import { StrictMode, useLayoutEffect } from 'react';
import { flushSync } from 'react-dom';
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useEffectState, useEffectTask, useLayoutEffectTask } from '../src';
import type { EffectTaskCleanup, EffectTaskScope } from '../src';
import { deferred } from './helpers';

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

describe('useEffectState timeoutMs', () => {
  it('ends a stuck run even if the promise ignores abort, then allows a fresh retry', async () => {
    const attempts = [deferred<string>(), deferred<string>()];
    const scopes: EffectTaskScope[] = [];
    const log: string[] = [];
    const { result, unmount } = renderHook(() =>
      useEffectState((scope) => {
        scopes.push(scope);
        scope.onCleanup(() => log.push('first'));
        scope.onCleanup(() => log.push('second'));
        scope.signal.addEventListener('abort', () => log.push('abort'));
        return attempts[scope.runId - 1]!.promise;
      }, [], { timeoutMs: 200, placeholderData: 'waiting' })
    );

    await advance(199);
    expect(result.current.status).toBe('pending');
    expect(log).toEqual([]);
    await advance(1);
    expect(result.current).toMatchObject({
      status: 'error', error: { name: 'TimeoutError' }, isRunning: false,
      data: 'waiting', isPlaceholderData: true
    });
    const first = scopes[0]!;
    expect(first.isActive()).toBe(false);
    expect(first.signal.reason).toBe(result.current.error);
    expect(log).toEqual(['abort', 'second', 'first']);
    expect(vi.getTimerCount()).toBe(0);
    first.commit(() => log.push('stale'));

    act(result.current.reload);
    expect(result.current.isRunning).toBe(true);
    await advance(150);
    await act(async () => attempts[1]!.resolve('fresh'));
    await act(async () => attempts[0]!.resolve('stale'));
    await advance(300);
    expect(result.current).toMatchObject({
      status: 'success', data: 'fresh', error: undefined, isRunning: false
    });
    expect(scopes[1]!.signal.aborted).toBe(false);
    expect(log).toEqual(['abort', 'second', 'first']);
    unmount();
    expect(log).toEqual(['abort', 'second', 'first', 'abort', 'second', 'first']);
  });

  it('keeps the previous data on a refresh timeout and consumes a late rejection', async () => {
    const late = deferred<string>();
    const { result } = renderHook(() =>
      useEffectState(({ runId }) => runId === 1 ? 'saved' : late.promise, [], { timeoutMs: 10 })
    );
    expect(vi.getTimerCount()).toBe(0);
    act(result.current.reload);
    await advance(10);
    const error = result.current.error;
    expect(error).toMatchObject({ name: 'TimeoutError' });
    await act(async () => late.reject(new Error('late')));
    expect(result.current).toMatchObject({
      status: 'error', isRunning: false, data: 'saved', isPlaceholderData: false
    });
    expect(result.current.error).toBe(error);
  });

  it('captures the delay at run start and takes a fresh budget on a deps change', async () => {
    const task = vi.fn(() => deferred<string>().promise);
    const { result, rerender } = renderHook(
      ({ id, timeoutMs }) => useEffectState(task, [id], { timeoutMs }),
      { initialProps: { id: 1, timeoutMs: 100 } }
    );
    await advance(60);
    rerender({ id: 1, timeoutMs: 5 });
    await advance(35);
    expect(task).toHaveBeenCalledOnce();
    expect(result.current.status).toBe('pending');
    rerender({ id: 2, timeoutMs: 20 });
    await advance(19);
    expect(result.current.status).toBe('pending');
    await advance(1);
    expect(result.current.error).toMatchObject({ name: 'TimeoutError' });
    expect(task).toHaveBeenCalledTimes(2);
  });

  it('clears deadlines on cancel, disable, reload and unmount under StrictMode', async () => {
    const scopes: EffectTaskScope[] = [];
    const { result, rerender, unmount } = renderHook(
      (enabled) => useEffectState((scope) => {
        scopes.push(scope);
        return scope.sleep(Infinity);
      }, [], { enabled, timeoutMs: 100 }),
      { initialProps: true, wrapper: StrictMode }
    );
    expect(vi.getTimerCount()).toBe(1);
    await advance(50);
    act(result.current.reload);
    await advance(60);
    expect(result.current.status).toBe('pending');
    expect(vi.getTimerCount()).toBe(1);
    act(result.current.cancel);
    expect(vi.getTimerCount()).toBe(0);
    await advance(100);
    expect(result.current.status).toBe('idle');
    act(result.current.reload);
    rerender(false);
    expect(vi.getTimerCount()).toBe(0);
    rerender(true);
    expect(vi.getTimerCount()).toBe(1);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
    expect(scopes.every(({ signal }) => signal.reason?.name === 'AbortError')).toBe(true);
  });

  it.each([undefined, 0, -1, NaN, Infinity])('does not arm a timer for %s', (timeoutMs) => {
    const { result } = renderHook(() =>
      useEffectState(() => deferred().promise, [], { timeoutMs })
    );
    expect(result.current.status).toBe('pending');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('handles a normal rejection before timeout without prematurely disposing resources', async () => {
    const error = new Error('offline');
    const cleanup = vi.fn();
    const { result, unmount } = renderHook(() =>
      useEffectState(({ onCleanup }) => {
        onCleanup(cleanup);
        return Promise.reject(error);
      }, [], { timeoutMs: 5 })
    );
    await advance(10);
    expect(result.current.error).toBe(error);
    expect(cleanup).not.toHaveBeenCalled();
    unmount();
    expect(cleanup).toHaveBeenCalledOnce();
  });

  it('chains large deadlines without overflowing the host timer', async () => {
    const max = 2_147_483_647;
    const { result } = renderHook(() =>
      useEffectState(() => deferred().promise, [], { timeoutMs: max + 8 })
    );
    await advance(max + 7);
    expect(result.current.isRunning).toBe(true);
    await advance(1);
    expect(result.current.error).toMatchObject({ name: 'TimeoutError' });
  });
});

describe.each([
  ['useEffectTask', useEffectTask],
  ['useLayoutEffectTask', useLayoutEffectTask]
] as const)('%s timeoutMs', (_name, useTask) => {
  it('does not deliver a timeout to a replacement committed by the cleanup', async () => {
    const onError = vi.fn();
    const { rerender, unmount } = renderHook(
      (key) => useTask(({ onCleanup }) => {
        if (key === 'old') onCleanup(() => flushSync(() => rerender('new')));
        return deferred().promise;
      }, [key], { timeoutMs: 25, onError }),
      { initialProps: 'old' }
    );
    await advance(25);
    expect(onError).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(1);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('reports once after abort and cleanup, then releases a late resource exactly once', async () => {
    const order: string[] = [];
    const pending = deferred<EffectTaskCleanup>();
    const previous = vi.fn();
    let scope: EffectTaskScope;
    const current = vi.fn(() => order.push('timeout'));
    const { rerender, unmount } = renderHook(
      (onError) => useTask((run) => {
        scope = run;
        run.signal.addEventListener('abort', () => order.push('abort'));
        run.onCleanup(() => order.push('cleanup'));
        return pending.promise;
      }, [], { onError, timeoutMs: 10 }),
      { initialProps: previous }
    );
    rerender(current);
    await advance(10);
    expect(order).toEqual(['abort', 'cleanup', 'timeout']);
    expect(previous).not.toHaveBeenCalled();
    expect(current).toHaveBeenCalledWith(scope!.signal.reason);
    expect(scope!.signal.reason).toMatchObject({ name: 'TimeoutError' });
    await act(async () => pending.resolve(() => order.push('late')));
    unmount();
    expect(order).toEqual(['abort', 'cleanup', 'timeout', 'late']);
  });

  it('does not expire an established subscription', async () => {
    const onError = vi.fn();
    const unsubscribe = vi.fn();
    const { unmount } = renderHook(() =>
      useTask(async () => unsubscribe, [], { timeoutMs: 25, onError })
    );
    await advance(30);
    expect(vi.getTimerCount()).toBe(0);
    expect(unsubscribe).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    unmount();
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  it('does not report the same timeout a second time when sleep rejects', async () => {
    const onError = vi.fn();
    const { unmount } = renderHook(() =>
      useTask(({ sleep }) => sleep(200), [], { timeoutMs: 20, onError })
    );
    await advance(200);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ name: 'TimeoutError' }));
    expect(vi.getTimerCount()).toBe(0);
    unmount();
  });
});

it('ignores a timer firing between a new commit and passive cleanup', () => {
  const onError = vi.fn();
  const reasons: string[] = [];
  const { rerender, unmount } = renderHook(
    (id) => {
      useEffectTask(({ signal }) => {
        signal.addEventListener('abort', () => reasons.push(signal.reason.name));
        return deferred().promise;
      }, [id], { timeoutMs: 10, onError });
      useLayoutEffect(() => {
        if (id === 2) vi.advanceTimersByTime(10);
      }, [id]);
    },
    { initialProps: 1 }
  );
  rerender(2);
  expect(onError).not.toHaveBeenCalled();
  expect(reasons).toEqual(['AbortError']);
  unmount();
  expect(vi.getTimerCount()).toBe(0);
});
