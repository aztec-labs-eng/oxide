// Fills `$CRS_PATH` with the Barretenberg reference strings that the refund proofs need. Staging copies them into the
// artifact, so a test run never downloads them. The native prover reads them from `$CRS_PATH`.
import { Crs, GrumpkinCrs } from '@aztec-foundation/bb.js';

/** BN254 points: enough for every refund circuit. bb.js uses the same default size. */
const BN254_POINTS = 2 ** 19;
const GRUMPKIN_POINTS = 2 ** 16;

const crsPath = process.env.CRS_PATH;
if (!crsPath) {
  throw new Error('Set CRS_PATH to the directory to fill');
}
await Crs.new(BN254_POINTS, crsPath);
await GrumpkinCrs.new(GRUMPKIN_POINTS, crsPath);
console.log(`Barretenberg reference strings are in ${crsPath}`);
