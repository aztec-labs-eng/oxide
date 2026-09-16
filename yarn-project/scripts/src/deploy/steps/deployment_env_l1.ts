import { createEthereumChain } from '@aztec/ethereum/chain';

import { parseDeploymentEnvFlag, parseStringFlag } from '@oxide/deploy-lib/deployment_env.js';
import { type DeploymentEnvProfile, profileFor } from '@oxide/deploy-lib/deployment_env_profile.js';
import { type DeploymentEnvContracts, DeploymentEnvState } from '@oxide/deploy-lib/deployment_env_state.js';
import { withL1PriorityFee } from '@oxide/deploy-lib/l1_fees.js';
import {
  CANONICAL_ENTRY_POINT_V08,
  deployAccountMetadataRegistry,
  deployNamePortal,
  deployNameRegistry,
  deployOxideAccountFactory,
  deployOxidePaymaster,
  deployRegistrationController,
  deployResolverVerifierAndZkTranscriptLib,
  deploySIPAFactory,
  deploySIPAResolver,
  readAccountMetadataRegistry,
  readRegistrationController,
  readResolver,
  updateAccountMetadataRegistry,
  updateRegistrationController,
  updateResolver,
} from '@oxide/l1-contracts';

import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  type Address,
  type Hex,
  type PublicClient,
  createPublicClient,
  createWalletClient,
  encodeAbiParameters,
  http,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { ZERO_ADDRESS } from '../../lib/deployment_env_manifest.js';
import { runAsScript } from '../../lib/entrypoint.js';
import type { StepOpts } from '../cli_args.js';
import { FORGE } from '../foundry.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', '..');
const L1_DIR = path.join(REPO_ROOT, 'l1-contracts');

/**
 * The deployment-env-level L1 contracts step. Deploys the version-independent tuple in pure viem and records
 * the addresses under `/oxide/<deployment-env>/shared/*`: the registry stack (resolver-proof verifier +
 * ZKTranscriptLib, SIPAFactory + NameRegistry + AccountMetadataRegistry + SIPAResolver, with the NameRegistry
 * pointing at the last two, NamePortal + RegistrationController) on every deployment env, plus the ERC-4337 stack
 * (OxidePaymaster, OxideAccountFactory, EntryPoint pin) where the profile provisions it —
 * zero-address sentinels otherwise.
 *
 * The SIPAFactory is the permanent CREATE2 deployer every SIPA address commits to, and it is deployed exactly once
 * per environment. It builds no intent implementation, so it takes only its owner and can predate every rollup
 * version it will serve. The Pool, the two intent implementations cloned against it, the subsidy managers, the
 * refund verifiers and the OxidePortal are all version-scoped and deployed by the per-version `01-l1` step.
 *
 * EntryPoint is PINNED, not deployed: env targets a real chain that already hosts the canonical v0.8
 * EntryPoint, so the step verifies its presence and binds the Paymaster to it.
 *
 * Idempotent: a no-op once all six addresses are recorded, unless --force.
 *
 * `--preserve-legacy-settlement` keeps the recorded NameRegistry, NamePortal, OxideAccountFactory and
 * AccountMetadataRegistry, and deploys the rest. The first three are what a wallet's ClaimFPC binds in its
 * one-shot `configure`, and the fourth holds every user's resolution record, so keeping them keeps every claimed
 * name payable and lets the existing ClaimFPC serve the new generation. It implies `--force`, because the whole
 * point is to redeploy a deployment env that already has contracts. A preserved registry carries live pointers,
 * so `planPointerUpdates` decides which of them this run may move.
 *
 * `--roll-account-factory`, together with the flag above, keeps the three registries but deploys a new
 * OxideAccountFactory and a new RegistrationController bound to it. The factory pins the OxideAccount
 * implementation, so an account change rolls the factory and the controller without moving a claimed name. The
 * ClaimFPC binds the factory too, so the version's salt must roll and every claimed account needs a new
 * `NamePortal.notify` (`deploy/renotify-names`).
 */
