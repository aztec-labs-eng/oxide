// The destination deployment: one portal for each L1 underlying, all in one portal-factory version, one forwarding
// table that lists every portal, and the deposit route into each portal. The migration flow reads only the
// `DestinationDeployment` data, so it does not depend on the token or on how the portals were deployed.
import type { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { Fr } from '@aztec-labs/aztec.js/fields';
import type { ExtendedViemWalletClient } from '@aztec-labs/ethereum/types';
import { EthAddress } from '@aztec-labs/foundation/eth-address';

import {
  DEFAULT_FORWARDING_TABLE_INTENTS,
  ForwardingTableAbi,
  OxidePortalAbi,
  type SIPAImplementations,
  SipaIntent,
  TestERC20Abi,
  buildSipaDeployAndSweepOperation,
  deployForwardingTable,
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

/**
 * What every destination portal shares: one portal-factory version with its TeeRegistry and TEE key, the SIPA factory,
 * one forwarding table, and one L2 Broadcaster.
 */
export interface DestinationDeployment {
  sipaFactory: Address;
  /** The forwarding table that every destination SIPA commits to. It lists each destination portal. */
  forwardingTable: Address;
  /** The SIPA implementations that the SIPA factory blessed for `forwardingTable`, one for each intent. */
  implementations: SIPAImplementations;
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
}

/**
 * A deposit SIPA that the destination wallet derives for one user. A recovery pays into it, and the relayer sweeps it
 * into the destination portal for the user's recipient commitment.
 */
export interface DestinationDeposit {
  destination: DestinationPortal;
  recipient: AztecAddress;
  sharedSecretSalt: Fr;
  recipientCommitment: Hex;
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
   * Deploys one destination portal for each underlying, all in one portal-factory version bound to `registry`. Then it
   * deploys one forwarding table that lists every portal with the deposit, registration and metadata-update intents,
   * and blesses the SIPA implementations for that table on the destination SIPA factory.
   */
  static async deploy(
    dest: RollupSetup,
    publicClient: PublicClient,
    { underlyings, registry }: { underlyings: Address[]; registry: Address },
  ): Promise<Destinations> {
    const { l1Client, rollupVersion } = dest.context.deployL1ContractsValues;
    const factory = new PortalFactory(dest);
    const sipaFactory = dest.sipaFactory.toString() as Address;
    let version: Portal | undefined;
    const portals: DestinationPortal[] = [];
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
      portals.push({ underlying, portal, depositSubsidy: portal.depositSubsidyAddress.toString() as Address });
    }
    if (!version) {
      throw new Error('The destination needs at least one underlying');
    }
    // PR 3b: the e2e helpers may deploy the table in `PortalFactory` or `RollupSetup`. Then use that table here. The
    // desired-state deploy writes one table for each label with the label's token only. PR 3b decides if the test
    // keeps one table that lists every portal.
    const forwardingTable = await deployForwardingTable(l1Client, publicClient, {
      owner: l1Client.account.address,
      rollupVersion: BigInt(rollupVersion),
      // Every beneficiary fee is 0, so the beneficiary gets nothing.
      beneficiary: l1Client.account.address,
      rows: portals.map(({ underlying, portal }) => ({
        token: underlying,
        portal: portal.portal.address.toString() as Address,
        intents: DEFAULT_FORWARDING_TABLE_INTENTS,
      })),
    });
    const implementations = await deploySIPAImplementations(l1Client, publicClient, {
      sipaFactory,
      forwardingTable,
      nameRegistry: dest.nameRegistry.toString() as Address,
    });
    const { contract: broadcaster } = await BroadcasterContract.deploy(dest.context.wallet).send({
      from: dest.context.accounts[0],
    });
    return new Destinations(dest, publicClient, {
      sipaFactory,
      forwardingTable,
      implementations,
      broadcaster,
      version,
      portals,
    });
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
    const sharedSecretSalt = Fr.random();
    const recipientCommitment = bytesToHex((await computeRecipientCommitment(sharedSecretSalt, recipient)).toBuffer());
    const intentData = encodeDepositIntentData(recipientCommitment);
    const intentHash = keccak256(intentData);
    const recoveryCommitment = deriveRecoveryCommitment(sharedSecretSalt, EthAddress.random()).toString() as Hex;
    const { deployArgs, sipa } = await this.predictSipa(
      this.deployment.implementations.depositSIPAImplementation,
      intentHash,
      recoveryCommitment,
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

  /**
   * The fee that a sweep of a SIPA of `intent` keeps from `destination`'s underlying: the sweep tip and the beneficiary
   * fee of the forwarding table row.
   */
  async sweepFee(intent: SipaIntent, destination: DestinationPortal): Promise<bigint> {
    const [, , beneficiaryFee, sweepTip] = await this.publicClient.readContract({
      address: this.deployment.forwardingTable,
      abi: ForwardingTableAbi,
      functionName: 'rowFor',
      args: [destination.underlying, intent],
    });
    return beneficiaryFee + sweepTip;
  }

  /** The deploy arguments of a SIPA, and the address at which the destination SIPA factory deploys it. */
  private async predictSipa(implementation: Address, intentHash: Hex, recoveryCommitment: Hex) {
    const rollupVersion = BigInt(this.dest.context.deployL1ContractsValues.rollupVersion);
    const { sipaFactory, forwardingTable } = this.deployment;
    // The deposit subsidy deploys the SIPA on the forwarding table in `deployArgs`.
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
      sipaFactory,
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
    deposit: Pick<DestinationDeposit, 'destination' | 'recipientCommitment' | 'sipa'>,
  ): Promise<{ amount: bigint; key: Fr; index: bigint }> {
    const events = await getContract({
      address: deposit.destination.portal.portal.address.toString() as Address,
      abi: OxidePortalAbi,
      client: this.publicClient,
    }).getEvents.Deposit({ recipientCommitment: deposit.recipientCommitment }, { fromBlock: 0n });
    if (events.length !== 1) {
      throw new Error(`Expected one destination deposit for SIPA ${deposit.sipa}, found ${events.length}`);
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
