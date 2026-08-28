import { type Address, type PublicClient, type WalletClient, keccak256 } from 'viem';

import { SIPA_V1_PROFILE_ID } from '../account_registry.js';
import { AccountRegistryAbi, AccountRegistryBytecode, SIPAFactoryAbi } from '../artifacts.js';
import { deployContract } from './deploy_contract.js';
import { deployResolverRouter, deploySipaV1ResolutionProfile } from './deploy_resolution.js';
import { deploySIPAFactory } from './deploy_sipa_factory.js';

/**
 * Deploys the SIPA name-resolution stack: the permanent `SIPAFactory` (which deploys the intent implementations) and
 * `AccountRegistry`, immutable SIPA v1 profile, and stable resolver router.
 *
 * Payment policy (fee token, floor, fee, beneficiary allowlist), owner consent, and the 4337 account factory live in
 * a separate RegistrationController contract the caller deploys and blesses via `updateRegistrationController`; the
 * registry ctor is a pure name/key directory.
 */
export async function deployAccountRegistryStack(
  walletClient: WalletClient,
  publicClient: PublicClient,
  verifier: Address,
  domainOwner: Address,
): Promise<{
  accountRegistry: Address;
  sipaFactory: Address;
  sipaResolver: Address;
  resolutionProfile: Address;
}> {
  const deployer = walletClient.account?.address;
  if (!deployer) {
    throw new Error('walletClient has no account to deploy the AccountRegistry stack from');
  }

  const sipaFactory = await deploySIPAFactory(walletClient, publicClient);
  const accountRegistry = await deployContract(
    walletClient,
    publicClient,
    AccountRegistryAbi,
    AccountRegistryBytecode,
    [deployer, domainOwner],
  );
  const resolutionProfile = await deploySipaV1ResolutionProfile(walletClient, publicClient, sipaFactory, verifier);
  const sipaResolver = await deployResolverRouter(walletClient, publicClient, accountRegistry);

  const profileCode = await publicClient.getBytecode({ address: resolutionProfile });
  if (!profileCode) {
    throw new Error('SIPA v1 resolution profile has no deployed code.');
  }
  const profileCodeHash = keccak256(profileCode);

  const depositImplementation = (await publicClient.readContract({
    address: sipaFactory,
    abi: SIPAFactoryAbi,
    functionName: 'depositSIPAImplementation',
  })) as Address;
  const registrationImplementation = (await publicClient.readContract({
    address: sipaFactory,
    abi: SIPAFactoryAbi,
    functionName: 'registrationSIPAImplementation',
  })) as Address;

  const writes = [
    {
      functionName: 'registerProfile',
      args: [
        SIPA_V1_PROFILE_ID,
        {
          module: resolutionProfile,
          moduleCodeHash: profileCodeHash,
          maxUserRecordBytes: 512,
          maxOperatorRecordBytes: 2560,
          validationGasLimit: 1_000_000,
          resolutionGasLimit: 5_000_000,
          resolutionEnabled: true,
        },
      ],
    },
    { functionName: 'updateResolverRouter', args: [sipaResolver] },
    { functionName: 'setRecommendedProfile', args: [SIPA_V1_PROFILE_ID] },
    { functionName: 'registerSIPAImplementation', args: [depositImplementation, sipaFactory] },
    { functionName: 'registerSIPAImplementation', args: [registrationImplementation, sipaFactory] },
  ] as const;
  for (const write of writes) {
    const hash = await walletClient.writeContract({
      address: accountRegistry,
      abi: AccountRegistryAbi,
      functionName: write.functionName,
      args: write.args,
    } as any);
    await publicClient.waitForTransactionReceipt({ hash });
  }

  return { accountRegistry, sipaFactory, sipaResolver, resolutionProfile };
}