export async function run(opts?: StepOpts): Promise<void> {
  const deploymentEnv = opts?.deploymentEnv ?? parseDeploymentEnvFlag(process.argv);
  const preserve = process.argv.includes(PRESERVE_FLAG);
  // The mode exists to redeploy a populated deployment env, so it carries its own intent past the gate below.
  const force = preserve || (opts?.force ?? process.argv.includes('--force'));
  const verify = process.argv.includes('--verify');
  const profile = profileFor(deploymentEnv);
  const state = DeploymentEnvState.forDeploymentEnv(deploymentEnv);
  const survivors = selectPreserved(process.argv, await state.getContracts());

  if (!force && (await state.hasContracts())) {
    console.log('Env contracts already deployed (use --force to redeploy):', await state.getContracts());
    if (verify) {
      await verifyDeploymentEnvContracts(state, profile);
    }
    return;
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

  // ── EntryPoint ────────────────────────────────────────────────────────────────
  // Every profile needs it: `OxideAccount` pins the v0.8 singleton as its `entryPoint()`, so an account deployed on
  // a chain without one can never execute an operation. The singleton is permissionless and lives at the same
  // address on every chain that has one, so this pins and checks rather than deploys. Checked here with the
  // deployer's balance, ahead of the first deployment: a chain missing it would otherwise orphan everything below,
  // which the next run redeploys from scratch.
  const entryPoint = (parseStringFlag(process.argv, 'entry-point') ?? CANONICAL_ENTRY_POINT_V08) as Address;
  const entryPointCode = await publicClient.getCode({ address: entryPoint });
  if (!entryPointCode || entryPointCode === '0x') {
    throw new Error(
      `EntryPoint ${entryPoint} has no code on chain ${chainId} — every account pins it, so pin a chain hosting the v0.8 EntryPoint.`,
    );
  }

  // domainOwner signs NameClaims. It is a NameRegistry constructor arg, so the hot key sends no tx here and can hold
  // no ETH; the deployer owns the NameRegistry and sets every pointer.
  const domainOwner = privateKeyToAccount(domainOwnerKey as Hex).address;

  // ── NameRegistry pointers ─────────────────────────────────────────────────────
  // Which pointers this run may move, decided before the first broadcast. A preserved NameRegistry carries pointers
  // the generation already on chain still reads, and two of them carry user funds, so which of them may move is a
  // decision rather than a default. `requirePointersUnmoved` re-reads all three before the first write.
  const pointers = await planActivation(publicClient, {
    survivors,
    decided: { retireController: parseStringFlag(process.argv, 'retire-legacy-registrations') },
  });

  console.error(`Deploying deployment-env contracts on chain ${chainId} as ${deployer.address}`);

  // ── NameRegistry stack (every deployment env) ───────────────────────────────────────────────────
  const { verifier: resolverProofVerifier, zkTranscriptLib } = await deployResolverVerifierAndZkTranscriptLib(
    wallet,
    publicClient,
  );

  // The registration path deploys each owner's 4337 account through this factory and the RegistrationController's
  // constructor binds to it, so the factory is deployed first and on every profile — even where account abstraction
  // is otherwise not provisioned. The paymaster below reuses this same factory.
  const accountFactory = survivors?.accountFactory ?? (await deployOxideAccountFactory(wallet, publicClient));

  const nameRegistry =
    survivors?.nameRegistry ?? (await deployNameRegistry(wallet, publicClient, deployer.address, domainOwner));
  const sipaFactory = await deploySIPAFactory(wallet, publicClient, deployer.address);
  const accountMetadataRegistry =
    survivors?.accountMetadataRegistry ?? (await deployAccountMetadataRegistry(wallet, publicClient, nameRegistry));
  const sipaResolver = await deploySIPAResolver(wallet, publicClient, nameRegistry, sipaFactory, resolverProofVerifier);

  // The NamePortal relays a claimed name to the L2 address a registration names. It resolves the target rollup
  // version through the Aztec Registry the shared L1 deploy recorded, and the controller binds it immutably, so a
  // portal roll is a controller roll.
  const aztecRegistry = (await state.aztecRegistry()) as Address;
  const namePortal =
    survivors?.namePortal ?? (await deployNamePortal(wallet, publicClient, nameRegistry, aztecRegistry));

  // Registration policy lives in the RegistrationController the NameRegistry blesses, so the fee schedule can roll
  // without redeploying the registries or re-pinning names. The fee is paid in the shared bridge underlying (the
  // funder's input token); the beneficiary allowlist is seeded with the domain owner as id 0, and 01-l1 adds each
  // version's FPC funder via `addBeneficiary` once it exists (05-manifest refuses a funder that is not listed).
  const feeToken = (await state.token()) as Address;
  const { registrationMin, registrationFee } = resolveRegistrationSchedule(profile, process.argv);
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
    domainOwner,
  );
  await requirePointersUnmoved(publicClient, nameRegistry, pointers.was);

  if (pointers.updateAccountMetadataRegistry) {
    await updateAccountMetadataRegistry(wallet, publicClient, nameRegistry, accountMetadataRegistry);
  }

  if (pointers.updateResolver) {
    await updateResolver(wallet, publicClient, nameRegistry, sipaResolver);
  } else {
    console.error(
      `Left NameRegistry.resolver naming the previous generation's module. The Pool deployed against that ` +
        `registry reads the pointer to admit a sweep, and this generation's module does not answer that call, so ` +
        `a move would strand every SIPA that still holds funds. The ENS record takes ${sipaResolver} directly.`,
    );
  }

  // Bless the controller as the sole name and record writer (NameRegistry owner gated).
  if (pointers.updateRegistrationController) {
    await updateRegistrationController(wallet, publicClient, nameRegistry, registrationController);
  }

  // ── Paymaster (profile-gated) ─────────────────────────────────────────────────
  let paymaster: string = ZERO_ADDRESS;
  if (profile.deploysAccountAbstraction) {
    // paymasterSigner signs sponsorships and bundler is the paymaster's authorized bundler.
    const [paymasterSignerKey, bundlerKey] = await Promise.all([state.paymasterSignerKey(), state.bundlerKey()]);
    const paymasterSigner = privateKeyToAccount(paymasterSignerKey as Hex).address;
    const bundler = privateKeyToAccount(bundlerKey as Hex).address;

    paymaster = await deployOxidePaymaster(wallet, publicClient, entryPoint, paymasterSigner, bundler);
  } else {
    console.error(
      `Paymaster not provisioned (deployment env profile: ${deploymentEnv}) — recording a zero-address sentinel.`,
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
    entryPoint,
    sipaFactory,
    sipaResolver,
    zkTranscriptLib,
  });

  console.error(
    `\nEnv contracts deployed: nameRegistry=${nameRegistry} accountMetadataRegistry=${accountMetadataRegistry} ` +
      `registrationController=${registrationController} namePortal=${namePortal} ` +
      `paymaster=${paymaster} accountFactory=${accountFactory} ` +
      `resolverProofVerifier=${resolverProofVerifier} ` +
      `sipaFactory=${sipaFactory} sipaResolver=${sipaResolver} zkTranscriptLib=${zkTranscriptLib}`,
  );

  if (verify) {
    await verifyDeploymentEnvContracts(state, profile);
  }
}

