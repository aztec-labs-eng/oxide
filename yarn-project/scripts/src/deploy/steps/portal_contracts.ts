import { createAztecNodeClient } from '@aztec/aztec.js/node';

import { approvalFor } from '@oxide/deploy-lib/approval.js';
import { deployerAddress } from '@oxide/deploy-lib/deployer_account.js';
import { parseEnvFlag, parseStringFlag } from '@oxide/deploy-lib/env.js';
import { profileFor } from '@oxide/deploy-lib/env_profile.js';
import { isUnfunded } from '@oxide/deploy-lib/funding.js';
import { type Ledger, type ProtocolLedgerTask, protocolLedger } from '@oxide/deploy-lib/ledger.js';
import type { Precondition } from '@oxide/deploy-lib/preconditions.js';
import { ProtocolVersionState } from '@oxide/deploy-lib/state.js';

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPublicClient, http } from 'viem';

import { runAsScript } from '../../lib/entrypoint.js';
import { requireFpcBeneficiary } from '../claim_fpc_env.js';
import type { StepOpts } from '../cli_args.js';
import { chainGuard } from '../guards.js';
import { importDeployerKeystore } from '../keystore.js';
import { resolveAztecDeployment } from '../resolve_aztec_deployment.js';
import { readPricingConfigEnv } from './config.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', '..');
const L1_DIR = path.join(REPO_ROOT, 'l1-contracts');
const TESTNET_PRICING = path.join(REPO_ROOT, 'deploy', 'config', 'pricing.testnet.json');
const FORGE_SCRIPT = 'script/DeployOxide.s.sol:DeployOxide';
const WITHDRAWAL_SUBSIDY_MANAGER_SCRIPT = 'script/DeployWithdrawalSubsidyManager.s.sol:DeployWithdrawalSubsidyManager';
const FORGE_SCRIPT_FILE = 'DeployOxide.s.sol';
const WITHDRAWAL_SUBSIDY_MANAGER_SCRIPT_FILE = 'DeployWithdrawalSubsidyManager.s.sol';
const MANIFEST_REL = 'out/oxide-deploy-manifest.json';
const SUBSIDY_MANAGER_MANIFEST_REL = 'out/oxide-subsidy-manager-manifest.json';

interface DeployManifest {
  portal: string;
  pool: string;
  depositSubsidyManager: string;
  frozenNotes: string;
  frozenDeposit: string;
  unprocessedDeposit: string;
  operationExecutor: string;
  firstProverProofSubmitter: string;
  fpcFunder: string;
}

type VerifyManifest = Partial<DeployManifest> & { withdrawalSubsidyManager?: string };

