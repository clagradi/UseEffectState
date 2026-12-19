import { Suspense, startTransition, useLayoutEffect, useState } from 'react';
import { act, render, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { useEffectState, useEffectTask, useLayoutEffectTask } from '../src';
import type { EffectTaskScope } from '../src';
import { createSuspender, deferred } from './helpers';

describe('run ownership at commit', () => {
  it.each([
    ['useEffectTask', useEffectTask],
    ['useLayoutEffectTask', useLayoutEffectTask],
    ['useEffectState', useEffectState]
  ] as const)(
    '%s blocks old writes before a child layout effect can publish them',
    (_name, useTask) => {
      const scopes: EffectTaskScope[] = [];
      const writes: string[] = [];
      const observed: boolean[] = [];

      function Child({ id }: { id: string }) {
        useLayoutEffect(() => {
          if (id === 'b') {
            const first = scopes[0]!;
            observed.push(first.isActive());
            first.commit(() => writes.push('stale'));
          }
        }, [id]);
        return null;
      }

      function Parent({ id }: { id: string }) {
        useTask((scope) => {
          scopes.push(scope);
          return deferred().promise;
        }, [id]);
        return <Child id={id} />;
      }

      const { rerender } = render(<Parent id="a" />);
      rerender(<Parent id="a" />);
      scopes[0]!.commit(() => writes.push('current'));
      rerender(<Parent id="b" />);
      expect(observed).toEqual([false]);
      expect(scopes).toHaveLength(2);
      expect(scopes[0]!.signal.aborted).toBe(true);
      scopes[1]!.commit(() => writes.push('next'));
      expect(writes).toEqual(['current', 'next']);
    }
  );

  it.each(['cancel', 'reload', 'disable'] as const)(
    'blocks a previous state scope in the layout phase of %s without running cleanups early',
    (control) => {
      const log: string[] = [];
      let first: EffectTaskScope;
      const { result, rerender } = renderHook(
        ({ enabled }) => {
          const state = useEffectState((scope) => {
            if (scope.runId === 1) {
              first = scope;
              scope.signal.addEventListener('abort', () => log.push('abort'));
              scope.onCleanup(() => log.push('cleanup'));
            }
            return deferred().promise;
          }, [], { enabled });
          useLayoutEffect(() => {
            if (first) {
              log.push(first.isActive() ? 'active' : 'inactive');
              first.commit(() => log.push('stale'));
            }
          });
          return state;
        },
        { initialProps: { enabled: true } }
      );
      if (control === 'disable') rerender({ enabled: false });
      else act(result.current[control]);
      expect(log.slice(0, 3)).toEqual(['inactive', 'abort', 'cleanup']);
      expect(log).not.toContain('stale');
    }
  );

  it('keeps the committed scope live while a replacement render is suspended', () => {
    const gate = createSuspender();
    const write = vi.fn();
    let first: EffectTaskScope;
    let change: (id: number) => void;

    function View() {
      const [id, setId] = useState(1);
      change = setId;
      useEffectTask((scope) => { first = scope; }, [id]);
      if (id === 2) throw gate.promise;
      return <span>{id}</span>;
    }

    const { container, unmount } = render(<Suspense fallback="loading"><View /></Suspense>);
    act(() => startTransition(() => change(2)));
    expect(container.textContent).toBe('1');
    first!.commit(write);
    expect(write).toHaveBeenCalledOnce();
    unmount();
    first!.commit(write);
    expect(write).toHaveBeenCalledOnce();
  });
});