/** The contracts {@link PRESERVE_FLAG} keeps, read off the recorded deployment-env state. The factory is absent
 *  under {@link ROLL_ACCOUNT_FACTORY_FLAG}, so the run deploys a new one. */
export interface PreservedContracts {
  nameRegistry: Address;
  namePortal: Address;
  accountMetadataRegistry: Address;
  accountFactory?: Address;
}

export const PRESERVE_FLAG = '--preserve-legacy-settlement';
export const ROLL_ACCOUNT_FACTORY_FLAG = '--roll-account-factory';

/**
 * The contracts to keep, or `undefined` to deploy the whole set.
 *
 * Refuses a run the state cannot serve. The flag keeps a live generation's names, records and ClaimFPC, so a
 * deployment env missing any one of them has nothing to keep, and naming the flag there is a typo rather than a
 * request. Each address is checked on its own: `hasContracts` passes without a recorded NamePortal.
 */
export function selectPreserved(
  argv: readonly string[],
  contracts: DeploymentEnvContracts | undefined,
): PreservedContracts | undefined {
  const rollFactory = argv.includes(ROLL_ACCOUNT_FACTORY_FLAG);
  if (!argv.includes(PRESERVE_FLAG)) {
    if (rollFactory) {
      throw new Error(
        `${ROLL_ACCOUNT_FACTORY_FLAG} rolls the factory of a preserved set, so it needs ${PRESERVE_FLAG}. Without ` +
          'the preserve flag every contract rolls.',
      );
    }
    return undefined;
  }
  const kept = {
    nameRegistry: contracts?.nameRegistry,
    namePortal: contracts?.namePortal,
    accountMetadataRegistry: contracts?.accountMetadataRegistry,
    ...(rollFactory ? {} : { accountFactory: contracts?.accountFactory }),
  };
  const missing = Object.entries(kept)
    .filter(([, address]) => isUnset(address ?? ''))
    .map(([name]) => name);
  if (missing.length > 0) {
    throw new Error(
      `${PRESERVE_FLAG} keeps contracts this deployment env has not recorded: ${missing.join(', ')}. Deploy the ` +
        'set without the flag.',
    );
  }
  return kept as PreservedContracts;
}

