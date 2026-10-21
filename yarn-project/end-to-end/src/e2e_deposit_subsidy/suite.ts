import { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { Fr } from '@aztec-labs/aztec.js/fields';
import { L1_DIRECT_WRITE_ACCOUNT_INDEX } from '@aztec-labs/end-to-end/fixtures/fixtures.js';
import { getLogger } from '@aztec-labs/end-to-end/fixtures/utils.js';
import { MULTI_CALL_3_ADDRESS, deployMulticall3 } from '@aztec-labs/ethereum/contracts';
import type { ExtendedViemWalletClient } from '@aztec-labs/ethereum/types';
import { EthAddress } from '@aztec-labs/foundation/eth-address';

import { StubPasskeySigner } from '@oxide/deploy-lib/passkey_test_account/index.js';
import {
  DEPOSIT_SWEEP_FEE,
  DepositSubsidyAbi,
  METADATA_UPDATE_SWEEP_FEE,
  REGISTRATION_SWEEP_FEE,
  SipaIntent,
  USER_OP_SWEEP_FEE,
  type UserRecordArg,
  buildSipaDeployAndSweepOperation,
  buildSipaSweepOperation,
  encodeUserRecordMetadata,
  setUserRecord,
  signK1UserOpHash,
  updateRegistrationController,
} from '@oxide/l1-contracts';
import { BroadcasterContract } from '@oxide/noir-contracts.js/Broadcaster';
import { broadcastL1Operation } from '@oxide/oxide-client/broadcaster.js';
import { buildRotationIntent, buildRotationSweep } from '@oxide/oxide-client/passkey_rotation.js';
import type { RegisteredTeeSigner } from '@oxide/oxide-client/types.js';
import {
  type BroadcastL1Operation,
  L1OperationCondition,
  computeL1OperationId,
} from '@oxide/oxide-lib/l1_operation_calldata.js';
import { DEFAULT_FLASHBOTS_BLOCK_RANGE } from '@oxide/oxide-relayer';
import { deriveRecoveryCommitment } from '@oxide/resolver-lib/resolution.js';

import { afterAll, afterEach, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { type Address, type Hex, type PublicClient, bytesToHex, createPublicClient, http, zeroHash } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';

import {
  type DeployedDepositL1,
  type DeployedIdentityL1,
  deployDepositL1,
  deployIdentityL1,
  depositToken,
  findSweepReceipts,
  prepareSipa,
  setDepositSubsidyConfig,
} from '../test_utils/deposit/deposit_l1.js';
import {
  CREDENTIAL_ID,
  DomainNonces,
  ENCRYPTED_WALLET_KEY,
  type IdentityContracts,
  SECP256K1_G,
  buildMetadataUpdateSweep,
  deployNamedAccount,
  prepareRegistrationSipa,
  signMetadataUpdate,
} from '../test_utils/deposit/identity_sweeps.js';
import {
  GAS_LADDER,
  type LadderFlow,
  type LadderRelayer,
  RUNG_SUBSIDY_BOUND,
  closeGate,
  expectSettledOnTheSubsidy,
  settleAfterRefill,
  settleAtRung,
} from '../test_utils/gas_ladder.js';
import { PINNED_BASE_FEE_TX_FEES } from '../test_utils/l1/gas.js';
import { expectContractCode, getL1PrivateKey, getL1RpcUrl, waitForL1 } from '../test_utils/l1/l1.js';
import { gasCostOf } from '../test_utils/l1/settlement.js';
import { RelayerHarness, relayerDeploymentAt } from '../test_utils/relayer_harness.js';
import { RollupSetup } from '../test_utils/rollup/rollup_setup.js';
import { privateR1KeyToPublicKey } from '../utils.js';

const TIMEOUT = 600_000;
const TOKEN = 10n ** 18n;
/** What a plain deposit funds its SIPA with. What it credits after the 0.25 sweep fee must reach the subsidy's minimum. */
const DEPOSIT_AMOUNT = 2n * TOKEN;
/**
 * The deposit subsidy's margin, minimum fee, minimum credited amount and overhead gas in production. The cap and the pot
 * are about 100 times what the whole ladder can draw, so neither binds at a rung.
 */
const SUBSIDY = {
  approximateMinProfit: TOKEN / 10n,
  max: 10_000n * TOKEN,
  minFee: TOKEN / 4n,
  minCreditedAmount: TOKEN,
  overheadGas: 0n,
};
const SUBSIDY_POT = 10_000n * TOKEN;
/** The subsidy case's condition. At 5 gwei the relayer's floor for a first sweep is about 5.5 to 7 tokens. */
const SUBSIDY_CASE_RUNG = GAS_LADDER.find(({ name }) => name === '5 gwei')!;
/**
 * A subsidy that covers the relayer's floor at {@link SUBSIDY_CASE_RUNG}, so the 0.25 fee alone is far below the floor
 * and the fee with the subsidy is above it. The subsidy prices the metered sweep, about 210k gas for a first sweep, at
 * the base fee only. The overhead gas is priced with it and covers what the relayer's floor adds: the gas outside the
 * meter, the tip and the fee ceiling's headroom. The payout is then about 11 tokens.
 */
const SUBSIDY_COVERING_THE_FLOOR = { ...SUBSIDY, overheadGas: 600_000n };
/**
 * The registration terms of every deployment env: of the 5-token fee, the registration SIPA's sweep fee of 0.5 goes to
 * the relayer and the rest to the allowlisted beneficiary.
 */
const REGISTRATION_TERMS = {
  min: 95n * 10n ** 17n,
  fee: 5n * TOKEN,
  beneficiary: '0x00000000000000000000000000000000000d8190' as Address,
};
/** A registration deposit: the controller's minimum and fee, and a credit that reaches the subsidy's minimum. */
const REGISTRATION_DEPOSIT = REGISTRATION_TERMS.min + REGISTRATION_TERMS.fee + TOKEN;
const RELAYER_PRIVATE_KEY_ENV_VAR = 'OXIDE_E2E_RELAYER_PRIVATE_KEY';

/** The kinds of sweep that the deposit subsidy pays for. */
export type SweepFlow = 'deposit, first sweep' | 'deposit, resweep' | 'registration' | 'metadata update' | 'user op';
/** What one rung of each flow funds its SIPAs with. A resweep funds its seed's first sweep too. */
const FUNDING: Record<SweepFlow, bigint> = {
  'deposit, first sweep': DEPOSIT_AMOUNT,
  'deposit, resweep': 2n * DEPOSIT_AMOUNT,
  registration: REGISTRATION_DEPOSIT,
  'metadata update': DEPOSIT_AMOUNT,
  'user op': DEPOSIT_AMOUNT,
};

/**
 * A deposit gas ladder: with a sufficient deposit subsidy (a funded pot whose cap does not bind), a profitable relayer
 * settles each sweep of `flows` at every rung. The flows are the kinds of sweep that the subsidy pays for: a plain
 * deposit's first sweep and its resweep, a registration, a metadata update, and a user operation. The sweep pays its
 * fixed fee, and the subsidy tops the fee up to the gas it prices plus its margin. The relayer runs at the production
 * floor.
 *
 * With `withSubsidyCases`, the suite also runs the subsidy case before the rungs and the empty-pot case after them. Both
 * are a deposit's first sweep at the 5 gwei rung, whatever `flows` holds.
 *
 * The chain is pipelined, so the sequencer keeps producing L1 blocks through every rung.
 */
export function describeDepositSubsidy(
  suiteName: string,
  flows: SweepFlow[],
  { withSubsidyCases }: { withSubsidyCases: boolean },
): void {
  describe(suiteName, () => {
    const logger = getLogger();
    const relayerPrivateKey = getL1PrivateKey(9);
    const relayerAddress = EthAddress.fromString(privateKeyToAccount(relayerPrivateKey).address);
    // `RollupSetup` makes the direct-write account the deployer, so it is the NameRegistry's domain owner.
    const domainOwner = privateKeyToAccount(getL1PrivateKey(L1_DIRECT_WRITE_ACCOUNT_INDEX));
    const domainNonces = new DomainNonces();

    let rollupSetup: RollupSetup;
    let l1Client: ExtendedViemWalletClient;
    let l1PublicClient: PublicClient;
    let l1: DeployedDepositL1;
    let identity: DeployedIdentityL1;
    let identityContracts: IdentityContracts;
    /** The record of every user operation owner before its rotation. */
    let rotationRecord: UserRecordArg;
    let broadcaster: BroadcasterContract;
    let recipient: AztecAddress;
    let recoveryCommitment: Fr;
    let rollupVersion: bigint;
    let token: ReturnType<typeof depositToken>;
    let relayer: RelayerHarness;
    let ladderRelayer: LadderRelayer;
    /** Deposit SIPAs that a first sweep already settled, one for each resweep rung. */
    const sweptSipas: { sipa: Address; intentData: Hex }[] = [];
    /** Accounts that own a name and no metadata record, one for each metadata update rung. */
    const namedOwners: Awaited<ReturnType<typeof deployNamedAccount>>[] = [];
    /** Accounts that own a name and a record, one for each user operation rung. */
    const rotationOwners: Awaited<ReturnType<typeof deployNamedAccount>>[] = [];
    let registrations = 0;

    const rungs = flows.flatMap(flow => GAS_LADDER.map(rung => ({ flow, rung })));
    /** What every rung of each flow, the subsidy case and the empty-pot case fund their SIPAs with. */
    const mintAmount =
      BigInt(GAS_LADDER.length) * flows.reduce((sum, flow) => sum + FUNDING[flow], 0n) +
      (withSubsidyCases ? 2n * DEPOSIT_AMOUNT : 0n);

    jest.setTimeout(TIMEOUT);

    /** A new deposit SIPA for `recipient`, and the arguments that deploy it. */
    const newDepositSipa = async () => {
      const { sipa, intentHash, intentData } = await prepareSipa(l1PublicClient, l1, {
        recipient,
        recoveryCommitment,
        rollupVersion,
      });
      const deployArgs = {
        implementation: l1.depositSIPAImplementation,
        intentHash,
        recoveryCommitment: recoveryCommitment.toString() as Hex,
        rollupVersion,
        resweepable: true,
        forwardingTable: l1.forwardingTable,
      };
      return { sipa, intentData, deployArgs };
    };

    /** A sweep of `sipa` through the deposit subsidy, paying `relayer`. */
    const sweepArgsFor = (intentData: Hex, relayerArg: Address) => ({
      token: l1.token,
      relayer: relayerArg,
      intentData,
      proofs: '0x' as Hex,
    });

    /**
     * A deposit SIPA that a first sweep already settled. The first sweep is a direct, permissionless call that pays this
     * suite's account. It runs before the gate closes, at the stub price, so it draws little from the pot.
     */
    const seedSweptSipa = async () => {
      const { sipa, intentData, deployArgs } = await newDepositSipa();
      await waitForL1(l1Client, await token.write.transfer([sipa, DEPOSIT_AMOUNT]));
      const firstSweep = buildSipaDeployAndSweepOperation({
        sipa,
        sipaFactory: l1.sipaFactory,
        intent: SipaIntent.Deposit,
        deployArgs,
        sweepArgs: sweepArgsFor(intentData, l1Client.account.address),
        depositSubsidy: l1.depositSubsidy,
        payoutToken: l1.token,
        condition: L1OperationCondition.immediate(),
      });
      await waitForL1(
        l1Client,
        await l1Client.sendTransaction({ to: l1.depositSubsidy, data: bytesToHex(firstSweep.calldata) }),
      );
      await expectContractCode(l1Client, sipa);
      expect(await token.read.balanceOf([sipa])).toBe(0n);
      return { sipa, intentData };
    };

    /** Funds a new SIPA of `flow` the way a payer does, and builds the sweep that the relayer settles. */
    const prepareSweep = async (flow: SweepFlow): Promise<{ sipa: Address; operation: BroadcastL1Operation }> => {
      const subsidyAndPayout = {
        depositSubsidy: l1.depositSubsidy,
        payoutToken: l1.token,
        condition: L1OperationCondition.immediate(),
      };
      switch (flow) {
        case 'deposit, first sweep': {
          const { sipa, intentData, deployArgs } = await newDepositSipa();
          await waitForL1(l1Client, await token.write.transfer([sipa, DEPOSIT_AMOUNT]));
          const operation = buildSipaDeployAndSweepOperation({
            sipa,
            sipaFactory: l1.sipaFactory,
            intent: SipaIntent.Deposit,
            deployArgs,
            sweepArgs: sweepArgsFor(intentData, l1.operationExecutor),
            ...subsidyAndPayout,
          });
          return { sipa, operation };
        }
        case 'deposit, resweep': {
          const { sipa, intentData } = sweptSipas.shift()!;
          await waitForL1(l1Client, await token.write.transfer([sipa, DEPOSIT_AMOUNT]));
          const operation = buildSipaSweepOperation({
            sipa,
            sweepArgs: sweepArgsFor(intentData, l1.operationExecutor),
            ...subsidyAndPayout,
          });
          return { sipa, operation };
        }
        case 'registration': {
          const registration = await prepareRegistrationSipa(l1PublicClient, {
            chainId: l1Client.chain.id,
            contracts: identityContracts,
            domainOwner,
            nonce: domainNonces.take(),
            implementation: l1.registrationSIPAImplementation,
            forwardingTable: l1.forwardingTable,
            resolverOperator: l1.resolverOperator,
            depositSubsidy: l1.depositSubsidy,
            operationExecutor: l1.operationExecutor,
            token: l1.token,
            recoveryCommitment,
            rollupVersion,
            recipient,
            name: `ladder-registration-${registrations++}.oxide.eth`,
            fee: REGISTRATION_TERMS.fee,
            beneficiary: REGISTRATION_TERMS.beneficiary,
          });
          await waitForL1(l1Client, await token.write.transfer([registration.sipa, REGISTRATION_DEPOSIT]));
          return { sipa: registration.sipa, operation: registration.operation };
        }
        case 'metadata update': {
          const { bootstrap, owner } = namedOwners.shift()!;
          const record: UserRecordArg = {
            l2Address: recipient.toString() as Hex,
            rollupVersion,
            publicKey: SECP256K1_G,
            resolverOperator: l1.resolverOperator,
          };
          const update = await signMetadataUpdate(l1PublicClient, {
            chainId: BigInt(l1Client.chain.id),
            nameRegistry: l1.nameRegistry,
            sipaFactory: l1.sipaFactory,
            implementation: l1.updateMetadataSIPAImplementation,
            forwardingTable: l1.forwardingTable,
            metadataRegistry: l1.accountMetadataRegistry,
            rollupVersion,
            owner,
            bootstrap,
            recipient,
            metadata: encodeUserRecordMetadata(record),
            // The owner has no record yet.
            expectedStateHash: zeroHash,
            // A real update tells L2 about the name, which adds an Inbox message to the sweep.
            namePortal: identity.namePortal,
            namePortalRecipient: recipient.toString() as Hex,
          });
          await waitForL1(l1Client, await token.write.transfer([update.sipa, DEPOSIT_AMOUNT]));
          const operation = buildMetadataUpdateSweep(update, {
            sipaFactory: l1.sipaFactory,
            token: l1.token,
            operationExecutor: l1.operationExecutor,
            depositSubsidy: l1.depositSubsidy,
          });
          return { sipa: update.sipa, operation };
        }
        case 'user op': {
          const { bootstrap, owner } = rotationOwners.shift()!;
          const rotation = await buildRotationIntent(l1PublicClient, {
            sipaFactory: l1.sipaFactory,
            implementation: l1.userOpSIPAImplementation,
            forwardingTable: l1.forwardingTable,
            metadataRegistry: l1.accountMetadataRegistry,
            namePortal: identity.namePortal,
            rollupVersion,
            owner,
            record: rotationRecord,
            recipient,
            add: [
              {
                passkey: privateR1KeyToPublicKey(StubPasskeySigner.random().privateScalar),
                credentialId: CREDENTIAL_ID,
                encryptedWalletKey: ENCRYPTED_WALLET_KEY,
              },
            ],
            remove: [],
          });
          await waitForL1(l1Client, await token.write.transfer([rotation.sipa, DEPOSIT_AMOUNT]));
          const signature = await signK1UserOpHash(bootstrap, rotation.userOpHash);
          const operation = buildRotationSweep(rotation, signature, {
            sipaFactory: l1.sipaFactory,
            token: l1.token,
            operationExecutor: l1.operationExecutor,
            depositSubsidy: l1.depositSubsidy,
            condition: L1OperationCondition.immediate(),
          });
          return { sipa: rotation.sipa, operation };
        }
      }
    };

    /** What the user pays the relayer in a sweep of `flow`: its SIPA's sweep fee. */
    const SHARES: Record<SweepFlow, bigint> = {
      'deposit, first sweep': DEPOSIT_SWEEP_FEE,
      'deposit, resweep': DEPOSIT_SWEEP_FEE,
      registration: REGISTRATION_SWEEP_FEE,
      'metadata update': METADATA_UPDATE_SWEEP_FEE,
      'user op': USER_OP_SWEEP_FEE,
    };

    /** A sweep of `flow`, broadcast on L2 and stored by the relayer. Its settlement is the relayer's sweep of its SIPA. */
    const sweepFlow = (flow: SweepFlow): LadderFlow => ({
      name: flow,
      token: l1.token,
      share: SHARES[flow],
      subsidy: EthAddress.fromString(l1.depositSubsidy),
      potBalance: () => token.read.balanceOf([l1.depositSubsidy]),
      prepare: async () => {
        const { sipa, operation } = await prepareSweep(flow);
        const operationId = computeL1OperationId(operation);
        const call = broadcastL1Operation(broadcaster, operation);
        // When an earlier rung leaves the L2 fee high, the default gas limits can put the maximum fee above the
        // account's balance. Limits from a simulation keep it below.
        const { gasUsed } = await call.simulate({ from: recipient, includeMetadata: true });
        await call.send({
          from: recipient,
          fee: { gasSettings: { gasLimits: gasUsed!.totalGas.mul(2), teardownGasLimits: gasUsed!.teardownGas } },
        });
        // The gate defers the sweep once the relayer stores it.
        await relayer.waitForOperation(operationId);
        return {
          operationId,
          settlementHash: async () => {
            const receipts = (await findSweepReceipts(l1Client, l1.token, sipa)).filter(
              ({ from }) => from.toLowerCase() === relayerAddress.toString().toLowerCase(),
            );
            expect(receipts).toHaveLength(1);
            return receipts[0].transactionHash;
          },
        };
      },
      // With the production config, the subsidy is the priced gas plus the margin, less the fee, and it pays nothing when
      // that is not positive. The priced gas is the metered gas at the base fee, so it never exceeds the receipt's cost.
      expectSubsidyBound: (settlement, ethUsdAnswer) => {
        const cost = gasCostOf(settlement, ethUsdAnswer) + SUBSIDY.approximateMinProfit;
        const share = SHARES[flow];
        expect(settlement.subsidyPaid).toBeLessThanOrEqual(cost > share ? cost - share : 0n);
      },
    });

    beforeAll(async () => {
      rollupSetup = await RollupSetup.create({ mode: 'pipelined' });
      const { accounts, deployL1ContractsValues, wallet } = rollupSetup.context;
      rollupVersion = BigInt(deployL1ContractsValues.rollupVersion);
      l1Client = deployL1ContractsValues.l1Client;
      expect(domainOwner.address).toBe(l1Client.account.address);
      const readL1RpcUrl = getL1RpcUrl(rollupSetup);
      l1PublicClient = createPublicClient({ chain: foundry, transport: http(readL1RpcUrl), ccipRead: false });
      recipient = accounts[1];
      recoveryCommitment = deriveRecoveryCommitment(Fr.random(), EthAddress.fromString(l1Client.account.address));

      await deployMulticall3(l1Client, logger);
      await expectContractCode(l1Client, MULTI_CALL_3_ADDRESS as Address);
      broadcaster = (await BroadcasterContract.deploy(wallet).send({ from: accounts[0] })).contract;

      l1 = await deployDepositL1(l1Client, {
        l1RpcUrl: readL1RpcUrl,
        broadcaster: broadcaster.address.toField(),
        priceFeed: rollupSetup.priceFeed,
        aztec: {
          registry: deployL1ContractsValues.l1ContractAddresses.registryAddress.toString() as Address,
          rollupVersion,
        },
        mintAmount,
        subsidy: SUBSIDY,
        subsidyBudget: SUBSIDY_POT,
      });
      token = depositToken(l1Client, l1.token);
      // A live portal holds other users' funds, so a sweep does not write a new portal balance. The sweep gas ceilings
      // do not cover that write.
      await waitForL1(l1Client, await token.write.mint([l1.portal, DEPOSIT_AMOUNT]));
      identity = await deployIdentityL1(l1Client, l1PublicClient, l1, {
        aztecRegistry: deployL1ContractsValues.l1ContractAddresses.registryAddress.toString() as Address,
        terms: REGISTRATION_TERMS,
      });
      identityContracts = {
        nameRegistry: l1.nameRegistry,
        accountMetadataRegistry: l1.accountMetadataRegistry,
        sipaFactory: l1.sipaFactory,
        accountFactory: identity.accountFactory,
      };
      rotationRecord = {
        l2Address: accounts[0].toString() as Hex,
        rollupVersion,
        publicKey: SECP256K1_G,
        resolverOperator: l1.resolverOperator,
      };

      // Before the relayer starts and the gate closes: a resweep needs a SIPA that a first sweep settled, and a metadata
      // update needs an owner with a name, and a user operation also needs a record. These owners have no auth key, so
      // they sign with their bootstrap key.
      // The rollup's L1 runs Prague, which has no P-256 precompile, so a passkey would verify in Solidity and overstate a
      // mainnet update's gas.
      for (let i = 0; i < GAS_LADDER.length; i++) {
        if (flows.includes('deposit, resweep')) {
          sweptSipas.push(await seedSweptSipa());
        }
        if (flows.includes('metadata update')) {
          namedOwners.push(
            await deployNamedAccount(l1Client, l1PublicClient, {
              contracts: identityContracts,
              domainOwner,
              nonce: domainNonces.take(),
              name: `ladder-owner-${i}.oxide.eth`,
            }),
          );
        }
        if (flows.includes('user op')) {
          const named = await deployNamedAccount(l1Client, l1PublicClient, {
            contracts: identityContracts,
            domainOwner,
            nonce: domainNonces.take(),
            name: `ladder-rotation-${i}.oxide.eth`,
          });
          // The domain owner is the registration controller, so it can write the record.
          await setUserRecord(l1Client, l1PublicClient, l1.accountMetadataRegistry, named.owner, rotationRecord);
          rotationOwners.push(named);
        }
      }
      await updateRegistrationController(l1Client, l1PublicClient, l1.nameRegistry, identity.registrationController);
      // The seeds drew little from the pot, so it still holds a rung's bound for every rung and case.
      expect(await token.read.balanceOf([l1.depositSubsidy])).toBeGreaterThan(
        BigInt(rungs.length + (withSubsidyCases ? 2 : 0)) * RUNG_SUBSIDY_BOUND,
      );

      await closeGate(rollupSetup);
      relayer = await RelayerHarness.start({
        rollupSetup,
        tempDirPrefix: 'oxide-relayer-deposit-economics-e2e-',
        relayerPrivateKey,
        deployment: relayerDeploymentAt(l1.portal, rollupSetup, {
          token: l1.token,
          nameRegistry: l1.nameRegistry,
          accountMetadataRegistry: l1.accountMetadataRegistry,
          sipaFactory: l1.sipaFactory,
          broadcaster: broadcaster.address.toString(),
          depositSubsidy: l1.depositSubsidy,
          operationExecutor: l1.operationExecutor,
        }),
        // Sweeps need no TEE signature.
        teeSigner: {} as RegisteredTeeSigner,
        config: {
          readL1RpcUrl,
          flashbotsBlockRange: DEFAULT_FLASHBOTS_BLOCK_RANGE,
          modes: ['l1-operations'],
          signer: { backend: 'env', privateKeyEnvVar: RELAYER_PRIVATE_KEY_ENV_VAR },
          disableSubmission: false,
          // The production profit policy: the fee and the subsidy have to cover the relayer's own gas.
          allowUnprofitable: false,
          l1OperationsPollIntervalMs: 2_000,
          l1OperationsSubmission: { retryBackoffMs: 0, maxPendingAgeMs: 48 * 60 * 60_000 },
        },
      });
      ladderRelayer = {
        relayer: relayerAddress,
        executor: EthAddress.fromString(l1.operationExecutor),
        store: relayer.store,
        waitForDecision: (operationId, options) => relayer.waitForDecision(operationId, options),
      };
    }, TIMEOUT);

    afterAll(async () => {
      await relayer?.stop();
      await rollupSetup?.teardown();
    });

    // The gate defers every operation between rungs. A failed rung's sweep stays pending, and a later rung can settle it
    // too, so each rung finds its settlement by its own SIPA.
    afterEach(() => closeGate(rollupSetup));

    if (withSubsidyCases) {
      // A fee below the relayer's floor that the subsidy lifts over it. It settles only if the relayer counts the subsidy
      // in the payout it quotes. The covering config prices the subsidy above the gas on purpose, so its bound is skipped.
      it(
        `deposit, first sweep at ${SUBSIDY_CASE_RUNG.name}: the relayer counts the subsidy toward its floor`,
        async () => {
          await setDepositSubsidyConfig(l1Client, l1.depositSubsidy, SUBSIDY_COVERING_THE_FLOOR);
          try {
            const flow = sweepFlow('deposit, first sweep');
            const settlement = await settleAtRung(rollupSetup, ladderRelayer, flow, SUBSIDY_CASE_RUNG, {
              bound: false,
            });
            expectSettledOnTheSubsidy(settlement, DEPOSIT_SWEEP_FEE);
          } finally {
            await setDepositSubsidyConfig(l1Client, l1.depositSubsidy, SUBSIDY);
          }
        },
        TIMEOUT,
      );
    }

    // The deposit subsidy is priced below the gas of a settlement, so a rung where it pays is red until its pricing is
    // fixed. `it.failing` passes while that rung fails.
    for (const { flow, rung } of rungs) {
      (rung.belowSubsidyRange ? it : it.failing)(
        `${flow} at ${rung.name}: a profitable relayer settles the sweep`,
        async () => {
          await settleAtRung(rollupSetup, ladderRelayer, sweepFlow(flow), rung);
        },
        TIMEOUT,
      );
    }

    if (withSubsidyCases) {
      // It empties the pot, so it runs after the rungs.
      it(
        `deposit, first sweep at ${SUBSIDY_CASE_RUNG.name}: the relayer defers on an empty pot and settles once the pot ` +
          'is funded',
        async () => {
          const pot = await token.read.balanceOf([l1.depositSubsidy]);
          await setDepositSubsidyConfig(l1Client, l1.depositSubsidy, SUBSIDY_COVERING_THE_FLOOR);
          try {
            const settlement = await settleAfterRefill(
              rollupSetup,
              ladderRelayer,
              sweepFlow('deposit, first sweep'),
              SUBSIDY_CASE_RUNG,
              {
                emptyPot: async () => {
                  await waitForL1(
                    l1Client,
                    await l1Client.writeContract({
                      address: l1.depositSubsidy,
                      abi: DepositSubsidyAbi,
                      functionName: 'defund',
                    }),
                  );
                },
                refillPot: async () => {
                  await waitForL1(
                    l1Client,
                    await token.write.transfer([l1.depositSubsidy, pot], PINNED_BASE_FEE_TX_FEES),
                  );
                },
                bound: false,
              },
            );
            expectSettledOnTheSubsidy(settlement, DEPOSIT_SWEEP_FEE);
          } finally {
            await setDepositSubsidyConfig(l1Client, l1.depositSubsidy, SUBSIDY);
          }
        },
        TIMEOUT,
      );
    }
  });
}
