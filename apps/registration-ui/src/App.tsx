import { useEffect, useState } from 'react';

import { fetchDeploymentEnvManifest, type Deployment } from './deployment-env-manifest.ts';

type State =
  | { kind: 'loading' }
  | { kind: 'ready'; deployments: Deployment[] }
  | { kind: 'error'; message: string };

const SHORT_SHA_LENGTH = 7;

export function App() {
  const [state, setState] = useState<State>({ kind: 'loading' });

  useEffect(() => {
    let cancelled = false;
    fetchDeploymentEnvManifest()
      .then(manifest => {
        if (!cancelled) setState({ kind: 'ready', deployments: manifest.deployments });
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
    <main style={{ fontFamily: 'system-ui, sans-serif', padding: '2rem', maxWidth: '64rem', margin: '0 auto' }}>
      <h1>Oxide TEE Registration (dev)</h1>
      {state.kind === 'loading' && <p data-testid="deployments-loading">loading…</p>}
      {state.kind === 'error' && (
        <p data-testid="deployments-error" role="alert">
          {state.message}
        </p>
      )}
      {state.kind === 'ready' && <DeploymentsTable deployments={state.deployments} />}
    </main>
  );
}

function DeploymentsTable({ deployments }: { deployments: Deployment[] }) {
  return (
    <table data-testid="deployments" style={{ borderCollapse: 'collapse', width: '100%' }}>
      <thead>
        <tr style={{ textAlign: 'left' }}>
          <th>Label</th>
          <th>Portal</th>
          <th>Updated</th>
          <th>Commit</th>
        </tr>
      </thead>
      <tbody>
        {deployments.map(deployment => (
          <tr key={deployment.portal} data-testid="deployment-row">
            <td>{deployment.label}</td>
            <td>
              <code data-testid="portal-address">{deployment.portal}</code>
            </td>
            <td>
              <code>{deployment.updatedAt}</code>
            </td>
            <td>
              <code title={deployment.gitSha}>{deployment.gitSha.slice(0, SHORT_SHA_LENGTH)}</code>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
