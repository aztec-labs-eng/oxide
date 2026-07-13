import { type ExtendedViemWalletClient, type ViemClient, isExtendedClient } from '@aztec/ethereum/types';
import { CheckpointNumber, EpochNumber } from '@aztec/foundation/branded-types';
import { Buffer32 } from '@aztec/foundation/buffer';
import { Fr } from '@aztec/foundation/curves/bn254';
import { memoize } from '@aztec/foundation/decorators';
import { EthAddress } from '@aztec/foundation/eth-address';
import { Signature } from '@aztec/foundation/eth-signature';
import { AztecAddress } from '@aztec/stdlib/aztec-address';

import {
  type GetContractReturnType,
  type Hex,
  type Log,
  type TransactionReceipt,
  type WatchContractEventReturnType,
  decodeEventLog,
  getContract,
} from 'viem';

import { OxidePortalAbi } from './artifacts.js';
import { OxidePortalEventsAbi } from './events.js';
import { waitForRpcHead } from './rpc_head.js';

/** Caller-supplied keys committed inside the Nitro `user_data`. */
export interface TEEKeys {
  /** Secp256k1 signing pubkey X coordinate (32 bytes BE). The L1 storage key is the eth address
   *  derived from `(pubKeyX || pubKeyY)`, so the L2 mirror message and L1 binding both bind to
   *  this exact pair. */
  pubKeyX: Buffer32;
  /** Secp256k1 signing pubkey Y coordinate (32 bytes BE). */
  pubKeyY: Buffer32;
  /** P-256 encryption pubkey X coordinate (32 bytes BE). Reassembled with `encPubKeyY` into the
   *  65-byte uncompressed SEC1 form HPKE consumes. */
  encPubKeyX: Buffer32;
  /** P-256 encryption pubkey Y coordinate (32 bytes BE). */
  encPubKeyY: Buffer32;
}

/**
 * Binding stored under `mapping(address tee => TEEBinding) $teeBindings`. `pcr0Hash == 0` means
 * no binding has ever been written; a non-zero `pcr0Hash` whose corresponding entry has been
 * cleared from `$approvedTeePcr0` means the TEE is registered-but-disabled.
 */
export interface TEEBinding {
  pcr0Hash: Buffer32;
  keys: TEEKeys;
}

export interface TEEAddedEvent {
  tee: EthAddress;
  pubKeyX: Buffer32;
  pubKeyY: Buffer32;
  encPubKeyX: Buffer32;
  encPubKeyY: Buffer32;
  /** Inbox L1->L2 message key for the registration mirror message. */
  messageKey: Fr;
  /** Leaf index of that message in the inbox tree. */
  leafIndex: bigint;
}

/** Decoded `Frozen` event: the proven checkpoint/epoch snapshotted at freeze and its archive root. */
export interface FrozenEvent {
  checkpointNumber: CheckpointNumber;
  epochNumber: EpochNumber;
  archive: Fr;
}

export interface DepositEvent {
  /** Recipient hash committed by the deposit. */
  recipientHash: Fr;
  amount: bigint;
  /** Inbox L1->L2 message key for the deposit claim. */
  messageKey: Fr;
  /** Leaf index of that message in the inbox tree. */
  leafIndex: bigint;
}

/**
 * Options passed as the trailing arg to every write method on `OxidePortalContract`. Set
 * `waitForReceipt: true` to make the call block on a confirmed receipt before returning;
 * otherwise it returns as soon as the tx is in the mempool and `receipt` is `undefined`.
 */
export interface WriteOptions {
  waitForReceipt?: boolean;
}

/**
 * Base shape every write method returns: the L1 tx hash, plus the receipt if the caller asked
 * for it. Methods that decode events from the receipt (e.g. `registerTee`) extend this with
 * their event field — the event is `undefined` whenever `receipt` is `undefined`.
 */
export interface ContractWriteResult {
  txHash: Hex;
  receipt: TransactionReceipt | undefined;
}

/**
 * High-level wrapper around the L1 OxidePortal contract. Read methods convert raw viem returns into
 * Aztec types (`Fr`, `EthAddress`, `Buffer32`); write methods take the same Aztec types and
 * marshal them back to hex. Mirrors the shape of `@aztec/ethereum/contracts/rollup`'s
 * `RollupContract` so consumers can pick up the same idioms.
 *
 * Reads work with any `ViemClient`; writes require an `ExtendedViemWalletClient` (i.e. a wallet
 * client with an attached account). Any write call fails fast with a clear error if the
 * underlying client is read-only.
 */
