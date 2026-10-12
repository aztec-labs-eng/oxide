import { createExtendedL1Client } from '@aztec-labs/ethereum/client';
import { deployMulticall3 } from '@aztec-labs/ethereum/contracts';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { createLogger } from '@aztec-labs/foundation/log';

import {
  DEFAULT_FORWARDING_TABLE_INTENTS,
  MULTICALL3_ADDRESS,
  SIPAAbi,
  SIPAFactoryAbi,
  TestERC20Abi,
  TestERC20Bytecode,
  accountPersonalSignHash,
  deployContract,
  deployForwardingTable,
  deployMockLegacyDepositPool,
  deployMockPortal,
  deployNameRegistry,
  deploySIPAFactory,
  deploySIPAImplementations,
  encodeAggregate3,
  encodeDepositIntentData,
  predictSIPA,
} from '@oxide/l1-contracts';
import {
  encodeLegacySipaDeploy,
  encodeLegacySipaRecoverERC20,
  predictLegacySIPA,
} from '@oxide/l1-contracts/legacy_sipa.js';
import {
  encodeSipaRecoverERC20,
  encodeSipaRecoverETH,
  sipaERC20RecoveryDigest,
  sipaETHRecoveryDigest,
} from '@oxide/l1-contracts/sipa_recovery.js';
import { computeLegacySIPAAddress } from '@oxide/oxide-lib/legacy_sipa_address.js';
import { computeSIPAAddress } from '@oxide/oxide-lib/sipa_address.js';
import { deriveRecoveryCommitment } from '@oxide/oxide-lib/sipa_recovery.js';