export async function run(opts?: StepOpts): Promise<void> {
  const env = opts?.env ?? parseEnvFlag(process.argv);
  const version = opts?.version ?? parseStringFlag(process.argv, 'version');
  const force = opts?.force ?? process.argv.includes('--force');
  const plan = opts?.plan ?? process.argv.includes('--plan');
  const approved = opts?.approved ?? (approvalFor(env) === 'auto' || process.argv.includes('--yes'));

  if (!version) {
    throw new Error(`--env ${env} requires --version <v> (per-version SSM scope, e.g. --version v4).`);
  }
  const profile = profileFor(env);
  if (profile.l1Token === 'seeded' && !parseStringFlag(process.argv, 'pricing-config')) {
    throw new Error(
      `portal-contracts: --pricing-config is required on '${env}' — subsidy pricing is a governance choice.`,
    );
  }
  const pricingConfigEnv = readPricingConfigEnv(
    process.argv,
    profile.l1Token === 'deploy-test' ? TESTNET_PRICING : undefined,
  );
  const state = ProtocolVersionState.forEnv(env, version);

  if (process.argv.includes('--verify')) {
    ensureBuilt();
    await verifyRecorded(state, version);
    return;
  }

  const ledger = protocolLedger(state);
  ensureBuilt();

  const [
    token,
    certManager,
    nitroValidator,
    priceFeed,
    accountRegistry,
    chainId,
    aztecNodeUrl,
    pin,
    l1RpcUrl,
    etherscanKey,
    fpcBeneficiary,
  ] = await Promise.all([
    state.token(),
    state.certManager(),
    state.nitroValidator(),
    state.priceFeed(),
    state.accountRegistry(),
    state.chainId(),
    state.aztecNodeUrl(),
    state.rollupVersionPin(),
    state.l1RpcUrl(),
    state.etherscanApiKey(),
    requireFpcBeneficiary(env),
  ]);

  const aztecDeployment = await resolveAztecDeployment(aztecNodeUrl, pin || undefined);
  if (aztecDeployment.chainId !== chainId) {
    throw new Error(
      `Aztec node L1 chainId=${aztecDeployment.chainId} does not match configured chainId=${chainId}. ` +
        'Refusing to deploy rollup-bound contracts against a split L1/Aztec configuration.',
    );
  }

  await chainGuard(state, l1RpcUrl);

  console.error(
    `Resolved L1 inputs for '${version}': chain=${chainId} token=${token} cert=${certManager} ` +
      `validator=${nitroValidator} priceFeed=${priceFeed} rollupVer=${aztecDeployment.rollupVersion}` +
      `${pin ? ' (pinned)' : ''}`,
  );

  const forgeEnv: NodeJS.ProcessEnv = {
    ...process.env,
    L1_RPC_URL: l1RpcUrl,
    OXIDE_TOKEN: token,
    OXIDE_CERT_MANAGER: certManager,
    OXIDE_NITRO_VALIDATOR: nitroValidator,
    OXIDE_PRICE_FEED: priceFeed,
    OXIDE_REGISTRY: aztecDeployment.registry,
    OXIDE_ROLLUP_VERSION: aztecDeployment.rollupVersion,
    OXIDE_ACCOUNT_REGISTRY: accountRegistry,
    OXIDE_FPC_BENEFICIARY: fpcBeneficiary,
    OXIDE_FPC_FUNDING_CUT: profile.fpcFundingCut,
    OXIDE_MANIFEST_PATH: MANIFEST_REL,
  };
  if (etherscanKey) {
    forgeEnv.ETHERSCAN_API_KEY = etherscanKey;
  }

  if (plan) {
    const owner = process.env.OXIDE_OWNER ?? (await deployerAddress(state));
    forgeEnv.OXIDE_OWNER = owner;
    console.error('== Simulation (no broadcast) ==');
    execFileSync('forge', ['script', FORGE_SCRIPT, '--rpc-url', 'l1', '--sender', owner], {
      cwd: L1_DIR,
      env: forgeEnv,
      stdio: 'inherit',
    });
    console.error(
      '--plan: would broadcast DeployOxide then DeployWithdrawalSubsidyManager, ' +
        'and record portal + subsidy managers + verifiers + aztec deployment. No txs, no SSM writes.',
    );
    return;
  }

  const signer = await resolveDeployerSigner(state);
  try {
    forgeEnv.OXIDE_OWNER = process.env.OXIDE_OWNER ?? signer.address;
    Object.assign(forgeEnv, signer.env);

    const owner = forgeEnv.OXIDE_OWNER;
    const portalInputs = {
      chainId,
      token,
      certManager,
      nitroValidator,
      priceFeed,
      accountRegistry,
      fpcBeneficiary,
      fpcFundingCut: profile.fpcFundingCut,
      rollupVersionPin: pin,
      owner,
    };
    if (!(await hasWork(ledger, portalInputs, chainId, owner, pricingConfigEnv, force))) {
      console.log(`Nothing to deploy for '${version}' — both L1 tasks are complete for these inputs.`);
      console.log('Re-deploy with --force, or re-run explorer verification with --verify.');
      return;
    }

    const client = createPublicClient({ transport: http(l1RpcUrl) });
    const balance = await client.getBalance({ address: signer.address as `0x${string}` });
    if (balance === 0n) {
      throw new Error(
        `deployer ${signer.address} has zero balance on chain ${chainId}. Fund it (faucet for testnets).`,
      );
    }
    const postDeployOwner = process.env.OXIDE_POST_DEPLOY_OWNER;
    console.error(
      `Ready to deploy the '${version}' L1 tuple: deployer/owner=${signer.address} via ${signer.kind} ` +
        `(balance ${balance} wei); ` +
        `subsidy managers end up owned by ${postDeployOwner ?? `${forgeEnv.OXIDE_OWNER} (OXIDE_POST_DEPLOY_OWNER unset)`}`,
    );

    if (!approved) {
      throw new Error(
        `'${env}' requires an approval before broadcasting. Re-run through \`oxide protocol deploy\`, which asks, ` +
          'or pass --yes to take the decision yourself.',
      );
    }

    const broadcastArgs = (script: string, env: NodeJS.ProcessEnv) =>
      execFileSync(
        'forge',
        // --slow sends sequentially and waits per receipt: parallel receipt polling can burst past the RPC
        // provider's rate limit and kill the run after the broadcast but before the ledger record is written.
        ['script', script, '--rpc-url', 'l1', '--sender', signer.address, ...signer.forgeArgs, '--broadcast', '--slow'],
        { cwd: L1_DIR, env, stdio: 'inherit' },
      );

    const portalClaim = await ledger.claim('deploy-portal', portalInputs, { force });
    if (portalClaim) {
      console.error('== Broadcast: portal ==');
      broadcastArgs(FORGE_SCRIPT, forgeEnv);
      const manifest = readManifest();

      await state.setPortal(manifest.portal);
      await state.setPool(manifest.pool);
      await state.setDepositSubsidyManager(manifest.depositSubsidyManager);
      await state.setOperationExecutor(manifest.operationExecutor);
      await state.setFirstProverProofSubmitter(manifest.firstProverProofSubmitter);
      await state.setFpcFunder(manifest.fpcFunder);
      await state.writeFpcBeneficiary(fpcBeneficiary);
      await state.setVerifiers({
        frozenNotes: manifest.frozenNotes,
        frozenDeposit: manifest.frozenDeposit,
        unprocessedDeposit: manifest.unprocessedDeposit,
      });
      await state.setAztecDeployment(aztecDeployment);

      const provenCheckpoint = Number(await createAztecNodeClient(aztecNodeUrl).getCheckpointNumber('proven'));
      if (provenCheckpoint >= 1) {
        await state.setDeploymentStartCheckpoint(provenCheckpoint);
      }

      await portalClaim.complete({
        ...manifest,
        aztecDeployment,
        broadcast: readBroadcastRecord(FORGE_SCRIPT_FILE, chainId),
      });
      console.error(`Portal deployed: ${manifest.portal} (run ${portalClaim.runId})`);
    } else {
      console.error('deploy-portal: already complete for these inputs — skipping.');
    }

    const portal = await recordedPortal(ledger, state);
    const subsidyInputs = { ...definedEnv(pricingConfigEnv), portal, chainId, owner };
    const subsidyClaim = await ledger.claim('deploy-withdrawal-subsidy-manager', subsidyInputs, { force });
    if (subsidyClaim) {
      console.error('== Broadcast: withdrawal subsidy manager ==');
      broadcastArgs(WITHDRAWAL_SUBSIDY_MANAGER_SCRIPT, {
        ...forgeEnv,
        ...pricingConfigEnv,
        OXIDE_PORTAL: portal,
        OXIDE_SUBSIDY_MANAGER_MANIFEST_PATH: SUBSIDY_MANAGER_MANIFEST_REL,
      });
      const withdrawalSubsidyManager = readWithdrawalSubsidyManager();
      await state.setWithdrawalSubsidyManager(withdrawalSubsidyManager);
      await subsidyClaim.complete({
        withdrawalSubsidyManager,
        broadcast: readBroadcastRecord(WITHDRAWAL_SUBSIDY_MANAGER_SCRIPT_FILE, chainId),
      });
      console.error(`Withdrawal subsidy manager deployed: ${withdrawalSubsidyManager} (run ${subsidyClaim.runId})`);
    } else {
      console.error('deploy-withdrawal-subsidy-manager: already complete for these inputs — skipping.');
    }

    console.error(`\nL1 tuple complete for '${version}': portal=${portal}`);

    if (etherscanKey && chainId !== '31337') {
      await verifyRecorded(state, version);
    } else {
      console.error('No Etherscan key or local dev chain — skipping source verification.');
    }
  } finally {
    signer.cleanup();
  }
}