/** The replaceable contracts a NameRegistry points at. */
export interface NameRegistryPointers {
  resolver: string;
  accountMetadataRegistry: string;
  registrationController: string;
}

/** The controller the operator agrees to retire, or `undefined` when they name none. */
export interface LegacyDecisions {
  retireController?: string;
}

/** Which of the three pointers this run may move, and the snapshot the decision read. */
export interface PointerPlan {
  updateResolver: boolean;
  updateAccountMetadataRegistry: boolean;
  updateRegistrationController: boolean;
  was: NameRegistryPointers;
}

function readPointers(publicClient: PublicClient, nameRegistry: Address): Promise<NameRegistryPointers> {
  return Promise.all([
    readResolver(publicClient, nameRegistry),
    readAccountMetadataRegistry(publicClient, nameRegistry),
    readRegistrationController(publicClient, nameRegistry),
  ]).then(([resolver, accountMetadataRegistry, registrationController]) => ({
    resolver,
    accountMetadataRegistry,
    registrationController,
  }));
}

function isUnset(address: string): boolean {
  return !address || address.toLowerCase() === ZERO_ADDRESS;
}

function sameAddress(a: string, b: string | undefined): boolean {
  return b !== undefined && a.toLowerCase() === b.toLowerCase();
}

/**
 * Which pointers of the NameRegistry this run may move.
 *
 * A registry this run deploys carries no pointer that any deployed contract reads, so every pointer moves. A
 * preserved registry is the opposite: its pointers are live wiring of the generation already on chain.
 *
 * The resolver pointer never moves on a preserved registry that carries one. The Pool deployed against that
 * registry reads it on every sweep to admit the caller, and this generation's module does not answer that call, so
 * the move would leave every funded SIPA unable to settle. Nothing in this generation reads the pointer, so keeping
 * it costs nothing: the ENS record names the current module directly.
 *
 * The metadata pointer does not move either, because the preserved set keeps the registry it already names. A roll
 * would hide every user record behind it, and a user whose record is hidden cannot be paid.
 *
 * The controller pointer must move — a name cannot be claimed except through the controller the registry names — so
 * it fails closed instead. A registration SIPA of the previous generation reads that pointer when it settles, and
 * this generation's controller admits only clones of the new SIPA factory. This step cannot enumerate those SIPAs,
 * and it cannot stop one being funded after any check, so the flag records a decision to retire them rather than
 * evidence that none exist. A retired SIPA that holds funds is not empty and not settleable: its funds leave only
 * through the recovery call of the generation that deployed it, whose authorization this repository's current
 * source does not describe for an earlier generation.
 */
