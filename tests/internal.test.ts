import { afterEach, describe, expect, it, vi } from 'vitest';
import { abortReasonOf, createAbortError, isAbortError, reportError } from '../src/internal/errors';
import { createRun, isPromiseLike } from '../src/internal/run';

type GlobalWithReportError = { reportError?: (error: unknown) => void };

afterEach(() => {
  delete (globalThis as unknown as GlobalWithReportError).reportError;
});

describe('isAbortError', () => {
  it('matches the abort reason of an aborted signal, whatever its type', () => {
    const controller = new AbortController();
    const reason = { custom: 'reason' };
    controller.abort(reason);

    expect(isAbortError(reason, controller.signal)).toBe(true);
    expect(isAbortError({ custom: 'reason' }, controller.signal)).toBe(false);
  });

  it('matches anything named AbortError, without relying on DOMException', () => {
    expect(isAbortError(new DOMException('x', 'AbortError'))).toBe(true);
    expect(isAbortError(Object.assign(new Error('x'), { name: 'AbortError' }))).toBe(true);
    expect(isAbortError({ name: 'AbortError' })).toBe(true);
    expect(isAbortError(new DOMException('x', 'TimeoutError'))).toBe(false);
    expect(isAbortError(new TypeError('x'))).toBe(false);
    expect(isAbortError(undefined)).toBe(false);
    expect(isAbortError(null)).toBe(false);
    expect(isAbortError('AbortError')).toBe(false);
  });

  it('does not treat undefined as the reason of a signal that is not aborted', () => {
    expect(isAbortError(undefined, new AbortController().signal)).toBe(false);
  });
});

describe('createAbortError / abortReasonOf', () => {
  it('creates a DOMException AbortError when DOMException exists', () => {
    const error = createAbortError();
    expect(error).toBeInstanceOf(DOMException);
    expect(error.name).toBe('AbortError');
  });

  it('falls back to a plain Error named AbortError without DOMException', () => {
    const original = globalThis.DOMException;
    // @ts-expect-error -- simulate a runtime without DOMException
    delete globalThis.DOMException;
    try {
      const error = createAbortError('gone');
      expect(error).toBeInstanceOf(Error);
      expect(error.name).toBe('AbortError');
      expect(error.message).toBe('gone');
    } finally {
      globalThis.DOMException = original;
    }
  });

  it('uses signal.reason, or creates an AbortError for polyfills without reason', () => {
    const controller = new AbortController();
    controller.abort('why');
    expect(abortReasonOf(controller.signal)).toBe('why');

    const legacy = { aborted: true, reason: undefined } as unknown as AbortSignal;
    expect((abortReasonOf(legacy) as Error).name).toBe('AbortError');
  });
});

