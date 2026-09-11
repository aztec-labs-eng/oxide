import type { AztecAddress } from '@aztec/aztec.js/addresses';
import type { ContractFunctionInteraction } from '@aztec/aztec.js/contracts';
import type { Fr } from '@aztec/aztec.js/fields';
import { keccak256 } from '@aztec/foundation/crypto/keccak';
import { EthAddress } from '@aztec/foundation/eth-address';
import { FunctionSelector } from '@aztec/stdlib/abi';
import type { Tx } from '@aztec/stdlib/tx';

import { BYTES_PER_FIELD, packBytesToFields, unpackFieldsToBytes } from './field_bytes.js';
import {
  L1_OPERATION_CALLDATA_FIELDS_2K,
  L1_OPERATION_CALLDATA_FIELDS_4K,
  L1_OPERATION_CALLDATA_FIELDS_16K,
  L1_OPERATION_CALLDATA_FIELDS_32K,
  L1_OPERATION_CALLDATA_FIELDS_64K,
  L1_OPERATION_CALLDATA_FIELDS_128K,
  L1_OPERATION_CONDITION_BALANCE,
  L1_OPERATION_CONDITION_BROADCAST_BLOCK_PROVEN,
  L1_OPERATION_CONDITION_IMMEDIATE,
  L1_OPERATION_METADATA_FIELDS,
} from './oxide_constants.gen.js';

/**
 * The condition a broadcaster says must hold before its operation can execute. A relayer holds the operation
 * without simulating it until the condition fires, then runs it through the normal quote loop and retry budget.
 *
 * - `immediate`: executable at discovery. Refund proofs, fee-only operations, ops scripts.
 * - `balance`: executable once `token` reaches `account`. A SIPA sweep broadcast before the SIPA is funded.
 * - `broadcastBlockProven`: executable once the L2 block carrying the broadcast is proven on L1. An operation
 *   that acts on the output of its own L2 transaction, such as the escrow half of a swap on withdraw.
 *
 * The field is unauthenticated like the rest of the broadcast tuple. A wrong condition only delays or loses the
 * broadcaster's own operation, or lands it in the relayer's normal revert budget.
 */
export type L1OperationCondition =
  | { kind: 'immediate' }
  | { kind: 'balance'; token: EthAddress; account: EthAddress }
  | { kind: 'broadcastBlockProven' };

/** Condition kind, as the low field of the three condition metadata fields. */
export const L1_OPERATION_CONDITION_KINDS = {
  immediate: L1_OPERATION_CONDITION_IMMEDIATE,
  balance: L1_OPERATION_CONDITION_BALANCE,
  broadcastBlockProven: L1_OPERATION_CONDITION_BROADCAST_BLOCK_PROVEN,
} as const satisfies Record<L1OperationCondition['kind'], number>;

/** Executable at discovery: the condition of every operation with nothing to wait on. */
export const IMMEDIATE_CONDITION: L1OperationCondition = { kind: 'immediate' };

/**
 * The `Condition` struct a broadcast carries, field for field: the three trailing metadata fields, zero where the
 * kind has no field. See `Condition` in `noir-projects/sipa_broadcaster_contract/src/l1_operation.nr`.
 */
export interface EncodedL1OperationCondition {
  kind: number;
  token: EthAddress;
  account: EthAddress;
}

export function encodeL1OperationCondition(condition: L1OperationCondition): EncodedL1OperationCondition {
  const kind = L1_OPERATION_CONDITION_KINDS[condition.kind];
  return condition.kind === 'balance'
    ? { kind, token: condition.token, account: condition.account }
    : { kind, token: EthAddress.ZERO, account: EthAddress.ZERO };
}

