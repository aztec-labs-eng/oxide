import { createEthereumChain } from '@aztec/ethereum/chain';

import { parseDeploymentEnvFlag, parseStringFlag } from '@oxide/deploy-lib/deployment_env.js';
import { type DeploymentEnvProfile, profileFor } from '@oxide/deploy-lib/deployment_env_profile.js';
import {
  CANONICAL_ENTRY_POINT_V08,
  type DeploymentEnvContracts,
  DeploymentEnvContractsOutdatedError,
  DeploymentEnvState,
} from '@oxide/deploy-lib/deployment_env_state.js';
import { withL1PriorityFee } from '@oxide/deploy-lib/l1_fees.js';
import {
  DepositFeeStoreAbi,
  DepositFeeStoreBytecode,
  deployContract,
  deployNamePortal,
  deployNameRegistryStack,
  deployOxideAccountFactory,
  deployOxidePaymaster,
  deployRegistrationController,
  deployResolverVerifierAndZkTranscriptLib,
  updateRegistrationController,
} from '@oxide/l1-contracts';

import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import {
  type Address,
  type Hex,
  createPublicClient,
  createWalletClient,
  encodeAbiParameters,
  getAddress,
  http,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { ZERO_ADDRESS } from '../../lib/deployment_env_manifest.js';
import { runAsScript } from '../../lib/entrypoint.js';
import type { StepOpts } from '../cli_args.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', '..');
const L1_DIR = path.join(REPO_ROOT, 'l1-contracts');

/**
 * The deployment-env-level L1 contracts step. Deploys the version-independent tuple in pure viem and records
 * the addresses under `/oxide/<deployment-env>/shared/*`: the registry stack (resolver-proof verifier +
 * ZKTranscriptLib, SIPAFactory + NameRegistry + AccountMetadataRegistry + SIPAResolver, with the NameRegistry
 * pointing at the last two, NamePortal + RegistrationController, DepositFeeStore) on every deployment env, plus the ERC-4337 stack
 * (OxidePaymaster, OxideAccountFactory, EntryPoint pin) where the profile provisions it —
 * zero-address sentinels otherwise. The Pool/subsidy-manager/refund-verifier/OxidePortal tuple is
 * version-scoped and deployed by the per-version `01-l1` step, not here.
 *
 * EntryPoint is PINNED, not deployed: env targets a real chain that already hosts the canonical v0.8
 * EntryPoint, so the step verifies its presence and binds the Paymaster to it.
 *
 * Idempotent: a no-op once the full address set is recorded. Redeploying over a recorded set is destructive, so it
 * takes `--force-contracts` (not the plain `--force` the service steps use) plus a confirmation bound to the env name:
 * typed back on a TTY, or `--confirm-contracts <deployment-env>` anywhere.
 */
