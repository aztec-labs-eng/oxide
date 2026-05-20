import { type ExtendedViemWalletClient, type ViemClient, isExtendedClient } from '@aztec/ethereum/types';
import { CheckpointNumber, EpochNumber } from '@aztec/foundation/branded-types';
import { Buffer32 } from '@aztec/foundation/buffer';
import { Fr } from '@aztec/foundation/curves/bn254';
import { memoize } from '@aztec/foundation/decorators';
import { EthAddress } from '@aztec/foundation/eth-address';
import { Signature } from '@aztec/foundation/eth-signature';

import {
  type GetContractReturnType,
  type Hex,
  type Log,
  type TransactionReceipt,
  decodeEventLog,
  getContract,
} from 'viem';

import { TEEPortalAbi } from './artifacts.js';
import { TEEPortalEventsAbi } from './events.js';
import { waitForRpcHead } from './rpc_head.js';

/** Caller-supplied keys committed inside the Nitro `user_data`. */
export interface TEEKeys {
  /** Secp256k1 signing pubkey X coordinate (32 bytes BE). The L1 storage key is the eth address
   *  derived from `(pubKeyX || pubKeyY)`, so the L2 mirror message and L1 binding both bind to
   *  this exact pair. */
  pubKeyX: Buffer32;
  /** Secp256k1 signing pubkey Y coordinate (32 bytes BE). */
  pubKeyY: Buffer32;
  /** Raw X25519 (Curve25519) encryption pubkey. */
  x25519PubKey: Buffer32;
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
  x25519PubKey: Buffer32;
  /** Inbox L1->L2 message key for the registration mirror message. */
  messageKey: Fr;
  /** Leaf index of that message in the inbox tree. */
  leafIndex: bigint;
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
 * Options passed as the trailing arg to every write method on `TEEPortalContract`. Set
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
 * High-level wrapper around the L1 TEEPortal contract. Read methods convert raw viem returns into
 * Aztec types (`Fr`, `EthAddress`, `Buffer32`); write methods take the same Aztec types and
 * marshal them back to hex. Mirrors the shape of `@aztec/ethereum/contracts/rollup`'s
 * `RollupContract` so consumers can pick up the same idioms.
 *
 * Reads work with any `ViemClient`; writes require an `ExtendedViemWalletClient` (i.e. a wallet
 * client with an attached account). Any write call fails fast with a clear error if the
 * underlying client is read-only.
 */
export class TEEPortalContract {
  public readonly address: EthAddress;
  private readonly portal: GetContractReturnType<typeof TEEPortalAbi, ViemClient>;

  constructor(
    public readonly client: ViemClient,
    address: Hex | EthAddress,
  ) {
    if (address instanceof EthAddress) {
      address = address.toString();
    }
    this.address = EthAddress.fromString(address);
    this.portal = getContract({ address, abi: TEEPortalAbi, client });
  }

  /** Returns the underlying viem contract handle for one-off calls. The handle is typed against
   *  the broader `ViemClient` union, so `.read.fn(...)` works but `.write.fn(...)` is not directly
   *  callable — use `getWriteContract()` for writes that the wrapper doesn't model. */
  getContract(): GetContractReturnType<typeof TEEPortalAbi, ViemClient> {
    return this.portal;
  }

  /** Like `getContract()`, but asserts the underlying client is a wallet client and returns a
   *  contract handle whose `.write.fn(...)` is directly callable. Throws if the underlying client
   *  is read-only. */
  getWriteContract(): GetContractReturnType<typeof TEEPortalAbi, ExtendedViemWalletClient> {
    return getContract({ address: this.address.toString(), abi: TEEPortalAbi, client: this.writeClient() });
  }

  // ─── immutables / constants ────────────────────────────────────────────────────────────────

  @memoize
  async getOwner(): Promise<EthAddress> {
    return EthAddress.fromString(await this.portal.read.owner());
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
  async getPredicate(): Promise<EthAddress> {
    return EthAddress.fromString(await this.portal.read.PREDICATE());
  }
  @memoize
  async getFrozenNotesEscapeDoorVerifier(): Promise<EthAddress> {
    return EthAddress.fromString(await this.portal.read.FROZEN_NOTES_ESCAPE_DOOR_VERIFIER());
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
      throw new Error('TEEPortalContract: viem client has no `chain` configured');
    }
    return BigInt(this.client.chain.id);
  }