import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { readFileSync } from 'node:fs';
import {
  type Address,
  type Hex,
  type PublicClient,
  type WalletClient,
  getContractError,
  keccak256,
  parseEther,
  toBytes,
  toHex,
} from 'viem';
import { type PrivateKeyAccount, privateKeyToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';

import { type L1Chain, startL1Chain } from './test_utils/l1/chain.js';
import {
  BOOTSTRAP_PRIVATE_KEY,
  DEPLOYER_PRIVATE_KEY,
  deployPasskeyAccount,
  passkeySignature,
} from './test_utils/l1/smart_account.js';
import { P256_N, hashToScalar } from './utils.js';

const ROLLUP_VERSION = 7n;
/** The underlying the mock portal reports. Recovery never sweeps, so no token has to sit behind it. */
const MOCK_PORTAL_UNDERLYING = `0x${'ee'.repeat(20)}` as Address;
const FUNDED_AMOUNT = 1_000n;
const ETH_AMOUNT = parseEther('0.5');

const ERC20_RECOVERY_TARGET: Address = '0x2222222222222222222222222222222222222222';
const ETH_RECOVERY_TARGET: Address = '0x4444444444444444444444444444444444444444';
const UNWRAPPED_RECOVERY_TARGET: Address = '0x3333333333333333333333333333333333333333';

describe('sipa recovery', () => {
  let chain: L1Chain;

  let deployer: PrivateKeyAccount;
  let bootstrap: PrivateKeyAccount;
  let publicClient: PublicClient;
  let deployerWallet: WalletClient;
  let chainId: bigint;

  let account: Address;
  let sipaFactory: Address;
  let depositSIPAImplementation: Address;
  let forwardingTable: Address;
  let token: Address;

  const r1Scalar = hashToScalar('sipa-recovery-r1', P256_N);
  const sharedSecretSalt = Fr.fromBufferReduce(Buffer.from(toBytes(keccak256(toBytes('shared-secret-salt')))));

  beforeAll(async () => {
    chain = await startL1Chain({ hardfork: 'osaka' });
    ({ publicClient, chainId } = chain);
    deployer = privateKeyToAccount(DEPLOYER_PRIVATE_KEY);
    bootstrap = privateKeyToAccount(BOOTSTRAP_PRIVATE_KEY);
    deployerWallet = chain.walletFor(deployer);
    account = await deployPasskeyAccount(chain, { deployer, bootstrap, r1Scalar });

    await deploySipaStack();
    token = await deployContract(deployerWallet, publicClient, TestERC20Abi, TestERC20Bytecode, [
      'Oxide Test',
      'OXT',
      deployer.address,
    ]);
  });

  afterAll(async () => {
    await chain?.stop();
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
          forwardingTable,
        );
        expect(
          computeSIPAAddress({
            sipaFactory: EthAddress.fromString(sipaFactory),
            implementation: EthAddress.fromString(depositSIPAImplementation),
            intentHash: Buffer.from(intentHash.slice(2), 'hex'),
            recoveryCommitment,
            rollupVersion: ROLLUP_VERSION,
            resweepable,
            forwardingTable: EthAddress.fromString(forwardingTable),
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
        forwardingTable: EthAddress.fromString(forwardingTable),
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
        forwardingTable,
      ),
    ).rejects.toThrow('SIPAFactory__RecoveryCommitmentTooLarge');
  });

  it.each([false, true])(
    'recovers an undeployed legacy SIPA and a later deposit (resweepable=%s)',
    async resweepable => {
      const legacy = JSON.parse(
        readFileSync(new URL('./test_utils/fixtures/legacy_sipa.json', import.meta.url), 'utf8'),
      );
      const pool = await deployMockLegacyDepositPool(deployerWallet, publicClient, ROLLUP_VERSION);
      const factory = await deployContract(
        deployerWallet,
        publicClient,
        legacy.contracts.SIPAFactory.abi,
        legacy.contracts.SIPAFactory.bytecode,
        [deployer.address],
      );
      const implementation = await deployContract(
        deployerWallet,
        publicClient,
        legacy.contracts.DepositSIPA.abi,
        legacy.contracts.DepositSIPA.bytecode,
        [pool, 1n],
      );
      await publicClient.waitForTransactionReceipt({
        hash: await deployerWallet.writeContract({
          account: deployer,
          chain: foundry,
          address: factory,
          abi: legacy.contracts.SIPAFactory.abi,
          functionName: 'bless',
          args: [implementation],
        }),
      });
      const args = {
        implementation,
        intentHash: keccak256(toBytes('legacy-recovery')),
        recoveryAddress: bootstrap.address,
        rollupVersion: ROLLUP_VERSION,
        resweepable,
      };
      const sipa = await predictLegacySIPA(publicClient, factory, args);
      expect(
        computeLegacySIPAAddress({
          sipaFactory: EthAddress.fromString(factory),
          implementation: EthAddress.fromString(implementation),
          intentHash: Buffer.from(args.intentHash.slice(2), 'hex'),
          recoveryAddress: EthAddress.fromString(bootstrap.address),
          rollupVersion: ROLLUP_VERSION,
          resweepable,
        }).toString(),
      ).toBe(sipa.toLowerCase());
      expect(await publicClient.getCode({ address: sipa })).toBeUndefined();
      await deployMulticall3(
        createExtendedL1Client([chain.rpcUrl], deployer, foundry),
        createLogger('legacy-sipa-test'),
      );
      for (const deployed of [false, true]) {
        await publicClient.waitForTransactionReceipt({
          hash: await deployerWallet.writeContract({
            account: deployer,
            chain: foundry,
            address: token,
            abi: TestERC20Abi,
            functionName: 'mint',
            args: [sipa, FUNDED_AMOUNT],
          }),
        });
        const before = await balanceOf(ERC20_RECOVERY_TARGET);
        const nonce = keccak256(toBytes(`legacy-${resweepable}-${deployed}`));
        const signature = await bootstrap.signMessage({
          message: { raw: sipaERC20RecoveryDigest(sipa, chainId, ERC20_RECOVERY_TARGET, token, nonce) },
        });
        const recovery = encodeLegacySipaRecoverERC20({ signature, target: ERC20_RECOVERY_TARGET, token, nonce });
        const data = deployed
          ? recovery
          : encodeAggregate3([
              { target: factory, allowFailure: false, callData: encodeLegacySipaDeploy(args) },
              { target: sipa, allowFailure: false, callData: recovery },
            ]);
        const receipt = await publicClient.waitForTransactionReceipt({
          hash: await deployerWallet.sendTransaction({
            account: deployer,
            chain: foundry,
            to: deployed ? sipa : MULTICALL3_ADDRESS,
            data,
          }),
        });
        expect(receipt.status).toBe('success');
        expect(await balanceOf(ERC20_RECOVERY_TARGET)).toBe(before + FUNDED_AMOUNT);
        expect(await balanceOf(sipa)).toBe(0n);
      }
    },
  );

  it('recovers an ERC20 with a passkey signature', async () => {
    const sipa = await deployTokenFundedSipa('recovery-passkey');
    const target = ERC20_RECOVERY_TARGET;
    const nonce = keccak256(toBytes('recovery-passkey-nonce'));
    const before = await balanceOf(target);

    const digest = sipaERC20RecoveryDigest(sipa, chainId, target, token, nonce);
    const signature = passkeySignature(r1Scalar, accountPersonalSignHash(account, Number(chainId), digest));

    const receipt = await publicClient.waitForTransactionReceipt({
      hash: await deployerWallet.sendTransaction({
        account: deployer,
        chain: foundry,
        to: sipa,
        data: encodeSipaRecoverERC20({
          sharedSecretSalt: sharedSecretSalt.toString(),
          account,
          signature,
          target,
          token,
          nonce,
        }),
      }),
    });
    expect(receipt.status).toBe('success');

    expect(await balanceOf(target)).toBe(before + FUNDED_AMOUNT);
    expect(await balanceOf(sipa)).toBe(0n);
  });

  it('recovers ETH with a passkey signature', async () => {
    const sipa = await deployEthFundedSipa('recovery-passkey-eth');
    const target = ETH_RECOVERY_TARGET;
    const nonce = keccak256(toBytes('recovery-passkey-eth-nonce'));

    const digest = sipaETHRecoveryDigest(sipa, chainId, target, nonce);
    const signature = passkeySignature(r1Scalar, accountPersonalSignHash(account, Number(chainId), digest));

    const receipt = await publicClient.waitForTransactionReceipt({
      hash: await deployerWallet.sendTransaction({
        account: deployer,
        chain: foundry,
        to: sipa,
        data: encodeSipaRecoverETH({
          sharedSecretSalt: sharedSecretSalt.toString(),
          account,
          signature,
          target,
          nonce,
        }),
      }),
    });
    expect(receipt.status).toBe('success');

    expect(await ethBalanceOf(target)).toBe(ETH_AMOUNT);
    expect(await ethBalanceOf(sipa)).toBe(0n);
  });

  it('rejects a passkey signature over the raw recovery digest', async () => {
    const sipa = await deployTokenFundedSipa('recovery-unwrapped');
    const target = UNWRAPPED_RECOVERY_TARGET;
    const nonce = keccak256(toBytes('recovery-unwrapped-nonce'));

    const digest = sipaERC20RecoveryDigest(sipa, chainId, target, token, nonce);
    const signature = passkeySignature(r1Scalar, digest);

    const result = await publicClient
      .call({
        to: sipa,
        account: deployer,
        data: encodeSipaRecoverERC20({
          sharedSecretSalt: sharedSecretSalt.toString(),
          account,
          signature,
          target,
          token,
          nonce,
        }),
      })
      .catch(error =>
        getContractError(error, {
          abi: SIPAAbi,
          address: sipa,
          functionName: 'recoverERC20',
          args: [sharedSecretSalt.toString(), account, signature, target, token, nonce],
        }),
      );
    expect(result).toMatchObject({ cause: { data: { errorName: 'SIPA__InvalidSignature' } } });
    expect(await balanceOf(sipa)).toBe(FUNDED_AMOUNT);
  });

  async function deploySipaStack(): Promise<void> {
    // Recovery never reaches the portal, so the mock is only there to give the forwarding table a row of the version.
    const portal = await deployMockPortal(deployerWallet, publicClient, MOCK_PORTAL_UNDERLYING, ROLLUP_VERSION);
    forwardingTable = await deployForwardingTable(deployerWallet, publicClient, {
      owner: deployer.address,
      rollupVersion: ROLLUP_VERSION,
      beneficiary: deployer.address,
      rows: [{ token: MOCK_PORTAL_UNDERLYING, portal, intents: DEFAULT_FORWARDING_TABLE_INTENTS }],
    });
    const nameRegistry = await deployNameRegistry(deployerWallet, publicClient, deployer.address, deployer.address);
    sipaFactory = await deploySIPAFactory(deployerWallet, publicClient, deployer.address);
    ({ depositSIPAImplementation } = await deploySIPAImplementations(deployerWallet, publicClient, {
      sipaFactory,
      forwardingTable,
      nameRegistry,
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
      forwardingTable,
    );
    await publicClient.waitForTransactionReceipt({
      hash: await deployerWallet.writeContract({
        address: sipaFactory,
        abi: SIPAFactoryAbi,
        functionName: 'deploySIPA',
        args: [depositSIPAImplementation, intentHash, recoveryCommitment, ROLLUP_VERSION, true, forwardingTable],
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
});