describe('reportError', () => {
  it('hands the error to onError', () => {
    const onError = vi.fn();
    const error = new Error('x');
    reportError(error, 'label', undefined, onError);
    expect(onError).toHaveBeenCalledWith(error);
  });

  it('reports both errors when onError throws', () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const handlerError = new Error('handler');
    const error = new Error('original');

    reportError(error, 'useEffectTask task failed', 'Card', () => {
      throw handlerError;
    });

    expect(consoleError.mock.calls).toEqual([
      ['[effect-runtime] useEffectTask task failed (Card): onError threw while handling an error:', handlerError],
      ['[effect-runtime] useEffectTask task failed (Card):', error]
    ]);
  });

  it('adds a labelled console.warn next to reportError when a debugName is set', () => {
    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const globalReport = vi.fn();
    (globalThis as unknown as GlobalWithReportError).reportError = globalReport;
    const error = new Error('x');

    reportError(error, 'useEffectTask task failed', 'UserCard', undefined);

    expect(globalReport).toHaveBeenCalledWith(error);
    expect(consoleWarn).toHaveBeenCalledWith('[effect-runtime] useEffectTask task failed (UserCard):', error);
  });

  it('reports the original error and an async onError rejection', async () => {
    const reported = vi.fn();
    (globalThis as unknown as GlobalWithReportError).reportError = reported;
    const error = new Error('original');
    const handlerError = new Error('async handler');

    reportError(error, 'label', undefined, async () => {
      throw handlerError;
    });
    await Promise.resolve();

    expect(reported.mock.calls).toEqual([[handlerError], [error]]);
  });

  it('accepts a fulfilled async onError without reporting it as unhandled', async () => {
    const reported = vi.fn();
    (globalThis as unknown as GlobalWithReportError).reportError = reported;
    const error = new Error('handled');
    const handler = vi.fn(async () => undefined);

    reportError(error, 'label', undefined, handler);
    await Promise.resolve();

    expect(handler).toHaveBeenCalledWith(error);
    expect(reported).not.toHaveBeenCalled();
  });

  it('observes a rejecting thenable returned by onError', async () => {
    const reported = vi.fn();
    (globalThis as unknown as GlobalWithReportError).reportError = reported;
    const error = new Error('original');
    const handlerError = new Error('thenable handler');

    reportError(error, 'label', undefined, () => ({
      then: (_resolve: unknown, reject: (reason: unknown) => void) => reject(handlerError)
    }));
    await Promise.resolve();
    await Promise.resolve();

    expect(reported.mock.calls).toEqual([[handlerError], [error]]);
  });

  it("uses React Native's ErrorUtils.reportError when there is no global reportError", () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const nativeReport = vi.fn();
    const host = globalThis as unknown as { ErrorUtils?: { reportError: (error: unknown) => void } };
    host.ErrorUtils = { reportError: nativeReport };
    const error = new Error('x');

    try {
      reportError(error, 'label', undefined, undefined);
    } finally {
      delete host.ErrorUtils;
    }

    expect(nativeReport).toHaveBeenCalledWith(error);
    expect(consoleError).not.toHaveBeenCalled();
  });

  it('prefers the global reportError and falls back to console.error when it throws', () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const error = new Error('x');
    const globalReport = vi.fn();
    (globalThis as unknown as GlobalWithReportError).reportError = globalReport;

    reportError(error, 'label', undefined, undefined);
    expect(globalReport).toHaveBeenCalledWith(error);
    expect(consoleError).not.toHaveBeenCalled();

    globalReport.mockImplementation(() => {
      throw new Error('reportError failed');
    });
    reportError(error, 'label', undefined, undefined);
    expect(consoleError).toHaveBeenCalledWith('[effect-runtime] label:', error);
  });
});