export async function run(opts?: StepOpts): Promise<void> {
  const deploymentEnv = opts?.deploymentEnv ?? parseDeploymentEnvFlag(process.argv);
  const force = opts?.force ?? process.argv.includes('--force-contracts');
  const verify = process.argv.includes('--verify');
  const profile = profileFor(deploymentEnv);
  const state = DeploymentEnvState.forDeploymentEnv(deploymentEnv);

  const recorded = await readRecordedContracts(state);
  if (recorded.kind !== 'absent' && !force) {
    if (recorded.kind === 'complete') {
      console.log('Env contracts already deployed (use --force-contracts to redeploy):', recorded.contracts);
      if (verify) {
        await verifyDeploymentEnvContracts(state, profile);
      }
      return;
    }
    console.error(
      `Env contracts partially recorded; missing ${recorded.missing.join(', ')}. Present:`,
      recorded.present,
    );
    throw new Error(
      `deployment env '${deploymentEnv}' has a partial contract set: migrate it by hand, or pass --force-contracts ` +
        'to redeploy the whole stack at fresh addresses.',
    );
  }
  if (recorded.kind !== 'absent') {
    await confirmContractRedeploy(deploymentEnv, recorded.kind === 'complete' ? recorded.contracts : recorded.present);
  }

  const [chainId, l1RpcUrl, deployerKey, domainOwnerKey] = await Promise.all([
    state.chainId(),
    state.l1RpcUrl(),
    state.deployerKey(),
    state.domainOwnerKey(),
  ]);

  const chain = withL1PriorityFee(createEthereumChain([l1RpcUrl], Number(chainId)).chainInfo);
  const deployer = privateKeyToAccount(deployerKey as Hex);
  const publicClient = createPublicClient({ chain, transport: http(l1RpcUrl), ccipRead: false });
  const wallet = createWalletClient({ account: deployer, chain, transport: http(l1RpcUrl) });

  const balance = await publicClient.getBalance({ address: deployer.address });
  if (balance === 0n) {
    throw new Error(`deployment-env deployer ${deployer.address} has zero balance on chain ${chainId}. Fund it.`);
  }

  // domainOwner signs NameClaims. It is a NameRegistry constructor arg, so the hot key sends no tx here and can hold
  // no ETH; the deployer owns the NameRegistry and sets every pointer.
  const domainOwner = privateKeyToAccount(domainOwnerKey as Hex).address;

  console.error(`Deploying deployment-env contracts on chain ${chainId} as ${deployer.address}`);

  // ── NameRegistry stack (every deployment env) ───────────────────────────────────────────────────
  const { verifier: resolverProofVerifier, zkTranscriptLib } = await deployResolverVerifierAndZkTranscriptLib(
    wallet,
    publicClient,
  );

  // The registration path deploys each owner's 4337 account through this factory and the RegistrationController's
  // constructor binds to it, so the factory is deployed first and on every profile — even where account abstraction
  // is otherwise not provisioned. The paymaster below reuses this same factory.
  const accountFactory = await deployOxideAccountFactory(wallet, publicClient);

  const { nameRegistry, accountMetadataRegistry, sipaFactory, sipaResolver } = await deployNameRegistryStack(
    wallet,
    publicClient,
    resolverProofVerifier,
    domainOwner,
  );

  // The NamePortal relays a claimed name to the L2 address a registration names. It resolves the target rollup
  // version through the Aztec Registry the shared L1 deploy recorded, and the controller binds it immutably, so a
  // portal roll is a controller roll.
  const aztecRegistry = (await state.aztecRegistry()) as Address;
  const namePortal = await deployNamePortal(wallet, publicClient, nameRegistry, aztecRegistry);

  // Registration policy lives in the RegistrationController the NameRegistry blesses, so the fee schedule can roll
  // without redeploying the registries or re-pinning names. The fee is paid in the shared bridge underlying (the
  // funder's input token); the beneficiary allowlist is seeded with the operator as id 0, and the operator adds the
  // real FPC funder via `addBeneficiary` once the per-version funder exists. Floor/fee amounts come from flags
  // (default 0).
  const feeToken = (await state.token()) as Address;
  const registrationMin = BigInt(parseStringFlag(process.argv, 'registration-min') ?? '0');
  const registrationFee = BigInt(parseStringFlag(process.argv, 'registration-fee') ?? '0');
  const beneficiary = resolveRegistrationBeneficiary(process.argv, domainOwner, registrationMin, registrationFee);
  if (beneficiary === domainOwner) {
    console.error(
      'WARNING: no --registration-beneficiary, so beneficiary id 0 is the domain-owner signing key. A registration ' +
        'presenting signed terms can still route a fee there, whatever the fee flags say. Seed a real funder before ' +
        'this deployment env takes paid registrations.',
    );
  }
  const registrationController = await deployRegistrationController(
    wallet,
    publicClient,
    nameRegistry,
    sipaFactory,
    accountFactory,
    namePortal,
    feeToken,
    registrationMin,
    registrationFee,
    beneficiary,
  );
  // Bless the controller as the sole name and record writer (NameRegistry owner gated).
  await updateRegistrationController(wallet, publicClient, nameRegistry, registrationController);

  const depositFeeStore = await deployContract(wallet, publicClient, DepositFeeStoreAbi, DepositFeeStoreBytecode, []);

  // ── Account abstraction (profile-gated) ───────────────────────────────────────
  let paymaster: string = ZERO_ADDRESS;
  let entryPoint: Address = ZERO_ADDRESS as Address;
  if (profile.deploysAccountAbstraction) {
    entryPoint = (parseStringFlag(process.argv, 'entry-point') ?? CANONICAL_ENTRY_POINT_V08) as Address;

    // EntryPoint is pinned; the deployment env's chain must already host it.
    const code = await publicClient.getCode({ address: entryPoint });
    if (!code || code === '0x') {
      throw new Error(
        `EntryPoint ${entryPoint} has no code on chain ${chainId} — pin a chain hosting the v0.8 EntryPoint.`,
      );
    }

    // paymasterSigner signs sponsorships and bundler is the paymaster's authorized bundler.
    const [paymasterSignerKey, bundlerKey] = await Promise.all([state.paymasterSignerKey(), state.bundlerKey()]);
    const paymasterSigner = privateKeyToAccount(paymasterSignerKey as Hex).address;
    const bundler = privateKeyToAccount(bundlerKey as Hex).address;

    paymaster = await deployOxidePaymaster(wallet, publicClient, entryPoint, paymasterSigner, bundler);
  } else {
    console.error(
      `Account abstraction not provisioned (deployment env profile: ${deploymentEnv}) — recording zero-address paymaster/entryPoint sentinels.`,
    );
  }

  await state.writeContracts({
    nameRegistry,
    accountMetadataRegistry,
    registrationController,
    namePortal,
    paymaster,
    accountFactory,
    resolverProofVerifier,
    depositFeeStore,
    entryPoint,
    sipaFactory,
    sipaResolver,
    zkTranscriptLib,
  });

  console.error(
    `\nEnv contracts deployed: nameRegistry=${nameRegistry} accountMetadataRegistry=${accountMetadataRegistry} ` +
      `registrationController=${registrationController} namePortal=${namePortal} ` +
      `paymaster=${paymaster} accountFactory=${accountFactory} ` +
      `resolverProofVerifier=${resolverProofVerifier} depositFeeStore=${depositFeeStore} ` +
      `sipaFactory=${sipaFactory} sipaResolver=${sipaResolver} zkTranscriptLib=${zkTranscriptLib}`,
  );

  if (verify) {
    await verifyDeploymentEnvContracts(state, profile);
  }
}

