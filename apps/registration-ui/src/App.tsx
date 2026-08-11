import { useEffect, useState } from 'react';

import { currentDeployment, fetchDeploymentEnvManifest, type DeploymentEnvManifest } from './deployment-env-manifest.ts';

type State =
  | { kind: 'loading' }
  | { kind: 'ready'; manifest: DeploymentEnvManifest }
  | { kind: 'error'; message: string };

export function App() {
  const [state, setState] = useState<State>({ kind: 'loading' });

  useEffect(() => {
    let cancelled = false;
    fetchDeploymentEnvManifest()
      .then(manifest => {
        if (!cancelled) setState({ kind: 'ready', manifest });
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
          <code data-testid="portal-address">{currentDeployment(state.manifest).portal}</code>
        )}
      </p>
      {state.kind === 'ready' && (
        <p style={{ color: '#666', fontSize: '0.875rem' }}>
          tag <code>{state.manifest.current}</code>
          {' · '}
          deployed <code>{currentDeployment(state.manifest).timestamp}</code>
        </p>
      )}
    </main>
  );
}
