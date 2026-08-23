import { getSponsoredFPCInstance } from './sponsored_fpc.js';

async function main() {
  console.log((await getSponsoredFPCInstance()).address.toString());
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
