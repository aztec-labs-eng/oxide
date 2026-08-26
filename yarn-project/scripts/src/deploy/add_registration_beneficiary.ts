import { createEthereumChain } from '@aztec/ethereum/chain';

import { approve } from '@oxide/deploy-lib/approval.js';
import { type SigningKeySource, signingAccount } from '@oxide/deploy-lib/deployer_account.js';
import { parseEnvFlag, parseStringFlag } from '@oxide/deploy-lib/env.js';
import { ResolverState } from '@oxide/deploy-lib/resolver_state.js';
import { AccountRegistryAbi, RegistrationControllerAbi } from '@oxide/l1-contracts';

import type { Address, Hex, LocalAccount } from 'viem';
import { createPublicClient, createWalletClient, formatEther, getAddress, http } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

const PRIVATE_KEY_ENV = 'OXIDE_DOMAIN_OWNER_PRIVATE_KEY';
const KMS_KEY_ID_ENV = 'OXIDE_DOMAIN_OWNER_KMS_KEY_ID';
const KMS_ADDRESS_ENV = 'OXIDE_DOMAIN_OWNER_KMS_ADDRESS';
const KMS_SIGNER_ROLE_ENV = 'OXIDE_DOMAIN_OWNER_KMS_SIGNER_ROLE_ARN';

interface DomainOwnerSigner {
  account: LocalAccount;
  kind: string;
}

export function takeDomainOwnerPrivateKey(env: NodeJS.ProcessEnv = process.env): Hex | undefined {
  const value = env[PRIVATE_KEY_ENV]?.trim();
  delete env[PRIVATE_KEY_ENV];
  if (!value) {
    return undefined;
  }
  if (!/^0x[0-9a-fA-F]{64}$/.test(value)) {
    throw new Error(`${PRIVATE_KEY_ENV} must be a 32-byte 0x-prefixed private key.`);
  }
  return value as Hex;
}

async function domainOwnerSigner(state: ResolverState): Promise<DomainOwnerSigner> {
  const privateKey = takeDomainOwnerPrivateKey();
  const explicitKmsKeyId = process.env[KMS_KEY_ID_ENV]?.trim();
  if (privateKey && explicitKmsKeyId) {
    throw new Error(`set only one of ${PRIVATE_KEY_ENV} or ${KMS_KEY_ID_ENV}.`);
  }
  if (privateKey) {
    return { account: privateKeyToAccount(privateKey), kind: PRIVATE_KEY_ENV };
  }

  const registeredKmsKeyId = await state.signingKeyArn('domain-owner');
  const kmsKeyId = explicitKmsKeyId ?? registeredKmsKeyId;
  if (!kmsKeyId) {
    throw new Error(
      `no domain-owner signer: set ${PRIVATE_KEY_ENV}, set ${KMS_KEY_ID_ENV}, or provision the resolver ` +
        "key-registry id 'domain-owner'.",
    );
  }

  const usesRegisteredKey = !explicitKmsKeyId || explicitKmsKeyId === registeredKmsKeyId;
  const source: SigningKeySource = {
    signingKeyArn: () => Promise.resolve(kmsKeyId),
    signingKeyAddress: async () =>
      process.env[KMS_ADDRESS_ENV]?.trim() ??
      (usesRegisteredKey ? await state.signingKeyAddress('domain-owner') : undefined),
    signingKeySignerRoleArn: async () =>
      process.env[KMS_SIGNER_ROLE_ENV]?.trim() ??
      (usesRegisteredKey ? await state.signingKeySignerRoleArn('domain-owner') : undefined),
  };
  return {
    account: await signingAccount(source, 'domain-owner', () =>
      Promise.reject(new Error('domain-owner KMS key unexpectedly fell back to a private key.')),
    ),
    kind: `KMS ${kmsKeyId}`,
  };
}

async function existingBeneficiaryId(
  client: ReturnType<typeof createPublicClient>,
  controller: Address,
  beneficiary: Address,
): Promise<bigint | undefined> {
  const count = await client.readContract({
    address: controller,
    abi: RegistrationControllerAbi,
    functionName: 'nextBeneficiaryId',
  });
  for (let id = 0n; id < count; id++) {
    const existing = await client.readContract({
      address: controller,
      abi: RegistrationControllerAbi,
      functionName: 'beneficiaries',
      args: [id],
    });
    if (existing.toLowerCase() === beneficiary.toLowerCase()) {
      return id;
    }
  }
  return undefined;
}

