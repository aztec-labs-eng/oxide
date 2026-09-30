# Sky deployment runbook

This runbook tells one operator how to add a Sky deployment to an environment that already runs the DAI deployment. The result is one new managed label in `deployments/<env>.json`, one new entry in the published manifest, one new enclave fleet for that label, and a Sky worker in the relayer that already runs for the DAI deployment. The DAI label and its manifest entry do not change.

The design is in [`yarn-project/experiments/src/sky/README.md`](../README.md). A Sky deployment is an ordinary managed label whose portal holds sUSDS. The `sky` command builds only the L1 contracts that the deploy pipeline has no shape for. The operator binds four contracts into the label as `existing` contracts with `checks`. The pipeline then builds, binds, runs and publishes everything else, as it does for the DAI label.

## Preconditions

- An AWS profile for the environment, with the permissions the deploy pipeline needs. Every pipeline command takes `--profile <aws-profile>`.
- The L1 deployer key of the environment (`l1.deployer` in `deployments/<env>.json`), with enough L1 gas token. The `sky` command signs with the same key.
- An L1 RPC URL for the environment.
- The DAI label's entry is published in the manifest. The Sky layer uses that deployment's portal and binds its FPC funder, so both must hold code on L1 before step 3.
- On mainnet, the real Sky contracts. On every other chain, no Sky contracts, because `sky deploy` deploys a test USDS, `MockSUsds` and `MockDaiUsds` itself.
- The releases that [Before you publish](#before-you-publish) names are live, or will be live before step 8.
- A built workspace. Run `./bootstrap.sh` if you have not built the repository in this checkout.

## Conventions

- Run the `./deploy/deploy` and `./deploy/observer` commands from the repository root.
- Run the `sky` commands (`yarn workspace @oxide/experiments sky ...`) from `yarn-project/`, because `yarn workspace` needs the workspace root. The repository root has no workspace. Go back to the repository root before the next `./deploy/deploy` command.
- `<env>` is `dev`, `staging` or `prod`. The desired-state file is `deployments/<env>.json`. The published manifest is the object at `manifest.key` in `manifest.bucket` of that file, and it is served at `manifest.publicUrl`.
- `<sky>` is the name you give the new label, for example `sky1`. The name must match `^[a-z][a-z0-9-]{0,30}$`.
- The `sky` command prints JSON on stdout and its notes on stderr. You can redirect stdout to a file and still read the notes.

## What the layer builds

In dependency order:

1. Off mainnet only: a test USDS token, `MockSUsds` and `MockDaiUsds`. Their setters are owner-only, and `--owner` is their owner. Mainnet takes the real Sky addresses.
2. `sUsdsPortal`: an unmodified `OxidePortal` whose underlying is sUSDS, whose FPC funding cut is zero, which holds the three refund verifiers of the environment, and whose caps are `--rate` and `--global-limit`, in sUSDS shares.
3. `skyWithdrawalExecutor`: the plain withdrawal executor of the sUSDS portal. It converts the shares of a withdrawal to DAI and pays in DAI.
4. `withdrawalSubsidy`: an unmodified `WithdrawalSubsidy` built with the DAI portal, so that it pays DAI, and with the Sky executor as its executor.
5. `skyEscrowFactory`: it deploys and runs the `SkyEscrow` of each stake and unstake. It is built against the DAI portal, the sUSDS portal and the Sky executor.
6. `multiPortalProofSubmitter`: it records the first prover on every portal in its list. `sky deploy` adds the DAI portal and the sUSDS portal to it.

The label binds four contracts: `portal` (the sUSDS portal), `plainWithdrawalExecutor` (the Sky executor), `withdrawalSubsidy` (the Sky withdrawal subsidy) and `fpcFunder` (the DAI deployment's funder). The escrow factory and the multi-portal submitter are not tuple nodes and are not in the manifest.

---

## Step 1: Run the pipeline plan and read off the environment facts

Run the plan before you add the Sky label. The plan resolves every label in the file, and it fails for a Sky label whose bound portal is not on chain yet.

```bash
./deploy/deploy plan --env <env> --profile <aws-profile> --operation converge --out /tmp/<env>-converge.json
```

The command reads `deployments/<env>.json`. Use `--file <path>` for a different file.

Read these values off the plan output, the desired-state file and the published DAI manifest entry. Each one goes into one flag of `sky predict`, `sky label` and `sky deploy`. The flags must get the same values in all three commands, because the addresses of the layer are a function of them.

| Flag                             | Value                                   | Where it comes from                                                                                             |
| -------------------------------- | --------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `--chain-id`                     | The L1 chain id                         | `l1.chainId` in the desired-state file                                                                          |
| `--dai`                          | The environment token                   | `l1.token.address` in the desired-state file. The flag defaults to mainnet DAI, so you must give it off mainnet |
| `--dai-portal`                   | The DAI deployment's portal             | The `portal` field of the DAI manifest entry, or the plan node `l1/portal/0x...` of the DAI label               |
| `--fpc-funder`                   | The DAI deployment's FPC funder         | The `fpcFunder` field of the DAI manifest entry, or the plan node `l1/fpcFunder/0x...`                          |
| `--owner`                        | The L1 deployer                         | `l1.deployer.address` in the desired-state file. The schema needs the label owner to be the deployer            |
| `--registry`                     | The Aztec registry                      | `l1.aztecRegistry.address`, and the plan node `external/aztecRegistry`                                          |
| `--rollup`                       | The rollup of the version               | The plan node `external/rollup/<digest>`, field `rollup`                                                        |
| `--rollup-version`               | The rollup version                      | The DAI label's `rollupVersion` in the desired-state file. Use the same version                                 |
| `--cert-manager`                 | The TEE certificate manager             | `l1.certManager.address`, and the plan node `external/certManager`                                              |
| `--nitro-validator`              | The TEE nitro validator                 | `l1.nitroValidator.address`, and the plan node `external/nitroValidator`                                        |
| `--price-feed`                   | The price feed                          | `l1.priceFeed.address`, and the plan node `external/priceFeed`                                                  |
| `--frozen-notes-verifier`        | The frozen-notes refund verifier        | The plan node `l1/frozenNotes/0x...`, or `frozenNotesRefundVerifier` of the DAI manifest entry                  |
| `--frozen-deposit-verifier`      | The frozen-deposit refund verifier      | The plan node `l1/frozenDeposit/0x...`, or `frozenDepositRefundVerifier` of the DAI manifest entry              |
| `--unprocessed-deposit-verifier` | The unprocessed-deposit refund verifier | The plan node `l1/unprocessedDeposit/0x...`, or `unprocessedDepositRefundVerifier` of the DAI manifest entry    |

You also choose three values that no environment holds:

| Flag               | Value                                                            |
| ------------------ | ---------------------------------------------------------------- |
| `--rate`           | The refill rate of the sUSDS portal's caps, in shares per second |
| `--global-limit`   | The ceiling of the sUSDS portal's caps, in shares                |
| `--salt-namespace` | A new salt prefix for this deployment, for example `<env>/sky-1` |

The share price only increases, so a share cap gets looser in DAI terms by about the savings rate each year.

The three refund verifiers and the FPC funder are shared with the DAI deployment on purpose. The pipeline salts a verifier and a funder by deployment environment alone, so both labels get the same contracts.

**Outcome.** The command writes the plan file `/tmp/<env>-converge.json` and the directory `/tmp/<env>-converge.json.files`. It prints one line for each resource with the action `keep`, `converge`, `read` or `BLOCKED`, and the delta of that resource. Verify that every line of the DAI label says `keep`, and that the three verifier nodes and the funder node say `keep`. If a verifier says `converge`, the environment has not built it yet. The address in the resource id is still correct, because the pipeline predicts it, so you can continue.

---

## Step 2: Predict the Sky layer

```bash
yarn workspace @oxide/experiments sky predict \
  --salt-namespace <env>/sky-1 \
  --chain-id <chain-id> \
  --dai <token> \
  --dai-portal <dai-portal> \
  --fpc-funder <dai-fpc-funder> \
  --owner <deployer> \
  --registry <registry> \
  --rollup <rollup> \
  --rollup-version <rollup-version> \
  --cert-manager <cert-manager> \
  --nitro-validator <nitro-validator> \
  --price-feed <price-feed> \
  --frozen-notes-verifier <frozen-notes-verifier> \
  --frozen-deposit-verifier <frozen-deposit-verifier> \
  --unprocessed-deposit-verifier <unprocessed-deposit-verifier> \
  --rate <shares-per-second> \
  --global-limit <shares>
```

`predict` reads no chain. It needs no RPC URL and no key.

The salt of one node is `keccak256("<salt-namespace>/<node>")`, and the address is the CREATE2 address of that salt and the node's creation code, from the canonical deterministic deployer `0x4e59b44847b379578588920cA78FbF26c0B4956C`. A node's creation code holds the addresses of the nodes before it. So a change to any flag changes the address of each node that uses that flag, and of each node after it. If you change a flag after step 5, you get a new layer, not a changed one.

Give each Sky deployment its own salt namespace. Two deployments with the same namespace and the same inputs get the same addresses, and the second `sky deploy` finds the contracts of the first one and deploys nothing.

**Outcome.** The command prints one JSON document with three fields.

- `addresses`: `sUsdsPortal`, `skyWithdrawalExecutor`, `withdrawalSubsidy`, `skyEscrowFactory` and `multiPortalProofSubmitter`, and, off mainnet, `usds`, `sUsds` and `daiUsds` as well.
- `route`: the `dai`, `usds`, `sUsds` and `daiUsds` the Sky contracts convert through. On mainnet these are the real Sky addresses. Off mainnet they are the predicted mocks.
- `salts`: the salt of each node.

On stderr it prints the notes of step 3. Verify that `route.dai` is the environment token, and, on mainnet, that `route.sUsds` is `0xa3931d71877C0E7a3148CB7Eb4463524FEc27fbD`. Keep the output. The addresses in step 3 and step 4 must be these addresses.

---

## Step 3: Deploy the Sky layer

```bash
yarn workspace @oxide/experiments sky deploy \
  --rpc-url <l1-rpc-url> \
  --private-key <l1-deployer-key> \
  <the same flags as step 2>
```

You can give the key in the `L1_DEPLOYER_PRIVATE_KEY` environment variable instead of the flag. The command compares `--chain-id` with the chain the RPC reports, and it stops if the two differ.

The command first reads the environment and stops at the first fact that is wrong:

- the rollup of `--rollup-version` from the registry, which must be `--rollup`;
- the `UNDERLYING()` of `--dai-portal`, which must be `--dai`;
- the `ROLLUP()` and `ROLLUP_VERSION()` of `--dai-portal`, which must be the rollup of `--rollup-version` and `--rollup-version`, because unstakes deposit into that portal;
- the code of `--fpc-funder`, whose code hash the label binds. This is why the DAI deployment must be on chain first.

Then it sends one CREATE2 transaction for each node of [What the layer builds](#what-the-layer-builds), in that order. A node whose predicted address already holds code is left alone. So a re-run after a failed transaction completes the layer and does not start it again.

When the signing key is `--owner`, the command also:

- off mainnet, makes `MockDaiUsds` and `MockSUsds` minters of the test USDS;
- calls `addPortal` on the multi-portal submitter for the DAI portal and for the sUSDS portal, if the submitter does not list them yet.

After that it reads every node back. It compares each node's immutables with the values it built the node with, and it stops at the first contract that disagrees.

**Outcome.** The command prints the addresses of the layer and the four `existing` entries of the label. Verify that the addresses are the addresses of step 2. Keep the output for step 4. Then do what the notes on stderr say:

- Off mainnet, grant `MockDaiUsds` minter rights on the environment token. The converter mints that token when a withdrawal of zk-sUSDS converts, and the command does not own the token. The note names the converter address and the token address.
- If the signing key is not `--owner`, the owner grants the two USDS minter rights and calls `addPortal` twice.
- Give the `skyEscrowFactory` address to the app. The app takes it from its own configuration, because the factory is not in the manifest.
- If the label sets `postDeployOwner`, transfer the multi-portal submitter to it, after the command has added the two portals. The pipeline does not manage this contract, so the pipeline does not transfer it:

  ```bash
  aztec-cast send <multiPortalProofSubmitter> "transferOwnership(address)" <postDeployOwner> \
    --rpc-url <l1-rpc-url> --private-key <l1-deployer-key>
  ```

  The mocks of the Sky route stay with `--owner`. They exist only off mainnet.

### If step 3 fails

- **The registry answers another rollup.** The command stops with `the registry answers rollup 0x... for version <n>, not --rollup 0x...`. Correct `--rollup` or `--rollup-version`. Use the rollup version of the DAI label.
- **The FPC funder or the DAI portal holds no code.** You passed the wrong address, or the DAI deployment is not on that chain. Take the `fpcFunder` and `portal` fields of the DAI manifest entry, and check that the RPC points at the environment's chain.
- **The DAI portal holds another token.** `--dai-portal` is not the portal of the DAI deployment, or `--dai` is not the environment token. Correct the flag.
- **The DAI portal is on another rollup.** The command stops with `the DAI portal 0x... is on rollup 0x... version <n>, not on rollup 0x... version <m>`. `--dai-portal` is the portal of a DAI deployment on another rollup version, or `--rollup-version` is not the DAI label's version. Correct the flag.
- **A salt namespace is reused.** The command reports no new deployment, because every predicted address already holds code. Two labels then share one layer. Never reuse a namespace. Give each Sky deployment its own, for example `<env>/sky-2`, and run step 2 again to get the new addresses.

---

## Step 4: Print the label fragment

```bash
yarn workspace @oxide/experiments sky label \
  --rpc-url <l1-rpc-url> \
  <the same flags as step 2> \
  > /tmp/sky-existing.json
```

You can give the RPC URL in the `L1_RPC_URL` environment variable instead of the flag.

`label` reads the chain but sends no transaction. It prints the same `existing` entries as step 3, so you can print them again at any time. It reads:

- the runtime code hash of each node of the layer. After step 3 every node is on chain, and `label` reads its code back. Before step 3, `label` simulates a node that is not on chain: the call runs the node's CREATE2 through a state override that makes the deployer return the runtime code it would build, at the node's own predicted address. So you can also run `label` before step 3 to review the fragment;
- the rollup of `--rollup-version` from the registry, and it fails if that rollup is not `--rollup`;
- the `UNDERLYING()` of `--dai-portal`, and it fails if that is not `--dai`;
- the `ROLLUP()` and `ROLLUP_VERSION()` of `--dai-portal`, and it fails if they are not the rollup of `--rollup-version` and `--rollup-version`;
- the code of `--fpc-funder`, whose code hash the label binds. This is why the DAI deployment must be on chain first.

These are the checks of step 3. When one fails, see [If step 3 fails](#if-step-3-fails).

**Outcome.** On stdout it prints one JSON document with an `existing` object that holds four entries: `portal`, `plainWithdrawalExecutor`, `withdrawalSubsidy` and `fpcFunder`. Each entry holds an `address` and a `codeHash`, and an entry holds a `checks` map only for the getters whose value is not what the pipeline expects. On stderr it prints the notes of step 3 and of step 5.

The pipeline merges `checks` over its own expected immutables for each node. The label's token is the `UNDERLYING()` of the bound portal, which is sUSDS, so the pipeline expects sUSDS where the real value is DAI. The fragment overrides only those getters, and the pipeline checks every other getter against the label. Verify that:

- `existing.portal.address` is the `sUsdsPortal` of step 2, and the entry has no `checks`;
- `existing.plainWithdrawalExecutor.address` is the `skyWithdrawalExecutor` of step 2, and its only check is `ASSET`, the environment token, because the relayer pays Sky operations in that token;
- `existing.withdrawalSubsidy.address` is the `withdrawalSubsidy` of step 2, and its only check is `TOKEN`, the environment token;
- `existing.fpcFunder.address` is the DAI deployment's funder. On mainnet the entry has no `checks`. Off mainnet its only check is `TESTNET_TOKEN`, the environment token;
- every `codeHash` is a 32-byte value and none is the hash of empty code.

---

## Step 5: Add the managed label to the desired-state file

Open `deployments/<env>.json` and add a new key under `labels`, named `<sky>`. Use the DAI label as the template, and copy its blocks unless this step says otherwise.

Copy from the DAI label without a change:

- `mode`, which is `"managed"`;
- `rollupVersion`, so both labels run on one rollup. It must be the `--rollup-version` of step 2;
- `aztecNodeUrl` and `aztecNodeApiKey`;
- `owner`, which must be `l1.deployer.address`;
- `claimFpc`, the whole block. Both labels must name the same L2 fee-payment contract, because the shared FPC funder pays one contract;
- `registrar`, `fleet` and, off production, `testFunding`;
- `deposits` and `pricing`. `pricing` drives the flow pricing of the bound withdrawal subsidy, so give it the values you want for Sky.

Set these differently:

- `fpcFundingCut`: set it to `"0"`. The bound sUSDS portal takes no cut.
- `caps`: set `rate` and `globalLimit` to the `--rate` and `--global-limit` of step 2, in shares. The pipeline checks the bound portal's `RATE` and `GLOBAL_LIMIT` against them.
- `operator` and `resolver`: give the Sky label its own L2 accounts. Each block needs a new secret reference and a new `salt`. Do not reuse the DAI label's salts, because the two labels would then want one L2 account.
- `relayer`: leave the block out. A label without a `relayer` block runs no relayer host and its manifest entry carries no relayer address. The relayer that already runs for the DAI deployment picks the Sky entry up from the manifest, see step 9.
- `retired`: `false`.

Paste the four entries of step 4 as the label's `existing` object:

```json
"existing": {
  "portal": { "address": "0x...", "codeHash": "0x..." },
  "plainWithdrawalExecutor": { "...": "..." },
  "withdrawalSubsidy": { "...": "..." },
  "fpcFunder": { "...": "..." }
}
```

Add a `bindingWrites` array. The pipeline treats a binding whose target is one of the label's `existing` contracts as read-only, so that an apply cannot write to a contract the label only adopts. The Sky withdrawal subsidy is bound, so its settings are read-only until the label names them. Name these four bindings:

```json
"bindingWrites": [
  "withdrawalSubsidy.setFlowPricing(Withdrawal)",
  "withdrawalSubsidy.setFlowPricing(FrozenNotesRefund)",
  "withdrawalSubsidy.setFlowPricing(FrozenDepositRefund)",
  "withdrawalSubsidy.setFlowPricing(UnprocessedDepositRefund)"
]
```

If you also set `postDeployOwner`, add `"withdrawalSubsidy.owner = <postDeployOwner>"`. Without `postDeployOwner` the subsidy already has the deployer as its owner, because `sky deploy` builds it with `--owner`, so the pipeline needs no write.

Do not change `activeLabel`. It selects the label that owns the resolver watcher, and that stays with the DAI label.

**Outcome.** The file holds one new label, and every contract it binds is on chain. Verify it with a plan in step 6. A schema error, a missing field or an unknown `bindingWrites` name makes the plan fail at once and names the field. A label value that the bound contracts do not match, for example the rollup version, the caps, the cut or `claimFpc`, makes the plan report the contract as blocked.

---

## Step 6: Plan and apply the label

```bash
./deploy/deploy plan --env <env> --profile <aws-profile> --operation converge --out /tmp/<env>-sky.json
```

Read the plan. The Sky label's lines say `converge` for the contracts and the bindings the pipeline builds, and `read` for the four bound contracts. The DAI label's lines still say `keep`.

```bash
./deploy/deploy apply --env <env> --profile <aws-profile> --plan /tmp/<env>-sky.json
```

The apply refuses the plan if the desired-state file or the implementation changed after the plan was saved. Save a new plan in that case.

The one apply builds, binds and runs everything the pipeline builds for any managed label:

- the three relation libraries and the three refund verifiers, if the environment does not hold them yet. They are shared with the DAI label;
- the operation executor, also shared;
- the deposit, registration and metadata-update SIPA implementations and their blessings, and the deposit subsidy. They are built against the sUSDS portal and hold sUSDS. The app does not use them, because a move enters the sUSDS portal through an escrow;
- the prover subsidy, against the sUSDS portal, so it holds and pays sUSDS;
- the first-prover proof submitter, against the sUSDS portal and the rollup;
- the L2 token and the Broadcaster. Their name, symbol and decimals come from the bound portal's `UNDERLYING()`, which is sUSDS;
- the sUSDS portal's `initialize`, which binds the portal to that L2 token;
- the four flow prices of the bound withdrawal subsidy, because step 5 named them in `bindingWrites`;
- the subsidy settings and the owner of each subsidy the pipeline builds;
- the enclave image, the cloud infrastructure and the enclave fleet of the label;
- the manifest entry, which is planned here but written in step 8.

For each of the four bound contracts the pipeline verifies, and never writes:

- the contract holds code;
- the runtime code hash equals the `codeHash` of the entry;
- each getter named in `checks` answers the value in `checks`;
- each other getter the pipeline expects for that node answers the value the pipeline expects.

One apply is enough although the sUSDS portal was built before the pipeline's refund verifiers. The portal's constructor stores the three verifier addresses and calls nothing on them, and the pipeline salts a verifier by deployment environment alone. So the verifier addresses are known before the verifiers exist, and the portal that was deployed in step 5 already holds the right ones.

**Outcome.** The apply prints one line for each resource, `keep` or `converge`, and ends with `Applied saved converge plan <digest>.` Verify with a second plan that every converge-phase resource of the Sky label says `keep`.

### If step 6 fails

- **The plan fails because a bound contract is not deployed.** The plan stops with `Label <sky>: the existing portal 0x... holds no code.` The label names a layer that is not on chain, for example because the file was edited before step 3, or the layer's inputs changed after step 3. Every plan of the environment fails until the layer is on chain, so run step 3 first, then plan again.
- **The plan is blocked on a bound contract.** The plan prints `BLOCKED` and `Contract 0x... differs at <getter names>, runtime code.` for one of the four `existing` nodes. The contract on chain is not the contract the fragment describes. The usual causes are a label value that differs from the layer's inputs, for example the rollup version, the caps, the cut or `claimFpc`, a flag that changed between step 3 and step 4, or a hand-edited entry. Correct the label value, or run `sky label` again with the flags you deployed with and replace the entry. If the addresses also changed, the deployed layer is a different layer: deploy the correct one under a new salt namespace, or correct the flags and start again at step 2.
- **The apply stops with "has no apply operation".** A binding of the withdrawal subsidy is read-only, because its target is a bound contract, and the label does not name it in `bindingWrites`. Add the names of step 5 to `bindingWrites`, save a new plan, and apply again.

---

## Step 7: Approve the enclave measurement

Wait until the enclave artifact of the label is built and the fleet reports its measurement. Then plan and run the `approve-pcr0` phase.

```bash
./deploy/deploy plan --env <env> --profile <aws-profile> --operation approve-pcr0 --out /tmp/<env>-pcr0.json
./deploy/deploy action approve-pcr0 --env <env> --profile <aws-profile> --plan /tmp/<env>-pcr0.json
```

The action runs four resources in order, all against the sUSDS portal and the label's fleet:

1. `approve-pcr0`: it calls `approveTeePcr0` on the sUSDS portal with the hash of the reviewed PCR0 measurement.
2. `renounce-portal`: it calls `renounceOwnership` on the sUSDS portal, which sets the owner to the zero address. This cannot be undone. After it, nobody can approve another measurement on that portal, and a new measurement needs a new label.
3. `registrar-gas`: it checks that the label's registrar address holds L1 gas token. Hosts cannot register without it.
4. `fleet-ready`: it raises the fleet floor to `fleet.minCapacity`, replaces hosts that run an old launch template, waits for the enclaves to be in service and routable, and creates the fleet alarms.

**Outcome.** The sUSDS portal approves the measurement and has no owner. The fleet serves at least `minCapacity` registered enclaves. Verify with a second `approve-pcr0` plan: every line says `keep`.

---

## Before you publish

The Sky entry is added to the manifest of an environment that already runs the DAI deployment. Make sure that these releases are live before step 8:

- **Relayers** run code that reads the payout token of a worker from the `ASSET()` of the entry's withdrawal executor, and that refreshes the manifest. The repository already contains this fix, so make sure that every relayer, the Labs relayer included, runs a release that has it. A relayer without the fix takes the portal underlying, sUSDS, as the payout token of its Sky worker. That worker accepts only operations that pay sUSDS, and every Sky operation pays DAI, so it skips all of them. It does not return to the operations that it skipped, even after an upgrade. Other relayers and the user can still complete them.
- **Every relayer's state path contains `{portal}`.** The Sky entry makes a second worker, and each worker needs its own SQLite file. The default path, `/data/oxide-relayer-{portal}.sqlite3`, and the pipeline's path contain `{portal}`. A relayer that an operator started with a literal `--state` or `OXIDE_RELAYER_STATE_PATH` does not start the Sky worker, and it does not start at all after its next restart. Before the publish, such an operator stops the relayer, renames the SQLite file to the name that `{portal}` gives for the DAI portal, for example `/data/oxide-relayer-0x<dai-portal-in-lowercase>.sqlite3`, and starts the relayer with the new path. The rename keeps the DAI worker's cursors and waiting operations.
- **The L1 observer** runs code that skips a manifest entry whose portal underlying is not the environment token. The repository already contains this fix, so make sure that the deployed observer was built from a commit that has it. An observer without the fix fails on the Sky entry and publishes no metric, and it adds the events of the sUSDS portal to its saved totals, which a later release cannot remove. If it is older, deploy it again with `./deploy/observer --env <env>`.
- **zk.money** runs a release that builds stakes and unstakes, and that takes the escrow factory and the Sky addresses from its configuration. The release also skips, in each probe of older deployments, an entry whose portal underlying is not the underlying of its pinned entry. The Sky entry is not an older generation of the DAI deployment.

---

## Step 8: Publish the manifest

Publishing is its own phase and its own command. The apply of step 6 does not publish.

```bash
./deploy/deploy plan --env <env> --profile <aws-profile> --operation publish --out /tmp/<env>-publish.json
./deploy/deploy publish --env <env> --profile <aws-profile> --plan /tmp/<env>-publish.json
```

The plan's delta for `environment/manifest` holds the whole document before and after, so you can read the new entry before you write it. The publish writes the object at `manifest.key`, invalidates the CloudFront distribution, and waits until `manifest.publicUrl` serves the new document.

The publish phase also holds the relayer service of each label that declares a `relayer` block. The Sky label declares none, so this phase starts no new service for it.

**Outcome.** The manifest holds one more deployment. Fetch `manifest.publicUrl` and check the new entry:

- `label` is `<sky>`;
- `portal` is the sUSDS portal of step 2;
- `l2Token` is the new zk-sUSDS token of this label, and it is not the DAI label's token;
- `plainWithdrawalExecutor` is the `SkyWithdrawalExecutor`, whose `ASSET()` is DAI;
- `withdrawalSubsidy` is the Sky withdrawal subsidy of step 2, whose `TOKEN()` is DAI;
- `token` is the environment token, DAI. It is the payout token of the release operations that the app broadcasts;
- `fpcFunder` is the same funder as in the DAI entry;
- `fpcBeneficiary` is the same as in the DAI entry, because you copied `claimFpc`;
- `withdrawalProtocol` is `l1-operation`;
- there is no `relayerAddress`, because the label declares no relayer;
- the entry has no Sky field. The escrow factory and the multi-portal submitter are not in it.

Check also that the DAI entry did not change, except for its `updatedAt` field if the pipeline touched it.

---

## Step 9: After the publish

**The relayer worker.** The relayer of the DAI deployment refreshes the manifest periodically. It runs one L1-operations worker for each entry that has the rollup version of its pinned entry and the `l1-operation` protocol, so it starts a Sky worker after the publish. That worker is paid in DAI, because it reads the payout token from the `ASSET()` of the entry's `plainWithdrawalExecutor`. A stake runs on the DAI worker, and an unstake runs on the Sky worker.

Verify in the relayer log that the Sky worker started: look for `historical deployment worker started label=<sky> portal=<sUSDS portal>`. The relayer tries to start the Sky worker four times, over about six minutes. A start fails when the relayer cannot read the executor over RPC, or cannot connect to the Sky enclave fleet, for example because the fleet is not in service or its measurement is not approved. When all four tries fail, the log shows `historical deployment worker disabled until restart label=<sky> ... attempts=4`, and no alarm fires. Correct the cause, then restart the relayer.

Do not run `./deploy/deploy smoke` or `dump_deployment_env` with the Sky label. Both pair the environment token (DAI) with the entry's `portal`, which is the sUSDS portal, so the smoke test would try to deposit DAI into the sUSDS portal. Test the Sky deployment with one stake and one unstake.

**Funding the subsidies.** The Sky withdrawal subsidy holds and pays DAI. Send DAI to the `withdrawalSubsidy` address of the manifest entry. Off production you can instead set the label's `testFunding` block and run the `fund` phase (`./deploy/deploy plan --env <env> --profile <aws-profile> --operation fund --out /tmp/<env>-fund.json`, then `./deploy/deploy action fund --env <env> --profile <aws-profile> --plan /tmp/<env>-fund.json`), which mints the environment token into the withdrawal subsidy. The fund phase skips the deposit subsidy and the prover subsidy, because they pay sUSDS and test funding can only mint the environment token. The plan prints one `Test funding skips ...` line for each of them. Fund the prover subsidy by hand with sUSDS, and only if you want prover claims on the sUSDS portal.

**Prover tips.** The app sets the prover tip of every withdrawal to zero, so the sUSDS portal holds no prover tips for now. A prover node that should capture the first prover on both portals submits its epoch proofs through the `multiPortalProofSubmitter` of step 2. The prover node's own configuration is outside this repository.

**Moving the label to adopted mode later.** An adopted label takes its portal's token from the `UNDERLYING` check of its `l1.portal` pin. When the pin has no such check, it takes the entry's `token`, which is DAI. So when you adopt the Sky label, give its portal pin an `UNDERLYING` check with the sUSDS address. Without it, the pipeline expects DAI from the sUSDS portal and blocks the portal.

**Outcome.** The Sky deployment accepts stakes and unstakes through the escrow factory, and it pays every relayer in DAI.

### If something fails after the publish

- **A Sky withdrawal to L1 never completes.** Sky is paused, so the conversion reverts and the release spends nothing. The withdrawal completes in DAI when Sky works again. When Sky does not work again, the recipient settles the withdrawal in shares through `SkyWithdrawalExecutor.withdrawInShares`, see the design document.
