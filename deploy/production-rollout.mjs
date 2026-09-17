#!/usr/bin/env node
import { main } from "./staging-rollout.mjs";
main(process.argv.slice(2), "prod").catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
