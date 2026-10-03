# Deployment input ownership

[`env.json`](env.json) describes values that the manual seeder can write to
`/oxide/<environment>/deploy/...` in SSM. Deployment workflows **read** those
parameters; they do not run the seeder. An entry's group names the unit that
uses it. `environment` holds inputs shared by several units. The `stack` field
has a different meaning: `seed_env.mjs <env> --stack <id>` seeds only entries
whose `stack` matches that ID's kind. Entries without `stack` are seeded at the
environment path. The loader can still read a unit override of any input and
can fall back to an environment value, including for entries marked `stack`.
Grouping does not change those rules. In particular, marking a signer or
database credential `stack` does not yet require a separate value for each
unit ID.

The file is therefore **not** a list of every variable a deployment needs.
Terraform writes its eight root outputs to SSM from
[`deploy_parameters.tf`](deploy_parameters.tf); account, Region, zone, domain,
and chain live in `deployments/environments/<environment>.json`; bridge policy
lives in `deployments/seeds/<environment>/<bridge-id>.json`; receipts supply
deployed contract identities. SSM is needed for secrets and for inputs chosen
outside a code change. Secrets Manager holds runtime copies of some SSM inputs
for relayer, resolver, and registrar; the deploy jobs copy them there when
seeding runtime secrets.

## Review by unit

“Keep” describes the current reason for SSM. “Move” and “derive” are proposed
source-of-truth cleanups; the current workflows still load those names from
SSM. A value's being public does not by itself make SSM wrong, but a fixed
deployment choice is easier to review alongside the code and the unit seed.

### Shared environment

| Inputs | Assessment |
| --- | --- |
| `L1_RPC_URL`, `AZTEC_NODE_API_KEY` | Keep in SSM. The L1 URL may contain a provider credential; the API key is a secret. These are shared connection credentials that can change without changing a unit's contract identity. |
| `L1_VERIFICATION_RPC_URL`, `AZTEC_NODE_URL` | Keep as environment endpoints for now. `AZTEC_NODE_URL` already has a literal dev URL in the catalog; move that public default to the checked-in environment facts if the endpoint is meant to be reviewed with each deployment. |
| `L1_DEPLOYER_PRIVATE_KEY`, `L2_DEPLOYER_SECRET`, `PORTAL_OWNER_KEYSTORE_JSON`, `PORTAL_OWNER_KEYSTORE_PASSWORD` | Keep in SSM SecureString. The seeder generates these signing identities; the owner keystore and password form one logical entry. |
| `L1_DEPLOYERS`, `PORTAL_OWNER` | Public addresses/policy. They are operator supplied today and used by multiple jobs. Consider checked-in environment deployment policy once their relationship to the generated keys and any external signers is explicit. Do not infer either address from a key without checking that policy. |

### Bridge

| Inputs | Assessment |
| --- | --- |
| `CORE_CLAIM_FPC_PASSWORD_HASH` | Keep generated in SSM SecureString under the current contract, because the seeder produces it and core preparation reads it. Review whether the hash itself must be secret before changing its storage type. |
| `CORE_CLAIM_FPC_CLASS_ID` | Move to reviewed bridge deployment config or a pinned artifact reference. `prepare_core_inputs.mjs` needs this class ID, but it is a public artifact choice, not an operator credential. |
| `CORE_MAX_SPEND_WEI` | Move to reviewed deployment policy if the limit is part of a release decision; currently Etherplan reads it from SSM. |
| `CORE_TOKEN_NAME`, `CORE_TOKEN_SYMBOL`, `CORE_TOKEN_DECIMALS` | Move to the checked-in bridge seed or adjacent bridge config. They describe the token deployed for a bridge ID, so an environment-wide mutable SSM value obscures which token a revision intended to deploy. |
| `CORE_AZTEC_LOCAL` | Remove from the catalog after the core deploy command supplies its live-network value directly. The catalog currently seeds the fixed value `false`; it is a mode switch, not an environment choice. |

### Fleet / registrar

| Inputs | Assessment |
| --- | --- |
| `REGISTRAR_L1_RPC_URL`, `REGISTRAR_AZTEC_NODE_URL`, `REGISTRAR_AZTEC_NODE_API_KEY` | Keep as optional override names while the registrar runtime secret writer expects them. Their `default` fields read the corresponding shared environment inputs, so a separate SSM value is unnecessary unless this fleet uses another endpoint or credential. |
| `REGISTRAR_L1_PRIVATE_KEY`, `REGISTRAR_AZTEC_OPERATOR_SECRET`, `REGISTRAR_AZTEC_OPERATOR_SALT` | Keep generated per fleet ID in SSM SecureString. The deploy job then writes them into the registrar's runtime secret. A live fleet needs its own funded identities. |

