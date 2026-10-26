import type { TelemetryClient, TelemetryConfig } from '@oxide/telemetry';

import { type Probe, type ProbeName, runProbe } from './runner.js';

export const SERVICE_NAME = 'oxide-probes';

/** The time that `main` gives telemetry start and flush after the probe timeout. */
export const TELEMETRY_GRACE_MS = 120_000;

export interface MainDeps {
  probes: Map<ProbeName, () => Probe>;
  initTelemetry(config: TelemetryConfig): Promise<TelemetryClient>;
  env: NodeJS.ProcessEnv;
}

/** Runs one probe and returns the exit code. It gives up after the probe timeout plus `TELEMETRY_GRACE_MS`. */
export async function main(argv: string[], deps: MainDeps): Promise<number> {
  const probe = deps.probes.get(argv[0] as ProbeName);
  if (!probe) {
    throw new Error(`Usage: main.js <${[...deps.probes.keys()].join('|')}>`);
  }
  const timeoutMs = Number(deps.env.OXIDE_PROBE_TIMEOUT_SECONDS || 1800) * 1000;
  const run = async () => {
    const telemetry = await deps.initTelemetry({
      serviceName: SERVICE_NAME,
      serviceVersion: deps.env.OXIDE_PROBES_VERSION,
    });
    const outcome = await runProbe(probe(), { meter: telemetry.getMeter(SERVICE_NAME), timeoutMs });
    await telemetry.flush();
    await telemetry.stop();
    return outcome === 'failed' ? 1 : 0;
  };
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`The probe process did not finish in ${(timeoutMs + TELEMETRY_GRACE_MS) / 1000}s`)),
      timeoutMs + TELEMETRY_GRACE_MS,
    );
  });
  try {
    return await Promise.race([run(), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/** Runs `main` and exits with its code, or with 1 when it throws, for example on an unknown probe or the timeout. */
export async function runAndExit(
  argv: string[],
  deps: MainDeps,
  exit: (code: number) => void,
  logError: (message: string) => void,
): Promise<void> {
  let code: number;
  try {
    code = await main(argv, deps);
  } catch (err) {
    logError(String(err));
    code = 1;
  }
  exit(code);
}