  @memoize
  getAttestationMaxAge(): Promise<bigint> {
    return this.portal.read.TEE_ATTESTATION_MAX_AGE();
  }
  @memoize
  async getConstantSecretHash(): Promise<Buffer32> {
    return Buffer32.fromString(await this.portal.read.CONSTANT_SECRET_HASH());
  }

  // ─── current state ─────────────────────────────────────────────────────────────────────────

  isInitialized(): Promise<boolean> {
    return this.portal.read.$initialized();
  }
  isFrozen(): Promise<boolean> {
    return this.portal.read.$frozen();
  }
  /** L2 bridge address as recorded in `$l2Bridge`, packed as an `Fr` (it's an `AztecAddress`
   *  field element on the L2 side). */
  async getL2Bridge(): Promise<Fr> {
    return Fr.fromHexString(await this.portal.read.$l2Bridge());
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
  async getFreezeEpochOutHash(): Promise<Buffer32> {
    return Buffer32.fromString(await this.portal.read.$freezeEpochOutHash());
  }
  /** L2 block number of the last block in the proven freeze checkpoint, as recorded by the
   *  freezer. `0n` if the freezer passed `0n` (the unprocessed-message escape door is disabled
   *  in that case). */
  async getFreezeBlockNumber(): Promise<bigint> {
    return await this.portal.read.$freezeBlockNumber();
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
        x25519PubKey: Buffer32.fromString(keys.x25519PubKey),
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

  // ─── replay guards ─────────────────────────────────────────────────────────────────────────

  isWithdrawalSpent(digest: Buffer32): Promise<boolean> {
    return this.portal.read.$isWithdrawalSpent([digest.toString() as Hex]);
  }
  isForcedExitNullifierSpent(nullifier: Fr): Promise<boolean> {
    return this.portal.read.$isForcedExitNullifierSpent([nullifier.toString()]);
  }

  // ─── writes ────────────────────────────────────────────────────────────────────────────────

  /** Owner-only: bind this portal to its L2 counterpart. One-shot. */
  async initialize(l2Bridge: Fr, options: WriteOptions = {}): Promise<ContractWriteResult> {
    return await this.writeToPortal(cw => cw.initialize([l2Bridge.toString()]), options);
  }

  /** Owner-only: toggle a Nitro PCR0 measurement in the allow-list. */
  async setApprovedTeePcr0(
    pcr0Hash: Buffer32,
    approved: boolean,
    options: WriteOptions = {},
  ): Promise<ContractWriteResult> {
    return await this.writeToPortal(cw => cw.setApprovedTeePcr0([pcr0Hash.toString() as Hex, approved]), options);
  }

  /** Permissionlessly freeze the portal once the rollup has been replaced. Subsequent normal
   *  deposits/withdrawals revert; the escape-door path becomes the only way out.
   *
   *  `provenBlockNumber` is the L2 block number of the last block in the proven freeze
   *  checkpoint. Only consumed by `withdrawUnprocessedMessage` (to pin the Noir circuit's anchor
   *  block); other escape doors do not depend on it. Pass `0n` if the unprocessed-message path
   *  won't be used. There is no on-chain accessor for this value today, so the freezer must
   *  supply it - see DESIGN.md. */
  async freeze(provenBlockNumber: bigint, options: WriteOptions = {}): Promise<ContractWriteResult> {
    return await this.writeToPortal(cw => cw.freeze([provenBlockNumber]), options);
  }

  /**
   * Stage one Nitro intermediate CA certificate in the portal's cert manager. Most callers should
   * iterate `getCertStagingEntries(attestation)` from `@oxide/tee-attestation/cabundle.js`, which
   * skips the already-pinned root and supplies the correct parent hash for each intermediate.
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
    /** Raw X25519 (Curve25519) encryption pubkey. */
    x25519PubKey: Buffer32,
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
          x25519PubKey.toString() as Hex,
        ]),
      options,
    );
    const event = base.receipt ? TEEPortalContract.parseTeeAddedEvent(base.receipt, this.address) : undefined;
    return { ...base, event };
  }

  /**
   * Lock `amount` of underlying ERC20 in the portal under stealth recipient `recipientHash` and
   * enqueue an L1 -> L2 claim message. The decoded `Deposit` event is returned only when
   * `waitForReceipt: true`. `predicateAuth` could be empty bytes for tests; production may pass
   * an authorisation blob the predicate consumes.
   */
  async deposit(
    recipientHash: Fr,
    amount: bigint,
    predicateAuth: Buffer,
    options: WriteOptions = {},
  ): Promise<{ event: DepositEvent | undefined } & ContractWriteResult> {
    const base = await this.writeToPortal(
      cw => cw.deposit([recipientHash.toString(), amount, `0x${predicateAuth.toString('hex')}`]),
      options,
    );
    const event = base.receipt ? TEEPortalContract.parseDepositEvent(base.receipt, this.address) : undefined;
    return { ...base, event };
  }

  /**
   * Normal (non-frozen) L2->L1 withdraw finalisation. Caller must provide the outbox membership
   * witness (`epochNumber` + `leafIndex` + `siblingPath`), the proven checkpoint number, and the
   * TEE-signed `withdrawalDigest` / `teeSignature`.
   */
  async withdraw(
    recipient: EthAddress,
    amount: bigint,
    epochNumber: EpochNumber,
    leafIndex: bigint,
    siblingPath: Fr[],
    checkpointNumber: CheckpointNumber,
    withdrawalDigest: Buffer32,
    teeSignature: Signature,
    options: WriteOptions = {},
  ): Promise<ContractWriteResult> {
    return await this.writeToPortal(
      cw =>
        cw.withdraw([
          recipient.toString(),
          amount,
          BigInt(epochNumber),
          leafIndex,
          siblingPath.map(p => p.toString()),
          BigInt(checkpointNumber),
          withdrawalDigest.toString(),
          teeSignature.toString(),
        ]),
      options,
    );
  }

  /**
   * Frozen L2->L1 withdraw finalisation: same shape as `withdraw` but takes both the freeze-time
   * sibling path (`frozenPath`) and the live-outbox path (`currentPath`). Pass them equal when
   * the message lives at the freeze epoch — the contract only checks the frozen path against
   * the freeze epoch out hash in that case.
   */
  async withdrawPendingMessage(
    recipient: EthAddress,
    amount: bigint,
    epochNumber: EpochNumber,
    leafIndex: bigint,
    frozenPath: Fr[],
    currentPath: Fr[],
    withdrawalDigest: Buffer32,
    teeSignature: Signature,
    options: WriteOptions = {},
  ): Promise<ContractWriteResult> {
    return await this.writeToPortal(
      cw =>
        cw.withdrawPendingMessage([
          recipient.toString(),
          amount,
          BigInt(epochNumber),
          leafIndex,
          frozenPath.map(p => p.toString()),
          currentPath.map(p => p.toString()),
          withdrawalDigest.toString(),
          teeSignature.toString(),
        ]),
      options,
    );
  }

  /**
   * Forced-exit (escape-door) withdrawal: the verifier checks `proof` against the supplied
   * nullifiers + amount + recipient, the portal recovers the TEE signature from `teeSignature`,
   * and on success transfers `amount` of underlying ERC20 to `recipient`. The portal must
   * already be frozen.
   */
  async withdrawFrozenNotes(
    recipient: EthAddress,
    amount: bigint,
    nullifiers: Fr[],
    proof: Buffer,
    teeSignature: Signature,
    options: WriteOptions = {},
  ): Promise<ContractWriteResult> {
    return await this.writeToPortal(
      cw =>
        cw.withdrawFrozenNotes([
          recipient.toString(),
          amount,
          nullifiers.map(n => n.toString()),
          `0x${proof.toString('hex')}`,
          teeSignature.toString(),
        ]),
      options,
    );
  }

  /**
   * Unclaimed-deposit exit: refund an L1->L2 deposit whose claim never ran on L2 before freeze.
   * `proof` verifies inbox-inclusion + nullifier non-inclusion at the freeze archive; `_siloedNullifier`
   * is recorded in the shared `$isForcedExitNullifierSpent` map so the same deposit can't be refunded
   * twice. The portal must already be frozen.
   */
  async withdrawFrozenMessage(
    recipient: EthAddress,
    amount: bigint,
    siloedNullifier: Fr,
    proof: Buffer,
    teeSignature: Signature,
    options: WriteOptions = {},
  ): Promise<ContractWriteResult> {
    return await this.writeToPortal(
      cw =>
        cw.withdrawFrozenMessage([
          recipient.toString(),
          amount,
          siloedNullifier.toString(),
          `0x${proof.toString('hex')}`,
          teeSignature.toString(),
        ]),
      options,
    );
  }

  /**
   * Unprocessed-deposit exit: refund an L1->L2 deposit whose message landed in the L1 inbox
   * but was never absorbed into a proven L2 block before freeze. `inboxSiblingPath` is the
   * Merkle path proving `messageHash` is in the L1 Inbox's per-checkpoint tree at
   * `messageLeafIndex % SUBTREE_SIZE`; `proof` is the Noir proof over the boundary against
   * the freeze block; `messageHash` is recorded in `$isUnprocessedMessageRefunded` so the same
   * deposit can't be refunded twice. The portal must already be frozen and the freezer must
   * have recorded a non-zero freeze block number.
   */
  async withdrawUnprocessedMessage(
    recipient: EthAddress,
    amount: bigint,
    messageHash: Fr,
    messageLeafIndex: bigint,
    inboxSiblingPath: Fr[],
    proof: Buffer,
    teeSignature: Signature,
    options: WriteOptions = {},
  ): Promise<ContractWriteResult> {
    return await this.writeToPortal(
      cw =>
        cw.withdrawUnprocessedMessage([
          recipient.toString(),
          amount,
          messageHash.toString(),
          messageLeafIndex,
          inboxSiblingPath.map(s => s.toString() as Hex),
          `0x${proof.toString('hex')}`,
          teeSignature.toString(),
        ]),
      options,
    );
  }

  // ─── event decoding ────────────────────────────────────────────────────────────────────────

  /**
   * Walks `receipt.logs` for a `TEEAdded` emitted by `portalAddress` (defaults to *any* address)
   * and returns the decoded event in Aztec types. Returns `undefined` if no matching log is
   * found. Static so callers without a `TEEPortalContract` instance can still decode.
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
      const decoded = TEEPortalContract.tryDecodeTeeAdded(log);
      if (decoded) {
        return decoded;
      }
    }
    return undefined;
  }

  private static tryDecodeTeeAdded(log: Log): TEEAddedEvent | undefined {
    try {
      const decoded = decodeEventLog({
        abi: TEEPortalEventsAbi,
        eventName: 'TEEAdded',
        topics: log.topics,
        data: log.data,
      });
      return {
        tee: EthAddress.fromString(decoded.args.tee),
        pubKeyX: Buffer32.fromString(decoded.args.pubKeyX),
        pubKeyY: Buffer32.fromString(decoded.args.pubKeyY),
        x25519PubKey: Buffer32.fromString(decoded.args.x25519PubKey),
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
   * found. Static so callers without a `TEEPortalContract` instance can still decode.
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
      const decoded = TEEPortalContract.tryDecodeDeposit(log);
      if (decoded) {
        return decoded;
      }
    }
    return undefined;
  }

  private static tryDecodeDeposit(log: Log): DepositEvent | undefined {
    try {
      const decoded = decodeEventLog({
        abi: TEEPortalEventsAbi,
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
      throw new Error('TEEPortalContract: this method requires an ExtendedViemWalletClient');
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
   *  at most one block of latency. See GK-616. */
  private async maybeWaitForReceipt(txHash: Hex, options: WriteOptions): Promise<ContractWriteResult> {
    if (!options.waitForReceipt) {
      return { txHash, receipt: undefined };
    }
    const client = this.writeClient();
    const receipt = await client.waitForTransactionReceipt({ hash: txHash });
    await waitForRpcHead(client, receipt.blockNumber);
    return { txHash, receipt };
  }

  /** Common shell for write methods: hands the wallet-typed `write` member to `func`, captures the
   *  tx hash it produces, and bundles it with a receipt iff the caller asked for one. The
   *  indexed-access type narrows the callback parameter to just `.write`, so call sites read
   *  `write.someFn(...)` rather than `contract.write.someFn(...)`. */
  private async writeToPortal(
    func: (
      contractWrite: GetContractReturnType<typeof TEEPortalAbi, ExtendedViemWalletClient>['write'],
    ) => Promise<Hex>,
    options: WriteOptions = {},
  ): Promise<ContractWriteResult> {
    const txHash = await func(this.getWriteContract().write);
    return this.maybeWaitForReceipt(txHash, options);
  }
}