export class OxidePortalContract {
  public readonly address: EthAddress;
  private readonly portal: GetContractReturnType<typeof OxidePortalAbi, ViemClient>;

  constructor(
    public readonly client: ViemClient,
    address: Hex | EthAddress,
  ) {
    if (address instanceof EthAddress) {
      address = address.toString();
    }
    this.address = EthAddress.fromString(address);
    this.portal = getContract({ address, abi: OxidePortalAbi, client });
  }

  /** Returns the underlying viem contract handle for one-off calls. The handle is typed against
   *  the broader `ViemClient` union, so `.read.fn(...)` works but `.write.fn(...)` is not directly
   *  callable — use `getWriteContract()` for writes that the wrapper doesn't model. */
  getContract(): GetContractReturnType<typeof OxidePortalAbi, ViemClient> {
    return this.portal;
  }

  /** Like `getContract()`, but asserts the underlying client is a wallet client and returns a
   *  contract handle whose `.write.fn(...)` is directly callable. Throws if the underlying client
   *  is read-only. */
  getWriteContract(): GetContractReturnType<typeof OxidePortalAbi, ExtendedViemWalletClient> {
    return getContract({ address: this.address.toString(), abi: OxidePortalAbi, client: this.writeClient() });
  }

  // ─── immutables / constants ────────────────────────────────────────────────────────────────

  @memoize
  async getOwner(): Promise<EthAddress> {
    return EthAddress.fromString(await this.portal.read.owner());
  }
  /** Atlatl `Pool` pinned as the portal's `POOL` immutable: the only caller authorised to submit
   *  tipped withdrawals and to drain accrued tips. Lets a withdrawal processor resolve the pool
   *  straight from the portal rather than from a separately-published source. */
  @memoize
  async getPool(): Promise<EthAddress> {
    return EthAddress.fromString(await this.portal.read.POOL());
  }
  @memoize
  async getUnderlying(): Promise<EthAddress> {
    return EthAddress.fromString(await this.portal.read.UNDERLYING());
  }
  @memoize
  async getInbox(): Promise<EthAddress> {
    return EthAddress.fromString(await this.portal.read.INBOX());
  }
  @memoize
  async getOutbox(): Promise<EthAddress> {
    return EthAddress.fromString(await this.portal.read.OUTBOX());
  }
  @memoize
  async getRollup(): Promise<EthAddress> {
    return EthAddress.fromString(await this.portal.read.ROLLUP());
  }
  @memoize
  async getRegistry(): Promise<EthAddress> {
    return EthAddress.fromString(await this.portal.read.REGISTRY());
  }
  @memoize
  async getFrozenNotesRefundVerifier(): Promise<EthAddress> {
    return EthAddress.fromString(await this.portal.read.FROZEN_NOTES_REFUND_VERIFIER());
  }
  @memoize
  async getCertManager(): Promise<EthAddress> {
    return EthAddress.fromString(await this.portal.read.TEE_CERT_MANAGER());
  }
  @memoize
  async getNitroValidator(): Promise<EthAddress> {
    return EthAddress.fromString(await this.portal.read.TEE_NITRO_VALIDATOR());
  }
  @memoize
  getRollupVersion(): Promise<bigint> {
    return this.portal.read.ROLLUP_VERSION();
  }

  /** L1 chain id, read from the viem client's chain. Convenience for callers that would
   *  otherwise have to dig through `portal.client.chain.id`. */
  getChainId(): bigint {
    if (!this.client.chain) {
      throw new Error('OxidePortalContract: viem client has no `chain` configured');
    }
    return BigInt(this.client.chain.id);
  }

  @memoize
  getAttestationMaxAge(): Promise<bigint> {
    return this.portal.read.TEE_ATTESTATION_MAX_AGE();
  }

  // ─── current state ─────────────────────────────────────────────────────────────────────────

