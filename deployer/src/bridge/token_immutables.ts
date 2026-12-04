import { type NoirCompiledContract, loadContractArtifact } from '@aztec-labs/aztec.js/abi';
import { AztecAddress, EthAddress } from '@aztec-labs/aztec.js/addresses';
import { Fr } from '@aztec-labs/aztec.js/fields';
import { poseidon2HashWithSeparator } from '@aztec-labs/foundation/crypto/poseidon';
import {
  type ContractInstanceWithAddress,
  computeContractAddressFromInstance,
  getContractClassFromArtifact,
} from '@aztec-labs/stdlib/contract';
import { PublicKeys } from '@aztec-labs/stdlib/keys';

import { readFileSync } from 'node:fs';
import path from 'node:path';

import { address, bytes32, record, requireValue, root, stringField } from '../lib/commands.js';
import { oxideNumberConstant } from '../lib/oxide_constants.js';

// A port of yarn-project/oxide-lib/src/token_immutables.ts and the token address of
// yarn-project/oxide-client/src/token.ts. The OxideToken has no constructor: its address is a universal deploy with
// salt 0 that commits to these values through the instance's immutables hash.

// The values the L2 token stores as immutables, as the bridge records them: addresses as hex and the note limit as a
// decimal string.
export type TokenImmutables = {
  portal: string;
  teeRegistry: string;
  // At most 31 bytes of UTF-8.
  name: string;
  // At most 31 bytes of UTF-8.
  symbol: string;
  decimals: number;
  // The largest amount one note can hold. The bridge sets it to the Portal's transaction cap.
  maxNoteAmount: string;
};

const fieldCompressedStringMaxBytes = 31;
const uint128 = 2n ** 128n;

// The compiled OxideToken: L2_TOKEN_ARTIFACT, else what build_l2_token wrote.
export function builtTokenArtifactFile(): string {
  return path.resolve(process.env.L2_TOKEN_ARTIFACT ?? path.join(root, 'dist/l2_token/artifacts/OxideToken.json'));
}

export async function builtTokenArtifact() {
  const file = builtTokenArtifactFile();
  let compiled: NoirCompiledContract;
  try {
    compiled = JSON.parse(readFileSync(file, 'utf8')) as NoirCompiledContract;
  } catch (error) {
    throw new Error(`Cannot read ${file}; run build_l2_token first`, { cause: error });
  }
  const artifact = loadContractArtifact(compiled);
  requireValue(artifact.name === 'OxideToken', `Expected OxideToken artifact, found ${artifact.name}`);
  return { artifact, classId: (await getContractClassFromArtifact(artifact)).id.toString() };
}

export function parseTokenImmutables(value: unknown, name = 'token immutables'): TokenImmutables {
  const r = record(value, name);
  const fields = ['portal', 'teeRegistry', 'name', 'symbol', 'decimals', 'maxNoteAmount'];
  requireValue(
    Object.keys(r).length === fields.length && fields.every(field => field in r),
    `${name} must contain ${fields.join(', ')}`,
  );
  const immutables = {
    portal: stringField(r.portal, `${name}.portal`, address),
    teeRegistry: stringField(r.teeRegistry, `${name}.teeRegistry`, address),
    name: stringField(r.name, `${name}.name`),
    symbol: stringField(r.symbol, `${name}.symbol`),
    decimals: r.decimals as number,
    maxNoteAmount: stringField(r.maxNoteAmount, `${name}.maxNoteAmount`, /^(0|[1-9][0-9]*)$/),
  };
  requireTokenImmutables(immutables);
  return immutables;
}

function requireTokenImmutables(immutables: TokenImmutables): void {
  for (const field of ['name', 'symbol'] as const) {
    requireValue(
      Buffer.byteLength(immutables[field], 'utf8') <= fieldCompressedStringMaxBytes,
      `token ${field} must fit in ${fieldCompressedStringMaxBytes} bytes`,
    );
  }
  requireValue(
    Number.isInteger(immutables.decimals) && immutables.decimals >= 0 && immutables.decimals <= 0xff,
    'token decimals must be an integer from 0 to 255',
  );
  requireValue(BigInt(immutables.maxNoteAmount) < uint128, 'token max note amount must fit in a u128');
}

// Encodes `value` as a Noir FieldCompressedString.
function fieldCompressedString(value: string): Fr {
  const bytes = Buffer.from(value, 'utf8');
  const padded = Buffer.alloc(Fr.SIZE_IN_BYTES);
  bytes.copy(padded, Fr.SIZE_IN_BYTES - fieldCompressedStringMaxBytes);
  return Fr.fromBuffer(padded);
}

// The token instance's immutables hash.
export async function computeTokenImmutablesHash(immutables: TokenImmutables): Promise<Fr> {
  requireTokenImmutables(immutables);
  return await poseidon2HashWithSeparator(
    [
      EthAddress.fromString(immutables.portal).toField(),
      EthAddress.fromString(immutables.teeRegistry).toField(),
      fieldCompressedString(immutables.name),
      fieldCompressedString(immutables.symbol),
      new Fr(immutables.decimals),
      new Fr(BigInt(immutables.maxNoteAmount)),
    ],
    oxideNumberConstant('DOM_SEP__TOKEN_IMMUTABLES'),
  );
}

// The token instance that `immutables` and the token class `classId` give: a universal deploy with salt 0 and no
// initializer. It does not need the artifact, so a check can use the class ID that a bridge recorded.
export async function predictTokenInstance(
  classId: string,
  immutables: TokenImmutables,
): Promise<ContractInstanceWithAddress> {
  requireValue(bytes32.test(classId), 'invalid L2 token class ID');
  const contractClassId = Fr.fromString(classId);
  const preimage = {
    version: 2 as const,
    salt: Fr.ZERO,
    deployer: AztecAddress.ZERO,
    originalContractClassId: contractClassId,
    currentContractClassId: contractClassId,
    initializationHash: Fr.ZERO,
    immutablesHash: await computeTokenImmutablesHash(immutables),
    publicKeys: PublicKeys.default(),
  };
  return { ...preimage, address: await computeContractAddressFromInstance(preimage) };
}

// The fields of an instance that a check compares, as text.
export function instanceRecord(instance: ContractInstanceWithAddress) {
  return {
    address: instance.address.toString(),
    version: instance.version,
    salt: instance.salt.toString(),
    deployer: instance.deployer.toString(),
    originalContractClassId: instance.originalContractClassId.toString(),
    currentContractClassId: instance.currentContractClassId.toString(),
    initializationHash: instance.initializationHash.toString(),
    immutablesHash: instance.immutablesHash.toString(),
    publicKeys: instance.publicKeys.toString(),
  };
}