/** Inverse of {@link encodeL1OperationCondition}. Throws on a kind outside the table. */
export function decodeL1OperationCondition(encoded: EncodedL1OperationCondition): L1OperationCondition {
  switch (encoded.kind) {
    case L1_OPERATION_CONDITION_IMMEDIATE:
      return { kind: 'immediate' };
    case L1_OPERATION_CONDITION_BALANCE:
      return { kind: 'balance', token: encoded.token, account: encoded.account };
    case L1_OPERATION_CONDITION_BROADCAST_BLOCK_PROVEN:
      return { kind: 'broadcastBlockProven' };
    default:
      throw new Error(`Unknown L1 operation condition kind ${encoded.kind}.`);
  }
}

/** Bytes packed per field; 31 keeps every chunk below the BN254 modulus. */
export const L1_OPERATION_CALLDATA_BYTES_PER_FIELD = BYTES_PER_FIELD;

/**
 * The `SIPABroadcaster.broadcast_l1_operation_*` size tiers, smallest first. Each tier's `l1_calldata`
 * array holds ceil(bytes / 31) fields, so its byte capacity is `fields * 31`. The 2k tier carries a SIPA
 * deploy-and-sweep bundle, the 4k tier a registration bundle; the larger tiers carry refund proofs.
 */
export const L1_OPERATION_BROADCAST_TIERS = [
  { method: 'broadcast_l1_operation_2k', fields: L1_OPERATION_CALLDATA_FIELDS_2K },
  { method: 'broadcast_l1_operation_4k', fields: L1_OPERATION_CALLDATA_FIELDS_4K },
  { method: 'broadcast_l1_operation_16k', fields: L1_OPERATION_CALLDATA_FIELDS_16K },
  { method: 'broadcast_l1_operation_32k', fields: L1_OPERATION_CALLDATA_FIELDS_32K },
  { method: 'broadcast_l1_operation_64k', fields: L1_OPERATION_CALLDATA_FIELDS_64K },
  { method: 'broadcast_l1_operation_128k', fields: L1_OPERATION_CALLDATA_FIELDS_128K },
] as const;
export type L1OperationBroadcastTier = (typeof L1_OPERATION_BROADCAST_TIERS)[number];

/** The slice of the SIPABroadcaster bindings that broadcasting an L1 operation uses. */
export interface L1OperationBroadcaster {
  methods: {
    [M in L1OperationBroadcastTier['method']]: (
      target: EthAddress,
      payoutToken: EthAddress,
      bytesLen: number,
      fields: Fr[],
      condition: EncodedL1OperationCondition,
    ) => ContractFunctionInteraction;
  };
}

/** The calldata capacity of `broadcast_sipa`, in fields: the 2k tier, which a deposit bundle fits with room to spare. */
export const SIPA_BROADCAST_CALLDATA_FIELDS = L1_OPERATION_CALLDATA_FIELDS_2K;

/**
 * The slice of the SIPABroadcaster bindings that `broadcast_sipa` uses: the recipient's `SIPANote` plus the L1
 * operation that sweeps the SIPA, enqueued exactly like a `broadcast_l1_operation_*` call.
 */
export interface SipaBroadcaster {
  methods: {
    broadcast_sipa: (
      recipient: AztecAddress,
      sharedSecretSalt: Fr,
      resweepable: boolean,
      intentHashHi: bigint,
      intentHashLo: bigint,
      target: EthAddress,
      payoutToken: EthAddress,
      bytesLen: number,
      fields: Fr[],
      condition: EncodedL1OperationCondition,
    ) => ContractFunctionInteraction;
  };
}

/** An Ethereum tx's maximum calldata; the 128k tier is sized to carry exactly this. */
export const MAX_L1_OPERATION_CALLDATA_BYTES = 128 * 1024;

/** The dispatched function selector plus the broadcast metadata, preceding `l1_calldata`. */
export const L1_OPERATION_EVENT_PREFIX_FIELDS = 1 + L1_OPERATION_METADATA_FIELDS;

/**
 * Pack L1 calldata into the broadcast layout — big-endian 31-byte chunks, zero-padded to the smallest
 * tier that fits. The exact byte length travels as a separate argument, and `tier` names the broadcast
 * method to call.
 */
