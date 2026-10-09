import { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { Fr } from '@aztec-labs/aztec.js/fields';
import { getLogger } from '@aztec-labs/end-to-end/fixtures/utils.js';
import type { ExtendedViemWalletClient } from '@aztec-labs/ethereum/types';
import { EthAddress } from '@aztec-labs/foundation/eth-address';

import {
  DEPOSIT_SWEEP_FEE,
  ForwardingTableAbi,
  SIPAAbi,
  TestERC20Abi,
  TestERC20Bytecode,
  accountPersonalSignHash,
  deployAccount,
  deployOxideAccountFactory,
  encodeDeploySIPA,
  encodeSweep,
} from '@oxide/l1-contracts';
import { encodeSipaRecoverERC20, sipaERC20RecoveryDigest } from '@oxide/l1-contracts/sipa_recovery.js';
import { BroadcasterContract } from '@oxide/noir-contracts.js/Broadcaster';
import { deriveRecoveryCommitment } from '@oxide/resolver-lib/resolution.js';

import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { type Address, type Hex, type PublicClient, createPublicClient, http, keccak256 } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';

import {
  type DeployedDepositL1,
  deployDepositL1,
  depositToken,
  findSweepReceipts,
  prepareSipa,
} from './test_utils/deposit/deposit_l1.js';
import { deploy, expectContractCode, getL1RpcUrl, waitForL1 } from './test_utils/l1/l1.js';
import { PortalFactory } from './test_utils/portal/portal_factory.js';
import { RollupSetup } from './test_utils/rollup/rollup_setup.js';

const TIMEOUT = 600_000;
const TOKEN_MINT = 10n * 10n ** 18n;
const DEPOSIT_AMOUNT = 2n * 10n ** 18n;
const SUBSIDY = {
  approximateMinProfit: 25n * 10n ** 16n,
  max: 100n * 10n ** 18n,
  minFee: 25n * 10n ** 16n,
  minCreditedAmount: 0n,
  overheadGas: 0n,
};

describe('e2e_multi_token_sipa', () => {
  const logger = getLogger();
  let rollupSetup: RollupSetup;
  let l1Client: ExtendedViemWalletClient;
  let publicClient: PublicClient;
  let l1: DeployedDepositL1;
  let tokenA: ReturnType<typeof depositToken>;
  let tokenB: ReturnType<typeof depositToken>;
  let portalB: Address;
  let recipient: AztecAddress;
  let recoverySalt: Fr;
  let recoveryCommitment: Fr;
  let recoveryAccount: Address;
  let rollupVersion: bigint;

  jest.setTimeout(TIMEOUT);

  beforeAll(async () => {
    rollupSetup = await RollupSetup.create({ mode: 'pipelined' });
    const { accounts, deployL1ContractsValues, wallet } = rollupSetup.context;
    rollupVersion = BigInt(deployL1ContractsValues.rollupVersion);
    l1Client = deployL1ContractsValues.l1Client;
    const l1RpcUrl = getL1RpcUrl(rollupSetup);
    publicClient = createPublicClient({ chain: foundry, transport: http(l1RpcUrl), ccipRead: false });
    recipient = accounts[1];
    const accountFactory = await deployOxideAccountFactory(l1Client, publicClient);
    ({ account: recoveryAccount } = await deployAccount(
      l1Client,
      publicClient,
      accountFactory,
      l1Client.account.address,
      { waitForReceipt: true },
    ));
    recoverySalt = Fr.random();
    recoveryCommitment = deriveRecoveryCommitment(recoverySalt, EthAddress.fromString(recoveryAccount));

    const broadcaster = (await BroadcasterContract.deploy(wallet).send({ from: accounts[0] })).contract;
    l1 = await deployDepositL1(l1Client, {
      l1RpcUrl,
      broadcaster: broadcaster.address.toField(),
      priceFeed: rollupSetup.priceFeed,
      aztec: {
        registry: deployL1ContractsValues.l1ContractAddresses.registryAddress.toString() as Address,
        rollupVersion,
      },
      mintAmount: TOKEN_MINT,
      subsidy: SUBSIDY,
      subsidyBudget: TOKEN_MINT,
    });
    tokenA = depositToken(l1Client, l1.token);

    const second = await new PortalFactory(rollupSetup).deployPortal({
      mintAmount: TOKEN_MINT,
      sipaFactory: EthAddress.fromString(l1.sipaFactory),
      priceFeed: rollupSetup.priceFeed,
    });
    tokenB = depositToken(l1Client, second.token.address);
    portalB = second.portal.address.toString() as Address;
    await waitForL1(
      l1Client,
      await l1Client.writeContract({
        address: l1.forwardingTable,
        abi: ForwardingTableAbi,
        functionName: 'setRow',
        args: [second.token.address, portalB, DEPOSIT_SWEEP_FEE, 0n],
      }),
    );
  }, TIMEOUT);

  afterAll(async () => {
    await rollupSetup?.teardown();
  });

  it(
    'sweeps two listed tokens from one SIPA into their own portals, and recovers an unlisted token',
    async () => {
      const { sipa, intentHash, intentData } = await prepareSipa(publicClient, l1, {
        recipient,
        recoveryCommitment,
        rollupVersion,
      });
      await waitForL1(l1Client, await tokenA.write.transfer([sipa, DEPOSIT_AMOUNT]));
      await waitForL1(l1Client, await tokenB.write.transfer([sipa, DEPOSIT_AMOUNT]));
      await waitForL1(
        l1Client,
        await l1Client.sendTransaction({
          to: l1.sipaFactory,
          data: encodeDeploySIPA({
            implementation: l1.depositSIPAImplementation,
            table: l1.forwardingTable,
            intentHash,
            recoveryCommitment: recoveryCommitment.toString() as Hex,
            rollupVersion,
            resweepable: true,
          }),
        }),
      );
      await expectContractCode(l1Client, sipa);

      const sweep = async (token: Address) => {
        await waitForL1(
          l1Client,
          await l1Client.sendTransaction({
            to: sipa,
            data: encodeSweep({
              token,
              relayer: l1.operationExecutor,
              intentData,
              proofs: '0x',
            }),
          }),
        );
      };
      await sweep(l1.token);
      await sweep(tokenB.address);

      expect(await tokenA.read.balanceOf([sipa])).toBe(0n);
      expect(await tokenB.read.balanceOf([sipa])).toBe(0n);
      expect(await tokenA.read.balanceOf([l1.portal])).toBe(DEPOSIT_AMOUNT - DEPOSIT_SWEEP_FEE);
      expect(await tokenB.read.balanceOf([portalB])).toBe(DEPOSIT_AMOUNT - DEPOSIT_SWEEP_FEE);
      expect((await findSweepReceipts(l1Client, l1.token, sipa)).length).toBeGreaterThan(0);
      expect((await findSweepReceipts(l1Client, tokenB.address, sipa)).length).toBeGreaterThan(0);

      const unlisted = await deploy(l1Client, TestERC20Abi, TestERC20Bytecode, [
        'Unlisted',
        'UNL',
        l1Client.account.address,
      ]);
      const unlistedToken = depositToken(l1Client, unlisted);
      await waitForL1(l1Client, await unlistedToken.write.mint([sipa, DEPOSIT_AMOUNT]));
      await expect(
        publicClient.simulateContract({
          account: l1Client.account,
          address: sipa,
          abi: [...SIPAAbi, ...ForwardingTableAbi],
          functionName: 'sweep',
          args: [unlisted, l1.operationExecutor, intentData, '0x'],
        }),
      ).rejects.toThrow(/ForwardingTable__TokenNotListed/);

      const target = privateKeyToAccount(keccak256('0x01')).address;
      const nonce = keccak256('0x02');
      const chainId = await publicClient.getChainId();
      const digest = sipaERC20RecoveryDigest(sipa, BigInt(chainId), target, unlisted, nonce);
      const signer = l1Client.account;
      if (!signer || !('sign' in signer) || signer.sign === undefined) {
        throw new Error('L1 client account cannot sign a recovery digest');
      }
      const signature = await signer.sign({ hash: accountPersonalSignHash(recoveryAccount, chainId, digest) });
      await waitForL1(
        l1Client,
        await l1Client.sendTransaction({
          to: sipa,
          data: encodeSipaRecoverERC20({
            sharedSecretSalt: recoverySalt.toString() as Hex,
            account: recoveryAccount,
            signature,
            target,
            token: unlisted,
            nonce,
          }),
        }),
      );
      expect(await unlistedToken.read.balanceOf([target])).toBe(DEPOSIT_AMOUNT);
      expect(await unlistedToken.read.balanceOf([sipa])).toBe(0n);
      logger.info('swept two listed tokens and recovered the unlisted token');
    },
    TIMEOUT,
  );
});
