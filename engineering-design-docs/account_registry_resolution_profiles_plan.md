# Account registry resolution profiles implementation plan

Status: approved for implementation

## Readiness

The governing design is [Curve-neutral account records and resolution profiles](./account_registry_resolution_profiles.md).

This plan targets fresh deployments from `origin/main` at commit `8c0a8e11`. It does not migrate a production typed registry.

The first implementation supplies only the SIPA v1 profile. SIPA v2 remains a separate profile and a separate change.

The repository contains the current typed registry, version-specific resolver, generated TypeScript ABIs, deployment scripts, gateway code, and cross-layer tests.

## Change graph

The work follows one ordered path because Solidity interfaces, generated ABIs, TypeScript codecs, and deployment code share exact data shapes.

1. Define the stable registry and profile interfaces.
2. Implement profile storage, record validation, profile activation, and catalog state.
3. Move SIPA v1 validation and proof logic into an immutable profile module.
4. Add the stable resolver router and generic SIPA clone authentication.
5. Update registration and pool integrations.
6. Replace focused L1 tests with profile, router, registration, and clone tests.
7. Generate ABIs and update TypeScript codecs, deployment code, services, and scripts.
8. Update the current SIPA design and run cross-layer validation.

The first integration checkpoint is a passing focused L1 build. The second checkpoint is a passing `@oxide/l1-contracts` build and test.

The final checkpoint is the required format and lint suite for all changed TypeScript workspaces.

## Traceability

| Design trace | Tasks | Evidence |
| --- | --- | --- |
| Registry purpose and `INV-1` to `INV-6` | 1, 2, 5, 6 | Registry, authorization, validation, activation, and registration tests |
| Stable router and `INV-7`, `INV-8` | 3, 4, 6, 7 | Snapshot mutation, proof binding, gateway, and end-to-end resolution tests |
| SIPA catalog and `INV-9`, `INV-10` | 2, 4, 6 | Wrong factory, implementation, runtime, and disabled-entry tests |
| Atomic registration and `INV-11` | 2, 5, 6 | Registration rollback and fund-routing tests |
| Upgrade and compatibility rules | 7, 8 | Deployment tests, generated ABI checks, current design update |

## Task 1: Define stable interfaces

**Outcome:** Solidity exposes stable profile, record, snapshot, router, and registry interfaces without curve types.

**Design trace:** Registry state, Profile module interface, Registry interfaces, Stable resolver router.

**Scope:** `l1-contracts/src/periphery/interfaces/`, `Errors.sol`, and new shared profile types.

**Changes:** Add `IResolutionProfile`, router callback types, generic profile records, profile definitions, and catalog getters. Keep `DomainAuth` unchanged.

**Dependencies:** None.

**Validation:** Run `./l1-contracts/bootstrap.sh build` after Task 4 supplies concrete implementations.

**Completion:** No stable interface imports `K1Point`, BN254 types, a verifier type, or a SIPA implementation type.

## Task 2: Implement the curve-neutral registry

**Outcome:** `AccountRegistry` stores names, append-only profile definitions, per-profile opaque records, revisions, an active profile, and SIPA catalog entries.

**Design trace:** `INV-1` to `INV-6`, registration state, record limits, module code-hash checks, and failure behavior.

**Scope:** `AccountRegistry.sol`, `IAccountRegistry.sol`, `Errors.sol`, and registry-focused Foundry tests.

**Changes:** Replace typed user and operator structs. Add profile registration, enablement, recommendation, user and operator record writes, activation, router pointer, and SIPA catalog methods.

**Dependencies:** Task 1.

**Validation:** Run focused registry tests for names, authorization, record limits, validation magic, revision changes, wrong callers, missing operators, and disabled profiles.

**Completion:** Every record write uses bounded `staticcall`, checks module code hash, emits complete data, and increments one revision.

## Task 3: Implement the SIPA v1 profile module

**Outcome:** One immutable module owns the current record codec, secp256k1 checks, proof verification, recovery derivation, day checks, and SIPA prediction.

**Design trace:** Profile records, `INV-4`, `INV-8`, and the SIPA v1 validation claims.

**Scope:** Replace version-specific logic in `Resolver.sol` with a new SIPA v1 profile contract and focused tests.

**Changes:** Define canonical v1 user and operator record structs. Implement validation, operator extraction, query preparation, and proof callback logic.

**Dependencies:** Tasks 1 and 2.

**Validation:** Port current resolution tests. Mutate each public input, record field, day, proof, portal version, and expected SIPA.

**Completion:** The module contains every secp256k1 symbol. Registry and router contain none.

