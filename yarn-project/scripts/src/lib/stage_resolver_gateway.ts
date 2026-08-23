import type { ResolverState } from '@oxide/deploy-lib/resolver_state.js';

export async function smokeResolverGateway(state: ResolverState): Promise<void> {
  const endpoint = (await state.resolverServiceUrl()).replace(/\/$/, '');
  const url = `${endpoint}/health`;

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