/**
 * The address registration fees route to, seeded as the controller's beneficiary id 0. The wallet commits
 * `beneficiaryId` 0 inside the SIPA record, and `addBeneficiary` only appends, so id 0 cannot move afterwards. Pass the
 * FPC funder. Required once either fee flag is set. A fee can also arrive through signed terms, invisible to these
 * flags, so the zero-fee fallback is a convenience for unpriced environments and the caller warns when it takes it.
 */
export function resolveRegistrationBeneficiary(
  args: readonly string[],
  domainOwner: Address,
  registrationMin: bigint,
  registrationFee: bigint,
): Address {
  const flag = parseStringFlag(args, 'registration-beneficiary');
  if (!flag) {
    if (registrationMin > 0n || registrationFee > 0n) {
      throw new Error(
        '--registration-beneficiary is required once --registration-min or --registration-fee is set: name the FPC ' +
          'funder registration fees should reach, since the wallet commits beneficiary id 0.',
      );
    }
    return domainOwner;
  }
  let beneficiary: Address;
  try {
    beneficiary = getAddress(flag);
  } catch {
    throw new Error(`--registration-beneficiary '${flag}' is not a valid address.`);
  }
  if (beneficiary === ZERO_ADDRESS) {
    throw new Error('--registration-beneficiary must not be the zero address.');
  }
  return beneficiary;
}

type RecordedContracts =
  | { kind: 'absent' }
  | { kind: 'complete'; contracts: DeploymentEnvContracts }
  | { kind: 'partial'; present: Readonly<Record<string, string>>; missing: readonly string[] };

async function readRecordedContracts(state: DeploymentEnvState): Promise<RecordedContracts> {
  try {
    const contracts = await state.getContracts();
    return contracts ? { kind: 'complete', contracts } : { kind: 'absent' };
  } catch (err) {
    if (err instanceof DeploymentEnvContractsOutdatedError) {
      return { kind: 'partial', present: err.present, missing: err.missing };
    }
    throw err;
  }
}

/** `--confirm-contracts <deployment-env>`: true when it names this env, false when absent, an error on a mismatch. */
export function assertContractsRedeployConfirmation(args: readonly string[], deploymentEnv: string): boolean {
  const confirmed = parseStringFlag(args, 'confirm-contracts');
  if (confirmed === undefined) {
    return false;
  }
  if (confirmed !== deploymentEnv) {
    throw new Error(`--confirm-contracts '${confirmed}' does not name the target deployment env '${deploymentEnv}'.`);
  }
  return true;
}

/**
 * Redeploying over a recorded set is a replacement: the deploys are plain nonce-CREATE, so the stack lands at fresh
 * addresses and `writeContracts` overwrites what the env is published as. Every funded-but-unswept SIPA, name record
 * and ERC-4337 account address stays bound to the old contracts. The recorded set is printed first, so the operator
 * keeps it, and the confirmation is bound to the env name: typed back on a TTY, or `--confirm-contracts <env>`.
 */
