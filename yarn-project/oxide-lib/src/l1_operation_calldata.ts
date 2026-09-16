import type { AztecAddress } from '@aztec/aztec.js/addresses';
import type { ContractFunctionInteraction } from '@aztec/aztec.js/contracts';
import type { Fr } from '@aztec/aztec.js/fields';
import { keccak256 } from '@aztec/foundation/crypto/keccak';
import { EthAddress } from '@aztec/foundation/eth-address';
import { FunctionSelector } from '@aztec/stdlib/abi';
import type { Tx, TxHash } from '@aztec/stdlib/tx';

import { BYTES_PER_FIELD, packBytesToFields, unpackFieldsToBytes } from './field_bytes.js';
import {
  L1_OPERATION_CALLDATA_FIELDS_2K,
  L1_OPERATION_CALLDATA_FIELDS_4K,
  L1_OPERATION_CALLDATA_FIELDS_16K,
  L1_OPERATION_CALLDATA_FIELDS_32K,
  L1_OPERATION_CALLDATA_FIELDS_64K,
  L1_OPERATION_CALLDATA_FIELDS_128K,
  L1_OPERATION_METADATA_FIELDS,
} from './oxide_constants.gen.js';

/** Mirrors `Condition` in `noir-projects/sipa_broadcaster_contract/src/condition.nr`. */
export enum L1OperationConditionKind {
  Immediate = 0,
  Balance = 1,
  MessageInOutbox = 2,
}

export class L1OperationCondition {
  private constructor(
    readonly kind: L1OperationConditionKind,
    readonly token: EthAddress,
    readonly recipient: EthAddress,
  ) {}

  static immediate(): L1OperationCondition {
    return new L1OperationCondition(L1OperationConditionKind.Immediate, EthAddress.ZERO, EthAddress.ZERO);
  }

  static balance(token: EthAddress, recipient: EthAddress): L1OperationCondition {
    return new L1OperationCondition(L1OperationConditionKind.Balance, token, recipient);
  }

  static messageInOutbox(): L1OperationCondition {
    return new L1OperationCondition(L1OperationConditionKind.MessageInOutbox, EthAddress.ZERO, EthAddress.ZERO);
  }

  static decode(kind: number, token?: EthAddress, recipient?: EthAddress): L1OperationCondition {
    const usedToken = token === undefined || token.isZero() ? undefined : token;
    const usedRecipient = recipient === undefined || recipient.isZero() ? undefined : recipient;
    const rejectUnused = (name: string) => {
      if (usedToken !== undefined || usedRecipient !== undefined) {
        throw new Error(`A ${name} condition carries no token or recipient.`);
      }
    };
    switch (kind as L1OperationConditionKind) {
      case L1OperationConditionKind.Immediate:
        rejectUnused('Immediate');
        return L1OperationCondition.immediate();
      case L1OperationConditionKind.Balance:
        if (usedToken === undefined || usedRecipient === undefined) {
          throw new Error('A Balance condition needs both a token and a recipient.');
        }
        return L1OperationCondition.balance(usedToken, usedRecipient);
      case L1OperationConditionKind.MessageInOutbox:
        rejectUnused('MessageInOutbox');
        return L1OperationCondition.messageInOutbox();
      default:
        throw new Error(`Unknown L1 operation condition kind ${kind}.`);
    }
  }
}

/**
 * The `SIPABroadcaster.broadcast_l1_operation_*` size tiers, smallest first. Each tier's `l1_calldata`
 * array holds ceil(bytes / 31) fields, so its byte capacity is `fields * 31`. The 2k tier carries a SIPA
 * deploy-and-sweep bundle (a deposit's or a registration's), the 4k tier is headroom for a larger intent, and
 * the larger tiers carry refund proofs.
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
      condition: L1OperationCondition,
    ) => ContractFunctionInteraction;
  };
}

export interface L1OperationPairBroadcaster {
  methods: {
    ['broadcast_l1_operation_pair_2k']: (
      targets: EthAddress[],
      payoutTokens: EthAddress[],
      bytesLens: number[],
      fields: Fr[][],
      conditions: L1OperationCondition[],
    ) => ContractFunctionInteraction;
  };
}

export const SIPA_BROADCAST_CALLDATA_FIELDS = L1_OPERATION_CALLDATA_FIELDS_4K;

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
      condition: L1OperationCondition,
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
 * until the tx finalizes.
 */

/** One expected calldata length per broadcast size tier. */
const L1_OPERATION_EVENT_CALLDATA_LENS = new Set(
  L1_OPERATION_BROADCAST_TIERS.map(tier => L1_OPERATION_EVENT_PREFIX_FIELDS + tier.fields),
);

export interface BroadcastL1Operation {
  target: EthAddress;
  payoutToken: EthAddress;
  calldata: Buffer;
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
      conditionRecipient,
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
        condition: L1OperationCondition.decode(
          Number(conditionKind.toBigInt()),
          EthAddress.fromField(conditionToken),
          EthAddress.fromField(conditionRecipient),
        ),
      });
    } catch {
      continue;
    }
  }
  return operations;
}

export function computeL1OperationId(operation: BroadcastL1Operation, sourceTxHash?: TxHash): `0x${string}` {
  if (operation.condition.kind === L1OperationConditionKind.MessageInOutbox && !sourceTxHash) {
    throw new Error('A withdrawal operation ID requires its burn transaction hash.');
  }
  const { kind, token, recipient } = operation.condition;
  const packed = Buffer.concat([
    operation.target.toBuffer(),
    operation.payoutToken.toBuffer(),
    Buffer.of(kind),
    token.toBuffer(),
    recipient.toBuffer(),
    operation.calldata,
    ...(kind === L1OperationConditionKind.MessageInOutbox ? [sourceTxHash!.toBuffer()] : []),
  ]);
  return `0x${keccak256(packed).toString('hex')}`;
}
