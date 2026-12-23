// The oxide-lib test fixtures and client encoders that the enclave tests use, with their results rebuilt as the classes of
// the enclave's @aztec-labs version. oxide-lib can use a newer Aztec version than the enclave. The classes of the two
// versions serialize the same, but TypeScript and `toEqual` tell them apart.
import type { ARCHIVE_HEIGHT, NULLIFIER_TREE_HEIGHT } from '@aztec-labs/constants';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { jsonStringify } from '@aztec-labs/foundation/json-rpc';
import type { Tuple } from '@aztec-labs/foundation/serialize';
import { MembershipWitness, SiblingPath } from '@aztec-labs/foundation/trees';
import { NullifierLeafPreimage, NullifierMembershipWitness } from '@aztec-labs/stdlib/trees';
import { BlockHeader, type StateReference, type TxEffect } from '@aztec-labs/stdlib/tx';

import type { PasskeyPublicKey } from '@oxide/oxide-lib-tee/account_address.js';
import type { RpcMethod, RpcParams } from '@oxide/oxide-lib-tee/codec.js';
import {
  type PortalDomain,
  type PortalLink,
  type TxEffectHintData,
  TxEffectHintDataSchema,
} from '@oxide/oxide-lib-tee/types.js';
import * as clientAccount from '@oxide/oxide-lib/account_address.js';
import * as clientCodec from '@oxide/oxide-lib/codec.js';
import * as clientFrozenTip from '@oxide/oxide-lib/testing/frozen_tip.js';
import * as clientNullifierTree from '@oxide/oxide-lib/testing/nullifier_tree.js';
import * as clientSparseTree from '@oxide/oxide-lib/testing/sparse_tree.js';
import * as clientTxEffectHint from '@oxide/oxide-lib/tx_effect_hint.js';

/**
 * Passes an enclave value to oxide-lib. The client code reads it through the methods that both Aztec versions share, so
 * only its type changes.
 */
function toClient<T>(value: unknown): T {
  return value as T;
}

function fr(value: { toBuffer(): Buffer }): Fr {
  return Fr.fromBuffer(value.toBuffer());
}

function membershipWitness<N extends number>(witness: { toBuffer(): Buffer; siblingPath: unknown[] }) {
  return MembershipWitness.fromBuffer(witness.toBuffer(), witness.siblingPath.length as N);
}

/** `frozenTipFixture` of oxide-lib. */
export async function frozenTipFixture(opts: { state?: StateReference; laterBlocks?: number; domain?: PortalDomain }) {
  const fixture = await clientFrozenTip.frozenTipFixture(toClient(opts));
  return {
    frozenArchiveRoot: fr(fixture.frozenArchiveRoot),
    frozenTip: BlockHeader.fromBuffer(fixture.frozenTip.toBuffer()),
    frozenTipMembershipWitness: membershipWitness<typeof ARCHIVE_HEIGHT>(fixture.frozenTipMembershipWitness),
  };
}

/** `nullifierTreeFixture` of oxide-lib. */
export async function nullifierTreeFixture(leaves: NullifierLeafPreimage[]) {
  const tree = await clientNullifierTree.nullifierTreeFixture(toClient(leaves));
  return {
    root: fr(tree.root),
    witness: (index: number) => {
      const witness = tree.witness(index);
      return new NullifierMembershipWitness(
        witness.index,
        NullifierLeafPreimage.fromBuffer(witness.leafPreimage.toBuffer()),
        SiblingPath.fromBuffer<typeof NULLIFIER_TREE_HEIGHT>(witness.siblingPath.toBuffer()),
      );
    },
  };
}

/** `SparseTree` of oxide-lib. */
export class SparseTree {
  private constructor(private readonly tree: clientSparseTree.SparseTree) {}

  static async build(height: number, leaves: Fr[], separator: number): Promise<SparseTree> {
    return new SparseTree(await clientSparseTree.SparseTree.build(height, toClient(leaves), separator));
  }

  get root(): Fr {
    return fr(this.tree.root);
  }

  siblingPath<N extends number>(leafIndex: number): Tuple<Fr, N> {
    return this.tree.siblingPath<N>(leafIndex).map(fr) as Tuple<Fr, N>;
  }

  membershipWitness<N extends number>(leafIndex: number): MembershipWitness<N> {
    return membershipWitness<N>(this.tree.membershipWitness<N>(leafIndex));
  }
}

/** `computePasskeySetSlots` of oxide-lib. */
export async function computePasskeySetSlots(passkeys: PasskeyPublicKey[]): Promise<Fr[]> {
  return (await clientAccount.computePasskeySetSlots(passkeys)).map(fr);
}

/** `toTxEffectHintData` of oxide-lib, parsed as the enclave parses a hint from the wire. */
export async function toTxEffectHintData(effect: TxEffect): Promise<TxEffectHintData> {
  const hint = await clientTxEffectHint.toTxEffectHintData(toClient(effect));
  return await TxEffectHintDataSchema.parseAsync(JSON.parse(jsonStringify(hint)));
}

/** `encodeRequest` of oxide-lib. */
export function encodeRequest<M extends RpcMethod>(method: M, params: RpcParams<M>, link?: PortalLink): string {
  return clientCodec.encodeRequest(method, toClient(params), toClient(link));
}

/** `encodeEncryptedRequest` of oxide-lib. */
export function encodeEncryptedRequest(payload: Buffer, domain?: PortalDomain): string {
  return clientCodec.encodeEncryptedRequest(payload, toClient(domain));
}
