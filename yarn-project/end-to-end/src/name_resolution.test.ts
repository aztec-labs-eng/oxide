import { startAnvil } from '@aztec/ethereum/test';
import { EthAddress } from '@aztec/foundation/eth-address';

import {
  SipaIntent,
  deployMockPortal,
  deploySIPAImplementations,
  encodeDepositIntentData,
  encodeResolve,
  predictSIPA,
  readResolverOperator,
  readSIPAImplementation,
  resolveWithProof,
  setResolverOperator,
} from '@oxide/l1-contracts';
import { computeRecipientCommitment } from '@oxide/oxide-lib/recipient_commitment.js';
import { computeSharedSecretSalt, deriveRecoveryCommitment } from '@oxide/resolver-lib/resolution.js';
import { generateResolutionProof } from '@oxide/resolver-proof';

import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import {
  type Address,
  type Hex,
  bytesToHex,
  createPublicClient,
  createWalletClient,
  decodeAbiParameters,
  encodeAbiParameters,
  encodeFunctionData,
  http,
  keccak256,
  parseAbiParameters,
  toFunctionSelector,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';

import {
  ADDR_RESOLVER_ABI,
  CIRCUIT_RESOLVER_PRIVATE_KEY,
  DEPLOYER_PRIVATE_KEY,
  DOMAIN_OWNER_PRIVATE_KEY,
  MOCK_PORTAL_UNDERLYING,
  NAME,
  NAME_HASH,
  RESOLVER_OPERATOR_FPC_BENEFICIARY,
  RESOLVER_OPERATOR_PUBLIC_KEY,
  ROLLUP_VERSION,
  SECONDS_PER_DAY,
  USER_L2_ADDRESS,
  USER_PRIVATE_KEY,
  USER_PUBLIC_KEY,
  deployResolverStack,
  registerResolverOperatorAndUser,
} from './test_utils/name_resolution.js';
import { bytes32, expectOffchainLookup } from './utils.js';

const RESOLVER_URL = 'https://gateway.example.com/resolve';

// Similar to `resolver_service.test.ts` but the resolver service is NOT running. Instead the test plays the resolver'
// role inline — derives the secret, generates the proof, builds the response — and drives the SIPAResolver directly with
// ccipRead off, checking that the crypto, circuit, and on-chain verifier compose (including the exact OffchainLookup
// shape and public-input layout).
//
// Note: I think it will be a good idea to eventually drop this as it's not a real e2e and we have
// `resolver_service.test.ts` but it seems valuable to keep it around for now as it's something in between a real e2e
// testing production flow and a unit test.
describe('name resolution', () => {
  let rpcUrl: string;
  let stopAnvil: () => Promise<void>;

  beforeAll(async () => {
    ({ rpcUrl, stop: stopAnvil } = await startAnvil({ port: 0 }));
  });

  afterAll(async () => {
    await stopAnvil?.();
  });

  it('resolves a registered name with the real SIPA registry stack and resolver circuit proof', async () => {
    const deployer = privateKeyToAccount(DEPLOYER_PRIVATE_KEY);
    const user = privateKeyToAccount(USER_PRIVATE_KEY);
    const domainOwner = privateKeyToAccount(DOMAIN_OWNER_PRIVATE_KEY);
    const publicClient = createPublicClient({ chain: foundry, transport: http(rpcUrl), ccipRead: false });
    const deployerWallet = createWalletClient({ account: deployer, chain: foundry, transport: http(rpcUrl) });

    const {
      portalAddress,
      nameRegistryAddress,
      accountMetadataRegistryAddress,
      sipaFactoryAddress,
      sipaResolverAddress,
    } = await deployResolverStack({
      deployerWallet,
      publicClient,
      deployer,
      domainOwner,
    });
    await registerResolverOperatorAndUser({
      deployerWallet,
      publicClient,
      deployer,
      domainOwner,
      user,
      nameRegistryAddress,
      accountMetadataRegistryAddress,
      portalAddress,
      resolverUrl: RESOLVER_URL,
    });

    const resolveData = encodeFunctionData({ abi: ADDR_RESOLVER_ABI, functionName: 'addr', args: [NAME_HASH] });
    const offchainLookup = await expectOffchainLookup(publicClient, sipaResolverAddress, NAME, resolveData);
    expect(offchainLookup.sender.toLowerCase()).toBe(sipaResolverAddress.toLowerCase());
    expect(offchainLookup.urls).toEqual([RESOLVER_URL]);
    expect(offchainLookup.callData).toBe(encodeResolve(NAME, resolveData));
    expect(offchainLookup.callbackFunction).toBe(toFunctionSelector('resolveWithProof(bytes,bytes)'));
    expect(offchainLookup.extraData).toBe(encodeAbiParameters(parseAbiParameters('bytes32'), [NAME_HASH]));

    const block = await publicClient.getBlock();
    const day = Number(block.timestamp / SECONDS_PER_DAY);
    const nonce = 42;
    const sharedSecretSalt = computeSharedSecretSalt(USER_PUBLIC_KEY, CIRCUIT_RESOLVER_PRIVATE_KEY, day, nonce);
    const recipientCommitment = bytesToHex(
      (await computeRecipientCommitment(sharedSecretSalt, USER_L2_ADDRESS)).toBuffer(),
    );
    const recoveryCommitment = deriveRecoveryCommitment(
      sharedSecretSalt,
      EthAddress.fromString(user.address),
    ).toString() as Hex;
    const generated = await generateResolutionProof({
      day,
      nonce,
      userPublicKey: USER_PUBLIC_KEY,
      resolverPublicKey: RESOLVER_OPERATOR_PUBLIC_KEY,
      userL2Address: USER_L2_ADDRESS,
      resolverPrivateKey: CIRCUIT_RESOLVER_PRIVATE_KEY,
    });

    expect(generated.publicInputs).toHaveLength(12);
    expect(generated.publicInputs[0]).toBe(recipientCommitment);
    expect(generated.publicInputs[1]).toBe(bytesToHex(sharedSecretSalt.toBuffer()));
    expect(generated.publicInputs[6]).toBe(USER_L2_ADDRESS.toString());
    expect(generated.publicInputs[11]).toBe(bytes32(BigInt(day)));

    // The deposit intent names the operator entry's FPC beneficiary; the SIPA address commits to its keccak.
    const implementation = await readSIPAImplementation(
      publicClient,
      sipaFactoryAddress,
      portalAddress,
      SipaIntent.Deposit,
    );
    const intentHash = keccak256(
      encodeDepositIntentData({ recipientCommitment, fpcBeneficiary: RESOLVER_OPERATOR_FPC_BENEFICIARY }),
    );
    const predictedSipa = await predictSIPA(
      publicClient,
      sipaFactoryAddress,
      implementation,
      intentHash,
      recoveryCommitment,
      ROLLUP_VERSION,
      true,
    );
    const response = encodeAbiParameters(parseAbiParameters('bytes,bytes32[],address'), [
      bytesToHex(generated.proof),
      generated.publicInputs,
      predictedSipa,
    ]);
    const resolved = await resolveWithProof(publicClient, sipaResolverAddress, response, offchainLookup.extraData);
    const [sipa] = decodeAbiParameters(parseAbiParameters('address'), resolved);

    expect(sipa.toLowerCase()).toBe(predictedSipa.toLowerCase());

    // The entry's FPC beneficiary is part of the address the resolver derives: moving it alone makes the resolver
    // refuse the response it accepted a moment ago. Restored below, so the portal rotation is checked on its own.
    const operatorRecord = await readResolverOperator(publicClient, accountMetadataRegistryAddress, deployer.address);
    expect(operatorRecord.fpcBeneficiary.toLowerCase()).toBe(RESOLVER_OPERATOR_FPC_BENEFICIARY.toLowerCase());
    await setResolverOperator(deployerWallet, publicClient, accountMetadataRegistryAddress, {
      ...operatorRecord,
      fpcBeneficiary: `0x${'a1'.repeat(20)}` as Address,
    });
    await expect(
      resolveWithProof(publicClient, sipaResolverAddress, response, offchainLookup.extraData),
    ).rejects.toThrow('Resolver__SIPAMismatch');
    await setResolverOperator(deployerWallet, publicClient, accountMetadataRegistryAddress, operatorRecord);
    expect(
      (await resolveWithProof(publicClient, sipaResolverAddress, response, offchainLookup.extraData)).toLowerCase(),
    ).toBe(resolved.toLowerCase());

    // Registry drift after the resolver predicted the SIPA: redemption must revert instead of returning an
    // address the resolver's deposit watcher never scans.
    //
    // The rotated portal gets its own blessed implementations, so the resolver derives a SIPA for it and finds it
    // differs. Rotating to a portal with no implementation reverts one gate earlier, on admission, and never
    // reaches the comparison this is here to cover.
    const rotatedPortal = await deployMockPortal(deployerWallet, publicClient, MOCK_PORTAL_UNDERLYING, ROLLUP_VERSION);
    await deploySIPAImplementations(deployerWallet, publicClient, {
      sipaFactory: sipaFactoryAddress,
      portal: rotatedPortal,
      nameRegistry: nameRegistryAddress,
      fpcCut: 0n,
    });
    await setResolverOperator(deployerWallet, publicClient, accountMetadataRegistryAddress, {
      ...operatorRecord,
      oxidePortal: rotatedPortal,
    });
    await expect(
      resolveWithProof(publicClient, sipaResolverAddress, response, offchainLookup.extraData),
    ).rejects.toThrow('Resolver__SIPAMismatch');
  });
});