## Task 4: Implement the stable resolver router

**Outcome:** ENS and EIP-3668 use one router that dispatches by active profile and rejects stale record snapshots.

**Design trace:** Stable resolver router, stale queries, SIPA authentication, `INV-7`, `INV-9`, and `INV-10`.

**Scope:** New `ResolverRouter.sol`, `IResolver.sol`, `Pool.sol`, router tests, and SIPA catalog tests.

**Changes:** Implement query extraction, snapshot creation, request wrapping, callback reloads, bounded profile calls, ERC-165, and canonical clone authentication.

**Dependencies:** Tasks 1 to 3.

**Validation:** Test unknown names, malformed calls, disabled profiles, changed snapshots, wrong magic, wrong runtime, wrong factory, wrong implementation, and disabled SIPAs.

**Completion:** Profile changes require no router deployment. Enabled old SIPA implementations still pass the pool gate.

## Task 5: Update registration and deployment contracts

**Outcome:** Registration uses the stable envelope and fresh deployments install the v1 profile, router, and SIPA catalog in a safe order.

**Design trace:** Registration, authentication boundaries, upgrade flow, and `INV-11`.

**Scope:** `RegistrationController.sol`, registration tests, deployment helpers, explorer verification, and ENS deployment code.

**Changes:** Decode `(owner,nameHash,profileId,profileData)`. Deploy registry first, then module and router. Register the v1 profile and SIPA implementations. Set the router and recommendation.

**Dependencies:** Tasks 1 to 4.

**Validation:** Run registration suites and deployment helper tests. Confirm all failure paths revert claim state and routing.

**Completion:** A fresh stack resolves a registered v1 user through the stable router without a circular predicted address.

## Task 6: Replace and extend L1 tests

**Outcome:** Foundry tests establish every named invariant that applies to the v1 implementation.

**Design trace:** Validation section and `INV-1` to `INV-11`.

**Scope:** `l1-contracts/test/periphery/account_registry/`, shared helpers, Pool fixtures, and generated test artifacts when required.

**Changes:** Replace typed fixtures with v1 record codecs. Add profile catalog, activation, snapshot, and clone-authentication cases.

**Dependencies:** Tasks 2 to 5.

**Validation:** Run the account-registry test directory first. Then run `./l1-contracts/bootstrap.sh test`.

**Completion:** Focused and full L1 tests pass with no weakened assertion.

## Task 7: Update TypeScript and services

**Outcome:** TypeScript uses profile identifiers and v1 codecs. Gateways accept only the stable router sender.

**Design trace:** Compatibility, stable resolver router, record history, and upgrade flow.

**Scope:** `yarn-project/l1-contracts`, `resolver-service`, `scripts`, `end-to-end`, `deploy-lib`, and generated ABI sources.

**Changes:** Generate ABIs. Add v1 profile record codecs and registry helpers. Replace `latestResolver` and per-user resolver reads. Update deployment state names only where required for compatibility.

**Dependencies:** Tasks 1 to 6.

**Validation:** Build and test every changed workspace. Run focused lint for each changed package.

**Completion:** TypeScript has one canonical v1 codec. No consumer decodes a typed registry `User` or `ResolverOperator` tuple.

## Task 8: Synchronize documentation and integrate

**Outcome:** Current SIPA documentation matches implemented profile behavior, and repository checks pass.

**Design trace:** Entire approved design and repository workflow rule.

**Scope:** `engineering-design-docs/sipa.md`, generated ABIs, and the complete branch diff.

**Changes:** Replace current typed registry and resolver descriptions with profile and router behavior. Keep implementation-only details out of the design.

**Dependencies:** Tasks 1 to 7.

**Validation:** Run generated-output checks, full format check, required focused lint, and full lint because shared exports and generated outputs change.

**Completion:** The final diff matches the design, contains no unrelated changes, and passes required checks.

## Final integration

Run these commands in order:

1. `./l1-contracts/bootstrap.sh build`
2. Focused Foundry tests for `test/periphery/account_registry`
3. `./l1-contracts/bootstrap.sh test`
4. Generate TypeScript ABIs from Foundry output.
5. Build and test each changed TypeScript workspace.
6. `./bootstrap.sh format --check`
7. `./bootstrap.sh lint <changed-package-dir>...`
8. `./bootstrap.sh lint`

Inspect generated paths after generation. Confirm that every generated change follows its canonical Solidity source.

## Residual risk

Tests cannot prove that an arbitrary profile module has no hidden mutable logic dependency. Deployment review must inspect each new profile module.

This implementation does not establish a production migration path. Deployment remains blocked if a typed registry already owns canonical production names.
