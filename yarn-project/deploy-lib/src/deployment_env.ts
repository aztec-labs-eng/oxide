/**
 * `--deployment-env` and `--<flag> <value>` parsing for the ops scripts. The deployment env names the AWS scope
 * {@link DeploymentEnvState} reads, `/oxide/<deployment-env>/…`.
 */

export type DeploymentEnv = 'dev' | 'staging' | 'prod';

const SUPPORTED_DEPLOYMENT_ENVS: readonly DeploymentEnv[] = ['dev', 'staging', 'prod'];

/** Validate a bare deployment env value against the supported whitelist. Throws on any unknown value. */
export function requireDeploymentEnv(value: string): DeploymentEnv {
  if (!SUPPORTED_DEPLOYMENT_ENVS.includes(value as DeploymentEnv)) {
    throw new Error(`deployment env '${value}' not supported. Supported: ${SUPPORTED_DEPLOYMENT_ENVS.join(', ')}.`);
  }
  return value as DeploymentEnv;
}

/**
 * Read `--deployment-env <value>` from argv and validate it. Throws when the flag is absent or the value is
 * unknown — a deployment env is never inferred.
 */
export function parseDeploymentEnvFlag(argv: readonly string[]): DeploymentEnv {
  const idx = argv.indexOf('--deployment-env');
  if (idx === -1) {
    throw new Error('--deployment-env is required (one of: ' + SUPPORTED_DEPLOYMENT_ENVS.join(', ') + ')');
  }
  const value = argv[idx + 1];
  if (!value) {
    throw new Error('--deployment-env requires a value (one of: ' + SUPPORTED_DEPLOYMENT_ENVS.join(', ') + ')');
  }
  return requireDeploymentEnv(value);
}

/**
 * Pop a `--<name> <value>` arg out of an argv-style array and return it (or `undefined`).
 */
export function parseStringFlag(argv: readonly string[], name: string): string | undefined {
  const idx = argv.indexOf(`--${name}`);
  if (idx === -1) {
    return undefined;
  }
  const value = argv[idx + 1];
  if (!value || value.startsWith('--')) {
    throw new Error(`--${name} requires a value`);
  }
  return value;
}
