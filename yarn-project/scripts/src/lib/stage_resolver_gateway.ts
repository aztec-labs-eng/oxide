import type { DeploymentEnvState } from '@oxide/deploy-lib/deployment_env_state.js';

/**
 * Confirm the ENS CCIP gateway answers at its HTTP API before anything is pointed at it.
 *
 * The function itself is `infra/deployment-env`'s, converged by {@link applyDeploymentEnvStack}. What
 * an apply cannot tell you is whether the image it just deployed actually boots: a gateway that
 * exists but fails at cold start looks identical to a healthy one from Terraform's side, and the very
 * next thing the cutover does is write its URL into the on-chain resolver record.
 */
export async function smokeResolverGateway(state: DeploymentEnvState): Promise<void> {
  const endpoint = (await state.resolverServiceUrl()).replace(/\/$/, '');
  const url = `${endpoint}/health`;

  // Cold start on a 5 GB function pulling a fresh image is slow, and API Gateway surfaces that as a
  // 503 rather than a wait.
  const delaysMs = [0, 5_000, 15_000, 45_000];
  let lastError = '';
  for (const delay of delaysMs) {
    if (delay > 0) {
      await new Promise(r => setTimeout(r, delay));
    }
    try {
      const res = await fetch(url);
      if (res.ok) {
        console.error(`Gateway healthy at ${url}.`);
        return;
      }
      lastError = `HTTP ${res.status}`;
    } catch (err: unknown) {
      lastError = (err as Error).message;
    }
    console.error(`  gateway not up yet at ${url} (${lastError})`);
  }
  throw new Error(`gateway /health did not come up at ${url}: ${lastError}`);
}