async function confirmContractRedeploy(deploymentEnv: string, recorded: object): Promise<void> {
  console.error(
    `\n!! '${deploymentEnv}' already has deployment-env contracts recorded. A redeploy lands a fresh SIPAFactory, ` +
      'NameRegistry, AccountMetadataRegistry, Resolver, RegistrationController and OxideAccountFactory at new ' +
      'addresses and overwrites ' +
      'the recorded ones, abandoning every existing SIPA deposit address, name record and 4337 account address.',
  );
  console.error(`Recorded set (keep it for a rollback): ${JSON.stringify(recorded)}`);
  if (assertContractsRedeployConfirmation(process.argv, deploymentEnv)) {
    return;
  }
  if (!process.stdin.isTTY) {
    throw new Error(
      `refusing to redeploy '${deploymentEnv}' contracts non-interactively — re-run on a TTY, or add ` +
        `--confirm-contracts ${deploymentEnv}.`,
    );
  }
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const reply = await rl.question(`Redeploy '${deploymentEnv}' contracts? Type '${deploymentEnv}' to proceed: `);
    if (reply !== deploymentEnv) {
      throw new Error(`aborted (got '${reply}').`);
    }
  } finally {
    rl.close();
  }
}

/**
 * Source verification of the deployment env contracts on the explorer with explicit constructor args. The one
 * library-linked contract (resolver verifier → ZKTranscriptLib) gets the library address — persisted at deploy
 * time — passed via `--libraries`. `--guess-constructor-args` is avoided: its strict local bytecode match rejects
 * the link-patched code.
 */
