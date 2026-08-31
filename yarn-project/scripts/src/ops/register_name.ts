import { Fr } from '@aztec/aztec.js/fields';
import { createEthereumChain } from '@aztec/ethereum/chain';
import { EthAddress } from '@aztec/foundation/eth-address';

import * as accountStore from '@oxide/deploy-lib/account_store.js';
import { parseDeploymentEnvFlag, parseStringFlag } from '@oxide/deploy-lib/deployment_env.js';
import { DeploymentEnvState } from '@oxide/deploy-lib/deployment_env_state.js';
import { VersionState } from '@oxide/deploy-lib/state.js';
import {
  EMPTY_SIGNED_TERMS,
  OxidePortalAbi,
  RegistrationControllerAbi,
  RegistrationRouterAbi,
  RegistrationRouterBytecode,
  SipaIntent,
  TestERC20Abi,
  type UserRecordArg,
  buildR1InstallUserOp,
  deployContract,
  getAccountNonce,
  getAuthKeys,
  getUserOpHash,
  predictAccountAddressLocally,
  readAccountMetadataRegistry,
  readNameOf,
  readRegistrationController,
  readRegistrationFee,
  readResolverOperator,
  readSIPAImplementation,
  readUserAddress,
} from '@oxide/l1-contracts';
import { computeRecipientCommitment } from '@oxide/oxide-lib/recipient_commitment.js';
import { deriveRecoveryCommitment } from '@oxide/oxide-lib/sipa_recovery.js';

import 'dotenv/config';
import { type Address, type Hex, createPublicClient, createWalletClient, getAddress, http, zeroAddress } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { namehash } from 'viem/ens';

import { deriveBootstrapKey, deriveR1Key, deriveUserKey } from '../lib/account_keys.js';
import { runAsScript } from '../lib/entrypoint.js';
import { retryUntilConsistent } from '../lib/poll_consistency.js';
import { buildRegistrationByDepositAuth } from '../lib/registration.js';

/** Whole tokens the registration deposit carries when --amount is not given (scaled by the token's decimals). */
const DEFAULT_DEPOSIT_TOKENS = 100n;

/**
 * Register `<alias>.<envDomain>` for an existing account through the registration-by-deposit rail:
 *   1. derive the account's secp256k1 bootstrap key, its P-256 WebAuthn (r1) key and its secp256k1 registry key
 *      from the account's master secret, and predict its 4337 address,
 *   2. build the registration intent and the three authorizations the sweep verifies: the bootstrap key's
 *      consent over the record (through the account's ERC-7739 wrapper), the domain owner's NameClaim, and
 *      the bootstrap key's signature over the r1 install UserOp,
 *   3. register through the one-transaction `RegistrationRouter`: it deploys the registration SIPA, funds it
 *      from the deployer key and sweeps it. The sweep deploys the account, verifies the consent, claims the
 *      name, writes the record, and installs the r1 key, which retires the bootstrap key. The deposit
 *      remainder bridges to the account on L2; the printed `DEPOSIT_SALT` reconstructs its recipient
 *      commitment and salts the SIPA's recovery commitment.
 *
 * Idempotent: exits when the name already points at this account. Each retry after a failed registration
 * burns a new NameClaim nonce and mints a new salt, so a retry is safe.
 *
 *   ops:register-name --deployment-env dev --version v5 --alias alice [--amount <base units>]
 */
