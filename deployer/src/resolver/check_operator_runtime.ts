import { readFileSync } from 'node:fs';

import { parseJson, record, requireValue, stringField } from '../lib/commands.js';

async function publicHealth(url: string): Promise<void> {
  for (let attempt = 0; attempt < 12; attempt++) {
    try {
      const response = await fetch(new URL('/health', url), { signal: AbortSignal.timeout(10_000) });
      if (response.ok) {
        const body = record(await response.json(), 'gateway health response');
        requireValue(body.status === 'ok', 'gateway health response is not ready');
        return;
      }
    } catch {
      // CloudFront and Lambda can take time to become reachable after apply.
    }
    await new Promise(resolve => setTimeout(resolve, 15_000));
  }
  throw new Error(`gateway health did not become reachable at ${url}`);
}

// The operator's gateway answers its public health check. The contract links it serves are name-core's, and name-core
// checks them when it publishes.
export async function checkOperatorRuntime(
  runtime: Record<string, unknown>,
  mode: 'static' | 'live',
): Promise<Record<string, unknown>> {
  const publicUrl = stringField(runtime.public_url, 'public gateway URL');
  const observed = { publicUrl, live: mode === 'live' };
  if (mode === 'static') return observed;
  await publicHealth(publicUrl);
  console.error('Gateway health passed.');
  return observed;
}

// check_operator_runtime RUNTIME_OUTPUT_JSON {static|live}
export async function checkOperatorRuntimeCommand(args: string[]): Promise<void> {
  const [runtimeFile, mode, ...extra] = args;
  requireValue(
    runtimeFile && (mode === 'static' || mode === 'live') && extra.length === 0,
    'usage: check_operator_runtime RUNTIME_OUTPUT_JSON {static|live}',
  );
  const outputs = record(parseJson(readFileSync(runtimeFile), 'resolver runtime outputs'), 'resolver runtime outputs');
  const runtime = Object.fromEntries(Object.entries(outputs).map(([key, value]) => [key, record(value, key).value]));
  console.log(JSON.stringify(await checkOperatorRuntime(runtime, mode), null, 2));
}
