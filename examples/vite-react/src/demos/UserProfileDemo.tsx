import { useState } from 'react';
import { useEffectState } from '@clagradi/effect-runtime';
import { api, userIds } from '../api';

type Scenario = 'normal' | 'slow' | 'fail';

export function UserProfileDemo() {
  const [userId, setUserId] = useState(1);
  const [scenario, setScenario] = useState<Scenario>('normal');

  const user = useEffectState(
    ({ signal }) =>
      api.getUser(userId, {
        signal,
        latency: scenario === 'slow' ? [3000, 3000] : [400, 850],
        failRate: scenario === 'fail' ? 1 : 0
      }),
    [userId],
    { timeoutMs: 1500 }
  );

  // Only the user ID changes whose data this is. A refresh uses the new
  // scenario from the same commit, so the existing profile stays visible.
  function refresh(next: Scenario) {
    setScenario(next);
    user.reload();
  }

  const timedOut = user.error instanceof Error && user.error.name === 'TimeoutError';

  return (
    <article className="demo-card">
      <h2>useEffectState</h2>
      <p>
        Try a slow refresh. The request takes 3 seconds, but <code>timeoutMs</code> stops it
        after 1.5 seconds. The last profile stays visible while you retry.
      </p>

      <div className="row" role="group" aria-label="User">
        {userIds.map((id) => (
          <button
            key={id}
            type="button"
            className={id === userId ? 'selected' : undefined}
            aria-pressed={id === userId}
            onClick={() => {
              setScenario('normal');
              setUserId(id);
            }}
          >
            #{id}
          </button>
        ))}
      </div>

      <div className="row" role="group" aria-label="Simulate a request">
        <button type="button" onClick={() => refresh('slow')}>Slow refresh</button>
        <button type="button" onClick={() => refresh('fail')}>Simulate error</button>
      </div>

      <div className="status-line">
        <span className={`badge ${user.isRunning ? 'pending' : user.status}`} role="status" data-testid="profile-status">
          {user.isRunning && user.status !== 'pending' ? 'refreshing' : user.status}
        </span>
        {user.isRunning ? <span className="spinner" aria-label="running" /> : null}
        <button type="button" className="accent" onClick={() => refresh('normal')}>
          {!user.isRunning && (user.status === 'idle' || user.status === 'error') ? 'Retry' : 'Reload'}
        </button>
        <button type="button" onClick={user.cancel} disabled={!user.isRunning}>
          Cancel
        </button>
      </div>

      {user.status === 'idle' ? <p className="muted">Request cancelled.</p> : null}
      {user.status === 'pending' ? <p className="muted">Loading user #{userId}…</p> : null}
      {user.status === 'error' && !user.isRunning ? (
        <p className="error" role="alert">
          {timedOut
            ? 'Timed out after 1.5 seconds. Retry to load at normal speed.'
            : user.error instanceof Error ? user.error.message : String(user.error)}
        </p>
      ) : null}
      {user.data ? (
        <dl className="profile" data-testid="profile">
          <dt>Name</dt>
          <dd>{user.data.name}</dd>
          <dt>Email</dt>
          <dd>{user.data.email}</dd>
          <dt>Company</dt>
          <dd>{user.data.company}</dd>
        </dl>
      ) : null}
    </article>
  );
}