/** The three pointers of a NameRegistry this run deploys. The constructor sets none of them. */
const UNSET_POINTERS: NameRegistryPointers = {
  resolver: ZERO_ADDRESS,
  accountMetadataRegistry: ZERO_ADDRESS,
  registrationController: ZERO_ADDRESS,
};

/**
 * The pointer plan, decided against the chain before the first broadcast. A refusal costs nothing here, while the
 * same refusal after the deployments leaves every contract of the run on chain with nothing recording them,
 * because the run writes its record last. A registry this run deploys carries no pointer, so the plan reads
 * nothing. The client is read-only, so this function cannot broadcast.
 */
export async function planActivation(
  publicClient: PublicClient,
  a: { survivors: PreservedContracts | undefined; decided: LegacyDecisions },
): Promise<PointerPlan> {
  const current = a.survivors ? await readPointers(publicClient, a.survivors.nameRegistry) : UNSET_POINTERS;
  return planPointerUpdates(a.survivors !== undefined, current, a.decided, a.survivors?.accountMetadataRegistry);
}

export function planPointerUpdates(
  preserveLegacySettlement: boolean,
  current: NameRegistryPointers,
  decided: LegacyDecisions,
  keptMetadata?: string,
): PointerPlan {
  const plan = { was: current };
  if (!preserveLegacySettlement) {
    return { ...plan, updateResolver: true, updateAccountMetadataRegistry: true, updateRegistrationController: true };
  }
  // The preserved set comes from recorded state and the pointers come from the chain, so the two can disagree.
  // Keeping a metadata registry the registry does not name would leave every user reading a third address.
  if (!isUnset(current.accountMetadataRegistry) && !sameAddress(current.accountMetadataRegistry, keptMetadata)) {
    throw new Error(
      `This deployment env records accountMetadataRegistry ${keptMetadata}, but its NameRegistry names ` +
        `${current.accountMetadataRegistry}. The recorded state and the chain disagree, so this run cannot tell ` +
        'which registry holds the user records. Reconcile them before you preserve the set.',
    );
  }
  if (
    !isUnset(current.registrationController) &&
    !sameAddress(current.registrationController, decided.retireController)
  ) {
    throw new Error(
      `NameRegistry.registrationController names ${current.registrationController}, which the previous ` +
        "generation still settles registrations through. This generation's controller admits only clones of the " +
        'new SIPA factory, so moving the pointer retires every registration SIPA of that generation: one holding ' +
        'funds, or funded after this run, can no longer register or sweep. Its funds leave only through the ' +
        'recovery call of the generation that deployed it, because a SIPA carries its own implementation: a SIPA ' +
        'of a generation before the recovery change takes a signature of the recovery key it commits to, and a ' +
        'later one takes the shared secret salt, the account of its recovery commitment, and a signature that ' +
        'account answers. Read the artifact of the generation you retire, and prove the call on one of its SIPAs ' +
        'before you move the pointer. Stop issuing legacy registration addresses, settle the ones you can, then ' +
        `name the controller you retire with --retire-legacy-registrations ${current.registrationController}.`,
    );
  }
  return {
    ...plan,
    updateResolver: isUnset(current.resolver),
    updateAccountMetadataRegistry: isUnset(current.accountMetadataRegistry),
    updateRegistrationController: true,
  };
}

