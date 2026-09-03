import {
  AccountMetadataRegistryAbi,
  DepositFeeStoreAbi,
  ErrorsAbi,
  IDepositSubsidyManagerAbi,
  IFPCFunderAbi,
  OperationExecutorAbi,
  OxidePortalAbi,
  PoolAbi,
  SIPAAbi,
  SIPAFactoryAbi,
  TestERC20Abi,
  WithdrawalSubsidyManagerAbi,
} from '@oxide/l1-contracts';
import { SIPABroadcasterContract } from '@oxide/noir-contracts.js/SIPABroadcaster';
import {
  SIPA_INTENT_BROADCAST_EVENT_CALLDATA_FIELDS,
  SIPA_INTENT_BROADCAST_EVENT_PREFIX_FIELDS,
} from '@oxide/oxide-lib/intent_payload.js';
import {
  L1_OPERATION_BROADCAST_TIERS,
  L1_OPERATION_CALLDATA_BYTES_PER_FIELD,
  L1_OPERATION_EVENT_PREFIX_FIELDS,
  MAX_L1_OPERATION_CALLDATA_BYTES,
} from '@oxide/oxide-lib/l1_operation_calldata.js';
import { RELAYER_PROTOCOL, RELAYER_SURFACE_SHA256 } from '@oxide/oxide-lib/manifest_protocols.js';

import { describe, expect, it } from '@jest/globals';
import { createHash } from 'node:crypto';

/**
 * The surface the relayer reads from the shared packages, directly or through `@oxide/atlatl-oxide`: the L1 ABIs it
 * calls, the L2 SIPABroadcaster interface it decodes, and the wire constants of the intent and L1-operation codecs. `RELAYER_PROTOCOL` names this surface; the
 * pinned hash makes a change to it fail here until the constant is bumped (major when a reader must change) and the
 * hash is re-pinned.
 */
function relayerSurface(): unknown {
  return {
    l1: {
      OxidePortalAbi,
      PoolAbi,
      OperationExecutorAbi,
      IFPCFunderAbi,
      DepositFeeStoreAbi,
      AccountMetadataRegistryAbi,
      SIPAFactoryAbi,
      SIPAAbi,
      TestERC20Abi,
      ErrorsAbi,
      IDepositSubsidyManagerAbi,
      WithdrawalSubsidyManagerAbi,
    },
    l2: {
      sipaBroadcaster: SIPABroadcasterContract.artifact.functions.map(f => ({
        name: f.name,
        functionType: f.functionType,
        parameters: f.parameters,
        returnTypes: f.returnTypes,
      })),
    },
    wire: {
      SIPA_INTENT_BROADCAST_EVENT_CALLDATA_FIELDS,
      SIPA_INTENT_BROADCAST_EVENT_PREFIX_FIELDS,
      L1_OPERATION_BROADCAST_TIERS,
      L1_OPERATION_EVENT_PREFIX_FIELDS,
      L1_OPERATION_CALLDATA_BYTES_PER_FIELD,
      MAX_L1_OPERATION_CALLDATA_BYTES,
    },
  };
}

function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) => {
    if (typeof v === 'bigint') {
      return v.toString();
    }
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      return Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1)));
    }
    return v;
  });
}

describe('relayer surface', () => {
  it(`is pinned to RELAYER_PROTOCOL ${RELAYER_PROTOCOL}`, () => {
    const hash = createHash('sha256').update(canonical(relayerSurface())).digest('hex');
    expect({ hash, protocol: RELAYER_PROTOCOL }).toEqual({ hash: RELAYER_SURFACE_SHA256, protocol: RELAYER_PROTOCOL });
  });
});
