// Fills `$CRS_PATH` with the Barretenberg reference strings that the refund proofs need. The artifact build runs it
// once, so a test run never downloads them.
import { Barretenberg } from '@aztec/bb.js';

if (!process.env.CRS_PATH) {
  throw new Error('Set CRS_PATH to the directory to fill');
}
await Barretenberg.initSingleton();
await Barretenberg.destroySingleton();
console.log(`Barretenberg reference strings are in ${process.env.CRS_PATH}`);