export async function run(): Promise<void> {
  const deploymentEnv = parseDeploymentEnvFlag(process.argv);
  const positional = process.argv[2]?.startsWith('--') ? undefined : process.argv[2];
  const alias = parseStringFlag(process.argv, 'alias') ?? positional;
  const version = parseStringFlag(process.argv, 'version');
  const amountFlag = parseStringFlag(process.argv, 'amount');
  if (!alias || !version) {
    throw new Error('usage: ops:register-name --deployment-env <name> --version <v> --alias <alias> [--amount <n>]');
  }

  const stored = accountStore.load(alias);
  const state = DeploymentEnvState.forDeploymentEnv(deploymentEnv);
  const versionState = VersionState.forDeploymentEnv(deploymentEnv, version);

  const contracts = await state.getContracts();
  if (!contracts) {
    throw new Error('no deployment-env contracts recorded — run the deployment-env deploy first.');
  }
  const nameRegistry = getAddress(contracts.nameRegistry);
  const factory = getAddress(contracts.accountFactory);
  const entryPoint = getAddress(contracts.entryPoint);
  const [ensDomain, chainId, l1RpcUrl] = await Promise.all([state.ensDomain(), state.chainId(), state.l1RpcUrl()]);

  const chain = createEthereumChain([l1RpcUrl], Number(chainId)).chainInfo;
  const publicClient = createPublicClient({ chain, transport: http(l1RpcUrl), ccipRead: false });
  // Records live in the metadata registry the NameRegistry points at; names live in the NameRegistry itself.
  const registry = await readAccountMetadataRegistry(publicClient, nameRegistry);

  // 1. Derive the account's keys from its master secret and predict the account the registration deploys.
  const bootstrap = deriveBootstrapKey(stored.secret);
  const { key: r1Key } = deriveR1Key(stored.secret);
  const account = predictAccountAddressLocally(factory, bootstrap.address);
  log(`account '${alias}': L2=${stored.address.toString()} bootstrap-k1=${bootstrap.address} L1=${account}`);

  // 2. Idempotence: exit when the name already points at this account; refuse a name or an owner that is taken.
  const name = `${alias}.${ensDomain}`;
  const nameHash = namehash(name);
  const existing = await readUserAddress(publicClient, nameRegistry, nameHash);
  if (existing.toLowerCase() === account.toLowerCase()) {
    log(`'${name}' already registered to ${account} — done.`);
    return;
  }
  if (existing !== zeroAddress) {
    throw new Error(`'${name}' is already registered to a different account (${existing}).`);
  }
  const heldName = await readNameOf(publicClient, nameRegistry, account);
  if (!/^0x0+$/i.test(heldName)) {
    throw new Error(`account ${account} already holds another name (${heldName}).`);
  }
  // The consent below is a bootstrap-key signature. Once the account holds an r1 key, only that key signs for it.
  const code = await publicClient.getCode({ address: account });
  if (code !== undefined && code !== '0x' && (await getAuthKeys(publicClient, account)).length > 0) {
    throw new Error(
      `account ${account} is deployed and already holds a passkey, so the bootstrap key cannot consent to the ` +
        `registration; register from the wallet that holds the passkey.`,
    );
  }

  // 3. Registration-by-deposit inputs: the version's portal (the deposit remainder bridges at that portal's rollup
  // version, and the router reads the version off it), the env fee token, and the operator the record points at.
  const [deployerKey, domainOwnerKey, operatorKey, portal] = await Promise.all([
    state.deployerKey(),
    state.domainOwnerKey(),
    state.resolverRecordOwnerKey(),
    versionState.getPortal(),
  ]);
  if (!portal) {
    throw new Error(`no portal recorded for '${version}' — run the per-version 01-l1 first.`);
  }
  const funder = privateKeyToAccount(deployerKey as Hex);
  const domainOwner = privateKeyToAccount(domainOwnerKey as Hex);
  const operator = privateKeyToAccount(operatorKey as Hex).address;
  const funderWallet = createWalletClient({ account: funder, chain, transport: http(l1RpcUrl) });

  const operatorRecord = await readResolverOperator(publicClient, registry, operator);
  if (!operatorRecord.url || operatorRecord.url.length === 0) {
    throw new Error(`no resolver-operator record for ${operator} — run the 03-resolver-signup step first.`);
  }
  if (operatorRecord.oxidePortal.toLowerCase() !== (portal as Address).toLowerCase()) {
    log(
      `  WARNING: the resolver record's portal (${operatorRecord.oxidePortal}) differs from '${version}''s portal ` +
        `(${portal}) — resolutions sweep there; run the per-version resolver cutover to align them.`,
    );
  }

  const [token, rollupVersion] = await Promise.all([
    state.token() as Promise<Address>,
    publicClient.readContract({ address: portal as Address, abi: OxidePortalAbi, functionName: 'ROLLUP_VERSION' }),
  ]);

  // 4. Fund the deposit from the deployer key; dev tokens gate `mint` behind a minters allowlist, so a
  // funder that cannot mint must already hold the amount.
  const decimals = await publicClient.readContract({ address: token, abi: TestERC20Abi, functionName: 'decimals' });
  const amount = amountFlag ? BigInt(amountFlag) : DEFAULT_DEPOSIT_TOKENS * 10n ** BigInt(decimals);
  const balance = await publicClient.readContract({
    address: token,
    abi: TestERC20Abi,
    functionName: 'balanceOf',
    args: [funder.address],
  });
  if (balance < amount) {
    log(`  minting ${amount - balance} of ${token} to the funder ${funder.address}...`);
    try {
      const { request } = await publicClient.simulateContract({
        account: funder,
        address: token,
        abi: TestERC20Abi,
        functionName: 'mint',
        args: [funder.address, amount - balance],
      });
      await publicClient.waitForTransactionReceipt({ hash: await funderWallet.writeContract(request) });
    } catch (err) {
      throw new Error(
        `funder ${funder.address} holds ${balance} < ${amount} of ${token} and cannot mint ` +
          `(the token owner must grant it via addMinter, or fund it by hand): ${(err as Error).message}`,
      );
    }
  }

  // 5. The registration router: a recorded permissionless helper pinned to the registry; deploy and record one on
  // an env whose 01-contracts predates it. A recorded router bound to a superseded registry would register the
  // name there — refuse instead.
  let router = contracts.registrationRouter ? getAddress(contracts.registrationRouter) : undefined;
  if (router) {
    const routerRegistry = await publicClient.readContract({
      address: router,
      abi: RegistrationRouterAbi,
      functionName: 'NAME_REGISTRY',
    });
    if (routerRegistry.toLowerCase() !== nameRegistry.toLowerCase()) {
      throw new Error(
        `the recorded registration router ${router} binds NameRegistry ${routerRegistry}, not ${nameRegistry} — ` +
          `re-run the deployment-env 01-contracts step to record a router for this registry.`,
      );
    }
  } else {
    log('  no registration router recorded — deploying the permissionless helper and recording it.');
    router = await deployContract(funderWallet, publicClient, RegistrationRouterAbi, RegistrationRouterBytecode, [
      nameRegistry,
    ]);
    await state.writeRegistrationRouter(router);
  }

  // 6. Build the record from the account's derived registry key, plus the authorizations. The block timestamp
  // anchors the claim deadline; the wall clock supplies a fresh single-use nonce.
  const record: UserRecordArg = {
    l2Address: stored.address.toString() as Hex,
    rollupVersion,
    publicKey: deriveUserKey(stored.secret).publicKey,
    resolverOperator: operator,
  };
  // One salt serves both commitments: the deposit remainder's recipient commitment and the SIPA's recovery
  // commitment, which the account's passkey recovers with.
  const sharedSecretSalt = Fr.random();
  const recipientCommitment = (await computeRecipientCommitment(sharedSecretSalt, stored.address)).toString() as Hex;
  const recoveryCommitment = deriveRecoveryCommitment(
    sharedSecretSalt,
    EthAddress.fromString(account),
  ).toString() as Hex;
  // The intent commits the payment the controller checks: its scheduled fee and the funder 01-contracts seeds as id 0.
  const controller = await readRegistrationController(publicClient, nameRegistry);
  const registrationFee = await readRegistrationFee(publicClient, controller);
  const beneficiary = (await publicClient.readContract({
    address: controller,
    abi: RegistrationControllerAbi,
    functionName: 'beneficiaries',
    args: [0n],
  })) as Address;
  // The consent binds the settling SIPA, so its address is predicted here from the same inputs the router
  // deploys it with.
  const sipaFactory = getAddress(contracts.sipaFactory);
  const implementation = await readSIPAImplementation(
    publicClient,
    sipaFactory,
    portal as Address,
    SipaIntent.Registration,
  );
  if (implementation === zeroAddress) {
    throw new Error(
      `the SIPA factory ${sipaFactory} has no registration implementation blessed for portal ${portal} — ` +
        `run the per-version 01-l1 against this deployment env's factory.`,
    );
  }
  const auth = await buildRegistrationByDepositAuth({
    chainId: BigInt(chainId),
    nameRegistry,
    metadataRegistry: registry,
    owner: account,
    nameHash,
    record,
    fee: registrationFee,
    beneficiary,
    recipientCommitment,
    // The name portal notification is the wallet's job at registration; the ops path skips it.
    namePortalRecipient: `0x${'00'.repeat(32)}`,
    sipaFactory,
    implementation,
    recoveryCommitment,
    rollupVersion,
    resweepable: false,
    bootstrap,
    domainOwner,
    nonce: BigInt(Date.now()),
    deadline: (await publicClient.getBlock()).timestamp + 3600n,
  });
  // The r1 install: the controller rebuilds this exact UserOp at sweep time, so the bootstrap key signs its hash.
  const installOp = buildR1InstallUserOp(
    account,
    await getAccountNonce(publicClient, entryPoint, account),
    r1Key,
    '0x',
  );
  const r1Install = {
    ...r1Key,
    metadata: '0x' as Hex,
    signature: await bootstrap.sign({ hash: await getUserOpHash(publicClient, entryPoint, installOp) }),
  };

  // 7. Approve and register: the router deploys the registration SIPA, funds it, and sweeps it in one
  // transaction, so the account deploy, the registry write, the passkey install and the L2 bridge land atomically.
  log(`  approving the router ${router} for ${amount}...`);
  const { request: approveReq } = await publicClient.simulateContract({
    account: funder,
    address: token,
    abi: TestERC20Abi,
    functionName: 'approve',
    args: [router, amount],
  });
  await publicClient.waitForTransactionReceipt({ hash: await funderWallet.writeContract(approveReq) });

  log(`  registering '${name}' (owner ${account}, operator ${operator}, portal ${portal})...`);
  const { request: registerReq, result: sipa } = await publicClient.simulateContract({
    account: funder,
    address: router,
    abi: RegistrationRouterAbi,
    functionName: 'register',
    args: [
      {
        recoveryCommitment,
        portal: portal as Address,
        resweepable: false,
        token,
        amount,
        registrationData: auth.registrationData,
        consentSig: auth.consentSig,
        bootstrap: bootstrap.address,
        domainAuth: auth.domainAuth,
        signedTerms: EMPTY_SIGNED_TERMS,
        r1Install,
      },
    ],
  });
  const registerTx = await funderWallet.writeContract(registerReq);
  await publicClient.waitForTransactionReceipt({ hash: registerTx });

  await retryUntilConsistent(async () => {
    const ownerNow = await readUserAddress(publicClient, nameRegistry, nameHash);
    if (ownerNow.toLowerCase() !== account.toLowerCase()) {
      throw new Error(`tx ${registerTx} landed but '${name}' does not resolve to ${account} yet.`);
    }
    if ((await getAuthKeys(publicClient, account)).length === 0) {
      throw new Error(`tx ${registerTx} landed but ${account} holds no passkey yet.`);
    }
  });
  log(`'${name}' registered to ${account} with its passkey installed (tx ${registerTx}).`);
  log(`  next: ops:resolve-name ${name}`);
  console.log(`REGISTRATION_SIPA=${sipa}`);
  console.log(`DEPOSIT_SALT=${sharedSecretSalt.toString()}`);
}

function log(msg: string): void {
  console.error(msg);
}

runAsScript(import.meta.url, run);