/** Refuse every pointer write when any pointer moved after the plan read it.
 *
 * The plan is decided before the first broadcast, so the deployments sit inside the window. This closes the window
 * for a change this run can observe: it re-reads all three pointers and compares them with the snapshot the plan
 * read. It does not close the window entirely, because `updateRegistrationController` takes only the new value, so
 * the chain cannot compare and set in one act. What closes the retry case is the flag, which names the controller
 * the operator agreed to retire, so a second run against a moved pointer refuses in `planPointerUpdates` instead.
 *
 * Accepted risk: a change between this read and the write still overwrites the pointer. */
export async function requirePointersUnmoved(
  publicClient: PublicClient,
  nameRegistry: Address,
  was: NameRegistryPointers,
): Promise<void> {
  const live = await readPointers(publicClient, nameRegistry);
  const moved = (Object.keys(was) as (keyof NameRegistryPointers)[]).filter(
    key => live[key].toLowerCase() !== was[key].toLowerCase(),
  );
  if (moved.length > 0) {
    throw new Error(
      `NameRegistry pointers moved while this run deployed: ${moved
        .map(key => `${key} ${was[key]} -> ${live[key]}`)
        .join(', ')}. The decision to move them was made against the old values, so this run stops rather than ` +
        'overwrite a pointer it did not read.',
    );
  }
}

/**
 * The registration fee schedule to deploy the controller with. The profile is the source; the flags are
 * confirmation, never an override.
 *
 * On a deployment env that requires it, omitting them fails: real money is not a number to inherit by running the
 * same command as a test env. Passing one that disagrees with the profile fails too, on every deployment env —
 * that is a typo or an undeclared repricing, and repricing belongs in the profile where it gets reviewed.
 */
export function resolveRegistrationSchedule(
  profile: DeploymentEnvProfile,
  argv: string[],
): { registrationMin: bigint; registrationFee: bigint } {
  const { min, fee } = profile.registrationSchedule;
  const flags = {
    'registration-min': [parseStringFlag(argv, 'registration-min'), min],
    'registration-fee': [parseStringFlag(argv, 'registration-fee'), fee],
  } as const;

  for (const [flag, [given, expected]] of Object.entries(flags)) {
    if (given === undefined) {
      if (profile.requiresExplicitRegistrationSchedule) {
        throw new Error(
          `deployment env '${profile.deploymentEnv}' requires --${flag} ${expected} on the command line. The ` +
            'registration schedule is real money there, so the deploy will not infer it.',
        );
      }
      continue;
    }
    if (BigInt(given) !== BigInt(expected)) {
      throw new Error(
        `--${flag} ${given} disagrees with the '${profile.deploymentEnv}' profile's ${expected}. Change the ` +
          'schedule in the profile, where it is reviewed, rather than on the command line.',
      );
    }
  }
  return { registrationMin: BigInt(min), registrationFee: BigInt(fee) };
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
  const { registrationMin, registrationFee } = resolveRegistrationSchedule(profile, process.argv);

  const ZK_TRANSCRIPT_LIB = 'src/generated/ResolverVerifier.sol:ZKTranscriptLib';

  console.error('== Verify deployment-env contracts on the explorer (best-effort; re-run with --verify to retry) ==');

  // Plain (un-linked) contracts: explicit constructor args, no libraries. The paymaster exists only on
  // profiles that provision it (a zero-address sentinel otherwise).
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
  forgeVerify(forgeEnv, chainId, contracts.sipaFactory, 'src/periphery/SIPAFactory.sol:SIPAFactory', {
    // SIPAFactory ctor: (owner) — the deployer, which is what gates `bless`. It builds no implementation, so it
    // carries no other address.
    ctorArgs: oneAddr(deployer),
  });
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
    execFileSync(FORGE, args, { cwd: L1_DIR, env: forgeEnv, stdio: 'inherit' });
  } catch {
    console.error(`  WARNING: verification of ${source} @ ${address} did not complete.`);
  }
}

runAsScript(import.meta.url, run);
