# Name stack workflow

The [deployment guide](name-stack-deployment.md) describes the
[GitHub workflow](../.github/workflows/name-stack-deploy.yml). Dispatch it
with a stable `namestack_id`, the core and operations `{path, sha256}`
references, and one of `plan`, `bootstrap`, `provision`, `verify`, or
`activate`. The core receipt references the target. The workflow checks all
three records and live chain state.

Portal, token, Aztec Registry, OperationExecutor, and Broadcaster addresses
come from those verified receipts. Contract bytecode and resolver proof pins
come from built or checked-in artifacts. A checked-in Etherplan profile for
the environment and name-stack ID supplies reviewed owner, economics, and
AccountFactory creation-proof pins. Terraform supplies service defaults
and creates the resolver secret containers. SSM deployment inputs, with the
name-stack ID as the stack, supply site-specific settings and secret values. It does not supply copied bridge
addresses or an operator-authored name-stack spec.

The provision stage publishes a verified name-stack receipt containing the
upstream references, deployed contract addresses, public gateway URL,
image and proof pins, Terraform outputs, plan references, and live checks.
The workflow artifact contains `name-stack-output.json` and
`provisioned-ref.json`; `current.json` points to that receipt after successful
verification. Activation publishes a second receipt referencing the exact
provisioned and relayer receipts.

The three Etherplan projects share the `environment__namestack_id` workspace
and keep separate state and journals. Resolver foundation and runtime use
`resolver/<environment>/<namestack_id>/<root>/terraform.tfstate`. Bootstrap
is an explicit stage for a fresh database. Provision leaves
`NameRegistry.resolver` unchanged. Activation follows external proof and
funded-deposit checks with a compatible verified relayer.