  isInitialized(): Promise<boolean> {
    return this.portal.read.$initialized();
  }
  isFrozen(): Promise<boolean> {
    return this.portal.read.$frozen();
  }
  async getL2Portal(): Promise<AztecAddress> {
    return AztecAddress.fromStringUnsafe(await this.portal.read.$l2Portal());
  }

  /** Proven checkpoint captured when the portal was frozen. Throws if `isFrozen()` is false (the
   *  storage value is 0 in that case — branded-type construction would still succeed but the
   *  resulting number is meaningless). */
  async getFreezeCheckpointNumber(): Promise<CheckpointNumber> {
    return CheckpointNumber.fromBigInt(await this.portal.read.$freezeCheckpointNumber());
  }
  async getFreezeEpochNumber(): Promise<EpochNumber> {
    return EpochNumber.fromBigInt(await this.portal.read.$freezeEpochNumber());
  }
  async getFreezeArchive(): Promise<Fr> {
    return Fr.fromHexString(await this.portal.read.$freezeArchive());
  }
  async getEpochOutHashAtFreezeTime(): Promise<Buffer32> {
    return Buffer32.fromString(await this.portal.read.$epochOutHashAtFreezeTime());
  }

  /** Subscribe to the one-shot `Frozen` event. Returns viem's unwatch handle; freeze is
   *  irreversible, so callers typically unwatch after the first firing. */
  listenToFrozen(callback: (event: FrozenEvent) => unknown): WatchContractEventReturnType {
    return this.portal.watchEvent.Frozen(
      {},
      {
        onLogs: logs => {
          for (const log of logs) {
            const args = log.args;
            if (args.checkpointNumber !== undefined && args.epochNumber !== undefined && args.archive !== undefined) {
              callback({
                checkpointNumber: CheckpointNumber.fromBigInt(args.checkpointNumber),
                epochNumber: EpochNumber.fromBigInt(args.epochNumber),
                archive: Fr.fromHexString(args.archive),
              });
            }
          }
        },
      },
    );
  }

  // ─── TEE bindings ──────────────────────────────────────────────────────────────────────────

  /** Returns the binding for `tee`. `pcr0Hash == Buffer32.ZERO` means no binding exists. */
  async getTeeBinding(tee: EthAddress): Promise<TEEBinding> {
    const [pcr0Hash, keys] = await this.portal.read.$teeBindings([tee.toString()]);
    return {
      pcr0Hash: Buffer32.fromString(pcr0Hash),
      keys: {
        pubKeyX: Buffer32.fromString(keys.pubKeyX),
        pubKeyY: Buffer32.fromString(keys.pubKeyY),
        encPubKeyX: Buffer32.fromString(keys.encPubKeyX),
        encPubKeyY: Buffer32.fromString(keys.encPubKeyY),
      },
    };
  }

  /** True iff `tee` has a binding AND its PCR0 is in the approved set. Mirrors the on-chain check
   *  used to gate every TEE-signature path. */
  isTeeActive(tee: EthAddress): Promise<boolean> {
    return this.portal.read.isTeeActive([tee.toString()]);
  }

  /** True iff `pcr0Hash` is in the owner-managed approved set. */
  isPcr0Approved(pcr0Hash: Buffer32): Promise<boolean> {
    return this.portal.read.$approvedTeePcr0([pcr0Hash.toString() as Hex]);
  }

