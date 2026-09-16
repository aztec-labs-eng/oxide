import { startAnvil } from '@aztec/ethereum/test';
import { Fr } from '@aztec/foundation/curves/bn254';
import { EthAddress } from '@aztec/foundation/eth-address';

import {
  CANONICAL_ENTRY_POINT_V08,
  OxideAccountAbi,
  type PackedUserOperation,
  SIPAAbi,
  SIPAFactoryAbi,
  TestERC20Abi,
  TestERC20Bytecode,
  buildUserOp,
  deployAccount,
  deployContract,
  deployMockDepositPool,
  deployOxideAccountFactory,
  deploySIPAFactory,
  deploySIPAImplementations,
  encodeAddAuthKey,
  encodeDepositIntentData,
  encodeExecuteBatch,
  encodeR1UserOpSignature,
  getAccountNonce,
  getAuthKeys,
  getUserOpHash,
  handleOps,
  predictSIPA,
  signK1UserOpHash,
} from '@oxide/l1-contracts';
import { computeSIPAAddress } from '@oxide/oxide-lib/sipa_address.js';
import { deriveRecoveryCommitment } from '@oxide/oxide-lib/sipa_recovery.js';

import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import {
  type Address,
  type Hex,
  type PublicClient,
  type WalletClient,
  concatHex,
  createPublicClient,
  createWalletClient,
  encodeAbiParameters,
  getTypesForEIP712Domain,
  hashDomain,
  http,
  keccak256,
  parseAbiParameters,
  parseEther,
  toBytes,
  toHex,
} from 'viem';
import { type PrivateKeyAccount, privateKeyToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';

import { deployCanonicalEntryPoint } from './test_utils/entry_point.js';
import { P256_N, hashToScalar, privateR1KeyToPublicKey, webAuthnSign } from './utils.js';

const DEPLOYER_PRIVATE_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const BOOTSTRAP_PRIVATE_KEY = '0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a';

const ROLLUP_VERSION = 7n;
const FUNDED_AMOUNT = 1_000n;
const ETH_AMOUNT = parseEther('0.5');

const ERC20_RECOVERY_TARGET: Address = '0x2222222222222222222222222222222222222222';
const ETH_RECOVERY_TARGET: Address = '0x4444444444444444444444444444444444444444';
const UNWRAPPED_RECOVERY_TARGET: Address = '0x3333333333333333333333333333333333333333';

const PERSONAL_SIGN_TYPEHASH = keccak256(toBytes('PersonalSign(bytes prefixed)'));

describe('sipa recovery', () => {
  let rpcUrl: string;
  let stopAnvil: () => Promise<void>;

  let deployer: PrivateKeyAccount;
  let bootstrap: PrivateKeyAccount;
  let publicClient: PublicClient;
  let deployerWallet: WalletClient;
  let chainId: bigint;

  let account: Address;
  let sipaFactory: Address;
  let depositSIPAImplementation: Address;
  let token: Address;

  const r1Scalar = hashToScalar('sipa-recovery-r1', P256_N);
  let domainSeparator: Hex;
  const sharedSecretSalt = Fr.fromBufferReduce(Buffer.from(toBytes(keccak256(toBytes('shared-secret-salt')))));

  beforeAll(async () => {
    ({ rpcUrl, stop: stopAnvil } = await startAnvil({ port: 0, hardfork: 'osaka' }));

    deployer = privateKeyToAccount(DEPLOYER_PRIVATE_KEY);
    bootstrap = privateKeyToAccount(BOOTSTRAP_PRIVATE_KEY);
    publicClient = createPublicClient({ chain: foundry, transport: http(rpcUrl), ccipRead: false });
    deployerWallet = createWalletClient({ account: deployer, chain: foundry, transport: http(rpcUrl) });
    chainId = BigInt(await publicClient.getChainId());

    await deployCanonicalEntryPoint(deployerWallet, publicClient);
    const accountFactory = await deployOxideAccountFactory(deployerWallet, publicClient);
    ({ account } = await deployAccount(deployerWallet, publicClient, accountFactory, bootstrap.address, {
      waitForReceipt: true,
    }));
    domainSeparator = await readDomainSeparator(publicClient, account);
    // The account pays for its own install op, so it needs a balance before the EntryPoint runs it.
    await publicClient.waitForTransactionReceipt({
      hash: await deployerWallet.sendTransaction({ to: account, value: parseEther('1') } as never),
    });
    await installR1Key();

    await deploySipaStack();
    token = await deployContract(deployerWallet, publicClient, TestERC20Abi, TestERC20Bytecode, [
      'Oxide Test',
      'OXT',
      deployer.address,
    ]);
  });

  afterAll(async () => {
    await stopAnvil?.();
  });

  it('matches offline SIPA addresses to the deployed factory for both sweep modes', async () => {
    const intentHash = keccak256(toBytes('offline-address-parity'));
    for (const recoveryCommitment of [
      deriveRecoveryCommitment(sharedSecretSalt, EthAddress.fromString(account)),
      new Fr((1n << 248n) - 1n),
    ]) {
      for (const resweepable of [false, true]) {
        const predicted = await predictSIPA(
          publicClient,
          sipaFactory,
          depositSIPAImplementation,
          intentHash,
          recoveryCommitment.toString() as Hex,
          ROLLUP_VERSION,
          resweepable,
        );
        expect(
          computeSIPAAddress({
            sipaFactory: EthAddress.fromString(sipaFactory),
            implementation: EthAddress.fromString(depositSIPAImplementation),
            intentHash: Buffer.from(intentHash.slice(2), 'hex'),
            recoveryCommitment,
            rollupVersion: ROLLUP_VERSION,
            resweepable,
          }).toString(),
        ).toBe(predicted.toLowerCase());
      }
    }
    const rejected = new Fr(1n << 248n);
    expect(() =>
      computeSIPAAddress({
        sipaFactory: EthAddress.fromString(sipaFactory),
        implementation: EthAddress.fromString(depositSIPAImplementation),
        intentHash: Buffer.from(intentHash.slice(2), 'hex'),
        recoveryCommitment: rejected,
        rollupVersion: ROLLUP_VERSION,
        resweepable: true,
      }),
    ).toThrow('248 bits');
    await expect(
      predictSIPA(
        publicClient,
        sipaFactory,
        depositSIPAImplementation,
        intentHash,
        rejected.toString() as Hex,
        ROLLUP_VERSION,
        true,
      ),
    ).rejects.toThrow('SIPAFactory__RecoveryCommitmentTooLarge');
  });

  it('recovers an ERC20 with a passkey signature', async () => {
    const sipa = await deployTokenFundedSipa('recovery-passkey');
    const target = ERC20_RECOVERY_TARGET;
    const nonce = keccak256(toBytes('recovery-passkey-nonce'));

    const digest = erc20RecoveryDigest(sipa, chainId, target, token, nonce);
    const signature = passkeySignature(personalSignDigest(domainSeparator, digest));

    const { request } = await recoverERC20(sipa, signature, target, nonce);
    const receipt = await publicClient.waitForTransactionReceipt({
      hash: await deployerWallet.writeContract(request as never),
    });
    expect(receipt.status).toBe('success');

    expect(await balanceOf(target)).toBe(FUNDED_AMOUNT);
    expect(await balanceOf(sipa)).toBe(0n);
  });

  it('recovers ETH with a passkey signature', async () => {
    const sipa = await deployEthFundedSipa('recovery-passkey-eth');
    const target = ETH_RECOVERY_TARGET;
    const nonce = keccak256(toBytes('recovery-passkey-eth-nonce'));

    const digest = ethRecoveryDigest(sipa, chainId, target, nonce);
    const signature = passkeySignature(personalSignDigest(domainSeparator, digest));

    const { request } = await recoverETH(sipa, signature, target, nonce);
    const receipt = await publicClient.waitForTransactionReceipt({
      hash: await deployerWallet.writeContract(request as never),
    });
    expect(receipt.status).toBe('success');

    expect(await ethBalanceOf(target)).toBe(ETH_AMOUNT);
    expect(await ethBalanceOf(sipa)).toBe(0n);
  });

  it('rejects a passkey signature over the raw recovery digest', async () => {
    const sipa = await deployTokenFundedSipa('recovery-unwrapped');
    const target = UNWRAPPED_RECOVERY_TARGET;
    const nonce = keccak256(toBytes('recovery-unwrapped-nonce'));

    const digest = erc20RecoveryDigest(sipa, chainId, target, token, nonce);
    const signature = passkeySignature(digest);

    await expect(recoverERC20(sipa, signature, target, nonce)).rejects.toThrow('SIPA__InvalidSignature');
    expect(await balanceOf(sipa)).toBe(FUNDED_AMOUNT);
  });

  async function installR1Key(): Promise<void> {
    const nonce = await getAccountNonce(publicClient, CANONICAL_ENTRY_POINT_V08, account);
    const userOp: PackedUserOperation = buildUserOp({
      sender: account,
      nonce,
      callData: encodeExecuteBatch([
        { target: account, value: 0n, data: encodeAddAuthKey(privateR1KeyToPublicKey(r1Scalar), '0x') },
      ]),
    });
    userOp.signature = await signK1UserOpHash(
      bootstrap,
      await getUserOpHash(publicClient, CANONICAL_ENTRY_POINT_V08, userOp),
    );
    await handleOps(deployerWallet, publicClient, CANONICAL_ENTRY_POINT_V08, [userOp], deployer.address, {
      waitForReceipt: true,
    });
    expect((await getAuthKeys(publicClient, account)).length).toBe(1);
  }

  async function deploySipaStack(): Promise<void> {
    // Recovery never reaches the pool, so the mock is only there to give the implementations a version to pin.
    const depositPool = await deployMockDepositPool(deployerWallet, publicClient, ROLLUP_VERSION);
    sipaFactory = await deploySIPAFactory(deployerWallet, publicClient, deployer.address);
    ({ depositSIPAImplementation } = await deploySIPAImplementations(deployerWallet, publicClient, {
      sipaFactory,
      depositPool,
    }));
  }

  async function deploySipa(label: string): Promise<Address> {
    const intentHash = keccak256(encodeDepositIntentData(keccak256(toBytes(label))));
    const recoveryCommitment = deriveRecoveryCommitment(
      sharedSecretSalt,
      EthAddress.fromString(account),
    ).toString() as Hex;
    const sipa = await predictSIPA(
      publicClient,
      sipaFactory,
      depositSIPAImplementation,
      intentHash,
      recoveryCommitment,
      ROLLUP_VERSION,
      true,
    );
    await publicClient.waitForTransactionReceipt({
      hash: await deployerWallet.writeContract({
        address: sipaFactory,
        abi: SIPAFactoryAbi,
        functionName: 'deploySIPA',
        args: [depositSIPAImplementation, intentHash, recoveryCommitment, ROLLUP_VERSION, true],
        account: deployer,
        chain: foundry,
      }),
    });
    return sipa;
  }

  async function deployTokenFundedSipa(label: string): Promise<Address> {
    const sipa = await deploySipa(label);
    await publicClient.waitForTransactionReceipt({
      hash: await deployerWallet.writeContract({
        address: token,
        abi: TestERC20Abi,
        functionName: 'mint',
        args: [sipa, FUNDED_AMOUNT],
        account: deployer,
        chain: foundry,
      }),
    });
    return sipa;
  }

  // A SIPA has no `receive`, so the only way to give a clone a balance is to set it directly.
  async function deployEthFundedSipa(label: string): Promise<Address> {
    const sipa = await deploySipa(label);
    await deployerWallet.request({
      method: 'anvil_setBalance' as never,
      params: [sipa, toHex(ETH_AMOUNT)] as never,
    });
    return sipa;
  }

  function ethBalanceOf(holder: Address): Promise<bigint> {
    return publicClient.getBalance({ address: holder });
  }

  function balanceOf(holder: Address): Promise<bigint> {
    return publicClient.readContract({
      address: token,
      abi: TestERC20Abi,
      functionName: 'balanceOf',
      args: [holder],
    }) as Promise<bigint>;
  }

  function recoverERC20(sipa: Address, signature: Hex, target: Address, nonce: Hex) {
    return publicClient.simulateContract({
      address: sipa,
      abi: SIPAAbi,
      functionName: 'recoverERC20',
      args: [sharedSecretSalt.toString(), account, signature, target, token, nonce],
      account: deployer,
    });
  }

  function passkeySignature(challenge: Hex): Hex {
    return encodeR1UserOpSignature(0n, webAuthnSign(r1Scalar, challenge));
  }

  function recoverETH(sipa: Address, signature: Hex, target: Address, nonce: Hex) {
    return publicClient.simulateContract({
      address: sipa,
      abi: SIPAAbi,
      functionName: 'recoverETH',
      args: [sharedSecretSalt.toString(), account, signature, target, nonce],
      account: deployer,
    });
  }
});

async function readDomainSeparator(publicClient: PublicClient, account: Address): Promise<Hex> {
  const [, name, version, chainId, verifyingContract] = await publicClient.readContract({
    address: account,
    abi: OxideAccountAbi,
    functionName: 'eip712Domain',
  });
  const domain = { name, version, chainId: Number(chainId), verifyingContract };
  return hashDomain({ domain, types: { EIP712Domain: getTypesForEIP712Domain({ domain }) } });
}

/**
 * The ERC-7739 `PersonalSign` digest an `OxideAccount` verifies `hash` under. A wallet must sign this, not the raw
 * recovery digest.
 */
function personalSignDigest(domainSeparator: Hex, hash: Hex): Hex {
  const structHash = keccak256(
    encodeAbiParameters(parseAbiParameters('bytes32, bytes32'), [PERSONAL_SIGN_TYPEHASH, hash]),
  );
  return keccak256(concatHex(['0x1901', domainSeparator, structHash]));
}

function erc20RecoveryDigest(sipa: Address, chainId: bigint, target: Address, token: Address, nonce: Hex): Hex {
  return keccak256(
    encodeAbiParameters(parseAbiParameters('address, uint256, address, address, bytes32'), [
      sipa,
      chainId,
      target,
      token,
      nonce,
    ]),
  );
}

function ethRecoveryDigest(sipa: Address, chainId: bigint, target: Address, nonce: Hex): Hex {
  return keccak256(
    encodeAbiParameters(parseAbiParameters('address, uint256, address, bytes32'), [sipa, chainId, target, nonce]),
  );
}