async function verifyDeploymentEnvContracts(state: DeploymentEnvState, profile: DeploymentEnvProfile): Promise<void> {
  const contracts = await state.getContracts();
  if (!contracts) {
    throw new Error('no deployment-env contracts recorded to verify — run 01-contracts first.');
  }
  const [chainId, l1RpcUrl, etherscanKey, deployerKey, domainOwnerKey] = await Promise.all([
    state.chainId(),
    state.l1RpcUrl(),
    state.etherscanApiKey(),
    state.deployerKey(),
    state.domainOwnerKey(),
  ]);
  if (chainId === '31337') {
    console.error('Local dev chain — skipping source verification.');
    return;
  }
  if (!etherscanKey) {
    console.error('No Etherscan API key (secret oxide/<deployment-env>/etherscan-api-key) — skipping verification.');
    return;
  }

  const forgeEnv: NodeJS.ProcessEnv = { ...process.env, L1_RPC_URL: l1RpcUrl, ETHERSCAN_API_KEY: etherscanKey };
  const oneAddr = (a: Address): Hex => encodeAbiParameters([{ type: 'address' }], [a]);
  const twoAddr = (a: Address, b: Address): Hex =>
    encodeAbiParameters([{ type: 'address' }, { type: 'address' }], [a, b]);
  const threeAddr = (a: Address, b: Address, c: Address): Hex =>
    encodeAbiParameters([{ type: 'address' }, { type: 'address' }, { type: 'address' }], [a, b, c]);
  // RegistrationController ctor: (nameRegistry, sipaFactory, accountFactory, namePortal, feeToken, registrationMin,
  // registrationFee, initialBeneficiary).
  const registrationControllerCtorArgs = (
    nameRegistry: Address,
    sipaFactory: Address,
    accountFactory: Address,
    namePortal: Address,
    token: Address,
    min: bigint,
    fee: bigint,
    beneficiary: Address,
  ): Hex =>
    encodeAbiParameters(
      [
        { type: 'address' },
        { type: 'address' },
        { type: 'address' },
        { type: 'address' },
        { type: 'address' },
        { type: 'uint256' },
        { type: 'uint256' },
        { type: 'address' },
      ],
      [nameRegistry, sipaFactory, accountFactory, namePortal, token, min, fee, beneficiary],
    );
  const deployer = privateKeyToAccount(deployerKey as Hex).address;
  const domainOwner = privateKeyToAccount(domainOwnerKey as Hex).address;
  const feeToken = (await state.token()) as Address;
  const registrationMin = BigInt(parseStringFlag(process.argv, 'registration-min') ?? '0');
  const registrationFee = BigInt(parseStringFlag(process.argv, 'registration-fee') ?? '0');

  const ZK_TRANSCRIPT_LIB = 'src/generated/ResolverVerifier.sol:ZKTranscriptLib';

  console.error('== Verify deployment-env contracts on the explorer (best-effort; re-run with --verify to retry) ==');

  // Plain (un-linked) contracts: explicit constructor args, no libraries. The AA pair only exists
  // on profiles that provision it (zero-address sentinels otherwise).
  if (profile.deploysAccountAbstraction) {
    const [paymasterSignerKey, bundlerKey] = await Promise.all([state.paymasterSignerKey(), state.bundlerKey()]);
    const paymasterSigner = privateKeyToAccount(paymasterSignerKey as Hex).address;
    const bundler = privateKeyToAccount(bundlerKey as Hex).address;
    forgeVerify(forgeEnv, chainId, contracts.paymaster, 'src/periphery/OxidePaymaster.sol:OxidePaymaster', {
      ctorArgs: threeAddr(contracts.entryPoint as Address, paymasterSigner, bundler),
    });
    forgeVerify(
      forgeEnv,
      chainId,
      contracts.accountFactory,
      'src/periphery/OxideAccountFactory.sol:OxideAccountFactory',
    );
  }
  forgeVerify(forgeEnv, chainId, contracts.depositFeeStore, 'src/periphery/DepositFeeStore.sol:DepositFeeStore');

  // NamePortal: bound to the NameRegistry and the Aztec Registry recorded by the shared L1 deploy.
  if (contracts.namePortal) {
    forgeVerify(forgeEnv, chainId, contracts.namePortal, 'src/periphery/NamePortal.sol:NamePortal', {
      ctorArgs: twoAddr(contracts.nameRegistry as Address, (await state.aztecRegistry()) as Address),
    });
  }

  // RegistrationController: a plain (un-linked) contract holding the registration payment policy.
  if (contracts.registrationController && contracts.namePortal) {
    forgeVerify(
      forgeEnv,
      chainId,
      contracts.registrationController,
      'src/periphery/RegistrationController.sol:RegistrationController',
      {
        ctorArgs: registrationControllerCtorArgs(
          contracts.nameRegistry as Address,
          contracts.sipaFactory as Address,
          contracts.accountFactory as Address,
          contracts.namePortal as Address,
          feeToken,
          registrationMin,
          registrationFee,
          domainOwner,
        ),
      },
    );
  }

  // The SIPA resolution stack: factory, registries, and the current resolution module.
  forgeVerify(forgeEnv, chainId, contracts.sipaFactory, 'src/periphery/SIPAFactory.sol:SIPAFactory');
  forgeVerify(forgeEnv, chainId, contracts.nameRegistry, 'src/periphery/NameRegistry.sol:NameRegistry', {
    // NameRegistry ctor: (owner, domainOwner), with the deployer as the owner.
    ctorArgs: twoAddr(deployer, domainOwner),
  });
  forgeVerify(
    forgeEnv,
    chainId,
    contracts.accountMetadataRegistry,
    'src/periphery/AccountMetadataRegistry.sol:AccountMetadataRegistry',
    { ctorArgs: oneAddr(contracts.nameRegistry as Address) },
  );
  forgeVerify(forgeEnv, chainId, contracts.sipaResolver, 'src/periphery/Resolver.sol:Resolver', {
    ctorArgs: threeAddr(
      contracts.nameRegistry as Address,
      contracts.sipaFactory as Address,
      contracts.resolverProofVerifier as Address,
    ),
  });

  // Library-linked contract: verify the library, then the contract with the persisted --libraries.
  if (contracts.zkTranscriptLib) {
    forgeVerify(forgeEnv, chainId, contracts.zkTranscriptLib, ZK_TRANSCRIPT_LIB);
    forgeVerify(forgeEnv, chainId, contracts.resolverProofVerifier, 'src/generated/ResolverVerifier.sol:HonkVerifier', {
      library: `${ZK_TRANSCRIPT_LIB}:${contracts.zkTranscriptLib}`,
    });
  } else {
    console.error(
      '  NOTE: ZKTranscriptLib address not recorded for this deployment env — re-deploy 01-contracts (or backfill ' +
        'shared/zk-transcript-lib) to verify the resolver verifier.',
    );
  }
}

/** Run `forge verify-contract` for one target, best-effort (a failure warns rather than aborts). */
function forgeVerify(
  forgeEnv: NodeJS.ProcessEnv,
  chainId: string,
  address: string,
  source: string,
  opts: { ctorArgs?: Hex; library?: string } = {},
): void {
  const args = ['verify-contract', address, source, '--chain', chainId, '--rpc-url', 'l1', '--watch'];
  if (opts.library) {
    args.push('--libraries', opts.library);
  }
  if (opts.ctorArgs) {
    args.push('--constructor-args', opts.ctorArgs);
  }
  try {
    execFileSync('forge', args, { cwd: L1_DIR, env: forgeEnv, stdio: 'inherit' });
  } catch {
    console.error(`  WARNING: verification of ${source} @ ${address} did not complete.`);
  }
}

runAsScript(import.meta.url, run);
