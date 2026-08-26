import { type Env, parseEnvFlag } from '@oxide/deploy-lib/env.js';
import { profileFor } from '@oxide/deploy-lib/env_profile.js';
import { environmentFor } from '@oxide/deploy-lib/environment_config.js';
import type { Precondition } from '@oxide/deploy-lib/preconditions.js';
import { ResolverState } from '@oxide/deploy-lib/resolver_state.js';
import { ProtocolVersionState } from '@oxide/deploy-lib/state.js';

import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { DEPLOY_SOURCE_COMMIT_ENV, requireRemoteBuildSource } from './source_policy.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const REMOTE_SCRIPT = path.join(REPO_ROOT, 'deploy', 'build', 'remote-build.sh');

/**
 * `oxide build --remote --env <e>`: run the image build on a throwaway EC2 builder and push straight
 * to the env's ECR repos, so this machine never builds or pushes those images — deploys find every
 * tag already present and skip. Takes --env, unlike the local build, because the push target is
 * placement: the env selects the account and the ECR repos. The tee-base cache warm stays local (the
 * enclave stamp at deploy time reads this machine's buildx cache), and the host build still runs
 * here — `oxide build --host-only && oxide build --images-only --only tee-base` is the local half.
 */
export async function runRemote(argv: readonly string[]): Promise<void> {
  const env = parseEnvFlag(argv);
  const current = requireRemoteBuildSource(REPO_ROOT, process.env[DEPLOY_SOURCE_COMMIT_ENV]);

  const profile = profileFor(env);
  const region = environmentFor(env).aws.region;
  const resolver = ResolverState.forEnv(env);
  // The tee sidecar repos are env-shared parameters; the version on this handle is never read.
  const shared = ProtocolVersionState.forEnv(env, 'unused');
  const [teeUri, proxyUri, routerUri, registrarUri, resolverUri, accountUri, relayerUri] = await Promise.all([
    shared.ecrTeeUri(),
    shared.ecrProxyUri(),
    shared.ecrRouterUri(),
    shared.ecrRegistrarUri(),
    resolver.ecrResolverServiceUri(),
    profile.deploysAccountAbstraction ? resolver.ecrAccountServiceUri() : Promise.resolve(''),
    profile.requiresRelayer ? resolver.ecrRelayerUri() : Promise.resolve(''),
  ]);
  const images: [name: string, uri: string][] = [
    ['tee-proxy', proxyUri],
    ['tee-router', routerUri],
    ['tee-registrar', registrarUri],
    ['resolver-service', resolverUri],
    ...(accountUri ? ([['account-service', accountUri]] as [string, string][]) : []),
    ...(relayerUri ? ([['relayer', relayerUri]] as [string, string][]) : []),
  ];

  // world pre provisions the profile and publishes its name; an explicit env value overrides.
  const instanceProfile = process.env.OXIDE_BUILDER_INSTANCE_PROFILE ?? (await shared.builderInstanceProfile());

  const result = spawnSync('bash', [REMOTE_SCRIPT], {
    stdio: 'inherit',
    env: {
      ...process.env,
      AWS_DEFAULT_REGION: region,
      AWS_REGION: region,
      ENV_NAME: env,
      GIT_SHA: current.commit,
      EXPECTED_DIGEST: current.digest,
      IMAGES_SPEC: images.map(([name, uri]) => `${name}=${uri}`).join(','),
      TEE_CACHE_URI: teeUri,
      OXIDE_BUILDER_INSTANCE_PROFILE: instanceProfile,
    },
  });
  if (result.status !== 0) {
    throw new Error(`deploy/build/remote-build.sh failed (exit ${result.status ?? 'signal ' + result.signal}).`);
  }
}

export function preconditions(opts: { env: Env }): Precondition[] {
  const shared = ProtocolVersionState.forEnv(opts.env, 'unused');
  return [
    {
      name: 'builder-profile-published',
      producedBy: 'pre:bootstrap',
      check: async () => {
        try {
          await shared.builderInstanceProfile();
          return undefined;
        } catch {
          return `no shared/builder/instance-profile-name parameter — run 'oxide world bootstrap --only pre --env ${opts.env}'.`;
        }
      },
    },
  ];
}