  /**
   * Fetch the `TEEAdded` event bound to `tee` straight from chain logs (the event's `tee` field is
   * indexed, so the filter is applied RPC-side). Recovers the registration message coordinates —
   * `messageKey` + inbox `leafIndex` — for an enclave already bound on L1, e.g. when resuming a
   * registration whose `registerTee` landed but whose L2 consume did not (where re-issuing
   * `registerTee` would revert `AlreadyRegistered`).
   *
   * Walks in `window`-sized chunks so it tolerates RPCs that cap `eth_getLogs` ranges — the default
   * window stays within the 10-block ceiling free-tier providers (e.g. Alchemy) impose. When
   * `fromBlock` is given (the registration block is known) it scans *forward* from there, finding
   * the event in the first chunk; otherwise it scans *backward* from the chain head up to
   * `maxLookback` blocks and returns the most recent match, or `undefined` if none is found (pass
   * `fromBlock` to reach a registration older than the lookback window).
   */
  async getTeeAddedEventOnChain(
    tee: EthAddress,
    opts: { fromBlock?: bigint; maxLookback?: bigint; window?: bigint } = {},
  ): Promise<TEEAddedEvent | undefined> {
    // Inclusive [lo, lo+window] spans window+1 blocks; 9 keeps that at the free-tier 10-block cap.
    const window = opts.window ?? 9n;
    const head = await this.client.getBlockNumber();

    const scan = async (lo: bigint, hi: bigint): Promise<TEEAddedEvent | undefined> => {
      const logs = await this.client.getContractEvents({
        address: this.address.toString(),
        abi: OxidePortalEventsAbi,
        eventName: 'TEEAdded',
        args: { tee: tee.toString() },
        fromBlock: lo,
        toBlock: hi,
      });
      for (let i = logs.length - 1; i >= 0; i--) {
        const decoded = OxidePortalContract.tryDecodeTeeAdded(logs[i] as unknown as Log);
        if (decoded) {
          return decoded;
        }
      }
      return undefined;
    };

    if (opts.fromBlock !== undefined) {
      for (let lo = opts.fromBlock; lo <= head; lo += window + 1n) {
        const hi = lo + window > head ? head : lo + window;
        const found = await scan(lo, hi);
        if (found) {
          return found;
        }
      }
      return undefined;
    }

    const maxLookback = opts.maxLookback ?? 5_000n;
    const floor = head > maxLookback ? head - maxLookback : 0n;
    let toBlock = head;
    while (toBlock >= floor) {
      const fromBlock = toBlock > floor + window ? toBlock - window : floor;
      const found = await scan(fromBlock, toBlock);
      if (found) {
        return found;
      }
      if (fromBlock === floor) {
        break;
      }
      toBlock = fromBlock - 1n;
    }
    return undefined;
  }

  // ─── replay guards ─────────────────────────────────────────────────────────────────────────

  isWithdrawalSpent(withdrawalId: Buffer32): Promise<boolean> {
    return this.portal.read.$isWithdrawalSpent([withdrawalId.toString() as Hex]);
  }
  isRefundNullifierSpent(nullifier: Fr): Promise<boolean> {
    return this.portal.read.$isRefundNullifierSpent([nullifier.toString()]);
  }

  // ─── writes ────────────────────────────────────────────────────────────────────────────────

  /** Owner-only: bind this portal to its L2 counterpart. One-shot. */
  async initialize(l2Portal: Fr, options: WriteOptions = {}): Promise<ContractWriteResult> {
    return await this.writeToPortal(cw => cw.initialize([l2Portal.toString()]), options);
  }

  /** Owner-only: add a Nitro PCR0 measurement to the allow-list. The list is append-only. */
  async approveTeePcr0(pcr0Hash: Buffer32, options: WriteOptions = {}): Promise<ContractWriteResult> {
    return await this.writeToPortal(cw => cw.approveTeePcr0([pcr0Hash.toString() as Hex]), options);
  }

  /** Permissionlessly freeze the portal once the rollup has been replaced. Subsequent normal
   *  deposits/withdrawals revert; the refund path becomes the only way out. */
  async freeze(options: WriteOptions = {}): Promise<ContractWriteResult> {
    return await this.writeToPortal(cw => cw.freeze(), options);
  }

  /** Owner-only: give up ownership (owner -> address(0)), finalizing the approved-PCR0 set and
   *  relinquishing the emergency force-freeze. Irreversible. */
  async renounceOwnership(options: WriteOptions = {}): Promise<ContractWriteResult> {
    return await this.writeToPortal(cw => cw.renounceOwnership(), options);
  }

  /**
   * Stage one Nitro intermediate CA certificate in the portal's cert manager. Most callers should
   * iterate `getCertStagingEntries(attestation)` from `@oxide/oxide-lib/attestation/cabundle.js`,
   * which skips the already-pinned root and supplies the correct parent hash for each intermediate.
   */
  async verifyTeeCACert(
    cert: Buffer,
    parentCertHash: Buffer32,
    options: WriteOptions = {},
  ): Promise<ContractWriteResult> {
    return await this.writeToPortal(
      cw => cw.verifyTeeCACert([`0x${cert.toString('hex')}`, parentCertHash.toString() as Hex]),
      options,
    );
  }

