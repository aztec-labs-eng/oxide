import type { AztecAddress, EthAddress } from '@aztec/aztec.js/addresses';
import type { Fr, GrumpkinScalar } from '@aztec/aztec.js/fields';
import type { Logger } from '@aztec/foundation/log';
import type { CompleteAddress } from '@aztec/stdlib/contract';
import { TxHash } from '@aztec/stdlib/tx';

import { buildSpendMetadata } from '@oxide/oxide-client/spend_metadata.js';

import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { type Abi, type Hex, getContract } from 'viem';

import type { RollupSetup } from './rollup_setup.js';

/** Repo root, located by walking up from cwd. Keyed on `l1-contracts/foundry.toml` so the walk doesn't stop
 *  at the separate `yarn-project/l1-contracts` ABI-wrapper package. */
function findRepoRoot(): string {
  let dir = process.cwd();
  while (!existsSync(join(dir, 'l1-contracts', 'foundry.toml'))) {
    const parent = dirname(dir);
    if (parent === dir) {
      throw new Error(
        `Could not locate repo root (no l1-contracts/foundry.toml found walking up from ${process.cwd()})`,
      );
    }
    dir = parent;
  }
  return dir;
}

/** Normalise public inputs to `0x`-prefixed 32-byte strings, which round-trip through both viem's `bytes32[]`
 *  arg and `vm.parseJsonBytes32Array`. */
function normalizePublicInputs(publicInputs: Fr[]): Hex[] {
  return publicInputs.map(pi => pi.toString() as Hex);
}

/** Call a deployed refund `HonkVerifier.verify(proof, publicInputs)` directly (not via the portal). */
export async function verifyDirectly(
  rollupSetup: RollupSetup,
  verifierAddress: EthAddress,
  abi: Abi,
  proof: Buffer,
  publicInputs: Fr[],
): Promise<boolean> {
  const { l1Client } = rollupSetup.context.deployL1ContractsValues;
  const verifier = getContract({ address: verifierAddress.toString() as Hex, abi, client: l1Client });
  return (await verifier.read.verify([
    `0x${proof.toString('hex')}` as Hex,
    normalizePublicInputs(publicInputs),
  ])) as boolean;
}

/** When `OXIDE_GENERATE_TEST_DATA=1`, write `{ proof, publicInputs }` to
 *  `l1-contracts/test/fixtures/<circuit>_proof.json` for the Solidity tests to read back. */
export function maybeExportFixture(logger: Logger, circuit: string, proof: Buffer, publicInputs: Fr[]): void {
  if (process.env['OXIDE_GENERATE_TEST_DATA'] !== '1') {
    return;
  }
  const dir = join(findRepoRoot(), 'l1-contracts', 'test', 'fixtures');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${circuit}_proof.json`);
  const fixture = { proof: `0x${proof.toString('hex')}`, publicInputs: normalizePublicInputs(publicInputs) };
  writeFileSync(file, `${JSON.stringify(fixture, null, 2)}\n`);
  logger.info(`Wrote proof fixture ${file}`);
}

/** Resolve an L2 recipient's address preimage + master keys, for the second-factor Schnorr signature the
 *  deposit-refund circuits verify under `tpk_m`. */
export async function recipientPreimageAndTsk(
  rollupSetup: RollupSetup,
  l2Recipient: AztecAddress,
): Promise<{
  addressPreimage: CompleteAddress;
  masterTaggingSecretKey: GrumpkinScalar;
  masterNullifierHidingKey: GrumpkinScalar;
}> {
  const entry = rollupSetup.fundedAccounts.find(a => a.address.equals(l2Recipient));
  if (!entry) {
    throw new Error(`No fundedAccounts entry for ${l2Recipient}`);
  }
  const meta = await buildSpendMetadata({
    secret: entry.secret,
    salt: entry.salt,
    signingKey: entry.signingKey,
    creationTxHash: TxHash.zero(),
    // Deriving a genesis account's preimage through the constructor-based Schnorr class yields a
    // different address, and the TEE then rejects the spend.
    initializerless: entry.type === 'schnorr_initializerless',
  });
  return {
    addressPreimage: meta.ownerAddressPreimage,
    masterTaggingSecretKey: meta.masterTaggingSecretKey,
    masterNullifierHidingKey: meta.masterNullifierHidingKey,
  };
}