export async function addRegistrationBeneficiary(argv: readonly string[]): Promise<void> {
  const env = parseEnvFlag(argv);
  const rawBeneficiary = parseStringFlag(argv, 'beneficiary');
  if (!rawBeneficiary) {
    throw new Error('--beneficiary is required (20-byte 0x address).');
  }
  let beneficiary: Address;
  try {
    beneficiary = getAddress(rawBeneficiary);
  } catch {
    throw new Error(`--beneficiary '${rawBeneficiary}' is not a 20-byte 0x address.`);
  }

  const state = ResolverState.forEnv(env);
  const contracts = await state.getContracts();
  if (!contracts?.registrationController) {
    throw new Error(`'${env}' has no RegistrationController recorded — run 'oxide resolver contracts' first.`);
  }
  const registry = getAddress(contracts.accountRegistry);
  const controller = getAddress(contracts.registrationController);
  const [chainId, l1RpcUrl, signer] = await Promise.all([state.chainId(), state.l1RpcUrl(), domainOwnerSigner(state)]);
  const chain = createEthereumChain([l1RpcUrl], Number(chainId)).chainInfo;
  const publicClient = createPublicClient({ chain, transport: http(l1RpcUrl), ccipRead: false });

  const [onChainRegistry, domainOwner, controllerCode, duplicateId, balance] = await Promise.all([
    publicClient.readContract({ address: controller, abi: RegistrationControllerAbi, functionName: 'REGISTRY' }),
    publicClient.readContract({ address: registry, abi: AccountRegistryAbi, functionName: 'domainOwner' }),
    publicClient.getCode({ address: controller }),
    existingBeneficiaryId(publicClient, controller, beneficiary),
    publicClient.getBalance({ address: signer.account.address }),
  ]);
  if (!controllerCode || controllerCode === '0x') {
    throw new Error(`RegistrationController ${controller} has no code on chain ${chainId}.`);
  }
  if (onChainRegistry.toLowerCase() !== registry.toLowerCase()) {
    throw new Error(
      `RegistrationController ${controller} is bound to registry ${onChainRegistry}, not recorded ${registry}.`,
    );
  }
  if (signer.account.address.toLowerCase() !== domainOwner.toLowerCase()) {
    throw new Error(
      `selected signer ${signer.account.address} (${signer.kind}) is not AccountRegistry.domainOwner ${domainOwner}.`,
    );
  }
  if (duplicateId !== undefined) {
    console.log(`Beneficiary ${beneficiary} is already allowlisted as id ${duplicateId}; nothing to do.`);
    return;
  }

  console.error(
    `RegistrationController ${controller} on chain ${chainId}: add ${beneficiary} as the next beneficiary ` +
      `(domain owner ${domainOwner} via ${signer.kind}, balance ${formatEther(balance)} ETH).`,
  );
  if (argv.includes('--plan')) {
    console.log('Plan only; no transaction sent.');
    return;
  }
  if (balance === 0n) {
    throw new Error(`domain-owner signer ${signer.account.address} has zero native balance; fund it for gas.`);
  }
  await approve(env, {
    yes: argv.includes('--yes'),
    question: `Permanently add ${beneficiary} to the '${env}' registration beneficiary allowlist?`,
    phrase: beneficiary,
  });

  const wallet = createWalletClient({ account: signer.account, chain, transport: http(l1RpcUrl) });
  const { request } = await publicClient.simulateContract({
    account: signer.account,
    address: controller,
    abi: RegistrationControllerAbi,
    functionName: 'addBeneficiary',
    args: [beneficiary],
  });
  const hash = await wallet.writeContract(request);
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success') {
    throw new Error(`addBeneficiary transaction ${hash} reverted.`);
  }
  const id = await existingBeneficiaryId(publicClient, controller, beneficiary);
  if (id === undefined) {
    throw new Error(`transaction ${hash} succeeded but ${beneficiary} is not present in the controller allowlist.`);
  }
  console.log(`Added beneficiary ${beneficiary} as id ${id}; transaction ${hash}.`);
}
