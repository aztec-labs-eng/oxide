import { FIELDS_PER_BLOB } from '@aztec/constants';
import { Fr } from '@aztec/foundation/curves/bn254';

// EIP-4844 / EIP-7594 sizes. These match the constants exported by `@crate-crypto/node-eth-kzg`; they are duplicated
// here so that schema code does not have to load the native module.
export const KZG_BYTES_PER_COMMITMENT = 48;
export const KZG_BYTES_PER_CELL_PROOF = 48;
export const KZG_BYTES_PER_CELL = 2048;

/** Number of 32-byte field elements carried by one cell. */
export const FIELDS_PER_CELL = KZG_BYTES_PER_CELL / Fr.SIZE_IN_BYTES;

/**
 * Number of cells that carry original blob data. EIP-7594 extends each blob to 128 cells, and the code is systematic:
 * cells [0, 64) contain the blob's 4096 field elements verbatim and in order. Cells [64, 128) carry parity data and
 * are never used here.
 */
export const DATA_CELLS_PER_BLOB = FIELDS_PER_BLOB / FIELDS_PER_CELL;

/** Position of one prefix cell inside the checkpoint's blob sequence. */
export interface CellPosition {
  /** Index of the blob within the checkpoint. */
  blobIndex: number;
  /** Cell index within that blob, in [0, DATA_CELLS_PER_BLOB). */
  cellIndex: number;
}

/**
 * Maps the index of a cell in the checkpoint-wide prefix to its blob and in-blob cell index. The prefix orders cells
 * as blob 0 cells 0..63, then blob 1 cells 0..63, and so on.
 */
export function prefixCellPosition(prefixCellIndex: number): CellPosition {
  return {
    blobIndex: Math.floor(prefixCellIndex / DATA_CELLS_PER_BLOB),
    cellIndex: prefixCellIndex % DATA_CELLS_PER_BLOB,
  };
}

/**
 * Decodes the concatenated bytes of contiguous data cells into field elements. Throws if a 32-byte chunk is not a
 * canonical BN254 field element. All protocol-encoded blob fields are BN254 field elements, so a non-canonical chunk
 * means the bytes are not a protocol blob stream.
 */
export function cellsToFields(cells: Buffer[]): Fr[] {
  const fields: Fr[] = [];
  for (const cell of cells) {
    if (cell.length !== KZG_BYTES_PER_CELL) {
      throw new Error(`Cell has ${cell.length} bytes, expected ${KZG_BYTES_PER_CELL}`);
    }
    for (let offset = 0; offset < cell.length; offset += Fr.SIZE_IN_BYTES) {
      fields.push(Fr.fromBuffer(cell.subarray(offset, offset + Fr.SIZE_IN_BYTES)));
    }
  }
  return fields;
}

/** Returns the number of prefix cells needed to cover the first `numFields` fields of the checkpoint stream. */
export function numCellsToCoverFields(numFields: number): number {
  return Math.ceil(numFields / FIELDS_PER_CELL);
}