async function hasWork(
  ledger: Ledger<ProtocolLedgerTask>,
  portalInputs: Record<string, string>,
  chainId: string,
  owner: string,
  pricingConfigEnv: NodeJS.ProcessEnv,
  force: boolean,
): Promise<boolean> {
  if (await ledger.pending('deploy-portal', portalInputs, { force })) {
    return true;
  }
  const portal = ((await ledger.outputs('deploy-portal')) as { portal?: string } | undefined)?.portal ?? '';
  const subsidyInputs = { ...definedEnv(pricingConfigEnv), portal, chainId, owner };
  return ledger.pending('deploy-withdrawal-subsidy-manager', subsidyInputs, { force });
}

async function recordedPortal(ledger: Ledger<ProtocolLedgerTask>, state: ProtocolVersionState): Promise<string> {
  const fromLedger = ((await ledger.outputs('deploy-portal')) as { portal?: string } | undefined)?.portal;
  const portal = fromLedger ?? (await state.getPortal());
  if (!portal) {
    throw new Error('no portal recorded — deploy-portal has not completed.');
  }
  return portal;
}

function definedEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined)) as Record<string, string>;
}

interface BroadcastTx {
  transactionType: string;
  contractName?: string;
  contractAddress?: string;
  hash?: string;
}

