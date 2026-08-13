import { getSponsoredFPCInstance } from './sponsored_fpc.js';

/** Prints the canonical SponsoredFPC address — the `seed --fpc-beneficiary` value. */
async function main() {
  console.log((await getSponsoredFPCInstance()).address.toString());
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
