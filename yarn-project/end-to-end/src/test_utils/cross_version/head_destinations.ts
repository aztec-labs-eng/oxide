// Head's destinations: one head portal for each L1 underlying, and the deposit route into it. The migration flow reads
// only the `Destination` data, so it does not depend on the token or on how the portal was deployed. Today a suite
// deploys one portal per label. When the portal factory lands, the factory supplies the same list.
import type { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { Fr } from '@aztec-labs/aztec.js/fields';
import type { ExtendedViemWalletClient } from '@aztec-labs/ethereum/types';
import { EthAddress } from '@aztec-labs/foundation/eth-address';

import {
  OxidePortalAbi,
  SIPAAbi,
  SipaIntent,
  TestERC20Abi,
  buildSipaDeployAndSweepOperation,
  deploySIPAImplementations,
  encodeDepositIntentData,
  predictSIPA,
} from '@oxide/l1-contracts';
import { BroadcasterContract } from '@oxide/noir-contracts.js/Broadcaster';
import { type BroadcastL1Operation, L1OperationCondition } from '@oxide/oxide-lib/l1_operation_calldata.js';
import { computeRecipientCommitment } from '@oxide/oxide-lib/recipient_commitment.js';
import { deriveRecoveryCommitment } from '@oxide/oxide-lib/sipa_recovery.js';

import { type Address, type Hex, type PublicClient, bytesToHex, getAddress, getContract, keccak256 } from 'viem';

import type { Portal } from '../portal/portal.js';
import { PortalFactory } from '../portal/portal_factory.js';
import type { RollupSetup } from '../rollup/rollup_setup.js';

/** Head's portal for one L1 underlying, and the contracts that a deposit into it goes through. */
export interface Destination {
  underlying: Address;
  portal: Portal;
  /** The L2 Broadcaster of the destination deployment. Its relayer worker reads the operations broadcast here. */
  broadcaster: BroadcasterContract;
  sipaFactory: Address;
  depositSipaImplementation: Address;
  depositSubsidy: Address;
  /** The sweep fee that a deposit SIPA keeps for the relayer. */
  depositFee: bigint;
  /** The cut that the portal sends to the FPC funder on each deposit. */
  fpcFundingCut: bigint;
}

/**
 * A deposit SIPA that head derives for one user. A recovery pays into it, and the relayer sweeps it into the head
 * portal for the user's recipient commitment.
 */
export interface DestinationDeposit {
  destination: Destination;
  recipient: AztecAddress;
  sharedSecretSalt: Fr;
  recipientCommitment: Hex;
  sipa: Address;
  sweep: BroadcastL1Operation;
}

export class HeadDestinations {
  private constructor(
    private readonly head: RollupSetup,
    private readonly publicClient: PublicClient,
    readonly destinations: readonly Destination[],
  ) {}

  /**
   * Deploys one head portal for each underlying, bound to `registry`, with its deposit SIPA implementation on head's
   * SIPA factory. This is today's per-label shape.
   */
  static async deployPerLabel(
    head: RollupSetup,
    publicClient: PublicClient,
    { underlyings, registry }: { underlyings: Address[]; registry: Address },
  ): Promise<HeadDestinations> {
    const { l1Client } = head.context.deployL1ContractsValues;
    const factory = new PortalFactory(head);
    const destinations: Destination[] = [];
    for (const underlying of new Set(underlyings.map(u => getAddress(u)))) {
      const portal = await factory.deployPortal({
        token: getContract({ address: underlying, abi: TestERC20Abi, client: l1Client as ExtendedViemWalletClient }),
        registry: EthAddress.fromString(registry),
      });
      const { depositSIPAImplementation } = await deploySIPAImplementations(l1Client, publicClient, {
        sipaFactory: head.sipaFactory.toString() as Address,
        portal: portal.portal.address.toString() as Address,
        nameRegistry: head.nameRegistry.toString() as Address,
      });
      const { contract: broadcaster } = await BroadcasterContract.deploy(head.context.wallet).send({
        from: head.context.accounts[0],
      });
      const depositFee = await publicClient.readContract({
        address: depositSIPAImplementation,
        abi: SIPAAbi,
        functionName: 'DEPOSIT_FEE',
      });
      destinations.push({
        underlying,
        portal,
        broadcaster,
        sipaFactory: head.sipaFactory.toString() as Address,
        depositSipaImplementation: depositSIPAImplementation,
        depositSubsidy: portal.depositSubsidyAddress.toString() as Address,
        depositFee,
        fpcFundingCut: await portal.portal.getFpcFundingCut(),
      });
    }
    return new HeadDestinations(head, publicClient, destinations);
  }

  /** Head's destination for an underlying. Migration never converts one asset into another. */
  forUnderlying(underlying: Address): Destination {
    const destination = this.destinations.find(d => d.underlying === getAddress(underlying));
    if (!destination) {
      throw new Error(`Head has no destination portal for the underlying ${underlying}`);
    }
    return destination;
  }

  /**
   * Derives a fresh deposit SIPA for `recipient` and the relayer operation that deploys and sweeps it once it holds the
   * underlying. The relayer's executor collects the sweep fee.
   */
  async prepareDeposit(
    destination: Destination,
    recipient: AztecAddress,
    { operationExecutor }: { operationExecutor: Address },
  ): Promise<DestinationDeposit> {
    const sharedSecretSalt = Fr.random();
    const recipientCommitment = bytesToHex((await computeRecipientCommitment(sharedSecretSalt, recipient)).toBuffer());
    const intentData = encodeDepositIntentData(recipientCommitment);
    const intentHash = keccak256(intentData);
    const recoveryCommitment = deriveRecoveryCommitment(sharedSecretSalt, EthAddress.random()).toString() as Hex;
    const rollupVersion = BigInt(this.head.context.deployL1ContractsValues.rollupVersion);
    const deployArgs = {
      implementation: destination.depositSipaImplementation,
      intentHash,
      recoveryCommitment,
      rollupVersion,
      resweepable: false,
    };
    const sipa = await predictSIPA(
      this.publicClient,
      destination.sipaFactory,
      deployArgs.implementation,
      intentHash,
      recoveryCommitment,
      rollupVersion,
      false,
    );
    const sweep = buildSipaDeployAndSweepOperation({
      sipa,
      sipaFactory: destination.sipaFactory,
      intent: SipaIntent.Deposit,
      deployArgs,
      sweepArgs: { token: destination.underlying, relayer: operationExecutor, intentData, proofs: '0x' },
      depositSubsidy: destination.depositSubsidy,
      payoutToken: destination.underlying,
      condition: L1OperationCondition.balance(
        EthAddress.fromString(destination.underlying),
        EthAddress.fromString(sipa),
      ),
    });
    return { destination, recipient, sharedSecretSalt, recipientCommitment, sipa, sweep };
  }

  /** The deposit that the head portal made for `deposit`'s recipient commitment. It throws unless there is one. */
  async findDeposit(deposit: DestinationDeposit): Promise<{ amount: bigint; key: Fr; index: bigint }> {
    const events = await getContract({
      address: deposit.destination.portal.portal.address.toString() as Address,
      abi: OxidePortalAbi,
      client: this.publicClient,
    }).getEvents.Deposit({ recipientCommitment: deposit.recipientCommitment }, { fromBlock: 0n });
    if (events.length !== 1) {
      throw new Error(`Expected one head deposit for SIPA ${deposit.sipa}, found ${events.length}`);
    }
    const { amount, key, index } = events[0].args;
    return { amount: amount!, key: Fr.fromHexString(key!), index: index! };
  }

  /** The underlying that each transfer into `to` carried, summed. */
  async receivedBy(underlying: Address, to: Address): Promise<bigint> {
    const transfers = await getContract({
      address: underlying,
      abi: TestERC20Abi,
      client: this.publicClient,
    }).getEvents.Transfer({ to }, { fromBlock: 0n });
    return transfers.reduce((sum, t) => sum + (t.args.value ?? 0n), 0n);
  }
}
