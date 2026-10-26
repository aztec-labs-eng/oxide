// Helpers for the e2e_proof_validation suites: call a deployed refund HonkVerifier directly
// (bypassing the OxidePortal) and export proof fixtures for Solidity tests.
import type { EthAddress } from '@aztec-labs/aztec.js/addresses';
import type { Fr } from '@aztec-labs/aztec.js/fields';
import type { Logger } from '@aztec-labs/foundation/log';

import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { type Abi, type Hex, getContract } from 'viem';

import type { RollupSetup } from '../rollup/rollup_setup.js';

/** Repo root, located by walking up from cwd until the Foundry `l1-contracts` project is found.
 *  Keyed on `l1-contracts/foundry.toml` specifically — `yarn-project/l1-contracts` is a separate
 *  TS ABI-wrapper package (no foundry.toml), so a bare `l1-contracts` check would stop there. */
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

/** Barretenberg emits public inputs as hex field elements; normalise each to a `0x`-prefixed
 *  32-byte string so it round-trips through both viem's `bytes32[]` arg and `vm.parseJsonBytes32Array`. */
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

/** Whether the run exports proof fixtures, that is, `OXIDE_GENERATE_TEST_DATA=1`. */
export function isGeneratingTestData(): boolean {
  return process.env['OXIDE_GENERATE_TEST_DATA'] === '1';
}

/** When `OXIDE_GENERATE_TEST_DATA=1`, write `{ proof, publicInputs }` to
 *  `l1-contracts/test/fixtures/<name>_proof.json`. Proof is a `0x`-hex byte string, public
 *  inputs a `0x`-hex bytes32 array — both readable from Solidity via `vm.readFile` + stdJson. */
export function maybeExportFixture(logger: Logger, name: string, proof: Buffer, publicInputs: Fr[]): void {
  if (!isGeneratingTestData()) {
    return;
  }
  const dir = join(findRepoRoot(), 'l1-contracts', 'test', 'fixtures');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${name}_proof.json`);
  const fixture = { proof: `0x${proof.toString('hex')}`, publicInputs: normalizePublicInputs(publicInputs) };
  writeFileSync(file, `${JSON.stringify(fixture, null, 2)}\n`);
  logger.info(`Wrote proof fixture ${file}`);
}
