import { cliCredentialProvider } from '@oxide/deploy-lib/credentials.js';

import { SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { SSMClient } from '@aws-sdk/client-ssm';
import { GetCallerIdentityCommand, STSClient } from '@aws-sdk/client-sts';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { gzipSync } from 'node:zlib';

import { addWalletAccountService } from './account_service.js';
import { type ClaimFpcStatus, addClaimFpc } from './claim_fpc.js';
import type { DesiredContext } from './context.js';
import type { addL2Resources } from './l2_resources.js';
import { type SavedPlan, digest, json } from './plan.js';
import { publicGenerationDocument } from './public_document.js';
import type { ResolvedLabel } from './resolve.js';
import type { Resources } from './resources.js';
import { readSecret } from './secrets.js';
import { runPinnedWorkflow, workflowRevision } from './workflow.js';

const exec = promisify(execFile);
const sha256 = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
export async function assertFrontendCheckout(context: DesiredContext, checkout: string): Promise<string> {
  const config = context.spec.zkMoney;
  if (!config) {
    throw new Error('A frontend checkout needs a repository and revision in desired state.');
  }
  const revision = (await exec('git', ['-C', checkout, 'rev-parse', 'HEAD'])).stdout.trim();
  if (
    revision !== config.revision ||
    (await exec('git', ['-C', checkout, 'status', '--porcelain', '--untracked-files=no'])).stdout.trim()
  ) {
    throw new Error('The frontend checkout must be clean at its reviewed revision.');
  }
  return revision;
}

export async function addFrontend(
  resources: Resources,
  context: DesiredContext,
  label: ResolvedLabel,
  options: {
    sourceDirectory: string;
    planDirectory: string;
    checkout: string;
    dependencies: string[];
    savedPlan?: SavedPlan;
    frontendProfile?: string;
    l2: Awaited<ReturnType<typeof addL2Resources>>;
    environmentBindings: string[];
  },
) {
  const config = context.spec.zkMoney!;
  if (config.target !== 'staging') {
    throw new Error('This operation requires a generation frontend.');
  }
  const checkout = path.resolve(options.checkout);
  const revision = await assertFrontendCheckout(context, checkout);
  const bytes = readFileSync(path.resolve(options.sourceDirectory, config.profileSnapshot));
  if (sha256(bytes) !== config.profileSnapshotSha256) {
    throw new Error('The frontend profile snapshot changed.');
  }
  const profile = JSON.parse(bytes.toString());
  const input = {
    profile,
    profileId: config.profileId,
    versionId: config.versionId,
    profileSha256: config.profileSnapshotSha256,
    accountSchema: `account_${config.label.replaceAll('-', '_')}`,
    accountServiceUrl: `https://account-gen-${config.label}.staging.zk.money`,
    nodeUrl: label.config.aztecNodeUrl,
    registryAddress: context.spec.l1.aztecRegistry.address,
    rollupAddress: label.inputs.rollup,
    domainOwnerPublicKey: config.domainOwnerPublicKey,
    tuple: {
      ...label.predicted.addresses,
      portal: label.predicted.addresses.portal,
      token: context.spec.l1.token.address,
      registry: context.contracts.nameRegistry.address,
      registrationController: context.contracts.registrationController.address,
      namePortal: context.contracts.namePortal.address,
      accountFactory: context.contracts.accountFactory.address,
      l2Token: label.l2.token.instance.address,
      l2SipaBroadcaster: label.l2.broadcaster.instance.address,
      fpcBeneficiary: label.inputs.fpcBeneficiary,
      fpcBeneficiarySalt: label.config.claimFpc.salt,
    },
    l2Classes: {
      token: label.l2.token.instance.currentContractClassId,
      broadcaster: label.l2.broadcaster.instance.currentContractClassId,
    },
    registrationOwner:
      context.spec.registrationOwner.kind === 'kms'
        ? context.spec.registrationOwner.address
        : context.spec.registrationOwner.signer.address,
    claimFpc: { classId: label.config.claimFpc.classId, address: label.inputs.fpcBeneficiary },
  };
  const invoke = async (
    script: 'desired-preflight' | 'desired-claim-fpc',
    payload: unknown,
    secrets: Record<string, string> = {},
  ) => {
    await assertFrontendCheckout(context, checkout);
    const directory = mkdtempSync(path.join(tmpdir(), 'oxide-frontend-'));
    try {
      const file = path.join(directory, 'input.json');
      writeFileSync(file, JSON.stringify(payload), { mode: 0o600 });
      const result = await exec(
        'pnpm',
        ['--filter', '@obsidion/backend', 'exec', 'tsx', `scripts/${script}.ts`, file],
        {
          cwd: checkout,
          env: {
            ...process.env,
            ...secrets,
            DESIRED_L1_RPC_URL: context.rpc.value(),
            DESIRED_AZTEC_API_KEY: label.apiKey?.value() ?? '',
          },
          maxBuffer: 1024 * 1024,
        },
      );
      const prefix = script === 'desired-preflight' ? 'DESIRED_PREFLIGHT=' : 'DESIRED_CLAIM_FPC=';
      const line = result.stdout.split('\n').find(line => line.startsWith(prefix));
      if (!line) {
        throw new Error('Frontend preflight returned no compatibility result.');
      }
      return json(JSON.parse(line.slice(prefix.length)));
    } catch {
      throw new Error(
        'Frontend compatibility preflight failed. Check the pinned frontend, profile and ClaimFPC state before applying.',
      );
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  };
  const preflight = (check: 'prepare' | 'runtime') => invoke('desired-preflight', { ...input, check });
  const prepared = await preflight('prepare');
  if (
    !prepared ||
    typeof prepared !== 'object' ||
    Array.isArray(prepared) ||
    typeof prepared.configurationHash !== 'string'
  ) {
    throw new Error('The frontend did not return the expected ClaimFPC configuration hash.');
  }
  const compatibility = resources.add({
    declaration: {
      id: 'external/frontend-compatibility',
      kind: 'external',
      operation: 'read',
      dependencies: [],
      inputs: json({
        repository: config.repository,
        revision,
        profileSha256: config.profileSnapshotSha256,
        tuple: input.tuple,
        domainOwnerPublicKey: config.domainOwnerPublicKey,
      }),
    },
    observe: async () => ({
      state: await preflight('prepare'),
      complete: true,
      delta: { profile: config.profileId, version: config.versionId, claimFpc: label.inputs.fpcBeneficiary },
    }),
  });
  for (const resource of resources.byId.values()) {
    if (['l1-contract', 'l1-binding', 'l2-account', 'l2-contract'].includes(resource.declaration.kind)) {
      resource.declaration.dependencies.push(compatibility);
      resource.declaration.dependencies.sort();
    }
  }
  let claimFpc: string[] = [];
  if (config.claimFpc) {
    const settings = { region: config.claimFpc.region, credentials: cliCredentialProvider(options.frontendProfile) };
    const sts = new STSClient(settings);
    const account = await sts.send(new GetCallerIdentityCommand({})).finally(() => sts.destroy());
    if (account.Account !== config.claimFpc.accountId) {
      throw new Error('The ClaimFPC password credentials select another AWS account.');
    }
    const clients = { ssm: new SSMClient(settings), secrets: new SecretsManagerClient(settings) };
    const password = await readSecret(config.claimFpc.password, clients).finally(() => {
      clients.ssm.destroy();
      clients.secrets.destroy();
    });
    const operator = options.l2.accounts.get('operator')!;
    const operatorKey = await context.secret(label.config.operator.key);
    const claimInput = {
      ...input,
      salt: label.config.claimFpc.salt,
      passwordHash: label.password.value(),
      operator: { address: operator.address.toString(), salt: label.config.operator.salt },
    };
    claimFpc = addClaimFpc(resources, context, label, {
      operator,
      dependencies: [compatibility, 'environment/contracts/accountFactory', ...options.environmentBindings],
      inputs: json({
        ...claimInput,
        password: { ...password.identity, accountId: config.claimFpc.accountId, region: config.claimFpc.region },
        operatorKey: operatorKey.identity,
      }),
      configurationHash: prepared.configurationHash,
      run: async operation =>
        (await invoke(
          'desired-claim-fpc',
          { ...claimInput, operation },
          {
            DESIRED_CLAIM_FPC_PASSWORD: password.value(),
            ...(operation === 'inspect' ? {} : { DESIRED_OPERATOR_SECRET: operatorKey.value() }),
          },
        )) as unknown as ClaimFpcStatus,
    });
  }
  const id = 'frontend/staging';
  const publicDocument = (url: string) =>
    publicGenerationDocument(url, {
      accountId: config.accountService.accountId,
      region: config.accountService.region,
      credentials: cliCredentialProvider(options.frontendProfile),
      bucketFact: `/obsidion/staging/facts/${url === config.profileUrl ? 'config-service' : 'web-wallet'}/bucket`,
      key:
        url === config.profileUrl
          ? `profiles/${config.profileId}.json`
          : `generations/wallet-gen-${config.label}/build-target.json`,
    });
  const live = async () => {
    const [profile, build] = await Promise.all([
      publicDocument(config.profileUrl),
      publicDocument(new URL('build-target.json', config.url).href),
    ]);
    return {
      profileSha256: profile ? sha256(profile) : null,
      buildTargetSha256: build ? sha256(build) : null,
      build: build ? (JSON.parse(build.toString()) as Record<string, unknown>) : null,
    };
  };
  const savedDelta = options.savedPlan?.nodes.find(n => n.resource.id === id || n.resource.id === 'frontend/profile')
    ?.baseline.delta;
  const baseline =
    savedDelta && typeof savedDelta === 'object' && !Array.isArray(savedDelta) ? savedDelta.request : undefined;
  const before = await live();
  const request =
    baseline ??
    json({
      revision,
      target: config.target,
      handle: `wallet-gen-${config.label}`,
      testAccounts: true,
      profileGzipBase64: gzipSync(bytes).toString('base64'),
      profileSha256: config.profileSnapshotSha256,
      profileId: config.profileId,
      versionId: config.versionId,
      profileUrl: config.profileUrl,
      frontendUrl: config.url,
      portal: label.predicted.addresses.portal,
      manifestUrl: context.spec.manifest.publicUrl,
      before: { profileSha256: before.profileSha256, buildTargetSha256: before.buildTargetSha256 },
    });
  const requestBody = JSON.stringify(request);
  const { before: _before, ...requestIdentity } = request as Record<string, unknown>;
  const requestId = sha256(JSON.stringify(requestIdentity));
  const branchRevision = () => workflowRevision(config.repository, config.ref);
  const profileDelivery = resources.add({
    declaration: {
      id: 'frontend/profile',
      kind: 'manifest',
      phase: 'publish',
      operation: 'publish',
      dependencies: ['environment/manifest-delivery', compatibility],
      inputs: json({ profileUrl: config.profileUrl, profileSha256: config.profileSnapshotSha256, revision }),
    },
    observe: async () => {
      const current = await publicDocument(config.profileUrl);
      return {
        state: current ? sha256(current) : null,
        complete: current !== null && sha256(current) === config.profileSnapshotSha256,
        delta: { request, requestId },
      };
    },
    apply: async () => {
      await assertFrontendCheckout(context, checkout);
      const credentials = await cliCredentialProvider(options.frontendProfile)();
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        AWS_REGION: config.accountService.region,
        AWS_DEFAULT_REGION: config.accountService.region,
        AWS_ACCESS_KEY_ID: credentials.accessKeyId,
        AWS_SECRET_ACCESS_KEY: credentials.secretAccessKey,
        AWS_SESSION_TOKEN: credentials.sessionToken ?? '',
        AWS_PAGER: '',
        DESIRED_REQUEST: requestBody,
        DESIRED_REQUEST_ID: requestId,
        GITHUB_SHA: revision,
      };
      delete env.AWS_PROFILE;
      try {
        await exec(process.execPath, ['.github/scripts/desired-web-wallet.mjs', 'publish-profile'], {
          cwd: checkout,
          env,
          maxBuffer: 1024 * 1024,
        });
      } catch {
        throw new Error(
          'The generation profile publication failed. Inspect its stored and public versions before retrying.',
        );
      }
    },
  });
  const accountApi = await addWalletAccountService(resources, context, {
    ...options,
    checkout,
    compatibility,
    profileDelivery,
    assertCheckout: () => assertFrontendCheckout(context, checkout),
  });
  const runtimeDependencies = [
    ...options.dependencies,
    ...claimFpc,
    compatibility,
    profileDelivery,
    accountApi.id,
  ].sort();
  const runtime = resources.add({
    declaration: {
      id: 'external/frontend-runtime',
      kind: 'external',
      phase: 'frontend',
      operation: 'read',
      dependencies: runtimeDependencies,
      inputs: json({ ...input, revision }),
    },
    observe: async () => {
      for (const id of runtimeDependencies) {
        const dependency = await resources.byId.get(id)!.observe();
        if (!dependency.complete || dependency.blocked) {
          return { state: prepared, complete: false, delta: json({ waitingFor: id }) };
        }
      }
      return { state: await preflight('runtime'), complete: true, delta: json({ profile: config.profileId }) };
    },
  });
  resources.add({
    declaration: {
      id,
      kind: 'frontend',
      phase: 'frontend',
      operation: 'publish',
      dependencies: [runtime],
      inputs: json(config),
    },
    observe: async () => {
      const current = await live();
      const head = await branchRevision();
      return {
        state: json({ profileSha256: current.profileSha256, buildTargetSha256: current.buildTargetSha256 }),
        complete:
          current.profileSha256 === config.profileSnapshotSha256 &&
          current.build?.desiredRequest === requestId &&
          current.build?.sourceRevision === revision &&
          current.build?.profileSnapshotSha256 === config.profileSnapshotSha256,
        ...(head !== revision ? { blocked: 'The frontend ref moved. Pin the new revision and save a new plan.' } : {}),
        recoveryStates: [
          json({ profileSha256: config.profileSnapshotSha256, buildTargetSha256: before.buildTargetSha256 }),
        ],
        delta: { request, requestId },
        applyGuard: digest(request),
      };
    },
    apply: async () => {
      await assertFrontendCheckout(context, checkout);
      await runPinnedWorkflow({
        repository: config.repository,
        ref: config.ref,
        revision,
        workflow: 'deploy-web-wallet.yml',
        requestId,
        inputs: { ['desired_request']: requestBody, ['desired_request_id']: requestId },
        pendingOperations: context.pendingOperations,
      });
    },
  });
  return { id, compatibility, close: accountApi.close };
}
