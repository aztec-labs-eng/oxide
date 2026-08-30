# Plan: purge DepositGateway

## Contents

- [Verdict](#verdict)
- [What the gateway still does](#what-the-gateway-still-does)
- [Checks that must move](#checks-that-must-move)
- [Target shape](#target-shape)
  - [Delete IOxidePortalDeposit](#delete-ioxideportaldeposit)
- [Step 1: L1 contracts](#step-1-l1-contracts)
- [Step 2: L1 tests](#step-2-l1-tests)
- [Step 3: gas constants](#step-3-gas-constants)
- [Step 4: Noir](#step-4-noir)
- [Step 5: TypeScript](#step-5-typescript)
- [Step 6: deploy scripts and manifest](#step-6-deploy-scripts-and-manifest)
- [Step 7: documentation](#step-7-documentation)
- [Open decision: earlier generations](#open-decision-earlier-generations)
- [Validation](#validation)

## Verdict

Yes. After #609 (the pool does not handle withdrawals), #610 (prover claims move to the Portal) and #632 (one gateway per Portal, one token), `DepositGateway` is a 45-line pass-through in front of `OxidePortal.deposit`. It holds no state, has no owner, and admits every caller. The Portal admits every caller too.

The repository already asserts this. `test/periphery/DepositGateway.ungatedDeposit.t.sol` contains `test_GivenTheUngatedPortal_ThenItAlreadyAllowsEverythingTheGatewayDoes`, which shows the gateway route credits strictly less than the direct route and gates nothing.

The gateway is not free:

- It adds one external call, one extra ERC-20 transfer and one extra approval to every sweep. The SIPA pays this gas, and `DepositSubsidyManager` then reimburses it from the subsidy budget.
- Its constructor gives itself an unlimited `UNDERLYING` allowance on the Portal. The contract is not supposed to hold funds, so the allowance protects nothing and a donated balance sits behind it.
- It is the key of `SIPAFactory.implementationFor`, so `AccountMetadataRegistry.ResolverOperator.oxidePortal` stores a gateway address, not a portal address. `Resolver.sol:113` reads that field into a variable named `pool`. `resolver_registry.ts:149` carries a TODO about the same lie.

Purging it removes a contract, three interfaces, a deploy step, an SSM parameter, a manifest field and a false name.

## What the gateway still does

Seven things. Six move; one disappears.

| # | Behavior | Destination |
|---|---|---|
| 1 | `require(_token == UNDERLYING)` | `SIPABase._route` |
| 2 | `require(_amount > _fee)` | `SIPABase._route` |
| 3 | Pays `_fee` to the relayer | `SIPABase._route` |
| 4 | `rollupVersion()` view | `IOxidePortal.ROLLUP_VERSION()`, which already exists |
| 5 | `NAME_REGISTRY` pointer | `RegistrationSIPA` constructor immutable |
| 6 | Key of `SIPAFactory.implementationFor` and of the resolver record | The Portal address |
| 7 | Unlimited `UNDERLYING` approval to the Portal | Disappears |

## Checks that must move

Two require statements are load-bearing. Do not drop them.

**`DepositGateway__NoPortalForToken`, the token check.** This is the important one. `ThreePoolLib.swapToDai` returns its input unchanged for every token that is not USDC or USDT, and for every chain that is not mainnet. So `routing.token` can be an arbitrary ERC-20 that somebody sent to the SIPA. Today the gateway rejects it. Without the check, `_route` computes `balance` from the arbitrary token, then the Portal pulls that number of units of `UNDERLYING`. If the SIPA holds only the arbitrary token, the transfer reverts with an opaque ERC-20 error. If the SIPA holds both, the sweep bridges the wrong amount of the right token. Move the check to `SIPABase._route` as `SIPA__TokenNotPortalUnderlying(address token)`, and compare against a `UNDERLYING` immutable that `SIPABase` reads from the Portal at construction.

**`DepositGateway__DepositBelowFee`, the fee floor.** `_route` currently checks only `balance > 0`; the gateway supplies `balance > fee`. Move it to `SIPABase._route` as `SIPA__SweepBelowDepositFee(uint256 balance, uint256 depositFee)`. Keep `SIPA__EmptyBalance` for the zero case, because the relayer separates the two causes: `submitter.ts:690` maps `DepositGateway__DepositBelowFee` to `below_fee` and `OxidePortal__AmountNotAboveFpcFundingCut` to `below_fpc_cut`. Point that map at the new error name.

Everything else the gateway checks is already checked elsewhere. `OxidePortal.deposit` keeps `$initialized`, `!$frozen`, the non-zero recipient commitment, `_amount > FPC_FUNDING_CUT`, the `uint128` bound and `_markUsage`. The rollup-version equality in `SIPABase.sweep` reads an immutable through an external call today, so caching the Portal's `ROLLUP_VERSION` in `SIPABase` is equivalent.

No authorization moves. Neither contract gates its caller. The only SIPA gate is `DepositSubsidyManager.sweepForSubsidy`, which asks `SIPA_FACTORY.sipaIntentOf`, and that gate does not touch the gateway.

## Target shape

`SIPABase` binds the Portal instead of the gateway:

```solidity
IOxidePortal public immutable PORTAL;
IERC20 public immutable UNDERLYING;
uint256 public immutable ROLLUP_VERSION;
uint256 public immutable DEPOSIT_FEE;
```

`_route` becomes, in order: read the balance; reject a zero balance; pay the fee-recipient cut; reject a balance at or below `DEPOSIT_FEE`; reject a token that is not `UNDERLYING`; pay `DEPOSIT_FEE` to the relayer; approve the Portal for the remainder; call `PORTAL.deposit(routing.remainderRecipient, remainder)`.

That is two ERC-20 transfers where there were three, one approval where there were two, and one external call where there were two.

`SIPABase` caches `UNDERLYING` and `ROLLUP_VERSION` as immutables that it reads from the Portal at construction. Both are immutable on the Portal, so the cache cannot go stale, and it saves two external calls on every sweep.

### Delete IOxidePortalDeposit

The periphery takes the full `IOxidePortal`, and `IOxidePortalDeposit` goes away.

`IOxidePortalDeposit` is a one-method interface that exists only because `DepositGateway` wanted a handle it could call `deposit` on. Nothing else needs it: `IOxidePortal` already extends it, `OxidePortal` already implements both, and every other periphery contract that talks to the Portal — `FirstProverProofSubmitter`, `WithdrawalSubsidyManager` — already imports `IOxidePortal`. Keeping a second, narrower portal type after the one contract that motivated it is gone would leave two names for one thing.

So:

- Move `deposit(bytes32 recipientCommitment, uint256 amount)` into `IOxidePortal`.
- Delete `src/core/interfaces/IOxidePortalDeposit.sol`.
- `OxidePortal.deposit` changes its annotation from `override(IOxidePortalDeposit)` to `override(IOxidePortal)`, and `OxidePortal.sol` drops the import.

The concrete `OxidePortal` ABI does not change, so no generated TypeScript artifact moves. No TypeScript or Noir source names `IOxidePortalDeposit`.

## Step 1: L1 contracts

Delete:

- `src/periphery/DepositGateway.sol`
- `src/periphery/interfaces/IDepositPool.sol`
- `src/periphery/interfaces/IPoolRegistry.sol`
- `src/core/interfaces/IOxidePortalDeposit.sol`

Change:

- `src/core/interfaces/IOxidePortal.sol` — absorb `deposit`; drop the `IOxidePortalDeposit` import and the `is` clause.
- `src/core/OxidePortal.sol` — drop the `IOxidePortalDeposit` import; `deposit` becomes `override(IOxidePortal)`.
- `src/periphery/SIPABase.sol` — take `IOxidePortal` in the constructor; store `PORTAL`, `UNDERLYING` and `ROLLUP_VERSION`; rename `DEPOSIT_POOL` to `PORTAL` and `depositPool()` to `portal()`; compare `ROLLUP_VERSION` directly in `sweep`; rewrite `_route` as above.
- `src/periphery/DepositSIPA.sol` — constructor takes the Portal.
- `src/periphery/RegistrationSIPA.sol` — constructor takes the Portal and the NameRegistry; drop the `IPoolRegistry(...).NAME_REGISTRY()` hop and read the new immutable.
- `src/periphery/SIPAFactory.sol` — key `implementationFor` on `SIPABase(implementation).PORTAL()`; rename the `pool` parameter and the `ImplementationBlessed` event parameter to `portal`.
- `src/periphery/Resolver.sol` — read `resolverOperator.oxidePortal` as a Portal; call `ROLLUP_VERSION()`; rename the local `pool`.
- `src/periphery/RegistrationRouter.sol` — rename `RegisterParams.pool` to `portal`; call `ROLLUP_VERSION()`.
- `src/periphery/DepositSubsidyManager.sol` — take the Portal in the constructor; drop `GATEWAY`; read `UNDERLYING()` off the Portal; guard `sweepForSubsidy` on `_sipa.portal() == PORTAL`.
- `src/periphery/interfaces/ISIPA.sol` — `depositPool()` becomes `portal()`.
- `src/periphery/Errors.sol` — delete `DepositGateway__NoPortalForToken`, `DepositGateway__DepositBelowFee` and `DepositGateway__MissingNameRegistry`; add `SIPA__TokenNotPortalUnderlying` and `SIPA__SweepBelowDepositFee`; rename `SIPA__ZeroDepositPool` to `SIPA__ZeroPortal`, `SIPAFactory__PoolIntentAlreadyPointed` to `SIPAFactory__PortalIntentAlreadyPointed`, `Resolver__NoImplementationForPool` to `Resolver__NoImplementationForPortal`, `RegistrationRouter__NoImplementationForPool` to `RegistrationRouter__NoImplementationForPortal`, and `DepositSubsidyManager__SIPABoundToAnotherGateway` to `DepositSubsidyManager__SIPABoundToAnotherPortal`.
- `script/DeployOxide.s.sol` — drop the gateway deploy and the `depositGateway` output key; pass the Portal to both implementations and to the subsidy manager; pass the NameRegistry to `RegistrationSIPA`.

Do the rename in one pass. Leaving `pool` in one layer to keep a diff small only moves the lie.

## Step 2: L1 tests

Delete:

- `test/periphery/DepositGateway.ungatedDeposit.t.sol` — every case is about the gateway. Keep one idea: port `test_GivenASweep_ThenTheGatewaysFeeAndTheManagersQuoteAreTheSameNumber` into `DepositSIPA.t.sol` as a check that the sweep pays the relayer exactly `depositFee()` and bridges the rest.

Rename and rewire:

- `test/periphery/DepositGateway.deposit.t.sol` → `DepositSIPA.sweep.t.sol`, or fold into `DepositSIPA.t.sol`. Its fee-split and token-mismatch cases become the coverage for the two moved checks.
- `test/periphery/DepositGateway.depositSweepGas.t.sol` → `DepositSIPA.sweepGas.t.sol`, with a new `STEADY_SWEEP_GAS`.
- `test/periphery/registries/mocks/MockDepositPool.sol` → `MockPortal.sol`, exposing `ROLLUP_VERSION()` and a settable version.
- `test/periphery/DepositSIPA.t.sol` — delete `MockDepositPool`; give `MockDepositPortal` the `UNDERLYING()` and `ROLLUP_VERSION()` getters that `SIPABase` reads at construction, and pass it as `IOxidePortal(address(mock))`. A mock reaches an interface through the cast, so it does not have to declare `is IOxidePortal` and stub the withdrawal, freeze, refund, TEE and prover-claim members it never serves. Two mocks collapse into one.
- `test/core/OxidePortalBase.t.sol` — drop the `gateway` member; build both implementations and the subsidy manager against the Portal.
- `test/periphery/SIPAPlumbingBinding.t.sol` — `RogueGateway` becomes `RoguePortal`; rename the gateway-named cases.
- `test/periphery/DepositSubsidyManager.t.sol`, `test/periphery/DepositSIPA.t.sol`, `test/periphery/resolver/*`, `test/periphery/account_metadata_registry/ResolverOperators.t.sol`, `test/periphery/registries/RegistriesTestBase.sol`, `test/periphery/resolver/PreservedMetadataRegistry.t.sol`, `test/fork/SIPA.stableSweep.fork.t.sol` — point at the Portal.

Add one case: a SIPA funded with a token that is neither the underlying nor a 3pool input reverts with `SIPA__TokenNotPortalUnderlying`, and the SIPA's underlying balance is untouched. This is the regression guard for the check that moved.

## Step 3: gas constants

The sweep loses one external call, one ERC-20 transfer and one approval, so every gas number that was measured through the gateway is now too high. A ceiling that is too high overpays the relayer out of the subsidy budget.

Re-measure and update:

- `DepositSubsidyManager.SWEEP_GAS_DEPOSIT_CEILING` (currently `224_000`).
- `DepositSubsidyManager.SWEEP_GAS_REGISTRATION_CEILING` (currently `529_000`).
- `STEADY_SWEEP_GAS` in the ported sweep-gas test (currently `117_434`).

`SWEEP_GAS_SWAP_USDC_HOP` and `SWEEP_GAS_SWAP_USDT_HOP` are differentials between the swap route and the direct route. Removing a fixed hop from both routes cancels, so they should not move. Confirm this with `test/fork/SIPA.stableSweep.fork.t.sol`, which already asserts the differentials stay under the constants.

## Step 4: Noir

`sipa_broadcaster_contract` carries the gateway address in the broadcast payload.

- `noir-projects/sipa_broadcaster_contract/src/sipa_broadcast.nr` and `src/main.nr` — rename `deposit_pool` to `portal`.
- `noir-projects/oxide_lib/src/constants.nr` — update the payload-layout comment.

The field type and payload length do not change, so the wire format is stable. The value changes from the gateway address to the Portal address, which is what the relayer's resolver scoping wants.

## Step 5: TypeScript

Delete:

- `yarn-project/l1-contracts/src/deposit_gateway.ts`
- `yarn-project/l1-contracts/src/deploy/deploy_deposit_gateway.ts`
- The `DepositGateway` entry in `yarn-project/l1-contracts/scripts/gen_abis.mjs`, and the re-exports in `src/artifacts.ts`, `src/index.ts` and `src/deploy/index.ts`.

Change:

- `yarn-project/l1-contracts/src/deploy/deploy_sipa_implementations.ts` — pass the Portal; `deployRegistrationSIPA` also takes the NameRegistry.
- `yarn-project/l1-contracts/src/deploy/deploy_deposit_subsidy_manager.ts` — pass the Portal.
- `yarn-project/l1-contracts/src/sipa_factory.ts`, `src/sipa.ts`, `src/name_registry.ts` — rename and correct the comments.
- `yarn-project/oxide-relayer/src/config/deployment_env_manifest.ts` — drop `depositGateway` from the parsed config; the relayer already has the portal address.
- `yarn-project/oxide-relayer/src/deposits/deposit_relayer.ts` — read the blessed pair under the Portal key.
- `yarn-project/oxide-relayer/src/deposits/submitter.ts` — delete the local `DepositPoolAbi`; read `ROLLUP_VERSION` off the Portal; point `depositFloorRevertCause` at `SIPA__SweepBelowDepositFee`.
- `yarn-project/oxide-relayer/src/deposits/resolver_registry.ts` — rename `depositPool` to `portal` and delete the TODO at line 149.
- `yarn-project/oxide-relayer/src/deposits/sipa_broadcast.ts` and `sipa_syncer.ts` — rename the decoded field.
- `yarn-project/oxide-relayer/src/state/types.ts` and `src/state/sqlite_store.ts` — rename the `depositPool` field and the `deposit_pool` column. This needs a store migration; see the open decision below.
- `yarn-project/oxide-relayer/src/main.ts` — drop the `depositGateway` wiring.
- `yarn-project/end-to-end/src/test_utils/portal.ts`, `portal_factory.ts`, `name_resolution.ts`, `relayer_harness.ts`, and the four affected e2e tests — drop the gateway and set `oxidePortal` to the Portal.

## Step 6: deploy scripts and manifest

- `yarn-project/deploy-lib/src/state.ts` — delete `getDepositGateway`, `setDepositGateway` and `getDepositGatewayOrLegacyPool`, and the `depositGateway` SSM parameter.
- `yarn-project/scripts/src/deploy/steps/l1.ts` — drop the gateway deploy and its recorded address; bless against the Portal.
- `yarn-project/scripts/src/deploy/steps/l1_verify.ts` — verify the implementations under the Portal key; drop the gateway source-verification entry.
- `yarn-project/scripts/src/deploy/steps/resolver_cutover.ts` — write the Portal into `oxidePortal`.
- `yarn-project/scripts/src/deploy/steps/resolver_signup.ts` — the placeholder constant loses its pool name.
- `yarn-project/scripts/src/deploy/steps/deployment_env_l1.ts` and `steps/ens.ts` — correct the comments about which contract reads the resolver pointer.
- `yarn-project/scripts/src/lib/deployment_env_manifest.ts` — add `depositGateway` to `RETIRED_FIELDS` next to `pool`; make the type field optional; keep `migrateLegacyPoolEntries` so pre-rename documents still validate.
- `yarn-project/scripts/src/generated/deployment-env-manifest.schema.json` — move `depositGateway` out of `required` and mark it retired in its description.
- `yarn-project/scripts/src/deploy/update_deployment_env_manifest.ts` and the fixtures — stop writing the field.

Retiring the field, rather than deleting it, keeps `schemaVersion` at `4`. A stored entry carries its value through a republish untouched, and a new entry never gains one. That is exactly the `RETIRED_FIELDS` contract that `pool` already uses, so no republish of every env is needed.

Note the one-way step: a relayer binary built before this change requires `depositGateway` in the manifest entry. Publish the new manifest only after the relayers that read it are on the new build.

## Step 7: documentation

- `engineering-design-docs/oxide.md` — the `Deployment` tuple at line 212 lists `pool`; the relayer paragraph at line 318 says each deployment uses its own portal and pool. Both drop the pool.
- `engineering-design-docs/l1_user_account_management.md` — the paragraph at line 87 explains why the `resolver` pointer stays put for an earlier generation's Pool. The reason survives the purge, because an earlier generation's SIPA implementations still read the pointer. Rewrite it in terms of the earlier generation's SIPA implementations, not its Pool.
- Delete this plan after the work merges.

## Open decision: earlier generations

A `DepositGateway` that is already on chain keeps working. Its SIPA implementations are blessed under it, its funded SIPAs settle through it, and nothing in this change touches it. The question is whether one relayer build has to serve both shapes.

The deposit relayer serves exactly one deployment (`deposit_relayer.ts:127` reads the blessed pair for one address at startup). So the two shapes never need to coexist in one process. Three options:

1. **New generations only.** The new build serves gateway-free deployments. An earlier generation keeps running its own pinned build until it is retired. Simplest, and it matches how the manifest already treats generations as frozen entries. Recommended unless a live deployment must be carried forward.
2. **Retire the earlier generations first.** Remove their manifest entries, then merge. Cleanest end state, but it needs the funded SIPAs of those generations to be swept or recovered first.
3. **Dual-shape relayer.** Detect at startup whether the configured address answers `relayedDeposit`, and branch. This puts the dead contract back into the code the purge is trying to clear.

Answer this before Step 5, because it decides whether the relayer store needs a real column migration or can take a fresh database.

## Validation

- `./l1-contracts/bootstrap.sh build` and `./l1-contracts/bootstrap.sh test` after Step 2.
- `./l1-contracts/bootstrap.sh lint` for the Solidity changes.
- The fork tests for Step 3, to confirm the swap-hop differentials still hold.
- `./noir-projects/bootstrap.sh sipa_broadcaster_contract oxide_lib` after Step 4.
- `(cd yarn-project && yarn workspace @oxide/l1-contracts run build)`, then the relayer, scripts, deploy-lib and end-to-end workspaces.
- `./bootstrap.sh format --check`, then full `./bootstrap.sh lint`, because the change crosses workspace boundaries, shared exports and generated ABIs.