  /**
   * Stage the per-attestation leaf cert in the portal's cert manager. Mirrors `verifyTeeCACert`,
   * but targets the `kind: 'client'` entry from `getCertStagingEntries(attestation)`. Staging the
   * leaf is what brings `registerTee` under typical per-tx gas budgets — without it the leaf is
   * re-verified inline by `NitroValidator.verifyCertBundle`, costing ~9M extra gas.
   */
  async verifyTeeClientCert(
    cert: Buffer,
    parentCertHash: Buffer32,
    options: WriteOptions = {},
  ): Promise<ContractWriteResult> {
    return await this.writeToPortal(
      cw => cw.verifyTeeClientCert([`0x${cert.toString('hex')}`, parentCertHash.toString() as Hex]),
      options,
    );
  }

  /**
   * Stage 1 of the COSE-Sign1 attestation pre-verify: compute and cache `SHA-384(attestationTbs)`.
   * Pair with {@link verifyTeeAttestationSig}. Under EIP-7883 (osaka) SHA-384 + ECDSA-P384 don't
   * fit in one tx, so the COSE verify is split across two staging calls before `registerTee`.
   */
  async verifyTeeAttestationHash(attestationTbs: Buffer, options: WriteOptions = {}): Promise<ContractWriteResult> {
    return await this.writeToPortal(
      cw => cw.verifyTeeAttestationHash([`0x${attestationTbs.toString('hex')}`]),
      options,
    );
  }

  /**
   * Stage 2: verify the COSE-Sign1 ECDSA signature against the SHA-384 cached by
   * {@link verifyTeeAttestationHash}, using the leaf cert's cached pubkey. `attestationTbsKeccak`
   * is `keccak256(attestationTbs)`; `leafCertHash` is `keccak256(leafCertBytes)` — the same value
   * returned by `verifyTeeClientCert` on-chain.
   */
  async verifyTeeAttestationSig(
    attestationTbsKeccak: Buffer32,
    signature: Buffer,
    leafCertHash: Buffer32,
    options: WriteOptions = {},
  ): Promise<ContractWriteResult> {
    return await this.writeToPortal(
      cw =>
        cw.verifyTeeAttestationSig([
          attestationTbsKeccak.toString() as Hex,
          `0x${signature.toString('hex')}`,
          leafCertHash.toString() as Hex,
        ]),
      options,
    );
  }

  /**
   * Permissionlessly register a TEE whose Nitro attestation proves an approved PCR0. The decoded
   * `TEEAdded` event is only returned when `waitForReceipt: true` — otherwise we don't have a
   * receipt to extract logs from. Use the raw `getWriteContract().write.registerTee(...)` if you
   * need finer-grained control over the send.
   */
  async registerTee(
    /** COSE_Sign1 attestation document; `validateAttestation`'s first arg. */
    attestationTbs: Buffer,
    /** COSE signature over `attestationTbs`; `validateAttestation`'s second arg. Pass empty bytes
     *  for fixtures whose signature is embedded in `attestationTbs` (mock validator). */
    signature: Buffer,
    /** Enclave secp256k1 signing pubkey X coordinate (32 bytes BE). */
    pubKeyX: Buffer32,
    /** Enclave secp256k1 signing pubkey Y coordinate (32 bytes BE). */
    pubKeyY: Buffer32,
    /** Enclave P-256 encryption pubkey X coordinate (32 bytes BE). */
    encPubKeyX: Buffer32,
    /** Enclave P-256 encryption pubkey Y coordinate (32 bytes BE). */
    encPubKeyY: Buffer32,
    options: WriteOptions = {},
  ): Promise<
    {
      /** Decoded `TEEAdded` event. `undefined` whenever `receipt` is `undefined`. */
      event: TEEAddedEvent | undefined;
    } & ContractWriteResult
  > {
    const base = await this.writeToPortal(
      cw =>
        cw.registerTee([
          `0x${attestationTbs.toString('hex')}`,
          `0x${signature.toString('hex')}`,
          pubKeyX.toString() as Hex,
          pubKeyY.toString() as Hex,
          encPubKeyX.toString() as Hex,
          encPubKeyY.toString() as Hex,
        ]),
      options,
    );
    const event = base.receipt ? OxidePortalContract.parseTeeAddedEvent(base.receipt, this.address) : undefined;
    return { ...base, event };
  }