export function encodeL1OperationCalldata(calldata: Buffer): {
  tier: L1OperationBroadcastTier;
  bytesLen: number;
  fields: Fr[];
} {
  if (calldata.length > MAX_L1_OPERATION_CALLDATA_BYTES) {
    throw new Error(`L1 operation calldata is ${calldata.length} bytes (max ${MAX_L1_OPERATION_CALLDATA_BYTES}).`);
  }
  const tier = L1_OPERATION_BROADCAST_TIERS.find(t => calldata.length <= t.fields * BYTES_PER_FIELD)!;
  return { tier, bytesLen: calldata.length, fields: packBytesToFields(calldata, tier.fields) };
}

/** Inverse of {@link encodeL1OperationCalldata}. `fields` may include the zero padding or omit it. */
export function decodeL1OperationCalldata(bytesLen: number, fields: Fr[]): Buffer {
  if (bytesLen > MAX_L1_OPERATION_CALLDATA_BYTES) {
    throw new Error(`L1 operation calldata length ${bytesLen} exceeds max ${MAX_L1_OPERATION_CALLDATA_BYTES}.`);
  }
  return unpackFieldsToBytes(bytesLen, fields);
}

/**
 * Recovering broadcast L1 operations from a tx's public call arguments. The `L1Operation` public log carries no
 * payload; the payload is the calldata of the enqueued `l1_operation_event()` call, which the node only holds
 * until the tx finalizes. Every broadcast method, `broadcast_sipa` included, enqueues that one call.
 */

/** One expected calldata length per broadcast size tier. */
const L1_OPERATION_EVENT_CALLDATA_LENS = new Set(
  L1_OPERATION_BROADCAST_TIERS.map(tier => L1_OPERATION_EVENT_PREFIX_FIELDS + tier.fields),
);

export interface BroadcastL1Operation {
  target: EthAddress;
  payoutToken: EthAddress;
  calldata: Buffer;
  /** The condition the relayer holds the operation until; see {@link L1OperationCondition}. */
  condition: L1OperationCondition;
}

export function l1OperationEventSelector(): Promise<FunctionSelector> {
  return FunctionSelector.fromSignature('l1_operation_event()');
}

/** Malformed candidates (e.g. a garbage byte length) are skipped. */
export function extractL1Operations(tx: Tx, selector: FunctionSelector): BroadcastL1Operation[] {
  const selectorField = selector.toField();
  const operations: BroadcastL1Operation[] = [];
  for (const { values } of tx.publicFunctionCalldata) {
    if (!L1_OPERATION_EVENT_CALLDATA_LENS.has(values.length)) {
      continue;
    }
    const [
      calldataSelector,
      target,
      payoutToken,
      bytesLen,
      conditionKind,
      conditionToken,
      conditionAccount,
      ...l1Calldata
    ] = values;
    if (!calldataSelector.equals(selectorField)) {
      continue;
    }
    try {
      operations.push({
        target: EthAddress.fromField(target),
        payoutToken: EthAddress.fromField(payoutToken),
        calldata: decodeL1OperationCalldata(Number(bytesLen.toBigInt()), l1Calldata),
        condition: decodeL1OperationCondition({
          kind: Number(conditionKind.toBigInt()),
          token: EthAddress.fromField(conditionToken),
          account: EthAddress.fromField(conditionAccount),
        }),
      });
    } catch {
      continue;
    }
  }
  return operations;
}

/**
 * Content hash keying the work item, `keccak256(target ++ payoutToken ++ condition ++ calldata)` over the packed
 * bytes, so rebroadcasts of the same operation collapse into one row. The condition is part of the content: two
 * broadcasts of the same call that wait on different conditions are different work items.
 */
export function computeL1OperationId(operation: BroadcastL1Operation): `0x${string}` {
  const condition = encodeL1OperationCondition(operation.condition);
  const packed = Buffer.concat([
    operation.target.toBuffer(),
    operation.payoutToken.toBuffer(),
    Buffer.of(condition.kind),
    condition.token.toBuffer(),
    condition.account.toBuffer(),
    operation.calldata,
  ]);
  return `0x${keccak256(packed).toString('hex')}`;
}
