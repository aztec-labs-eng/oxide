import { cliCredentialProvider } from '@oxide/deploy-lib/credentials.js';

import { SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { SSMClient } from '@aws-sdk/client-ssm';
import { GetCallerIdentityCommand, STSClient } from '@aws-sdk/client-sts';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { checkedFile } from './adopted_label.js';
import { type ClaimFpcStatus, addClaimFpc } from './claim_fpc.js';
import type { DesiredContext } from './context.js';
import { assertFrontendCheckout } from './frontend.js';
import type { addL2Resources } from './l2_resources.js';
import { json } from './plan.js';
import type { ResolvedLabel } from './resolve.js';
import type { Resources } from './resources.js';
import { readSecret } from './secrets.js';

const exec = promisify(execFile);

export async function addCanonicalClaimFpc(
  resources: Resources,
  context: DesiredContext,
  label: ResolvedLabel,
  options: {
    sourceDirectory: string;
    checkout: string;
    frontendProfile?: string;
    l2: Awaited<ReturnType<typeof addL2Resources>>;
    environmentBindings: string[];
  },
) {
  const config = context.spec.zkMoney;
  if ((config?.target !== 'canonical-staging' && config?.target !== 'canonical-production') || !config.claimFpc) {
    return [];
  }
  const checkout = path.resolve(options.checkout);
  await assertFrontendCheckout(context, checkout);
  const bytes = checkedFile(options.sourceDirectory, config.profileSnapshot, config.profileSnapshotSha256);
  const profile = JSON.parse(bytes.toString());
  const input = {
    profile,
    profileId: config.profileId,
    versionId: config.versionId,
    profileSha256: config.profileSnapshotSha256,
    accountSchema: `account_${config.label.replaceAll('-', '_')}`,
    accountServiceUrl: config.accountService.url,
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
      id: 'external/canonical-claim-fpc',
      kind: 'external',
      operation: 'read',
      dependencies: [],
      inputs: json(input),
    },
    observe: async () => ({
      state: await preflight('prepare'),
      complete: true,
      delta: { configurationHash: prepared.configurationHash },
    }),
  });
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
  return claimFpc;
}
