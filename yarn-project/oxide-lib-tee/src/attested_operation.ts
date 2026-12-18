import { Fr } from '@aztec-labs/aztec.js/fields';
import { poseidon2Hash } from '@aztec-labs/foundation/crypto/poseidon';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { BlockHash } from '@aztec-labs/stdlib/block';
import { siloNullifier } from '@aztec-labs/stdlib/hash';

import { computeSiloedDaTag } from './da_extractors.js';
import {
  MAX_OPERATION_INPUTS,
  MAX_OPERATION_OUTPUTS,
  MAX_OPERATION_WITHDRAWALS,
  OPERATION_EFFECT_DOMAIN,
  OPERATION_ISSUANCE_DOMAIN,
  OPERATION_MANIFEST_DA_TAG,
  OPERATION_MANIFEST_DOMAIN,
} from './oxide_constants.gen.js';
import type { TeeTxEffect } from './tx_effect_hint.js';
import { TEEMetadata } from './types.js';

export interface OperationManifest {
  anchorBlockHash: BlockHash;
  tokenAddress: AztecAddress;
  l1Portal: EthAddress;
  teeRegistry: EthAddress;
  inputNullifiers: Fr[];
  outputCommitments: Fr[];
  withdrawalHashes: Fr[];
}

function vector(values: Fr[], bound: number): Fr[] {
  if (values.length > bound) {
    throw new Error('Attested operation exceeds bound');
  }
  return [...values, ...Array.from({ length: bound - values.length }, () => Fr.ZERO), new Fr(values.length)];
}

export function manifestFields(group: OperationManifest): Fr[] {
  return [
    new Fr(1),
    group.anchorBlockHash.toFr(),
    group.tokenAddress.toField(),
    group.l1Portal.toField(),
    group.teeRegistry.toField(),
    ...vector(group.inputNullifiers, MAX_OPERATION_INPUTS),
    ...vector(group.outputCommitments, MAX_OPERATION_OUTPUTS),
    ...vector(group.withdrawalHashes, MAX_OPERATION_WITHDRAWALS),
  ];
}

export function manifestDigest(group: OperationManifest): Promise<Fr> {
  return poseidon2Hash([new Fr(OPERATION_MANIFEST_DOMAIN), ...manifestFields(group)]);
}

export function effectDigest(digest: Fr, kind: 0 | 1, index: number, commitment: Fr): Promise<Fr> {
  return poseidon2Hash([new Fr(OPERATION_EFFECT_DOMAIN), digest, new Fr(kind), new Fr(index), commitment]);
}

export async function issuanceNullifier(token: AztecAddress, commitment: Fr): Promise<Fr> {
  return siloNullifier(token, await poseidon2Hash([new Fr(OPERATION_ISSUANCE_DOMAIN), commitment]));
}

/** Select digest-bound complete groups. Other private logs do not invalidate the group. */
export async function extractOperationGroup(
  effect: TeeTxEffect,
  token: AztecAddress,
  digest: Fr,
): Promise<{ manifest: OperationManifest; metadata: TEEMetadata }> {
  const tag = await computeSiloedDaTag(token, OPERATION_MANIFEST_DA_TAG);
  const logs = effect.privateLogs.filter(
    log => log.emittedLength >= 3 && log.fields[0].equals(tag) && log.fields[1].equals(digest),
  );
  let selected: { manifest: OperationManifest; metadata: TEEMetadata } | undefined;
  for (const first of logs.filter(log => log.emittedLength === 15 && log.fields[2].isZero())) {
    for (const second of logs.filter(log => log.emittedLength === 12 && log.fields[2].equals(Fr.ONE))) {
      const fields = [...first.fields.slice(3, 15), ...second.fields.slice(3, 12)];
      if (
        !fields[0].equals(Fr.ONE) ||
        fields[9].toBigInt() > 4n ||
        fields[12].toBigInt() > 2n ||
        fields[14].toBigInt() > 1n
      ) {
        continue;
      }
      const { AztecAddress } = await import('@aztec-labs/stdlib/aztec-address');
      const { EthAddress } = await import('@aztec-labs/foundation/eth-address');
      if (fields[3].toBigInt() >= 2n ** 160n || fields[4].toBigInt() >= 2n ** 160n) {
        continue;
      }
      const manifest: OperationManifest = {
        anchorBlockHash: new BlockHash(fields[1]),
        tokenAddress: AztecAddress.fromFieldUnsafe(fields[2]),
        l1Portal: EthAddress.fromField(fields[3]),
        teeRegistry: EthAddress.fromField(fields[4]),
        inputNullifiers: fields.slice(5, 5 + fields[9].toNumber()),
        outputCommitments: fields.slice(10, 10 + fields[12].toNumber()),
        withdrawalHashes: fields.slice(13, 13 + fields[14].toNumber()),
      };
      if (
        fields.slice(15, 19).some(field => field.toBigInt() >= 2n ** 128n) ||
        !(await manifestDigest(manifest)).equals(digest)
      ) {
        continue;
      }
      selected = {
        manifest,
        metadata: new TEEMetadata(
          fields[15],
          fields[16],
          fields[17],
          fields[18],
          new BlockHash(fields[19]),
          fields[20],
        ),
      };
    }
  }
  if (selected) {
    return selected;
  }
  throw new Error(`No complete attested operation group ${digest}`);
}

/** Read each complete digest-bound group once, in publication order. */
export async function extractOperationGroups(effect: TeeTxEffect, token: AztecAddress) {
  const tag = await computeSiloedDaTag(token, OPERATION_MANIFEST_DA_TAG);
  const digests = new Map<string, Fr>();
  for (const log of effect.privateLogs) {
    if (log.emittedLength >= 3 && log.fields[0].equals(tag)) {
      digests.set(log.fields[1].toString(), log.fields[1]);
    }
  }
  const groups = [];
  for (const digest of digests.values()) {
    try {
      groups.push({ digest, ...(await extractOperationGroup(effect, token, digest)) });
    } catch {
      // Ignore incomplete or malformed publications, as recipient validation does.
    }
  }
  return groups;
}
