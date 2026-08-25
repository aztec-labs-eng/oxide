import { computeBuildDigest } from '@oxide/deploy-lib/build_digest.js';
import { type Env, parseEnvFlag } from '@oxide/deploy-lib/env.js';
import { profileFor } from '@oxide/deploy-lib/env_profile.js';
import type { Precondition } from '@oxide/deploy-lib/preconditions.js';
import { ResolverState } from '@oxide/deploy-lib/resolver_state.js';
import { ProtocolVersionState } from '@oxide/deploy-lib/state.js';

import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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
  const current = computeBuildDigest(REPO_ROOT);
  if (current.dirty) {
    throw new Error(
      `the tree is dirty (${current.digest}); a remote build checks out a pushed commit, so commit and push first.`,
    );
  }

  const profile = profileFor(env);
  const resolver = ResolverState.forEnv(env);
  // The tee sidecar repos are env-shared parameters; the version on this handle is never read.
  const shared = ProtocolVersionState.forEnv(env, 'unused');
  const images: [name: string, uri: string][] = [
    ['tee-proxy', await shared.ecrProxyUri()],
    ['tee-router', await shared.ecrRouterUri()],
    ['tee-registrar', await shared.ecrRegistrarUri()],
    ['resolver-service', await resolver.ecrResolverServiceUri()],
    ...(profile.deploysAccountAbstraction
      ? ([['account-service', await resolver.ecrAccountServiceUri()]] as [string, string][])
      : []),
    ...(profile.requiresRelayer ? ([['relayer', await resolver.ecrRelayerUri()]] as [string, string][]) : []),
  ];

  // world pre provisions the profile and publishes its name; an explicit env value overrides.
  const instanceProfile = process.env.OXIDE_BUILDER_INSTANCE_PROFILE ?? (await shared.builderInstanceProfile());

  const result = spawnSync('bash', [REMOTE_SCRIPT], {
    stdio: 'inherit',
    env: {
      ...process.env,
      ENV_NAME: env,
      GIT_SHA: current.commit,
      EXPECTED_DIGEST: current.digest,
      IMAGES_SPEC: images.map(([name, uri]) => `${name}=${uri}`).join(','),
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
