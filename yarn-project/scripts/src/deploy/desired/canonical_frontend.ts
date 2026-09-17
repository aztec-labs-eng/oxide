import { cliCredentialProvider } from '@oxide/deploy-lib/credentials.js';

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { gzipSync } from 'node:zlib';

import { checkedFile } from './adopted_label.js';
import { addCanonicalArtifacts } from './canonical_artifacts.js';
import type { DesiredContext } from './context.js';
import { assertFrontendCheckout } from './frontend.js';
import { type Json, type SavedPlan, canonicalJson, digest, json } from './plan.js';
import type { Resources } from './resources.js';
import { runPinnedWorkflow, workflowRevision } from './workflow.js';

const exec = promisify(execFile);
type Inspection = { complete: boolean; recoverable: boolean; observed: Json };

export async function addCanonicalFrontend(
  resources: Resources,
  context: DesiredContext,
  options: {
    sourceDirectory: string;
    checkout: string;
    frontendProfile?: string;
    savedPlan?: SavedPlan;
    portal: string;
    dependencies: string[];
  },
) {
  const config = context.spec.zkMoney;
  if (config?.target !== 'canonical-staging' && config?.target !== 'canonical-production') {
    throw new Error('Expected a canonical frontend target.');
  }
  const artifactIds = await addCanonicalArtifacts(resources, context, options.sourceDirectory, options.frontendProfile);
  const dependencies = [...options.dependencies, ...artifactIds];
  const revision = await assertFrontendCheckout(context, options.checkout);
  const bytes = checkedFile(options.sourceDirectory, config.profileSnapshot, config.profileSnapshotSha256);
  const invoke = async (operation: 'observe' | 'inspect' | 'compatibility', request: Json) => {
    await assertFrontendCheckout(context, options.checkout);
    const credentials = await cliCredentialProvider(options.frontendProfile)();
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      AWS_REGION: config.region,
      AWS_DEFAULT_REGION: config.region,
      AWS_ACCESS_KEY_ID: credentials.accessKeyId,
      AWS_SECRET_ACCESS_KEY: credentials.secretAccessKey,
      AWS_SESSION_TOKEN: credentials.sessionToken ?? '',
      AWS_PAGER: '',
      DESIRED_REQUEST: JSON.stringify(request),
    };
    delete env.AWS_PROFILE;
    try {
      const result = await exec(process.execPath, ['.github/scripts/canonical-wallet.mjs', operation], {
        cwd: options.checkout,
        env,
        maxBuffer: 8 * 1024 * 1024,
      });
      const line = result.stdout.split('\n').find(line => line.startsWith('CANONICAL_RESULT='));
      if (!line) {
        throw new Error('Missing canonical observation.');
      }
      return JSON.parse(line.slice('CANONICAL_RESULT='.length));
    } catch {
      throw new Error(
        'Canonical observation failed. Check the pinned wallet, authenticated delivery, cloud and account API identities.',
      );
    }
  };
  const base = json({
    target: config.target,
    ...(config.l1RpcOverrideSha256 ? { l1RpcOverrideSha256: config.l1RpcOverrideSha256 } : {}),
    ...(config.supersedes ? { supersedes: config.supersedes } : {}),
    revision,
    accountId: config.accountId,
    region: config.region,
    frontendUrl: config.url,
    profileUrl: config.profileUrl,
    profileId: config.profileId,
    versionId: config.versionId,
    profileGzipBase64: gzipSync(bytes).toString('base64'),
    profileSha256: config.profileSnapshotSha256,
    portal: options.portal,
    manifestUrl: context.spec.manifest.publicUrl,
    passkeyEnvironment: config.target === 'canonical-production' ? 'production' : 'staging',
    passkeyRpId: config.target === 'canonical-production' ? 'auth.zk.money' : 'staging.zk.money',
    admissionGate: true,
    proxy: { mode: 'retain' },
    storage: config.storage,
    accountService: config.accountService,
    viewerAuthorization: config.viewerAuthorization,
    ...(config.nodeAuthorization ? { nodeAuthorization: config.nodeAuthorization } : {}),
    artifacts: Object.fromEntries(
      Object.entries(config.artifacts).map(([id, pin]) => [id, { url: pin.url, sha256: pin.sha256 }]),
    ),
    authority: {
      chainId: context.spec.l1.chainId,
      registry: context.contracts.nameRegistry.address,
      domainOwner:
        context.spec.registrationOwner.kind === 'kms'
          ? context.spec.registrationOwner.address
          : context.spec.registrationOwner.signer.address,
      domainOwnerPublicKey: config.domainOwnerPublicKey,
    },
  }) as Record<string, Json>;
  const saved = options.savedPlan?.nodes.find(node => node.resource.id === `frontend/${config.target}`)?.baseline.delta;
  const previous = saved && typeof saved === 'object' && !Array.isArray(saved) ? saved.request : undefined;
  const request = previous ?? json({ ...base, before: await invoke('observe', base) });
  if (!request || typeof request !== 'object' || Array.isArray(request)) {
    throw new Error('Invalid canonical request.');
  }
  const { before: _before, ...savedBase } = request;
  if (digest(savedBase) !== digest(base)) {
    throw new Error('The canonical saved release differs from its desired inputs.');
  }
  const requestId = createHash('sha256').update(canonicalJson(request)).digest('hex');
  const baseline = request.before;
  const compatibility = resources.add({
    declaration: {
      id: 'external/canonical-compatibility',
      kind: 'external',
      operation: 'read',
      dependencies,
      inputs: base,
    },
    observe: async () => {
      for (const id of dependencies) {
        const dependency = await resources.byId.get(id)!.observe();
        if (!dependency.complete || dependency.blocked) {
          return { state: base, complete: false, delta: json({ waitingFor: id }) };
        }
      }
      await invoke('compatibility', base);
      return { state: base, complete: true, delta: json({ profile: config.profileId, retainContracts: true }) };
    },
  });
  const id = resources.add({
    declaration: {
      id: `frontend/${config.target}`,
      kind: 'frontend',
      phase: 'frontend',
      operation: 'publish',
      dependencies: [compatibility, ...dependencies],
      inputs: json({ config, revision }),
    },
    observe: async () => {
      const current = (await invoke('inspect', request)) as Inspection;
      const head = await workflowRevision(config.repository, config.ref);
      return {
        state: current.recoverable ? baseline : current.observed,
        complete: current.complete,
        ...(head !== revision ? { blocked: 'The canonical frontend ref moved. Save a new plan.' } : {}),
        applyGuard: digest(request),
        delta: { request, requestId },
      };
    },
    apply: async () => {
      await assertFrontendCheckout(context, options.checkout);
      await runPinnedWorkflow({
        repository: config.repository,
        ref: config.ref,
        revision,
        workflow:
          config.target === 'canonical-production' ? 'deploy-canonical-production.yml' : 'deploy-web-wallet.yml',
        requestId,
        inputs: { ['desired_request']: JSON.stringify(request), ['desired_request_id']: requestId },
        pendingOperations: context.pendingOperations,
      });
    },
  });
  return { id, close: () => {} };
}