### Relayer

| Inputs | Assessment |
| --- | --- |
| `RELAYER_L1_RPC_URL`, `RELAYER_AZTEC_NODE_URL`, `RELAYER_AZTEC_NODE_API_KEY` | Keep as optional overrides of shared endpoints and credentials. The deploy job copies the resolved values to Secrets Manager; no separate SSM value is needed when the shared input is suitable. |
| `RELAYER_L1_PRIVATE_KEY` | Keep generated per relayer ID in SSM SecureString and copied to its runtime secret. Each live relayer needs a funded signer. |
| `RELAYER_AMI_ID` | Keep an explicit image choice, but pin it in a reviewed release/config record if relayer deployments must be reproducible from Git. It is not a secret or a Terraform root output. |
| `RELAYER_AZTEC_API_KEY_ENABLED` | Candidate for removal of the seeded `false`: `relayer.ts` already defaults to `false`. Retain a way to select `true` if a relayer actually needs it, and update both deploy and activate jobs before removing the required SSM load. |
| `RELAYER_ALLOW_UNPROFITABLE`, `RELAYER_DEPLOYMENT_ENV_MANIFEST_URL` | Keep as optional operational overrides. The former defaults to `false` in code and is restricted to dev; the latter is an optional external HTTPS manifest source. Missing SSM values are allowed. |

### Name stack / resolver

| Inputs | Assessment |
| --- | --- |
| `NAME_STACK_OWNER`, `NAME_STACK_OWNER_KEYSTORE_JSON`, `NAME_STACK_OWNER_KEYSTORE_PASSWORD` | Keep the override mechanism. They default to the shared Portal owner and its keystore, so a separate SSM value is needed only when a name stack uses a different owner. The keystore pair must remain secret. |
| `NAME_STACK_MAX_SPEND_WEI` | Move to reviewed deployment policy if the limit should be tied to the name stack's deployment. Etherplan currently reads it from SSM. |
| `RESOLVER_DB_ENGINE_VERSION`, `RESOLVER_VALKEY_ENGINE_VERSION` | Move to checked-in resolver infrastructure pins. Engine versions are versioned deployment choices, and the workflow currently loads them from SSM before preparing Terraform variables. |
| `RESOLVER_ZONE_ID` | Derive from `deployments/environments/<environment>.json.hostedZoneId`. The same zone ID is already checked in; a second manually seeded SSM copy can disagree with it. |
| `RESOLVER_PUBLIC_DOMAIN`, `RESOLVER_ORIGIN_DOMAIN` | Derive from the name stack ID and checked-in environment domain once the hostname convention is made explicit in code. They are currently manual, per-name-stack SSM inputs; Terraform uses them for DNS and CloudFront. |
| `RESOLVER_SDN_URL` | Keep as an environment service endpoint for now. Move it to checked-in environment config if it is intended to be a reviewed, stable choice. |
| `RESOLVER_WATCHER_SCAN_FLOOR_BLOCK` | Keep an explicit per-name-stack deployment decision. It sets the initial watcher cursor, so deriving a new value on every run could skip old events. Record the reviewed block with that unit. |
| `RESOLVER_L1_RPC_URL`, `RESOLVER_AZTEC_NODE_URL`, `RESOLVER_AZTEC_NODE_API_KEY` | Keep as optional overrides of the shared inputs. The deploy job copies the resolved values to runtime secrets; separate SSM values are needed only for a resolver-specific endpoint or credential. |
| `RESOLVER_PRIVATE_KEY`, `RESOLVER_L2_ACCOUNT_SECRET`, `RESOLVER_L2_ACCOUNT_SALT`, `RESOLVER_DB_APP` | Keep generated per name stack ID in SSM SecureString and copied to runtime secrets. The watcher account must be deployed and funded before use. |

### Deployment composition

| Input | Assessment |
| --- | --- |
| `DEPLOYMENT_MIN_RELAYER_BALANCE_WEI` | Keep only as an optional override. `compose_deployment.ts` already has a default; no SSM parameter is needed when that default is right. A checked-in policy would make a nondefault threshold easier to review. |

There is no `channel` group because no channel-specific input is seeded by this
catalog today. The channel workflow uses the shared environment inputs and
checked-in chain facts. The next cleanup should change each producer and
consumer together: deleting a catalog entry alone would leave workflow loads
and their SSM dependencies in place.
