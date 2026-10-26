// The destination deployment: one portal for each L1 underlying, all in one portal-factory version, and the deposit
// route into each portal. The migration flow reads only the `DestinationDeployment` data, so it does not depend on the
// token or on how the portals were deployed.
import type { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { Fr } from '@aztec-labs/aztec.js/fields';
import type { ExtendedViemWalletClient } from '@aztec-labs/ethereum/types';
import { EthAddress } from '@aztec-labs/foundation/eth-address';

import {
  OxidePortalAbi,
  type SIPAImplementations,
  SipaIntent,
  TestERC20Abi,
  buildSipaDeployAndSweepOperation,
  deploySIPAImplementations,
  encodeDepositIntentData,
  predictSIPA,
  readForwardingTableRow,
} from '@oxide/l1-contracts';
import { BroadcasterContract } from '@oxide/noir-contracts.js/Broadcaster';
import { type BroadcastL1Operation, L1OperationCondition } from '@oxide/oxide-lib/l1_operation_calldata.js';
import { computeRecipientCommitment } from '@oxide/oxide-lib/recipient_commitment.js';
import { deriveRecoveryCommitment } from '@oxide/oxide-lib/sipa_recovery.js';

import { type Address, type Hex, type PublicClient, bytesToHex, getAddress, getContract, keccak256 } from 'viem';

import { deployTestForwardingTable } from '../deposit/forwarding_table.js';
import type { Portal } from '../portal/portal.js';
import { PortalFactory } from '../portal/portal_factory.js';
import type { RollupSetup } from '../rollup/rollup_setup.js';

/**
 * What every destination portal shares: one portal-factory version with its TeeRegistry and TEE key, the SIPA factory,
 * and one L2 Broadcaster.
 */
export interface DestinationDeployment {
  sipaFactory: Address;
  /** The relayer workers of every destination portal read the operations broadcast here. */
  broadcaster: BroadcasterContract;
  /** The portal that started the version. Each later portal deploys into its version and links its TEE key. */
  version: Portal;
  portals: readonly DestinationPortal[];
}

/** The destination portal for one L1 underlying, and the contracts that a deposit into it goes through. */
export interface DestinationPortal {
  underlying: Address;
  portal: Portal;
  depositSubsidy: Address;
  /** The table that every destination portal shares. It routes each underlying to its portal. */
  forwardingTable: Address;
  /** The SIPA implementations on the destination SIPA factory. */
  implementations: SIPAImplementations;
}

/**
 * The recipient commitment of one deposit into a destination portal, and the secret with which its user claims it on
 * L2. A direct migration deposits under it. A deposit SIPA sweeps under it.
 */
export interface DestinationCommitment {
  destination: DestinationPortal;
  recipient: AztecAddress;
  sharedSecretSalt: Fr;
  recipientCommitment: Hex;
}

/**
 * A deposit SIPA that the destination wallet derives for one user. A recovery pays into it, and the relayer sweeps it
 * into the destination portal for the user's recipient commitment.
 */
export interface DestinationDeposit extends DestinationCommitment {
  sipa: Address;
  sweep: BroadcastL1Operation;
}

export class Destinations {
  private constructor(
    private readonly dest: RollupSetup,
    private readonly publicClient: PublicClient,
    readonly deployment: DestinationDeployment,
  ) {}

  /**
   * Deploys one destination portal for each underlying, all in one portal-factory version bound to `registry`, and one
   * forwarding table that routes each underlying to its portal. The SIPA implementations on the destination SIPA
   * factory use this table.
   */
  static async deploy(
    dest: RollupSetup,
    publicClient: PublicClient,
    { underlyings, registry }: { underlyings: Address[]; registry: Address },
  ): Promise<Destinations> {
    const { l1Client } = dest.context.deployL1ContractsValues;
    const factory = new PortalFactory(dest);
    const sipaFactory = dest.sipaFactory.toString() as Address;
    let version: Portal | undefined;
    const deployed: { underlying: Address; portal: Portal }[] = [];
    for (const underlying of new Set(underlyings.map(u => getAddress(u)))) {
      const token = getContract({
        address: underlying,
        abi: TestERC20Abi,
        client: l1Client as ExtendedViemWalletClient,
      });
      const portal = await factory.deployPortal(
        version ? { token, version } : { token, registry: EthAddress.fromString(registry) },
      );
      version ??= portal;
      deployed.push({ underlying, portal });
    }
    if (!version) {
      throw new Error('The destination needs at least one underlying');
    }
    // The factory has one implementation for each intent, so every portal shares one table and one implementation set.
    const forwardingTable = await deployTestForwardingTable(l1Client, publicClient, {
      rollupVersion: BigInt(dest.context.deployL1ContractsValues.rollupVersion),
      rows: deployed.map(({ underlying, portal }) => ({
        token: underlying,
        portal: portal.portal.address.toString() as Address,
      })),
    });
    const implementations = await deploySIPAImplementations(l1Client, publicClient, {
      sipaFactory,
      forwardingTable,
      nameRegistry: dest.nameRegistry.toString() as Address,
    });
    const portals: DestinationPortal[] = deployed.map(({ underlying, portal }) => ({
      underlying,
      portal,
      depositSubsidy: portal.depositSubsidyAddress.toString() as Address,
      forwardingTable,
      implementations,
    }));
    const { contract: broadcaster } = await BroadcasterContract.deploy(dest.context.wallet).send({
      from: dest.context.accounts[0],
    });
    return new Destinations(dest, publicClient, { sipaFactory, broadcaster, version, portals });
  }

  /** The destination for an underlying. Migration never converts one asset into another. */
  forUnderlying(underlying: Address): DestinationPortal {
    const destination = this.deployment.portals.find(d => d.underlying === getAddress(underlying));
    if (!destination) {
      throw new Error(`The destination has no portal for the underlying ${underlying}`);
    }
    return destination;
  }

  /**
   * Derives a fresh deposit SIPA for `recipient` and the relayer operation that deploys and sweeps it once it holds the
   * underlying. The relayer's executor collects the sweep fee.
   */
  async prepareDeposit(
    destination: DestinationPortal,
    recipient: AztecAddress,
    { operationExecutor }: { operationExecutor: Address },
  ): Promise<DestinationDeposit> {
    const { sharedSecretSalt, recipientCommitment } = await this.prepareCommitment(destination, recipient);
    const intentData = encodeDepositIntentData(recipientCommitment);
    const intentHash = keccak256(intentData);
    const recoveryCommitment = deriveRecoveryCommitment(sharedSecretSalt, EthAddress.random()).toString() as Hex;
    const { deployArgs, sipa } = await this.predictSipa(
      destination.implementations.depositSIPAImplementation,
      intentHash,
      recoveryCommitment,
      destination.forwardingTable,
    );
    const sweep = buildSipaDeployAndSweepOperation({
      sipa,
      sipaFactory: this.deployment.sipaFactory,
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

  /** Derives a fresh recipient commitment for `recipient` on `destination`, as the destination wallet does. */
  async prepareCommitment(destination: DestinationPortal, recipient: AztecAddress): Promise<DestinationCommitment> {
    const sharedSecretSalt = Fr.random();
    const recipientCommitment = bytesToHex((await computeRecipientCommitment(sharedSecretSalt, recipient)).toBuffer());
    return { destination, recipient, sharedSecretSalt, recipientCommitment };
  }

  /** The amount that a SIPA of `intent` keeps from a sweep on `destination`: the tip and the beneficiary fee. */
  async sweepFee(intent: SipaIntent, destination: DestinationPortal): Promise<bigint> {
    const row = await readForwardingTableRow(
      this.publicClient,
      destination.forwardingTable,
      destination.underlying,
      intent,
    );
    if (!row) {
      throw new Error(`The destination has no sweep fee for SIPA intent ${intent}`);
    }
    return row.sweepTip + row.beneficiaryFee;
  }

  /** The deploy arguments of a SIPA, and the address at which the destination SIPA factory deploys it. */
  private async predictSipa(
    implementation: Address,
    intentHash: Hex,
    recoveryCommitment: Hex,
    forwardingTable: Address,
  ) {
    const rollupVersion = BigInt(this.dest.context.deployL1ContractsValues.rollupVersion);
    const deployArgs = {
      implementation,
      intentHash,
      recoveryCommitment,
      rollupVersion,
      resweepable: false,
      forwardingTable,
    };
    const sipa = await predictSIPA(
      this.publicClient,
      this.deployment.sipaFactory,
      implementation,
      intentHash,
      recoveryCommitment,
      rollupVersion,
      false,
      forwardingTable,
    );
    return { deployArgs, sipa };
  }

  /**
   * The deposit that the destination portal made for `deposit`'s recipient commitment. It throws unless there is one.
   */
  async findDeposit(
    deposit: Pick<DestinationCommitment, 'destination' | 'recipientCommitment'>,
  ): Promise<{ amount: bigint; key: Fr; index: bigint }> {
    const events = await getContract({
      address: deposit.destination.portal.portal.address.toString() as Address,
      abi: OxidePortalAbi,
      client: this.publicClient,
    }).getEvents.Deposit({ recipientCommitment: deposit.recipientCommitment }, { fromBlock: 0n });
    if (events.length !== 1) {
      throw new Error(
        `Expected one destination deposit for recipient commitment ${deposit.recipientCommitment}, found ` +
          `${events.length}`,
      );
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
