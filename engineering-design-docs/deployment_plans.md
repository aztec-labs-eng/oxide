# Desired state and saved plans

The desired-state file fixes the intended deployment. The planner resolves contract identities and service inputs, reads their current state, and lists the change for every resource. An apply uses a saved plan. It does not choose new inputs from command-line overrides.

## Artifact preparation

A new enclave build needs predicted L1 and L2 addresses, but those contracts need not exist yet. On a cache miss, first save and apply an artifact target plan. This plan permits immutable artifact publication only. It binds the source snapshot, build recipes, portal context, account, region and destination repositories. Read back the winning cache entry and check the stored artifacts after publication.

Then create the deployment plan. Its Terraform variables contain the actual EIF key, digest, measured PCR0 and service image digests. Terraform can compute new resource IDs during apply; an unknown external image digest is not a Terraform output. Do not use a placeholder for such an input. A full plan can list a blocked resource, but apply must refuse selected resources whose inputs are unresolved.

A cache hit can skip preparation. Later outputs, such as the wallet profile snapshot, can require another preparation plan. The workflow does not promise that every change needs the same number of plans.

## Local command flow

Run the desired-state CLI from a reviewed local checkout. The obsolete seed/version dispatch workflow is removed. Build the Oxide deployment packages with `deploy/build.sh`. Build the frontend checkout at the revision declared in desired state. Set the two AWS profiles through SSO: one for Oxide and one for the wallet registration owner's KMS key. The frontend checkout must have no tracked changes. The account API Terraform root is read from Git objects at the declared wallet commit, including its provider lockfile and templates. Local and ignored Terraform files cannot change this root.

Use the same desired file and checkout for each command. The example below uses the proposed staging v10 file. It is not ready for a live apply until its frontend revision is committed, the compatibility work is complete, and the bootstrap IAM change and required imports are applied.

```sh
deploy/deploy plan --env staging --file deployments/staging.json --profile oxide-staging --frontend-profile zkmoney-staging --frontend-checkout /path/to/wallet --target artifacts --out .deploy-plans/artifacts.json
deploy/deploy apply --env staging --profile oxide-staging --frontend-profile zkmoney-staging --frontend-checkout /path/to/wallet --plan .deploy-plans/artifacts.json
```

Then save a new plan without `--target artifacts` and inspect the complete resource delta and each Terraform `review.txt`. Apply that saved plan. Create a separate plan with `--operation approve-pcr0` before `action approve-pcr0`. Follow with separate `publish`, `cutover`, `fund` and `frontend` plans. Use `publish --plan`, `action cutover --plan`, `action fund --plan` and `frontend --plan` for their applies. Each plan includes its dependency closure; an incomplete dependency from another operation blocks the apply.

Keep the JSON plan and its adjacent `.files` directory together at their original local paths. The saved Terraform binaries currently contain those local paths. Treat the directory as private: Terraform binary plans and their full JSON review can contain sensitive values from imported legacy state. Do not commit or publish plan files. `.deploy-plans/` is excluded from Git.

The environment apply lock has no automatic expiry. A lost remote-command response retains the lock. Inspect the process, SSM commands and frontend workflow before removing it from `s3://oxide-infra-tfstate-<account>/oxide-infra/<environment>/desired/apply.tflock`. Use the saved plan digest in the lock to find the operation. A partial Terraform apply requires a new residual plan.

## Review and stale state

A saved plan binds the desired document, deployment implementation, resolved inputs, dependency graph and observed state. `--target` selects a resource or group and includes its dependencies. It does not bypass validation of the rest of the desired graph.

For an individual chain resource, apply accepts its observed baseline or its exact intended completed state. This permits recovery after a lost successful transaction response. A provider must prove completion from the relevant chain reads; a completion record alone is insufficient. An external resource must retain its checked identity. Moving balances, nonces and instance counts need condition checks rather than equality with an old sample.

For Terraform, save the binary plan and its JSON review output, then apply that binary without new planning arguments. Bind the provider and configuration versions and the resolved bootstrap handles. A partial Terraform failure requires a new saved residual plan. Do not silently replan during apply, replay a stale binary, or classify all partial Terraform states as failed legacy imports.

## Ownership and services

The version root owns that version's fleet resources, and its relayer host when the label declares a relayer. A separate environment root owns the service host, IP association and gateway Lambda. Bootstrap owns the IP allocation and gateway API. Bootstrap resources remain external. Existing resources must be imported before these roots manage them.

The account service, resolver watcher and gateway have separate desired configurations and deltas. Watcher and gateway use the same resolved resolver image digest. Host configuration uses a pinned payload; image builds and AWS resource creation are separate from its execution. Read back the container digest, configuration and health after a rollout. Serialize shared service rollout and resolver cutover for cooperating deployers, and retain the prior configuration for recovery. An environment lock does not stop changes made by another tool.

