import { AztecAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import { getLogger } from '@aztec/end-to-end/fixtures/utils.js';
import { MULTI_CALL_3_ADDRESS, deployMulticall3 } from '@aztec/ethereum/contracts';
import { EthAddress } from '@aztec/foundation/eth-address';
import { retryUntil } from '@aztec/foundation/retry';

import {
  DepositFeeStoreAbi,
  SIPAFactoryAbi,
  deployDepositSubsidyManager,
  deployOperationExecutor,
  encodeDepositIntentData,
  encodeIntentPayload,
  getSipaSweeps,
  predictSIPA,
} from '@oxide/l1-contracts';
import { SIPABroadcasterContract } from '@oxide/noir-contracts.js/SIPABroadcaster';
import { packIntentPayload } from '@oxide/oxide-lib/intent_payload.js';
import { computeRecipientCommitment } from '@oxide/oxide-lib/recipient_commitment.js';
import { DEFAULT_FLASHBOTS_BLOCK_RANGE } from '@oxide/oxide-relayer';

import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { type Address, bytesToHex, createPublicClient, getContract, http, keccak256 } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { deployDepositPeriphery } from './test_utils/deposit_periphery.js';
import { expectContractCode, expectNoContractCode, getL1PrivateKey, getL1RpcUrl, waitForL1 } from './test_utils/l1.js';
import { Portal } from './test_utils/portal.js';
import { PortalFactory } from './test_utils/portal_factory.js';
import { RelayerHarness } from './test_utils/relayer_harness.js';
import { RollupSetup } from './test_utils/rollup_setup.js';

const TIMEOUT = 600_000;
const TOKEN_MINT_AMOUNT = 10n ** 21n;
const DEPOSIT_AMOUNT = 10n ** 18n;
const RELAYER_TIP = 10n ** 17n;
const RELAYER_PRIVATE_KEY_ENV_VAR = 'OXIDE_E2E_FULL_FLOW_RELAYER_PRIVATE_KEY';
const RESOLVER_URL = 'http://resolver.local.invalid';
const ENCLAVE_URL = 'http://enclave.local.invalid';
const BOB_L1_RECIPIENT = EthAddress.fromString(`0x${'b0b'.padStart(40, '0')}`);

describe('e2e_deposit_to_withdrawal_relayer', () => {
  let rollupSetup: RollupSetup;
  const logger = getLogger();

  jest.setTimeout(TIMEOUT);

  beforeAll(async () => {
    rollupSetup = await RollupSetup.create();
  }, TIMEOUT);

  afterAll(() => rollupSetup.teardown());

  it(
    'sweeps a SIPA deposit and finalizes a withdrawal through one relayer',
    async () => {
      const { accounts, deployL1ContractsValues, wallet } = rollupSetup.context;
      const { l1Client, rollupVersion } = deployL1ContractsValues;
      const readL1RpcUrl = getL1RpcUrl(rollupSetup);
      const chainId = BigInt(l1Client.chain.id);
      const relayerPrivateKey = getL1PrivateKey(7);
      const relayerAccount = privateKeyToAccount(relayerPrivateKey);

      await rollupSetup.context.ethCheatCodes.setBalance(EthAddress.fromString(relayerAccount.address), 10n ** 20n);

      await deployMulticall3(l1Client, logger);
      await expectContractCode(l1Client, MULTI_CALL_3_ADDRESS as Address);

      const factory = new PortalFactory(rollupSetup);
      const portal = await factory.deployPortal({ mintAmount: TOKEN_MINT_AMOUNT });
      const recipient = accounts[1];

      const publicClient = createPublicClient({
        chain: l1Client.chain,
        transport: http(readL1RpcUrl),
        ccipRead: false,
      });
      const { contract: broadcaster } = await SIPABroadcasterContract.deploy(wallet).send({ from: accounts[0] });
      const depositPeriphery = await deployDepositPeriphery(l1Client, {
        accountRegistry: rollupSetup.accountRegistry,
        depositPool: portal.depositGateway.address,
        resolverUrl: RESOLVER_URL,
      });
      const depositSubsidyManager = await deployDepositSubsidyManager(
        l1Client,
        EthAddress.fromString(l1Client.account.address),
        portal.depositGateway.address,
        rollupSetup.priceFeed,
      );
      const operationExecutor = await deployOperationExecutor(l1Client);

      let relayer: RelayerHarness | undefined;
      try {
        relayer = await RelayerHarness.start({
          rollupSetup,
          tempDirPrefix: 'oxide-full-flow-e2e-',
          relayerPrivateKey,
          deployment: {
            chainId,
            portal: portal.portal.address.toString(),
            l2Token: portal.contract.address.toString(),
            rollupVersion: BigInt(rollupVersion),
            accountRegistry: rollupSetup.accountRegistry.toString(),
            sipaFactory: rollupSetup.sipaFactory.toString(),
            sipaBroadcaster: broadcaster.address.toString(),
            enclaveUrl: ENCLAVE_URL,
            depositSubsidyManager: depositSubsidyManager.toString(),
            withdrawalSubsidyManager: portal.withdrawalSubsidyManagerAddress.toString(),
            plainWithdrawalExecutor: portal.plainWithdrawalExecutorAddress.toString(),
            operationExecutor: operationExecutor.toString(),
            fpcFunder: portal.fpcFunderAddress.toString(),
          },
          config: {
            version: 'local',
            readL1RpcUrl,
            flashbotsBlockRange: DEFAULT_FLASHBOTS_BLOCK_RANGE,
            modes: ['deposits', 'withdrawals'],
            signer: { backend: 'env', privateKeyEnvVar: RELAYER_PRIVATE_KEY_ENV_VAR },
            resolverScope: 'allowlist',
            resolverAllowlist: [depositPeriphery.resolverOperator],
            workerId: 'e2e-full-flow-deposit-relayer',
            leaseTtlMs: 30_000,
            depositPollIntervalMs: 1_000,
            disableSubmission: false,
            allowUnprofitable: true,
            depositSubmission: {
              minProfit: 0n,
              retryBackoffMs: 0,
              batchSize: 10,
            },
          },
          teeSigner: portal.signer,
        });
        const runningRelayer = relayer;

        const sharedSecretSalt = Fr.random();
        const recoveryAddress = EthAddress.fromString(l1Client.account.address);
        const expectedRecipientCommitment = await computeRecipientCommitment(sharedSecretSalt, recipient);
        const implementation = EthAddress.fromString(
          await getContract({
            address: rollupSetup.sipaFactory.toString() as Address,
            abi: SIPAFactoryAbi,
            client: l1Client,
          }).read.depositSIPAImplementation(),
        );
        const intentData = encodeDepositIntentData(bytesToHex(expectedRecipientCommitment.toBuffer()));
        const intentHash = keccak256(intentData);
        const intentHashBig = BigInt(intentHash);
        const { bytesLen, fields } = packIntentPayload(
          Buffer.from(encodeIntentPayload(intentData, '0x').slice(2), 'hex'),
        );
        const sipa = await predictSIPA(
          publicClient,
          rollupSetup.sipaFactory.toString() as Address,
          implementation.toString() as Address,
          intentHash,
          recoveryAddress.toString() as Address,
          BigInt(rollupVersion),
          portal.depositGateway.address.toString() as Address,
          depositPeriphery.depositFeeStore.toString() as Address,
          false,
        );

        await expectNoContractCode(l1Client, sipa);
        await waitForL1(l1Client, await portal.token.write.transfer([sipa, DEPOSIT_AMOUNT]));
        expect(await portal.token.read.balanceOf([sipa])).toBe(DEPOSIT_AMOUNT);

        await broadcaster.methods
          .broadcast_sipa(
            recipient,
            sharedSecretSalt,
            intentHashBig >> 128n,
            intentHashBig & ((1n << 128n) - 1n),
            implementation,
            recoveryAddress,
            portal.depositGateway.address,
            depositPeriphery.depositFeeStore,
            false,
            bytesLen,
            fields,
          )
          .send({ from: recipient });

        const known = await retryUntil(
          async () => {
            runningRelayer.assertHealthy();
            const sipas = await runningRelayer.store.listKnownSIPAs();
            return sipas.length === 1 ? sipas[0] : undefined;
          },
          'SIPA discovery from SIPABroadcaster private log',
          120,
          1,
        );

        expect(known.sipa.toString().toLowerCase()).toBe(sipa.toLowerCase());
        expect(known.implementation.equals(implementation)).toBe(true);
        expect(known.intentHash.toString().toLowerCase()).toBe(intentHash);
        expect(known.recoveryAddress.equals(recoveryAddress)).toBe(true);
        expect(known.depositPool.equals(portal.depositGateway.address)).toBe(true);
        expect(known.depositFeeStore.equals(depositPeriphery.depositFeeStore)).toBe(true);

        const sweep = await retryUntil(
          async () => {
            runningRelayer.assertHealthy();
            const sweeps = await getSipaSweeps(publicClient, sipa);
            return sweeps.length === 1 ? sweeps[0] : undefined;
          },
          'SIPA sweep event',
          120,
          1,
        );

        const depositFee = await getContract({
          address: depositPeriphery.depositFeeStore.toString() as Address,
          abi: DepositFeeStoreAbi,
          client: l1Client,
        }).read.depositFee([portal.token.address]);
        expect(sweep.amount).toBe(DEPOSIT_AMOUNT - depositFee);
        await expectContractCode(l1Client, sipa);
        expect(await portal.token.read.balanceOf([sipa])).toBe(0n);
        expect(await portal.getPortalBalance()).toBe(sweep.amount);

        await storeDepositFromSweep(rollupSetup, portal, {
          recipient,
          amount: sweep.amount,
          sharedSecretSalt,
          inboxIndex: sweep.index,
        });
        expect(await portal.getPrivateBalance(recipient)).toBe(sweep.amount);

        const recipientBalanceBefore = await portal.getPublicTokenBalance(BOB_L1_RECIPIENT);
        const relayerBalanceBefore = await portal.getPublicTokenBalance(EthAddress.fromString(relayerAccount.address));
        const netWithdrawalAmount = sweep.amount - RELAYER_TIP;

        const initiation = await portal.withdraw(recipient, BOB_L1_RECIPIENT, sweep.amount, RELAYER_TIP);
        await rollupSetup.waitForReceiptProven(initiation.receipt);

        const recipientBalanceAfter = await retryUntil(
          async () => {
            runningRelayer.assertHealthy();
            const balance = await portal.getPublicTokenBalance(BOB_L1_RECIPIENT);
            return balance > recipientBalanceBefore ? balance : undefined;
          },
          'withdrawal finalized through Atlatl processor',
          120,
          1,
        );

        expect(recipientBalanceAfter - recipientBalanceBefore).toBe(netWithdrawalAmount);
        expect(
          (await portal.getPublicTokenBalance(EthAddress.fromString(relayerAccount.address))) - relayerBalanceBefore,
        ).toBe(RELAYER_TIP);
        expect(await portal.getPublicTokenBalance(operationExecutor)).toBe(0n);
        expect(await portal.getPortalBalance()).toBe(0n);
      } finally {
        await relayer?.stop();
      }
    },
    TIMEOUT,
  );
});

async function storeDepositFromSweep(
  rollupSetup: RollupSetup,
  portal: Portal,
  args: {
    recipient: AztecAddress;
    amount: bigint;
    sharedSecretSalt: Fr;
    inboxIndex: bigint;
  },
): Promise<void> {
  await retryUntil(
    async () => {
      try {
        await portal.storeDeposit(args.recipient, args.amount, args.sharedSecretSalt, args.inboxIndex);
        return true;
      } catch (err) {
        if (!(err instanceof Error ? err.message : String(err)).includes('No L1 to L2 message found')) {
          throw err;
        }
        await rollupSetup.advanceL2Block();
        return undefined;
      }
    },
    'SIPA deposit claim message consumable',
    120,
    1,
  );
}
