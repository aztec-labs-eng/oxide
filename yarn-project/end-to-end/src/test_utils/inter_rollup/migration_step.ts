import { getLogger } from '@aztec-labs/end-to-end/fixtures/utils.js';

/** Where in a migration run a step runs: the source, and the scenario when the step belongs to one. */
export interface MigrationContext {
  source: string;
  scenario?: string;
  /** The directory that keeps the logs of every process in the run. */
  logDir: string;
}

/** A failed step. Its message names the source, the scenario and the step, and points at the logs. */
export class MigrationStepError extends Error {
  constructor(context: MigrationContext, step: string, cause: unknown) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    super(
      `Migration from source ${context.source}, scenario ${context.scenario ?? '(shared setup)'}, ` +
        `failed at step "${step}": ${reason}\nLogs of every process: ${context.logDir}`,
      { cause },
    );
    this.name = 'MigrationStepError';
  }
}

/** The logger of the migration tests. */
export const migrationLogger = getLogger();

/** Runs one named step. A failure names the source, the scenario and the step. */
export async function step<T>(context: MigrationContext, name: string, fn: () => Promise<T>): Promise<T> {
  const where = context.scenario ? `${context.source}/${context.scenario}` : context.source;
  migrationLogger.info(`[migration ${where}] ${name}`);
  try {
    return await fn();
  } catch (err) {
    if (err instanceof MigrationStepError) {
      throw err;
    }
    throw new MigrationStepError(context, name, err);
  }
}