function readBroadcastRecord(scriptFile: string, chainId: string): Record<string, unknown> | undefined {
  const recordPath = path.join(L1_DIR, 'broadcast', scriptFile, chainId, 'run-latest.json');
  try {
    const doc = JSON.parse(readFileSync(recordPath, 'utf8')) as {
      transactions?: BroadcastTx[];
      commit?: string;
      timestamp?: number;
    };
    return {
      commit: doc.commit,
      timestamp: doc.timestamp,
      contracts: (doc.transactions ?? [])
        .filter(t => t.transactionType === 'CREATE' || t.transactionType === 'CREATE2')
        .map(t => ({ name: t.contractName, address: t.contractAddress, txHash: t.hash })),
    };
  } catch {
    console.error(`  NOTE: no forge broadcast record at ${recordPath} — recording addresses only.`);
    return undefined;
  }
}

interface DeployerSigner {
  address: string;
  kind: string;
  forgeArgs: string[];
  env: NodeJS.ProcessEnv;
  cleanup: () => void;
}

async function resolveDeployerSigner(state: ProtocolVersionState): Promise<DeployerSigner> {
  const keyArn = await state.signingKeyArn('deployer');
  if (keyArn) {
    const address = await state.signingKeyAddress('deployer');
    if (!address) {
      throw new Error(
        `${state.keyParam('deployer', 'arn')} is set but ${state.keyParam('deployer', 'address')} is not. ` +
          'Re-apply the 30-keys stack — the address is published with the ARN and --sender needs it.',
      );
    }
    return {
      address,
      kind: `KMS (${keyArn})`,
      forgeArgs: ['--aws'],
      env: { AWS_KMS_KEY_ID: keyArn },
      cleanup: () => {},
    };
  }

  const ks = importDeployerKeystore(await state.deployerKey());
  return {
    address: ks.address,
    kind: 'an ephemeral keystore',
    forgeArgs: ['--keystore', ks.keystoreFile, '--password-file', ks.passwordFile],
    env: {},
    cleanup: ks.cleanup,
  };
}

function ensureBuilt(): void {
  const generated = path.join(L1_DIR, 'src/generated/FrozenNotesRefundVerifier.sol');
  if (!existsSync(generated)) {
    throw new Error('generated verifiers missing — run the build first.');
  }
  if (!existsSync(path.join(L1_DIR, 'out'))) {
    throw new Error('forge artifacts missing — run the build first.');
  }
}

function readManifest(): DeployManifest {
  const manifestPath = path.join(L1_DIR, MANIFEST_REL);
  let parsed: Partial<DeployManifest>;
  try {
    parsed = JSON.parse(readFileSync(manifestPath, 'utf8')) as Partial<DeployManifest>;
  } catch (err: unknown) {
    throw new Error(`could not read deploy manifest at ${manifestPath}: ${(err as Error).message}`);
  }
  for (const field of [
    'portal',
    'pool',
    'depositSubsidyManager',
    'frozenNotes',
    'frozenDeposit',
    'unprocessedDeposit',
    'operationExecutor',
    'firstProverProofSubmitter',
    'fpcFunder',
  ] as const) {
    if (!parsed[field] || !/^0x[0-9a-fA-F]{40}$/.test(parsed[field]!)) {
      throw new Error(`deploy manifest ${manifestPath} missing/invalid '${field}': ${parsed[field]}`);
    }
  }
  return parsed as DeployManifest;
}

function readWithdrawalSubsidyManager(): string {
  const manifestPath = path.join(L1_DIR, SUBSIDY_MANAGER_MANIFEST_REL);
  let manager: string | undefined;
  try {
    manager = (JSON.parse(readFileSync(manifestPath, 'utf8')) as { withdrawalSubsidyManager?: string })
      .withdrawalSubsidyManager;
  } catch (err: unknown) {
    throw new Error(`could not read withdrawal-subsidy-manager manifest at ${manifestPath}: ${(err as Error).message}`);
  }
  if (!manager || !/^0x[0-9a-fA-F]{40}$/.test(manager)) {
    throw new Error(
      `withdrawal-subsidy-manager manifest ${manifestPath} missing/invalid 'withdrawalSubsidyManager': ${manager}`,
    );
  }
  return manager;
}