  /**
   * Lock `amount` of underlying ERC20 in the portal under `recipientHash` and
   * enqueue an L1 -> L2 claim message. The decoded `Deposit` event is returned only when
   * `waitForReceipt: true`.
   */
  async deposit(
    recipientHash: Fr,
    amount: bigint,
    options: WriteOptions = {},
  ): Promise<{ event: DepositEvent | undefined } & ContractWriteResult> {
    // The inbox insertion cost jumps when the message rolls the in-progress subtree over. viem
    // sends with its raw pre-send estimate, so state drift between estimate and inclusion runs the
    // tx out of gas — pad the estimate by half.
    const args = [recipientHash.toString(), amount] as const;
    const contract = this.getWriteContract();
    const gas = ((await contract.estimateGas.deposit(args, { account: this.writeClient().account })) * 3n) / 2n;
    const base = await this.writeToPortal(cw => cw.deposit(args, { gas }), options);
    const event = base.receipt ? OxidePortalContract.parseDepositEvent(base.receipt, this.address) : undefined;
    return { ...base, event };
  }

  /**
   * Normal (non-frozen) L2->L1 withdraw finalisation. Caller must provide the outbox membership
   * witness (`epochNumber` + `numCheckpointsInEpoch` + `leafIndex` + `siblingPath`), the proven
   * checkpoint number, and the TEE-signed `withdrawalId` / `teeSignature`. `numCheckpointsInEpoch`
   * is the partial-proof depth the path was built against, from the node's L2->L1 witness.
   */
  async withdraw(
    recipient: EthAddress,
    amount: bigint,
    processorTip: bigint,
    proverTip: bigint,
    randomness: Fr,
    epochNumber: EpochNumber,
    numCheckpointsInEpoch: bigint,
    leafIndex: bigint,
    siblingPath: Fr[],
    checkpointNumber: CheckpointNumber,
    withdrawalId: Buffer32,
    teeSignature: Signature,
    options: WriteOptions = {},
  ): Promise<ContractWriteResult> {
    return await this.writeToPortal(
      cw =>
        cw.withdraw([
          {
            content: {
              recipient: recipient.toString(),
              amount,
              processorTip,
              proverTip,
              randomness: randomness.toBigInt(),
            },
            epochNumber: BigInt(epochNumber),
            numCheckpointsInEpoch,
            leafIndex,
            path: siblingPath.map(p => p.toString()),
            checkpointNumber: BigInt(checkpointNumber),
            withdrawalId: withdrawalId.toString(),
            teeSignature: teeSignature.toString(),
          },
        ]),
      options,
    );
  }

  async refundWithdrawal(
    recipient: EthAddress,
    amount: bigint,
    processorTip: bigint,
    proverTip: bigint,
    randomness: Fr,
    epochNumber: EpochNumber,
    numCheckpointsInEpoch: bigint,
    leafIndex: bigint,
    frozenPath: Fr[],
    currentPath: Fr[],
    withdrawalId: Buffer32,
    teeSignature: Signature,
    options: WriteOptions = {},
  ): Promise<ContractWriteResult> {
    return await this.writeToPortal(
      cw =>
        cw.refundWithdrawal([
          {
            content: {
              recipient: recipient.toString(),
              amount,
              processorTip,
              proverTip,
              randomness: randomness.toBigInt(),
            },
            epochNumber: BigInt(epochNumber),
            numCheckpointsInEpoch,
            leafIndex,
            frozenPath: frozenPath.map(p => p.toString()),
            currentPath: currentPath.map(p => p.toString()),
            withdrawalId: withdrawalId.toString(),
            teeSignature: teeSignature.toString(),
          },
        ]),
      options,
    );
  }

  /**
   * Frozen-notes refund: the verifier checks `proof` against the supplied
   * nullifiers + amount + recipient, the portal recovers the TEE signature from `teeSignature`,
   * and on success transfers `amount` of underlying ERC20 to `recipient`. The portal must
   * already be frozen.
   */
  async refundFrozenNotes(
    recipient: EthAddress,
    amount: bigint,
    processorTip: bigint,
    nullifiers: Fr[],
    proof: Buffer,
    teeSignature: Signature,
    options: WriteOptions = {},
  ): Promise<ContractWriteResult> {
    return await this.writeToPortal(
      cw =>
        cw.refundFrozenNotes([
          {
            recipient: recipient.toString(),
            amount,
            processorTip,
            nullifiers: nullifiers.map(n => n.toString()),
            proof: `0x${proof.toString('hex')}`,
            teeSignature: teeSignature.toString(),
          },
        ]),
      options,
    );
  }

