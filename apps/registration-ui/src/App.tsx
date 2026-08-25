import { useEffect, useState } from "react";

import {
  currentDeployment,
  fetchEnvManifest,
  type EnvManifest,
} from "./env-manifest.ts";

type State =
  | { kind: "loading" }
  | { kind: "ready"; manifest: EnvManifest }
  | { kind: "error"; message: string };

export function App() {
  const [state, setState] = useState<State>({ kind: "loading" });

  useEffect(() => {
    let cancelled = false;
    fetchEnvManifest()
      .then((manifest) => {
        if (!cancelled) setState({ kind: "ready", manifest });
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setState({
            kind: "error",
            message: err instanceof Error ? err.message : String(err),
          });
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <main
      style={{
        fontFamily: "system-ui, sans-serif",
        padding: "2rem",
        maxWidth: "48rem",
        margin: "0 auto",
      }}
    >
      <h1>Oxide TEE Registration (dev)</h1>
      <p>
        Portal:{" "}
        {state.kind === "loading" && (
          <span data-testid="portal-address-loading">loading…</span>
        )}
        {state.kind === "error" && (
          <span data-testid="portal-address-error" role="alert">
            {state.message}
          </span>
        )}
        {state.kind === "ready" && (
          <code data-testid="portal-address">
            {currentDeployment(state.manifest).l1Contracts.portal}
          </code>
        )}
      </p>
      {state.kind === "ready" && (
        <p style={{ color: "#666", fontSize: "0.875rem" }}>
          release <code>{state.manifest.releaseId}</code>
          {" · "}
          deployed <code>{currentDeployment(state.manifest).deployedAt}</code>
        </p>
      )}
    </main>
  );
}
