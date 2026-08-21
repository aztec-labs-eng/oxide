import { SpongeBlob, getKzg } from '@aztec/blob-lib';
import { FIELDS_PER_BLOB } from '@aztec/constants';
import { Fr } from '@aztec/foundation/curves/bn254';

import { cellsToFields, numCellsToCoverFields, prefixCellPosition } from '@oxide/oxide-lib/kzg_cells.js';

/**
 * Compares the enclave-side cost of the two blob authentication paths:
 * - Current: Poseidon2 sponge absorb over the block's blob field stream, once per spent note.
 * - KZG: one batched EIP-7594 cell proof verification per checkpoint, memoizable across spent notes.
 *
 * Run with `yarn bench:kzg` after `yarn build`. The numbers approximate the enclave: the sponge uses the same bb.js
 * backend the enclave ships (WASM there; set BB_WASM=1 conditions via the enclave image for exact numbers), while the
 * KZG verification uses the same native `@crate-crypto/node-eth-kzg` module the image already contains.
 */
async function main() {
  const MAX_CHECKPOINT_FIELDS = 6 * FIELDS_PER_BLOB;
  const WORST_CASE_SPENDS = 64;

  console.log('One-time KZG context init (per enclave boot):');
  let start = process.hrtime.bigint();
  getKzg();
  console.log(`  getKzg init: ${msSince(start).toFixed(0)} ms`);

  const fieldCounts = [2048, 8192, MAX_CHECKPOINT_FIELDS];
  const allFields = Array.from({ length: MAX_CHECKPOINT_FIELDS }, () => Fr.random());

  // Client-side preparation over the full 6-blob checkpoint (cacheable per checkpoint).
  const blobs: Uint8Array[] = [];
  for (let i = 0; i < 6; i++) {
    const blob = new Uint8Array(FIELDS_PER_BLOB * Fr.SIZE_IN_BYTES);
    allFields
      .slice(i * FIELDS_PER_BLOB, (i + 1) * FIELDS_PER_BLOB)
      .forEach((f, j) => blob.set(f.toBuffer(), j * Fr.SIZE_IN_BYTES));
    blobs.push(blob);
  }
  start = process.hrtime.bigint();
  const commitments = await Promise.all(blobs.map(blob => getKzg().asyncBlobToKzgCommitment(blob)));
  console.log(`\nClient side, per checkpoint (6 blobs): commitments ${msSince(start).toFixed(0)} ms`);
  start = process.hrtime.bigint();
  const perBlobCells = await Promise.all(blobs.map(blob => getKzg().asyncComputeCellsAndKzgProofs(blob)));
  console.log(`Client side, per checkpoint (6 blobs): cells + proofs ${msSince(start).toFixed(0)} ms`);

  console.log('\nEnclave side, per verification:');
  for (const numFields of fieldCounts) {
    const fields = allFields.slice(0, numFields);

    // Current path: Poseidon2 sponge absorb (runs once per spent note).
    start = process.hrtime.bigint();
    const sponge = SpongeBlob.init();
    await sponge.absorb(fields);
    await sponge.squeeze();
    const spongeMs = msSince(start);

    // KZG path: batched cell verification + field decode (runs once per checkpoint).
    const numCells = numCellsToCoverFields(numFields);
    const cells: Uint8Array[] = [];
    const proofs: Uint8Array[] = [];
    const commitmentPerCell: Uint8Array[] = [];
    const cellIndices: number[] = [];
    for (let i = 0; i < numCells; i++) {
      const { blobIndex, cellIndex } = prefixCellPosition(i);
      cells.push(perBlobCells[blobIndex].cells[cellIndex]);
      proofs.push(perBlobCells[blobIndex].proofs[cellIndex]);
      commitmentPerCell.push(commitments[blobIndex]);
      cellIndices.push(cellIndex);
    }
    start = process.hrtime.bigint();
    const valid = await getKzg().asyncVerifyCellKzgProofBatch(commitmentPerCell, cellIndices, cells, proofs);
    const verifyMs = msSince(start);
    if (!valid) {
      throw new Error('cell verification failed');
    }
    start = process.hrtime.bigint();
    cellsToFields(cells.map(c => Buffer.from(c)));
    const decodeMs = msSince(start);

    console.log(
      `  ${numFields} fields (${numCells} cells): sponge ${spongeMs.toFixed(1)} ms | ` +
        `kzg verify ${verifyMs.toFixed(1)} ms + decode ${decodeMs.toFixed(1)} ms`,
    );
    if (numFields === MAX_CHECKPOINT_FIELDS) {
      console.log(
        `\nWorst case, ${WORST_CASE_SPENDS} spends in one full checkpoint:\n` +
          `  current path (sponge x ${WORST_CASE_SPENDS}): ${((spongeMs * WORST_CASE_SPENDS) / 1000).toFixed(1)} s\n` +
          `  KZG path (one verification, memoized): ${((verifyMs + decodeMs) / 1000).toFixed(3)} s`,
      );
    }
  }
}

function msSince(start: bigint): number {
  return Number(process.hrtime.bigint() - start) / 1e6;
}

await main();