  /**
   * Unclaimed-deposit refund: refund an L1->L2 deposit whose claim never ran on L2 before freeze.
   * `proof` verifies inbox-inclusion + nullifier non-inclusion at the freeze archive; `_siloedNullifier`
   * is recorded in the shared `$isRefundNullifierSpent` map so the same deposit can't be refunded
   * twice. The portal must already be frozen.
   */
  async refundFrozenDeposit(
    recipient: EthAddress,
    amount: bigint,
    processorTip: bigint,
    siloedNullifier: Fr,
    proof: Buffer,
    teeSignature: Signature,
    options: WriteOptions = {},
  ): Promise<ContractWriteResult> {
    return await this.writeToPortal(
      cw =>
        cw.refundFrozenDeposit([
          {
            recipient: recipient.toString(),
            amount,
            processorTip,
            siloedNullifier: siloedNullifier.toString(),
            proof: `0x${proof.toString('hex')}`,
            teeSignature: teeSignature.toString(),
          },
        ]),
      options,
    );
  }

  async refundUnprocessedDeposit(
    recipient: EthAddress,
    amount: bigint,
    processorTip: bigint,
    siloedNullifier: Fr,
    messageHash: Fr,
    messageLeafIndex: bigint,
    inboxSiblingPath: Fr[],
    proof: Buffer,
    teeSignature: Signature,
    options: WriteOptions = {},
  ): Promise<ContractWriteResult> {
    return await this.writeToPortal(
      cw =>
        cw.refundUnprocessedDeposit([
          {
            recipient: recipient.toString(),
            amount,
            processorTip,
            siloedNullifier: siloedNullifier.toString(),
            messageHash: messageHash.toString(),
            messageLeafIndex,
            inboxSiblingPath: inboxSiblingPath.map(s => s.toString() as Hex),
            proof: `0x${proof.toString('hex')}`,
            teeSignature: teeSignature.toString(),
          },
        ]),
      options,
    );
  }

  // ─── event decoding ────────────────────────────────────────────────────────────────────────

  /**
   * Walks `receipt.logs` for a `TEEAdded` emitted by `portalAddress` (defaults to *any* address)
   * and returns the decoded event in Aztec types. Returns `undefined` if no matching log is
   * found. Static so callers without a `OxidePortalContract` instance can still decode.
   */
  static parseTeeAddedEvent(
    receipt: Pick<TransactionReceipt, 'logs'>,
    portalAddress?: EthAddress,
  ): TEEAddedEvent | undefined {
    const wanted = portalAddress?.toString().toLowerCase();
    for (const log of receipt.logs) {
      if (wanted && log.address.toLowerCase() !== wanted) {
        continue;
      }
      const decoded = OxidePortalContract.tryDecodeTeeAdded(log);
      if (decoded) {
        return decoded;
      }
    }
    return undefined;
  }

  private static tryDecodeTeeAdded(log: Log): TEEAddedEvent | undefined {
    try {
      const decoded = decodeEventLog({
        abi: OxidePortalEventsAbi,
        eventName: 'TEEAdded',
        topics: log.topics,
        data: log.data,
      });
      return {
        tee: EthAddress.fromString(decoded.args.tee),
        pubKeyX: Buffer32.fromString(decoded.args.pubKeyX),
        pubKeyY: Buffer32.fromString(decoded.args.pubKeyY),
        encPubKeyX: Buffer32.fromString(decoded.args.encPubKeyX),
        encPubKeyY: Buffer32.fromString(decoded.args.encPubKeyY),
        messageKey: Fr.fromHexString(decoded.args.messageKey),
        leafIndex: decoded.args.index,
      };
    } catch {
      // Topic didn't match `TEEAdded` — fall through.
      return undefined;
    }
  }