describe('createRun', () => {
  it('is idempotent and runs cleanups once, newest first, after aborting', () => {
    const order: string[] = [];
    const run = createRun(1, () => undefined);
    run.addCleanup(() => order.push(`first aborted=${run.signal.aborted}`));
    run.addCleanup(() => order.push('second'));

    run.dispose();
    run.dispose();

    expect(order).toEqual(['second', 'first aborted=true']);
    expect(run.isActive()).toBe(false);
    expect(run.scope.isActive()).toBe(false);
  });

  it('keeps running cleanups when one throws, and reports the error', () => {
    const reported: unknown[] = [];
    const ran: string[] = [];
    const run = createRun(1, (error) => reported.push(error));
    const failure = new Error('cleanup failed');

    run.addCleanup(() => ran.push('a'));
    run.addCleanup(() => {
      throw failure;
    });
    run.addCleanup(() => ran.push('c'));
    run.dispose();

    expect(ran).toEqual(['c', 'a']);
    expect(reported).toEqual([failure]);
  });

  it.each(['dispose', 'early', 'late'] as const)(
    'reports async cleanup rejections after %s cleanup',
    async (mode) => {
      const reported = vi.fn();
      const run = createRun(1, reported);
      const error = new Error('async cleanup');
      const cleanup = vi.fn(async () => { throw error; });

      if (mode === 'late') run.dispose();
      const release = run.scope.onCleanup(cleanup);
      if (mode === 'early') release();
      run.dispose();
      release();
      await Promise.resolve();

      expect(cleanup).toHaveBeenCalledTimes(1);
      expect(reported).toHaveBeenCalledExactlyOnceWith(error);
    }
  );

  it('starts async cleanups in LIFO order without waiting for them', async () => {
    const reported = vi.fn();
    const run = createRun(1, reported);
    const order: string[] = [];
    let finish!: () => void;
    run.addCleanup(() => { order.push('first'); });
    run.addCleanup(async () => {
      order.push('second start');
      await new Promise<void>((resolve) => { finish = resolve; });
      order.push('second finish');
    });
    run.dispose();

    expect(order).toEqual(['second start', 'first']);
    finish();
    await Promise.resolve();
    await Promise.resolve();
    expect(order).toEqual(['second start', 'first', 'second finish']);
    expect(reported).not.toHaveBeenCalled();
  });

  it('reports cleanup thenable rejections and continues other cleanups', async () => {
    const reported = vi.fn();
    const run = createRun(1, reported);
    const earlier = vi.fn();
    const error = new Error('thenable cleanup');
    run.addCleanup(earlier);
    run.addCleanup(() => ({
      then: (_resolve: unknown, reject: (reason: unknown) => void) => reject(error)
    }));
    run.dispose();
    await Promise.resolve();
    await Promise.resolve();

    expect(earlier).toHaveBeenCalledTimes(1);
    expect(reported).toHaveBeenCalledExactlyOnceWith(error);
  });

  it('aborts with a library AbortError and runs cleanups registered after the end at once', () => {
    const run = createRun(1, () => undefined);
    run.dispose();
    expect((run.signal.reason as Error).name).toBe('AbortError');
    expect((run.signal.reason as Error).message).toBe('The effect run ended.');

    const late = vi.fn();
    const early = run.scope.onCleanup(late);
    expect(late).toHaveBeenCalledTimes(1);
    early();
    expect(late).toHaveBeenCalledTimes(1);
  });

  it('commit only runs while active', () => {
    const run = createRun(1, () => undefined);
    const fn = vi.fn();
    run.scope.commit(fn);
    run.dispose();
    run.scope.commit(fn);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('sleep treats negative and invalid delays as zero', async () => {
    const run = createRun(1, () => undefined);
    await expect(run.scope.sleep(-10)).resolves.toBeUndefined();
    await expect(run.scope.sleep(Number.NaN)).resolves.toBeUndefined();
  });

  it('waits the full delay beyond the timer limit and can abort a later chunk', async () => {
    vi.useFakeTimers();
    try {
      const run = createRun(1, vi.fn());
      const limit = 2_147_483_647;
      const done = vi.fn();
      const first = run.scope.sleep(limit + 20).then(done);
      const second = run.scope.sleep(limit + 40);
      await vi.advanceTimersByTimeAsync(limit + 19);
      expect(done).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await first;
      expect(done).toHaveBeenCalledOnce();
      run.dispose();
      await expect(second).rejects.toBe(run.signal.reason);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('sleep(Infinity) only settles when the run ends', async () => {
    const run = createRun(1, () => undefined);
    const settled = vi.fn();
    const sleeping = run.scope.sleep(Infinity).then(settled, (error: unknown) => {
      settled(error);
      throw error;
    });

    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(settled).not.toHaveBeenCalled();

    run.dispose();
    await expect(sleeping).rejects.toBe(run.signal.reason);
  });

  it('clears the timer when aborted during sleep', async () => {
    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');
    const run = createRun(1, () => undefined);
    const sleeping = run.scope.sleep(10_000);
    run.dispose();
    await expect(sleeping).rejects.toBe(run.signal.reason);
    expect(clearTimeoutSpy).toHaveBeenCalled();
  });

  it('exposes the run id', () => {
    expect(createRun(7, () => undefined).scope.runId).toBe(7);
  });
});

describe('isPromiseLike', () => {
  it('detects thenables', () => {
    expect(isPromiseLike(Promise.resolve())).toBe(true);
    expect(isPromiseLike({ then: () => undefined })).toBe(true);
    const thenableFunction = Object.assign(() => undefined, { then: () => undefined });
    expect(isPromiseLike(thenableFunction)).toBe(true);
    expect(isPromiseLike(() => undefined)).toBe(false);
    expect(isPromiseLike(null)).toBe(false);
    expect(isPromiseLike(undefined)).toBe(false);
    expect(isPromiseLike({ then: 1 })).toBe(false);
  });
});

describe('depsEqual', () => {
  it('compares like React: same length and Object.is per item', async () => {
    const { depsEqual } = await import('../src/internal/deps');
    const same = [1];
    expect(depsEqual(same, same)).toBe(true);
    expect(depsEqual([1, 'a', NaN], [1, 'a', NaN])).toBe(true);
    expect(depsEqual([0], [-0])).toBe(false);
    expect(depsEqual([1], [1, 2])).toBe(false);
    expect(depsEqual([{}], [{}])).toBe(false);
  });
});
