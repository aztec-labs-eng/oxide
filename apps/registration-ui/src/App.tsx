import { useEffect, useState } from 'react';

import { currentDeployment, fetchEnvRegistry, type EnvRegistry } from './env-registry.ts';

type State =
  | { kind: 'loading' }
  | { kind: 'ready'; registry: EnvRegistry }
  | { kind: 'error'; message: string };

export function App() {
  const [state, setState] = useState<State>({ kind: 'loading' });

  useEffect(() => {
    let cancelled = false;
    fetchEnvRegistry()
      .then(registry => {
        if (!cancelled) setState({ kind: 'ready', registry });
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setState({ kind: 'error', message: err instanceof Error ? err.message : String(err) });
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <main style={{ fontFamily: 'system-ui, sans-serif', padding: '2rem', maxWidth: '48rem', margin: '0 auto' }}>
      <h1>Oxide TEE Registration (dev)</h1>
      <p>
        Portal:{' '}
        {state.kind === 'loading' && <span data-testid="portal-address-loading">loading…</span>}
        {state.kind === 'error' && (
          <span data-testid="portal-address-error" role="alert">
            {state.message}
          </span>
        )}
        {state.kind === 'ready' && (
          <code data-testid="portal-address">{currentDeployment(state.registry).portal}</code>
        )}
      </p>
      {state.kind === 'ready' && (
        <p style={{ color: '#666', fontSize: '0.875rem' }}>
          tag <code>{state.registry.current}</code>
          {' · '}
          deployed <code>{currentDeployment(state.registry).timestamp}</code>
        </p>
      )}
    </main>
  );
}
