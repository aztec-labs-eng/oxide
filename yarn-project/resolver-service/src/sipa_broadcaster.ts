import { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { BatchCall } from '@aztec-labs/aztec.js/contracts';
import { Fr } from '@aztec-labs/aztec.js/fields';
import { type AztecNode, waitForNode } from '@aztec-labs/aztec.js/node';
import { getFeeJuiceBalance } from '@aztec-labs/aztec.js/utils';
import { ContractInitializationStatus } from '@aztec-labs/aztec.js/wallet';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { createLogger } from '@aztec-labs/foundation/log';
import type { TxHash } from '@aztec-labs/stdlib/tx';
import { EmbeddedWallet } from '@aztec-labs/wallets/embedded';

import {
  DepositSubsidyAbi,
  OxidePortalAbi,
  SipaIntent,
  buildSipaDeployAndSweepOperation,
  buildSipaSweepOperation,
  encodeDepositIntentData,
  isContractDeployed,
  readForwardingTableRow,
} from '@oxide/l1-contracts';
import type { BroadcasterContract } from '@oxide/noir-contracts.js/Broadcaster';
import { OxideTokenContract } from '@oxide/noir-contracts.js/OxideToken';
import { deriveSchnorrSigningKey } from '@oxide/oxide-client/account_keys.js';
import { broadcastL1Operation, registerBroadcaster } from '@oxide/oxide-client/broadcaster.js';
import { notifySipaRecipient } from '@oxide/oxide-client/sipa_events.js';
import { createNodeClient } from '@oxide/oxide-lib/aztec_node_client.js';
import { L1OperationCondition } from '@oxide/oxide-lib/l1_operation_calldata.js';

import { type Address, type PublicClient, keccak256 } from 'viem';

import type { SipaBroadcasterConfig } from './config.js';
import type { ResolutionRecord } from './resolver_store.js';

export interface SipaBroadcasterDeps {
  publicClient: PublicClient;
  sipaFactory: EthAddress;
  forwardingTable: EthAddress;
  /** Get the deposit implementation for the record's portal. */
  depositSIPAImplementationFor: (portal: EthAddress) => Promise<EthAddress>;
}

/** Broadcasts a funded SIPA to L2 such that both the relayers and the recipient are able to find it. */
export class SipaBroadcaster {
  private readonly log = createLogger('oxide:resolver:sipa-broadcaster');
  private initPromise?: Promise<{
    wallet: EmbeddedWallet;
    from: AztecAddress;
    node: AztecNode;
    broadcaster: BroadcasterContract;
  }>;
  private subsidyBinding?: { portal: EthAddress; token: EthAddress };
  private readonly l2Tokens = new Map<string, OxideTokenContract>();

  constructor(
    private readonly config: SipaBroadcasterConfig,
    private readonly deps: SipaBroadcasterDeps,
  ) {}

  async #init() {
    const node = createNodeClient({ url: this.config.aztecNodeUrl, apiKey: this.config.aztecNodeApiKey });
    await waitForNode(node);
    const info = await node.getNodeInfo();
    const wallet = await EmbeddedWallet.create(node, { ephemeral: true, pxe: { proverEnabled: info.realProofs } });

    const accountSecret = Fr.fromString(this.config.accountSecret);
    const account = await wallet.createSchnorrAccount(
      accountSecret,
      Fr.fromString(this.config.accountSalt),
      deriveSchnorrSigningKey(accountSecret),
    );

    // The resolver cutover deploys the account and bridges it fee juice; the service never does.
    const { initializationStatus } = await wallet.getContractMetadata(account.address);
    if (initializationStatus !== ContractInitializationStatus.INITIALIZED) {
      throw new Error(`resolver L2 account ${account.address} is not deployed — run the resolver cutover first`);
    }

    const broadcaster = await registerBroadcaster(node, wallet, this.config.broadcasterAddress);
    return { wallet, from: account.address, node, broadcaster };
  }

  #context() {
    return (this.initPromise ??= this.#init());
  }

  /** Fee-juice balance of the broadcast account, in base units. Initializes the wallet on first call. */
  async feeJuiceBalance(): Promise<bigint> {
    const { from, node } = await this.#context();
    return getFeeJuiceBalance(from, node);
  }

  /** Send one recipient event per distinct L2 token and one sweep per funded token in one L2 transaction. */
  async broadcast(record: ResolutionRecord, tokens: EthAddress[]): Promise<TxHash> {
    if (tokens.length === 0) {
      throw new Error(`sipa ${record.sipa} has no funded token to broadcast`);
    }
    const table = record.forwardingTable ?? this.deps.forwardingTable;
    const { wallet, from, broadcaster } = await this.#context();
    const intentData = encodeDepositIntentData(record.recipientCommitment);
    const intentHash = keccak256(intentData);
    const [implementation, deployed] = await Promise.all([
      this.deps.depositSIPAImplementationFor(record.portal),
      isContractDeployed(this.deps.publicClient, record.sipa.toString() as Address),
    ]);
    const plans = await Promise.all(
      tokens.map(async token => {
        const row = await readForwardingTableRow(
          this.deps.publicClient,
          table.toString() as Address,
          token.toString() as Address,
        );
        const portal = EthAddress.fromString(row.portal);
        return { token, portal, subsidy: await this.#subsidyFor(token, portal, table) };
      }),
    );
    const l2Tokens = await Promise.all(
      [...new Map(plans.map(plan => [plan.portal.toString().toLowerCase(), plan.portal])).values()].map(portal =>
        this.#l2TokenFor(portal),
      ),
    );
    const sweepOperation = (plan: (typeof plans)[number]) => {
      const sweep = {
        sipa: record.sipa.toString() as Address,
        sweepArgs: {
          token: plan.token.toString() as Address,
          relayer: this.config.operationExecutor.toString() as Address,
          intentData,
          proofs: '0x' as const,
        },
        depositSubsidy: plan.subsidy?.toString() as Address | undefined,
        payoutToken: plan.token.toString() as Address,
        // The watcher has already found funds in the SIPA, so the condition fires on the relayer's first balance read.
        // After a reverting simulation, the relayer reads the balance again, and drops the sweep if the SIPA is empty.
        // TODO(spyros): Change back to `Immediate`, which costs relayers no balance read: OX-1843
        condition: L1OperationCondition.balance(plan.token, record.sipa),
      };
      return deployed
        ? buildSipaSweepOperation(sweep)
        : buildSipaDeployAndSweepOperation({
            ...sweep,
            sipaFactory: this.deps.sipaFactory.toString() as Address,
            intent: SipaIntent.Deposit,
            deployArgs: {
              implementation: implementation.toString() as Address,
              table: table.toString() as Address,
              intentHash,
              recoveryCommitment: record.recoveryCommitment,
              rollupVersion: record.rollupVersion,
              resweepable: true,
            },
          });
    };

    const recipient = AztecAddress.fromStringUnsafe(record.recipientL2Address);
    const event = {
      sharedSecretSalt: Fr.fromString(record.sharedSecretSalt),
      // CCIP resolutions always produce resweepable SIPAs.
      resweepable: true,
      intentHash,
    };
    const calls = [
      ...l2Tokens.map(l2Token => notifySipaRecipient(l2Token, recipient, event)),
      ...plans.map(plan => broadcastL1Operation(broadcaster, sweepOperation(plan))),
    ];
    const { receipt } = await new BatchCall(wallet, calls).send({ from });
    this.log.info(`broadcast sipa ${record.sipa} (${tokens.length} token${tokens.length === 1 ? '' : 's'})`);
    return receipt.txHash;
  }

  /** Read and register each portal's L2 token on first use, then reuse it. */
  async #l2TokenFor(portal: EthAddress): Promise<OxideTokenContract> {
    const key = portal.toString().toLowerCase();
    const cached = this.l2Tokens.get(key);
    if (cached) {
      return cached;
    }
    const l2Token = await this.deps.publicClient.readContract({
      address: portal.toString() as Address,
      abi: OxidePortalAbi,
      functionName: 'L2_TOKEN',
    });
    const { node, wallet } = await this.#context();
    const address = AztecAddress.fromStringUnsafe(l2Token);
    const instance = await node.getContract(address);
    if (!instance) {
      throw new Error(`L2 token of portal ${portal} not found at ${address}`);
    }
    await wallet.registerContract(instance, OxideTokenContract.artifact);
    const token = OxideTokenContract.at(address, wallet);
    this.l2Tokens.set(key, token);
    return token;
  }

  /** The configured subsidy when it accepts this table, token and portal; otherwise a bare sweep. */
  async #subsidyFor(token: EthAddress, portal: EthAddress, table: EthAddress): Promise<EthAddress | undefined> {
    const depositSubsidy = this.config.depositSubsidy;
    if (!depositSubsidy) {
      return undefined;
    }
    this.subsidyBinding ??= {
      portal: EthAddress.fromString(
        await this.deps.publicClient.readContract({
          address: depositSubsidy.toString() as Address,
          abi: DepositSubsidyAbi,
          functionName: 'PORTAL',
        }),
      ),
      token: EthAddress.fromString(
        await this.deps.publicClient.readContract({
          address: depositSubsidy.toString() as Address,
          abi: DepositSubsidyAbi,
          functionName: 'TOKEN',
        }),
      ),
    };
    if (!this.subsidyBinding.portal.equals(portal) || !this.subsidyBinding.token.equals(token)) {
      return undefined;
    }
    const allowed = await this.deps.publicClient.readContract({
      address: depositSubsidy.toString() as Address,
      abi: DepositSubsidyAbi,
      functionName: '$allowedTables',
      args: [table.toString() as Address],
    });
    return allowed ? depositSubsidy : undefined;
  }
}
