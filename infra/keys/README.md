# infra/keys — oxide's signing keys

Declares every key oxide's protocol depends on, and creates the ones that can be KMS keys today,
using the shared modules from the [`kms`](https://github.com/aztec-labs-eng/kms) platform repo.

Nothing here has been applied. One key is wired end to end and the rest are inventory pending the
work named under [Adoption](#adoption).

## Where the terraform is

This directory holds the manifests and this document. The root that consumes them — `main.tf`,
`variables.tf`, `outputs.tf`, `providers.tf`, `versions.tf` and `validate.sh` — lands once the kms
repo cuts a release and `kms_ref` can be stamped at a tag that exists. Until then it lives on
`rq/kms-key-registry-tf`, which is worth reading alongside this: it is what decides how a manifest
entry becomes a key, and `validate.sh` is what proves the manifests are complete.

The manifests are useful before any of that. They are the inventory the drift check and the
ownership review read, and they are already measured against the platform's rules.

## Why this is a separate root

Both reasons are about blast radius rather than tidiness:

- **Separate state.** A signing key must outlive a mistake in the surrounding infra. Sharing
  `bootstrap`'s state file means a `terraform destroy` there schedules the key for deletion —
  survivable inside KMS's 7–30 day window, but not a risk worth carrying for one extra apply.
- **Separate lifecycle.** Keys change rarely; the substrate changes often. Keeping them apart means
  routine infra work never re-plans a key.

It is still the same *layer* as `bootstrap`: hand-run, SSO-admin, never CI.

## Why the modules are sourced, not vendored

The manifest (`envs/<env>.keys.yaml`) is ours. The **rules** it must satisfy live in the platform's
`registry` module, which we source by git ref rather than copy. If we vendored it we could delete
the line requiring an expiry on a raw-key exception and our plan would go green — which is the same
as having no bar at all.

The ref is pinned so a rule change arrives as a reviewed bump rather than mid-apply. A new rule
failing the plan after a bump is the module working correctly, not a breakage.

## The manifest is an inventory, not a build list

An entry with a `provision:` block is created here. An entry **without** one is declared so the key
is accounted for — a key another repo owns, one that cannot be a KMS key, or one nobody owns. That
matters because the platform's `registry-drift.py` diffs live KMS keys against this file, and *a
signing key that exists in an account but not in the manifest is a finding*. A declared entry with
no `aws:` block is reported unmapped, which is the onboarding worklist rather than a failure.

Each manifest ends with an **absent on purpose** block. An inventory is only readable as complete if
its omissions are stated, so anything a reader might expect and not find is named there with the
reason.

Pool / subsidy-manager ownership is deliberately not an entry: it is a Safe, not a key in any tier,
so there is nothing to custody. The registry models a Safe as a *property of a key* —
`two_person_rule: safe` — never as a key itself. `OXIDE_OWNER` just names its address at deploy time.

## Which keys an environment has

Not a per-file decision. It follows from the capability table in
`yarn-project/deploy-lib/src/env_profile.ts`, and `validate.sh` reads that table rather than trusting
the manifests to agree with it:

| Profile flag | dev | staging | prod | Consequence for keys |
|---|---|---|---|---|
| `deploysAccountAbstraction` | ✓ | ✓ | ✗ | prod stages no account-service, so `domain-owner`, `paymaster-signer` and `bundler` have no reader there |
| `requiresRelayer` | ✓ | ✓ | ✗ | prod launches no relayer host, so no per-version `relayer-key` is ever written |
| `feePayment` | sponsored | sponsored | fee-juice | prod is the only environment that bridges fee juice, so the only one with claim secrets |
| `doesEns` | ✓ | ✓ | ✗ | the deployer wears no ENS-owner hat on prod |

dev and staging carry 12 entries, prod 10. Two consequences are easy to miss:

- **Five prod Secrets Manager slots have no reader at all.** The bootstrap root creates all twelve
  slots on every environment with no conditional, and `infra/scripts/seed-secrets.sh` prompts for all
  twelve — despite a header comment claiming it skips the AA ones on prod. It contains no such
  conditional. Those five should be deleted along with their prompts, not migrated.
- **Two prod-only key classes exist that no test environment exercises.** The fee-juice claim
  secrets are written for the first time on mainnet.

## Tiers, and which keys can ever be KMS keys

| Tier | Meaning | Entries |
|---|---|---|
| `kms` | KMS holds it; the private half never exists in a process | `deployer`, `tee-registrar`, `resolver-record-owner`, `domain-owner`, `paymaster-signer`, `bundler`, `relayer` |
| `kms-wrapped` | KMS structurally cannot hold it; envelope encryption and a custody tier are the whole of the gain | `resolver-circuit`, `l2-operator-account`, `l2-resolver-account`, `fee-juice-claim` |
| `enclave-only` | nobody holds it, by design | `enclave-signing`, `enclave-hpke` |

The `kms-wrapped` entries are not deferred work — each is blocked by arithmetic, and the registry
makes the claim checkable by requiring a `wrap_reason` of `unsupported-curve` or
`unsupported-operation` and rejecting a scheme that contradicts it:

- `resolver-circuit` — the resolver multiplies this scalar by a public daily tweak
  (`privateKeyTweakMul` in `yarn-project/resolver-lib/src/resolution.ts`) before the ECDH step. KMS
  offers sign and decrypt and no scalar arithmetic. Confirmed still true after the circuit
  simplification in #404, which renamed the helper and left the tweak in place.
- `l2-*-account` — Aztec L2 accounts are Schnorr over Grumpkin, which is not on KMS's curve list.
- `fee-juice-claim` — a bearer preimage. Claiming requires handing the value to a caller, and KMS
  has no operation that reveals a stored value.

## Adoption

Only the deployer can be *used* the moment it is created: `forge script --aws` is built into Foundry
1.4.1 and needs no package. Every other `kms` entry hands its key to viem, so it waits on
`@aztec-labs-eng/kms-signer` being published — which has never happened, because the kms repo's
`publish.yml` has never run.

In the order the work actually unblocks:

1. **Apply this root.** Needs `github_oidc_provider_arn` from the bootstrap output, and a
   `kms_ref` tag that exists — `main.tf` currently pins `v0.1.0`, which has not been cut.
2. **Move the deploy to `forge script --aws`** with `AWS_KMS_KEY_ID`, and delete
   `yarn-project/scripts/src/deploy/keystore.ts`. Package-free; this is the whole of phase one.
3. **Publish `kms-signer`**, then swap the consumers. Each is a single seam:
   - `tee-registrar` — `yarn-project/tee-registrar/src/registrar_handler.ts` sets
     `process.env.L1_PRIVATE_KEY` from Secrets Manager. This is the **only slot in the estate a
     service role reads at runtime**, so migrating it retires that read. Nothing about it is
     contested and its blast radius is gas, which makes it the cleanest end state in the inventory —
     it is simply not the unblocked one.
   - `domain-owner` — `yarn-project/account-service/src/services/domain/config.ts` builds the account
     once and the service only ever calls `.signTypedData` and `.address`, so a KMS account drops in
     unchanged.
   - `resolver-record-owner` — blocked on the contested resolver custody question, not on code.
4. **`relayer` needs new code, not a package.** `SIGNER_BACKENDS` in
   `yarn-project/oxide-relayer/src/cli/config.ts` is `['env', 'keystore']`; a `kms` backend has to
   exist first. Third-party operators keep their own keys either way.
5. **`paymaster-signer` and `bundler` are never migrated.** The AA stack moves to Pimlico, which
   deletes them. Their entries stay so the inventory records that as a decision.

The three `kms-wrapped` classes need owners, expiry review and standing monitoring rather than a
migration. Their `expiry` fields fail the plan once passed, which is the mechanism that forces the
review.

## Validating

```sh
./validate.sh                        # coverage + rules
./validate.sh --coverage-only        # no terraform needed
KMS_LOCAL=~/src/kms ./validate.sh    # rules without git access to the private repo
```

Two phases, neither touching AWS:

- **coverage** — every piece of key material in the repo is declared in the manifests of exactly the
  environments that hold it. Slots are discovered from `infra/bootstrap/main.tf` and
  `infra/modules/tee-fleet/main.tf`, version-scoped SecureStrings from
  `yarn-project/deploy-lib/src/state.ts`, and the per-environment predicates from
  `env_profile.ts` — so a new key slot, a manifest omission, an over-declaration, or a profile flag
  flipping all fail the check. Slots that are provider credentials rather than key material are
  listed explicitly, because "no manifest entry" must not be able to mean two different things.
- **rules** — plans the platform's `registry` module against each manifest. The module declares no
  providers and creates no infrastructure, so this needs no credentials.

Both phases were mutation-tested rather than inspected. Coverage: a new `-key` slot in the bootstrap
root, prod dropping `tee-registrar`, prod declaring a `relayer` it cannot have, prod's profile
flipping `deploysAccountAbstraction` to true, and a fourth SecureString write site appearing in
`state.ts` — each produces a named failure. Rules: a dropped `signs` field, a `wrap_reason` that is
not a structural blocker, a passed expiry, a dropped `two_person_rule` on a governance key, and a
KMS-native curve claimed as unsupported — each fails the plan.

## Applying

`bootstrap` must run first — this root needs its GitHub OIDC provider ARN.

```sh
AWS_PROFILE=oxide-dev terraform init
AWS_PROFILE=oxide-dev terraform apply \
  -var-file=../bootstrap/envs/dev.tfvars \
  -var="github_oidc_provider_arn=$(cd ../bootstrap && terraform output -raw github_oidc_provider_arn)"
```

The provider's `allowed_account_ids` refuses to apply against the wrong account.

For prod, also pass `human_signer_role_arns`: prod deploys run from a laptop, so the key policy's
step-up-gated `AllowSignByHumans` statement is the only path to signing. This root tightens the
platform's requirement, which mandates a human path for A2 keys, to cover **every** prod key.

The prod deployer carries no `policy_file`, and the registry does not ask for one because there is no
CI principal to bound. It signs through `forge script --aws`, which never loads `AZTEC_SIGN_POLICY` —
so value caps and destination allowlists have no enforcement path on that key. What does reach it is
the key policy, the step-up condition, and the renounce assertion in the deploy script.

## After applying

The key ARN and its derived Ethereum address are published to
`/oxide/<env>/keys/<id>/{arn,address}` — non-secret, so SSM rather than Secrets Manager. The deploy
reads the ARN into `AWS_KMS_KEY_ID` for `forge script --aws`, and the address is what
`OXIDE_DEPLOYER` should be set to.

## Known gaps

- **Not applied anywhere.** The manifests pass the registry's rules and the rules were confirmed to
  bite, but no key has been created and nothing has been signed.
- **`kms_ref` points at an uncut tag.** `v0.1.0` does not exist in the kms repo yet.
- **prod's account id is still a placeholder** in `../bootstrap/envs/prod.tfvars`, as is
  `l1_owner_address`.
- **`human_step_up_mechanism` is unverified against the live tenant.** It defaults to
  `principal-tag` because AWS does not populate `aws:MultiFactorAuthPresent` for IAM Identity Center
  principals, so `iam-mfa` would emit a statement that never matches. A session tag that is never
  populated also fails closed — confirm the attribute is really set before a key that matters
  depends on it.
- **No CI plan job.** `infra-bootstrap.yml` runs fmt/validate/plan for the bootstrap root; this root
  has no equivalent, because CI reaching the private `kms` repo for the module source is a credential
  decision rather than a workflow edit. `validate.sh --coverage-only` needs neither and could run
  today.
- **`domain-owner` on prod has no `aws:` block**, so drift reports it unmapped rather than checking
  it. Obsidion's account and alias need confirming first.