## Publication and retirement

Keep Oxide manifest publication, resolver cutover, wallet profile promotion, frontend and proxy publication, and browser acceptance checks distinct. Build the frontend against a validated profile snapshot and record its digest. A source commit and a mutable profile URL do not identify the complete frontend input.

Absence from the desired file means retain. Explicit retirement needs proof of resource ownership, replacement routing and the chosen settlement or refund outcome before a destroy plan is saved. An external label needs an explicit ownership transition before destruction. Keep historical manifest entries while wallets need them for migration. The existing routing and manifest guards do not prove settlement.

## Frontend protocol compatibility

A frontend revision must use the same token and SIPA broadcaster classes as the proposed Oxide graph. The wallet's existing vendor pin can lag behind its public profile. Check artifact classes, not only the profile addresses. The preflight also checks the public account service authority and the complete live ClaimFPC configuration before a chain apply.

The recovery commitment helper lives in `@oxide/oxide-lib/sipa_recovery.js`. The resolver re-exports this helper. Wallet code can use it without loading the resolver's native secp256k1 module. Recovery commitments bind the shared secret to the user's L1 account; they are not recovery EOA addresses.

## Implementation status

The L1 and L2 identity functions and enclave artifact cache are implemented. The saved-plan model, provider adapters, expanded Terraform ownership, actions, publication and zk.money workflows are implemented. Full deployment rehearsals and the final staging inputs are still incomplete. This document records the reviewed target behavior and must be updated with the completed command flow.

## Canonical staging rollout

The [staging wallet rollout plan](staging_wallet_rollout.md) describes adoption of the current deployment and a later minimal protocol upgrade at `wallet.staging.zk.money`. It preserves existing user identities and distinguishes required framework extensions from current generation-only behavior. Use that plan for the canonical host; the fresh-registry example below remains an isolated test deployment.

## Separate registry generations

A managed environment generation creates a separate NameRegistry, account factory, account metadata registry, name portal, SIPA factory, resolver and registration controller. The generation name is part of each deployment salt. A published generation must keep its contract addresses. Change the generation name when these identities must change. Existing manifest entries retain their old registry and service addresses.

Staging uses generation `fresh` for new test accounts. The bootstrap creates a separate gateway and service-host address. The environment root uses a separate Terraform state. Resolver records and scan cursors use a PostgreSQL schema derived from the registry address. Rate limits use the same namespace in Redis. The planner checks the gateway URL against the generation bootstrap before it can publish or cut over. Existing staging registrations remain under the old registry.

## Wallet image evidence

A generation account API uses an image built by the declared wallet commit. A successful backend workflow run must publish evidence with the repository, revision, workflow, run, attempt, input hashes and image digest. The deploy planner checks this evidence against the immutable ECR tag and digest. The tag includes the workflow run and attempt. An existing image tag alone is insufficient.

If the push succeeds but evidence publication fails, rerun the workflow. The new attempt uses a new tag. Expired evidence also requires a new build. Do not issue new evidence for an existing image.

## Publication absence and host recovery

A public 403 or 404 response does not prove a generation profile or build record is absent. Read the corresponding S3 object under the selected account and expected bucket owner. Only a missing key permits initial publication. Denied access or an existing inaccessible object blocks publication.

If a host rollout fails, restore the prior unit, environment files, file modes and service enablement. Restart the prior service only if it was active before the rollout. Keep the failed deployment incomplete and inspect the host before retrying.

Local artifact builds retain the selected AWS profile. Each AWS command can refresh its role credentials after a long build. A CI job with temporary environment credentials must have a session that covers the build; those credentials cannot refresh themselves.

## Canonical production rollout

The `canonical-production` target binds Ethereum mainnet, the Oxide production account and the wallet production account to `wallet.zk.money`, `prod-v5` and the existing account API. It retains the production passkey RP `auth.zk.money`. Historical artifacts use the production CDN. A deployment without an ENS name retains empty ENS fields. Production cannot select staging destinations or enable account-service test mode.

Use `deploy/prod-adopt` before `deploy/prod-upgrade`. Both commands default to a dry run. Execution requires a sealed production bundle and current readiness evidence without blockers. Adoption permits historical artifact publication and canonical wallet publication only. Upgrade requires the completed adoption receipt and the account continuity checks. Both commands retain exact pending plans for recovery.

The wallet publisher runs from an immutable `vX.Y.Z-desired` tag. The existing Release Prod approval creates this tag after the source reaches `next`. This tag does not trigger the legacy full-product deployment. The canonical production workflow validates the request, source commit and tag, uses the production environment, and shares the production publication lock. A workflow success alone does not replace browser continuity or live settlement checks.
