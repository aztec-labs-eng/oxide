import { toBufferBE } from '@aztec/foundation/bigint-buffer';
import { AztecAddress } from '@aztec/stdlib/aztec-address';

import {
  DepositFeeStoreAbi,
  DepositFeeStoreBytecode,
  type UserArg,
  buildNameClaimTypedData,
  computeUserSignupChallenge,
  deployContract,
  deployMockDepositPool,
  deployRegistry,
  deployResolverVerifier,
  encodeResolve,
  predictDepositAddress,
  resolveWithProof,
  resolverSignup,
  userSignup,
} from '@oxide/l1-contracts';
import { secp256k1 } from '@oxide/resolver-lib/libsecp256k1.js';
import { computeSharedSecret, deriveRecipientHash, deriveRecoveryAddress } from '@oxide/resolver-lib/resolution.js';
import { Secp256k1Point } from '@oxide/resolver-lib/secp256k1_point.js';
import { generateResolutionProof } from '@oxide/resolver-proof';

import { describe, expect, test } from '@jest/globals';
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
  parseAbi,
  parseAbiParameters,
  stringToHex,
  toBytes,
  toFunctionSelector,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';

import { bytes32, expectOffchainLookup, p256PublicKey, webAuthnSign } from './utils.js';

const ROLLUP_VERSION = 7n;
const P256_N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
const SECONDS_PER_DAY = 86_400n;

const DEPLOYER_PRIVATE_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const DOMAIN_OWNER_PRIVATE_KEY = '0x5de4111a61a263f3b1036667d674c8d5fdf8bde79c046129b6f0718288d67e0d';

const RESOLVER_URL = 'https://gateway.example.com/resolve';
const NAME = '0x05616c696365056f7869646503657468' as Hex;
const NAME_HASH = keccak256(toBytes('namehash(alice.oxide.eth)'));
const USER_IDENTIFIER = bytes32(0xa11cen);
const USER_L2_ADDRESS = AztecAddress.fromBigInt(0x0ead00000000000000000000000000000000000000000000000000000000bee0n);
const USER_PUBLIC_KEY = new Secp256k1Point(
  0x88e2ddeb04657dbd0edadf9c1f98da3b3895faa1f00527934dd35d17542ffe9bn,
  0x1e7640d7737e24e36d208effb77e86affe670a9a497aa7fb52bf4e687a17fff4n,
);
const CIRCUIT_RESOLVER_PRIVATE_KEY = toBufferBE(
  0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdefn,
  32,
);
const ADDR_RESOLVER_ABI = parseAbi(['function addr(bytes32 node) view returns (address)']);

