# Deploy a plain executor for a v5 Sky portal

The Sky withdrawal executor converts sUSDS into DAI. A migration that preserves sUSDS uses a separate `PlainWithdrawalExecutor` bound to the existing source portal.

This standalone Etherplan project deploys that executor without replacing the portal or its existing withdrawal executor. It uses the v5 executor and its 64-byte relayer payload.

Build the L1 artifacts with `./l1-contracts/bootstrap.sh build`. Set `chainId`, `mixer`, `sUsdsPortal`, `sUsdsPortalCodeHash`, and `sUsds` in an Etherplan variable file. Plan and apply this project through Etherplan. Check `PORTAL()` and `ASSET()` before you update a historical manifest.

Set the historical Sky entry's `plainWithdrawalExecutor` to the deployed address. Set `withdrawalSubsidy` to the zero address instead of removing the field; its former value authorizes the converting executor and pays DAI. A separate compatible subsidy can be configured later. Keep the existing Sky executor for unstaking.

No wallet repin is required. The source generation uses the executor address in the historical manifest. A completed refund cannot be retried with another executor.

`main.prod.ethpvars` pins the existing production v5 Sky portal and its runtime code hash. Use workspace `prod` to load it. The public historical manifest is `https://d1ylrbyes5g693.cloudfront.net/prod.v4.json`, entry `v6-sky`. Deploy the executor before you change that entry.
