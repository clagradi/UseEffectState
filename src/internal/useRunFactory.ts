import { useRef } from 'react';
import type { DependencyList } from '../types';
import { useCommitPhaseEffect } from './environment';
import { createRun, type Run } from './run';

/**
 * Invalidate old callbacks at commit, before even a child's layout effects.
 * React still owns the timing of abort and cleanup. Never invalidate during
 * render: a suspended or discarded render hasn't replaced the current run.
 */
export function useRunFactory(deps: DependencyList): (report: (error: unknown) => void) => Run {
  const generation = useRef(0);
  const runId = useRef(0);

  useCommitPhaseEffect(() => {
    return () => {
      generation.current += 1;
    };
  }, deps);

  return (report) => {
    const started = generation.current;
    return createRun(++runId.current, report, () => generation.current === started);
  };
}