  /**
   * Walks `receipt.logs` for a `Deposit` emitted by `portalAddress` (defaults to *any* address)
   * and returns the decoded event in Aztec types. Returns `undefined` if no matching log is
   * found. Static so callers without a `OxidePortalContract` instance can still decode.
   */
  static parseDepositEvent(
    receipt: Pick<TransactionReceipt, 'logs'>,
    portalAddress?: EthAddress,
  ): DepositEvent | undefined {
    const wanted = portalAddress?.toString().toLowerCase();
    for (const log of receipt.logs) {
      if (wanted && log.address.toLowerCase() !== wanted) {
        continue;
      }
      const decoded = OxidePortalContract.tryDecodeDeposit(log);
      if (decoded) {
        return decoded;
      }
    }
    return undefined;
  }

  private static tryDecodeDeposit(log: Log): DepositEvent | undefined {
    try {
      const decoded = decodeEventLog({
        abi: OxidePortalEventsAbi,
        eventName: 'Deposit',
        topics: log.topics,
        data: log.data,
      });
      return {
        recipientHash: Fr.fromHexString(decoded.args.recipientHash),
        amount: decoded.args.amount,
        messageKey: Fr.fromHexString(decoded.args.key),
        leafIndex: decoded.args.index,
      };
    } catch {
      // Topic didn't match `Deposit` — fall through.
      return undefined;
    }
  }

  // ─── wallet plumbing ───────────────────────────────────────────────────────────────────────

  /** Asserts the underlying client is a wallet (writes need it) and returns it narrowed. */
  private writeClient(): ExtendedViemWalletClient {
    if (!isExtendedClient(this.client)) {
      throw new Error('OxidePortalContract: this method requires an ExtendedViemWalletClient');
    }
    return this.client;
  }

  /** Common tail for write methods: bundle the tx hash with a receipt iff the caller asked for it,
   *  then poll the wallet client's RPC until its head has caught up to the receipt's block.
   *
   *  Load-balanced RPCs (notably `sepolia.drpc.org`) can mine the tx and return a receipt from a
   *  replica at block N, while the next `eth_call` / `eth_estimateGas` on the same client hits a
   *  different replica still serving block N-1 — so state written by `txHash` reads as stale and
   *  the immediately-following contract call reverts at pre-flight simulation. The poll gives
   *  every caller of a `waitForReceipt: true` write a read-after-write guarantee at the cost of
   *  at most one block of latency. */
  private async maybeWaitForReceipt(txHash: Hex, options: WriteOptions): Promise<ContractWriteResult> {
    if (!options.waitForReceipt) {
      return { txHash, receipt: undefined };
    }
    const client = this.writeClient();
    const receipt = await client.waitForTransactionReceipt({ hash: txHash });
    if (receipt.status !== 'success') {
      // viem hands reverted receipts back without throwing; downstream event decoding would just
      // return undefined. Replay the call at the pre-tx block to surface the revert data (state
      // may have moved on since, so a replay at latest can spuriously succeed).
      let revertDetail = '';
      try {
        const tx = await client.getTransaction({ hash: txHash });
        revertDetail = ` (gasUsed=${receipt.gasUsed}/${tx.gas})`;
        await client.call({
          to: tx.to,
          data: tx.input,
          value: tx.value,
          account: tx.from,
          blockNumber: receipt.blockNumber - 1n,
        });
      } catch (err) {
        revertDetail += `: ${(err as Error).message?.slice(0, 400)}`;
      }
      throw new Error(`L1 tx ${txHash} to portal ${this.address} reverted${revertDetail}`);
    }
    await waitForRpcHead(client, receipt.blockNumber);
    return { txHash, receipt };
  }

  /** Common shell for write methods: hands the wallet-typed `write` member to `func`, captures the
   *  tx hash it produces, and bundles it with a receipt iff the caller asked for one. The
   *  indexed-access type narrows the callback parameter to just `.write`, so call sites read
   *  `write.someFn(...)` rather than `contract.write.someFn(...)`. */
  private async writeToPortal(
    func: (
      contractWrite: GetContractReturnType<typeof OxidePortalAbi, ExtendedViemWalletClient>['write'],
    ) => Promise<Hex>,
    options: WriteOptions = {},
  ): Promise<ContractWriteResult> {
    const txHash = await func(this.getWriteContract().write);
    return this.maybeWaitForReceipt(txHash, options);
  }
}
