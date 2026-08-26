import { type Env, parseEnvFlag, parseStringFlag } from '@oxide/deploy-lib/env.js';
import { profileFor } from '@oxide/deploy-lib/env_profile.js';
import { environmentFor } from '@oxide/deploy-lib/environment_config.js';
import type { Precondition } from '@oxide/deploy-lib/preconditions.js';
import { ResolverState } from '@oxide/deploy-lib/resolver_state.js';
import { ProtocolVersionState } from '@oxide/deploy-lib/state.js';

import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { DEPLOY_SOURCE_COMMIT_ENV, requireRemoteBuildSource } from './source_policy.js';
import { IMAGES } from './build_images.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const REMOTE_SCRIPT = path.join(REPO_ROOT, 'deploy', 'build', 'remote-build.sh');

/**
 * `oxide build --remote --env <e>`: run the image build on a throwaway EC2 builder and push straight
 * to the env's ECR repos, so this machine never builds or pushes those images — deploys find every
 * tag already present and skip. Takes --env, unlike the local build, because the push target is
 * placement: the env selects the account and the ECR repos. The tee-base cache warm stays local (the
 * enclave stamp at deploy time reads this machine's buildx cache), and the host build still runs
 * here — `oxide build --host-only && oxide build --images-only --only tee-base` is the local half.
 * `--only` scopes both the ECR lookup and the remote image build; unlike a full build, selecting a
 * source image does not implicitly warm tee-base.
 */
export async function runRemote(argv: readonly string[]): Promise<void> {
  const env = parseEnvFlag(argv);
  const current = requireRemoteBuildSource(REPO_ROOT, process.env[DEPLOY_SOURCE_COMMIT_ENV]);
  const only = selectRemoteImages(argv);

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
  const availableImages: [name: string, uri: string][] = [
    ['tee-proxy', proxyUri],
    ['tee-router', routerUri],
    ['tee-registrar', registrarUri],
    ['resolver-service', resolverUri],
    ...(accountUri ? ([['account-service', accountUri]] as [string, string][]) : []),
    ...(relayerUri ? ([['relayer', relayerUri]] as [string, string][]) : []),
  ];
  const images = only ? availableImages.filter(([name]) => only.includes(name)) : availableImages;
  const unavailable = (only ?? []).filter(name => name !== 'tee-base' && !images.some(([n]) => n === name));
  if (unavailable.length > 0) {
    throw new Error(`image(s) ${unavailable.join(', ')} are not deployed by the '${env}' profile.`);
  }
  const dockerfiles = new Map(IMAGES.map(image => [image.name, image.dockerfile]));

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
      IMAGE_DOCKERFILES_SPEC: images.map(([name]) => `${name}=${dockerfiles.get(name)!}`).join(','),
      BUILD_TEE_BASE: String(!only || only.includes('tee-base')),
      TEE_CACHE_URI: teeUri,
      HOST_ARTIFACTS_CACHE_URI: registrarUri,
      OXIDE_BUILDER_INSTANCE_PROFILE: instanceProfile,
    },
  });
  if (result.status !== 0) {
    throw new Error(`deploy/build/remote-build.sh failed (exit ${result.status ?? 'signal ' + result.signal}).`);
  }
}

/** Validate the image-only selector before the remote builder allocates anything. */
export function selectRemoteImages(argv: readonly string[]): string[] | undefined {
  const raw = parseStringFlag(argv, 'only');
  if (!raw) {
    return undefined;
  }
  const selected = raw.split(',');
  const known = new Set(['tee-base', ...IMAGES.map(image => image.name)]);
  const unknown = selected.filter(name => !known.has(name));
  if (unknown.length > 0) {
    throw new Error(`unknown image(s) ${unknown.join(', ')} (one of: ${[...known].join(', ')}).`);
  }
  return selected;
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
