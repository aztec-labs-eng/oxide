# L1 observer

The L1 observer runs every five minutes in AWS Lambda. It reads the deployment environment manifest and publishes protocol statistics from one L1 block.

The observer publishes these portal balance metrics:

- `oxide.l1_observer.portal_escrow_balance` is the sum of the underlying ERC-20 balance in each unique portal address from every current and historical manifest entry.
- `oxide.l1_observer.active_portal_escrow_balance` is the balance in portals that are current in at least one manifest version.
- `oxide.l1_observer.retired_portal_escrow_balance` is the balance in historical portals that are not current in any manifest version.

The portal balance metrics exclude unswept SIPA balances, subsidy-manager reserves, and FPC-funder balances. They include unreleased processor and prover tips and direct transfers of the underlying token to a portal. The observer reads the token symbol and decimals from the ERC-20 contract. It uses the token address if the contract does not return a valid symbol. It reports balances smaller than 0.000001 token as zero.

`oxide.l1_observer.sipa.deployed` is the number of clone deployments through the permanent SIPA factory. It includes deposit SIPAs, registration SIPAs, and clones of other implementations because factory deployment is permissionless. It excludes counterfactual SIPAs that were resolved or funded but not deployed. The observer derives the count from the factory account nonce after it subtracts the factory's initial nonce and its two implementation deployments.

`oxide.l1_observer.account.deployed` is the number of account clones deployed through the account factory. The observer derives the count from the factory account nonce after it subtracts the factory's initial nonce and its implementation deployment.

The observer also publishes current protocol funding and status:

- `oxide.l1_observer.portal.frozen` is the number of current portals with `$frozen()` set.
- `oxide.l1_observer.deposit_subsidy.balance` and `oxide.l1_observer.withdrawal_subsidy.balance` are the total portal-token balances held by current subsidy managers.
- `oxide.l1_observer.fpc_funder.balance` and `oxide.l1_observer.fpc_funder.bounty` are the total input-token balance and currently quoted caller bounty from current FPC funders.

The observer scans finalized L1 logs and publishes cumulative deposit, withdrawal, tip-release, and registration counts and token amounts. The first invocation starts at the latest finalized block and does not backfill earlier events. One SSM parameter stores the last processed finalized block, cumulative totals, and known registration controllers. Each invocation scans at most 2,000 blocks, so it catches up over multiple runs after a long outage.

The Lambda reads `OXIDE_L1_OBSERVER_L1_RPC_SECRET_ID` from AWS Secrets Manager. It reads `OXIDE_DEPLOYMENT_ENV_MANIFEST_URL` on each invocation. `OXIDE_L1_OBSERVER_STATE_PARAMETER` identifies its runtime SSM state. `OXIDE_L1_OBSERVER_VERSION` identifies the deployed image in telemetry.