async function verifyRecorded(state: ProtocolVersionState, version: string): Promise<void> {
  const [
    chainId,
    l1RpcUrl,
    etherscanKey,
    portal,
    pool,
    depositSubsidyManager,
    withdrawalSubsidyManager,
    operationExecutor,
    firstProverProofSubmitter,
    fpcFunder,
    verifiers,
  ] = await Promise.all([
    state.chainId(),
    state.l1RpcUrl(),
    state.etherscanApiKey(),
    state.getPortal(),
    state.getPool(),
    state.getDepositSubsidyManager(),
    state.getWithdrawalSubsidyManager(),
    state.getOperationExecutor(),
    state.getFirstProverProofSubmitter(),
    state.getFpcFunder(),
    state.getVerifiers(),
  ]);
  if (!portal) {
    throw new Error(`no portal recorded for '${version}' — deploy first.`);
  }
  if (chainId === '31337') {
    console.error('Local dev chain — nothing to verify.');
    return;
  }
  if (!etherscanKey) {
    throw new Error('no Etherscan API key (secret oxide/<env>/etherscan-api-key).');
  }
  const forgeEnv: NodeJS.ProcessEnv = { ...process.env, L1_RPC_URL: l1RpcUrl, ETHERSCAN_API_KEY: etherscanKey };
  verifyContracts(forgeEnv, chainId, {
    portal,
    pool,
    depositSubsidyManager,
    withdrawalSubsidyManager,
    operationExecutor,
    firstProverProofSubmitter,
    fpcFunder,
    ...verifiers,
  });
}

function verifyContracts(forgeEnv: NodeJS.ProcessEnv, chainId: string, manifest: VerifyManifest): void {
  console.error('== Verify (best-effort; re-run with --verify to retry) ==');
  const targets: Array<[keyof VerifyManifest, string]> = [
    ['portal', 'src/core/OxidePortal.sol:OxidePortal'],
    ['pool', 'src/periphery/Pool.sol:Pool'],
    ['depositSubsidyManager', 'src/periphery/DepositSubsidyManager.sol:DepositSubsidyManager'],
    ['withdrawalSubsidyManager', 'src/periphery/WithdrawalSubsidyManager.sol:WithdrawalSubsidyManager'],
    ['operationExecutor', 'src/periphery/OperationExecutor.sol:OperationExecutor'],
    ['firstProverProofSubmitter', 'src/periphery/FirstProverProofSubmitter.sol:FirstProverProofSubmitter'],
    [
      'fpcFunder',
      chainId === '1'
        ? 'src/periphery/fpc_funder/FPCFunderDAI.sol:FPCFunderDAI'
        : 'test/mocks/FPCFunderTestnet.sol:FPCFunderTestnet',
    ],
    ['frozenNotes', 'src/generated/FrozenNotesRefundVerifier.sol:HonkVerifier'],
    ['frozenDeposit', 'src/generated/FrozenDepositRefundVerifier.sol:HonkVerifier'],
    ['unprocessedDeposit', 'src/generated/UnprocessedDepositRefundVerifier.sol:HonkVerifier'],
  ];
  for (const [field, contract] of targets) {
    const address = manifest[field];
    if (!address) {
      console.error(`  NOTE: no ${field} recorded — skipping.`);
      continue;
    }
    try {
      execFileSync(
        'forge',
        [
          'verify-contract',
          address,
          contract,
          '--chain',
          chainId,
          '--rpc-url',
          'l1',
          '--guess-constructor-args',
          '--watch',
        ],
        { cwd: L1_DIR, env: forgeEnv, stdio: 'inherit' },
      );
    } catch {
      console.error(`  WARNING: verification of ${contract} @ ${address} did not complete.`);
    }
  }
}

export function preconditions(opts: StepOpts): Precondition[] {
  const state = ProtocolVersionState.forEnv(opts.env, opts.version!);
  return [
    {
      name: 'account-registry',
      producedBy: 'resolver:contracts',
      check: async () =>
        (await state.accountRegistry().catch(() => undefined))
          ? undefined
          : `no AccountRegistry for '${opts.env}' — the Pool binds it immutably.`,
    },
    {
      name: 'claim-fpc',
      producedBy: 'resolver:contracts',
      check: async () => {
        await requireFpcBeneficiary(opts.env);
        return undefined;
      },
    },
    {
      name: 'chain-id',
      producedBy: 'protocol:bootstrap',
      check: async () => {
        await chainGuard(state, await state.l1RpcUrl());
        return undefined;
      },
    },
    {
      name: 'deployer-funded',
      producedBy: 'env:fund',
      check: async () => {
        const [rpcUrl, chainId, address] = await Promise.all([
          state.l1RpcUrl(),
          state.chainId(),
          deployerAddress(state),
        ]);
        return (await isUnfunded(rpcUrl, address))
          ? `deployer ${address} has zero balance on chain ${chainId}. Fund it (faucet for testnets).`
          : undefined;
      },
    },
  ];
}

runAsScript(import.meta.url, run);