describe('name resolution e2e', () => {
  test('resolves a registered name with the real Registry and resolver circuit proof', async () => {
    const rpcUrl = process.env.ANVIL_RPC_URL;
    if (!rpcUrl) {
      throw new Error('ANVIL_RPC_URL was not set by global setup');
    }

    const deployer = privateKeyToAccount(DEPLOYER_PRIVATE_KEY);
    const resolverAccount = deployer;
    const domainOwner = privateKeyToAccount(DOMAIN_OWNER_PRIVATE_KEY);
    const publicClient = createPublicClient({ chain: foundry, transport: http(rpcUrl), ccipRead: false });
    const deployerWallet = createWalletClient({ account: deployer, chain: foundry, transport: http(rpcUrl) });

    const verifierAddress = await deployResolverVerifier(deployerWallet, publicClient);
    const depositPoolAddress = await deployMockDepositPool(deployerWallet, publicClient, ROLLUP_VERSION);
    const depositFeeStoreAddress = await deployContract(
      deployerWallet,
      publicClient,
      DepositFeeStoreAbi,
      DepositFeeStoreBytecode,
      [resolverAccount.address],
    );
    const registryAddress = await deployRegistry(deployerWallet, publicClient, verifierAddress, domainOwner.address);

    const resolverPublicKey = Secp256k1Point.fromSec1(secp256k1.publicKeyCreate(CIRCUIT_RESOLVER_PRIVATE_KEY, false));
    await resolverSignup(deployerWallet, publicClient, registryAddress, {
      stealthPublicKey: resolverPublicKey.toCoordinates(),
      url: RESOLVER_URL,
      depositPool: depositPoolAddress,
      depositFeeStore: depositFeeStoreAddress,
    });

    const p256PrivateKey = hashToScalar('p256-key-1', P256_N);
    const authKey = p256PublicKey(p256PrivateKey);
    const user: UserArg = {
      nameHash: NAME_HASH,
      l2Address: USER_L2_ADDRESS.toString() as Hex,
      rollupVersion: ROLLUP_VERSION,
      stealthPublicKey: USER_PUBLIC_KEY.toCoordinates(),
      authKeys: [{ key: authKey, metadata: stringToHex('passkey:alice') }],
      resolver: resolverAccount.address,
    };
    const deadline = (await publicClient.getBlock()).timestamp + 1_000n;
    const signupChallenge = computeUserSignupChallenge({
      chainId: foundry.id,
      registry: registryAddress,
      userIdentifier: USER_IDENTIFIER,
      user,
      deadline,
    });
    const webAuthn = webAuthnSign(p256PrivateKey, signupChallenge);
    const domainNonce = 1n;
    const domainAuth = {
      nonce: domainNonce,
      deadline,
      signature: await domainOwner.signTypedData(
        buildNameClaimTypedData({
          chainId: foundry.id,
          registry: registryAddress,
          nameHash: NAME_HASH,
          key: authKey,
          nonce: domainNonce,
          deadline,
        }),
      ),
    };
    await userSignup(
      deployerWallet,
      publicClient,
      registryAddress,
      USER_IDENTIFIER,
      user,
      deadline,
      webAuthn,
      domainAuth,
    );

    const resolveData = encodeFunctionData({ abi: ADDR_RESOLVER_ABI, functionName: 'addr', args: [NAME_HASH] });
    const offchainLookup = await expectOffchainLookup(publicClient, registryAddress, NAME, resolveData);
    expect(offchainLookup.sender.toLowerCase()).toBe(registryAddress.toLowerCase());
    expect(offchainLookup.urls).toEqual([RESOLVER_URL]);
    expect(offchainLookup.callData).toBe(encodeResolve(NAME, resolveData));
    expect(offchainLookup.callbackFunction).toBe(toFunctionSelector('resolveWithProof(bytes,bytes)'));
    expect(offchainLookup.extraData).toBe(encodeAbiParameters(parseAbiParameters('bytes32'), [NAME_HASH]));

    const block = await publicClient.getBlock();
    const day = Number(block.timestamp / SECONDS_PER_DAY);
    const nonce = 42;
    const sharedSecret = computeSharedSecret(USER_PUBLIC_KEY, CIRCUIT_RESOLVER_PRIVATE_KEY, day, nonce);
    const recipientHash = bytesToHex(deriveRecipientHash(sharedSecret, USER_L2_ADDRESS).toBuffer());
    const recoveryAddress = deriveRecoveryAddress(USER_PUBLIC_KEY, sharedSecret).toString() as Address;
    const generated = await generateResolutionProof({
      day,
      nonce,
      userPublicKey: USER_PUBLIC_KEY,
      resolverPublicKey,
      userL2Address: USER_L2_ADDRESS,
      resolverPrivateKey: CIRCUIT_RESOLVER_PRIVATE_KEY,
    });

    expect(generated.publicInputs).toHaveLength(12);
    expect(generated.publicInputs[0]).toBe(recipientHash);
    expect(generated.publicInputs[1]).toBe(bytes32(BigInt(recoveryAddress)));
    expect(generated.publicInputs[6]).toBe(USER_L2_ADDRESS.toString());
    expect(generated.publicInputs[11]).toBe(bytes32(BigInt(day)));

    const response = encodeAbiParameters(parseAbiParameters('bytes,bytes32[]'), [
      bytesToHex(generated.proof),
      generated.publicInputs,
    ]);
    const resolved = await resolveWithProof(publicClient, registryAddress, response, offchainLookup.extraData);
    const [depositAddress] = decodeAbiParameters(parseAbiParameters('address'), resolved);
    const predictedDepositAddress = await predictDepositAddress(
      publicClient,
      registryAddress,
      recipientHash,
      recoveryAddress,
      ROLLUP_VERSION,
      depositPoolAddress,
      depositFeeStoreAddress,
    );

    expect(depositAddress.toLowerCase()).toBe(predictedDepositAddress.toLowerCase());
  });

  function hashToScalar(label: string, modulus: bigint): bigint {
    const scalar = BigInt(keccak256(toBytes(label))) % modulus;
    if (scalar === 0n) {
      return 1n;
    }
    return scalar;
  }
});
