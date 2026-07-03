import { AztecAddress, EthAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import { getLogger } from '@aztec/end-to-end/fixtures/utils.js';
import { deployMulticall3 } from '@aztec/ethereum/contracts';
import { retryUntil } from '@aztec/foundation/retry';

import { getSipaSweeps } from '@oxide/l1-contracts';
import { SIPABroadcasterContract } from '@oxide/noir-contracts.js/SIPABroadcaster';
import { computeRecipientHash } from '@oxide/oxide-lib/content_hash.js';
import { DEFAULT_MULTICALL3_ADDRESS } from '@oxide/oxide-relayer';

import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { type Address, createPublicClient, http } from 'viem';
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
const PROCESSOR_TIP = 10n ** 17n;
const PROVER_TIP = 0n;
const NET_WITHDRAWAL_AMOUNT = DEPOSIT_AMOUNT - PROCESSOR_TIP - PROVER_TIP;
const RESOLVER_URL = 'http://resolver.local.invalid';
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
      const l1RpcUrl = getL1RpcUrl(rollupSetup);
      const chainId = BigInt(l1Client.chain.id);
      const relayerPrivateKeyEnvVar = 'OXIDE_E2E_FULL_FLOW_RELAYER_PRIVATE_KEY';
      const relayerPrivateKey = getL1PrivateKey(7);
      const relayerAccount = privateKeyToAccount(relayerPrivateKey);

      await rollupSetup.context.ethCheatCodes.setBalance(EthAddress.fromString(relayerAccount.address), 10n ** 20n);

      await deployMulticall3(l1Client, logger);
      await expectContractCode(l1Client, DEFAULT_MULTICALL3_ADDRESS as Address);

      const factory = new PortalFactory(rollupSetup);
      const portal = await factory.deployPortal({ mintAmount: TOKEN_MINT_AMOUNT });
      const recipient = accounts[1];

      const publicClient = createPublicClient({
        chain: l1Client.chain,
        transport: http(l1RpcUrl),
        ccipRead: false,
      });
      const { contract: broadcaster } = await SIPABroadcasterContract.deploy(wallet).send({ from: accounts[0] });
      const depositPeriphery = await deployDepositPeriphery(l1Client, publicClient, {
        depositPool: portal.pool.address,
        resolverUrl: RESOLVER_URL,
      });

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
            registry: depositPeriphery.registry,
            sipaBroadcaster: broadcaster.address.toString(),
          },
          config: {
            version: 'local',
            l1RpcUrl,
            modes: ['deposits', 'withdrawals'],
            signer: { backend: 'env', privateKeyEnvVar: relayerPrivateKeyEnvVar },
            resolverScope: 'allowlist',
            resolverAllowlist: [EthAddress.fromString(depositPeriphery.resolver)],
            workerId: 'e2e-full-flow-deposit-relayer',
            leaseTtlMs: 30_000,
            disableSubmission: false,
            depositSubmission: {
              subsidyManager: portal.subsidyManagerAddress,
              minProfit: 0n,
              gasSafetyMultiplier: 1.2,
              allowUnprofitable: true,
              multicall3Address: EthAddress.fromString(DEFAULT_MULTICALL3_ADDRESS),
              retryBackoffMs: 0,
              maxAttempts: 3,
            },
            withdrawalSubsidyManager: portal.subsidyManagerAddress,
          },
          runOptions: {
            teeSigner: portal.signer,
          },
        });
        const runningRelayer = relayer;

        const messageSecret = Fr.random();
        const recoveryAddress = EthAddress.fromString(l1Client.account.address);
        const expectedRecipientHash = computeRecipientHash(messageSecret, recipient);

        await broadcaster.methods
          .broadcast_sipa(
            recipient,
            messageSecret,
            recoveryAddress,
            portal.pool.address,
            EthAddress.fromString(depositPeriphery.depositFeeStore),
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

        expect(known.recipientHash.toString()).toBe(expectedRecipientHash.toString());
        expect(known.depositPool.equals(portal.pool.address)).toBe(true);
        expect(known.depositFeeStore.equals(EthAddress.fromString(depositPeriphery.depositFeeStore))).toBe(true);
        await expectNoContractCode(l1Client, known.sipa.toString());

        await waitForL1(
          l1Client,
          await portal.token.write.transfer([known.sipa.toString() as Address, DEPOSIT_AMOUNT]),
        );

        const sweep = await retryUntil(
          async () => {
            runningRelayer.assertHealthy();
            const sweeps = await getSipaSweeps(publicClient, known.sipa.toString() as Address);
            return sweeps.length === 1 ? sweeps[0] : undefined;
          },
          'SIPA sweep event',
          120,
          1,
        );

        expect(sweep.amount).toBe(DEPOSIT_AMOUNT);
        await expectContractCode(l1Client, known.sipa.toString());
        expect(await portal.token.read.balanceOf([known.sipa.toString() as Address])).toBe(0n);
        expect(await portal.getPortalBalance()).toBe(DEPOSIT_AMOUNT);

        await storeUnclaimedDepositFromSweep(rollupSetup, portal, {
          recipient,
          amount: sweep.amount,
          messageSecret,
          inboxIndex: sweep.index,
        });
        expect(await portal.getPrivateBalance(recipient)).toBe(DEPOSIT_AMOUNT);

        const recipientBalanceBefore = await portal.getPublicTokenBalance(BOB_L1_RECIPIENT);
        const processorBalanceBefore = await portal.getPublicTokenBalance(
          EthAddress.fromString(relayerAccount.address),
        );

        const initiation = await portal.withdraw(
          recipient,
          BOB_L1_RECIPIENT,
          DEPOSIT_AMOUNT,
          PROCESSOR_TIP,
          PROVER_TIP,
        );
        await rollupSetup.waitForReceiptProven(initiation.receipt);
        await rollupSetup.ensureArchiveRootForReceipt(initiation.receipt);

        await retryUntil(
          async () => {
            runningRelayer.assertHealthy();
            const balance = await portal.getPublicTokenBalance(BOB_L1_RECIPIENT);
            return balance > recipientBalanceBefore ? true : undefined;
          },
          'withdrawal finalized through Atlatl processor',
          120,
          1,
        );

        expect((await portal.getPublicTokenBalance(BOB_L1_RECIPIENT)) - recipientBalanceBefore).toBe(
          NET_WITHDRAWAL_AMOUNT,
        );
        expect(
          (await portal.getPublicTokenBalance(EthAddress.fromString(relayerAccount.address))) - processorBalanceBefore,
        ).toBe(PROCESSOR_TIP);
        expect(await portal.getPortalBalance()).toBe(0n);
      } finally {
        await relayer?.stop();
      }
    },
    TIMEOUT,
  );
});

async function storeUnclaimedDepositFromSweep(
  rollupSetup: RollupSetup,
  portal: Portal,
  args: {
    recipient: AztecAddress;
    amount: bigint;
    messageSecret: Fr;
    inboxIndex: bigint;
  },
): Promise<void> {
  await retryUntil(
    async () => {
      try {
        await portal.storeUnclaimedDeposit(args.recipient, args.amount, args.messageSecret, args.inboxIndex);
        return true;
      } catch (err) {
        if (!errMessage(err).includes('No L1 to L2 message found')) {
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

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
