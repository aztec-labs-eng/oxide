# L1 Contract Boundary Refactor Implementation Plan

Status: Approved for execution

Governing design: [l1_contract_boundary_refactor.md](./l1_contract_boundary_refactor.md)

Implementation base: committed `main` at `8c0a8e11245fc30ce4f75f7bc14b4e69e88ae017`.

## Readiness

The design fixes custody authority, withdrawal commitments, executor behavior, subsidy boundaries, and migration behavior.

The requested implementation can proceed without an open authority or asset-safety decision.

The final withdrawal change requires one coordinated Noir, Solidity, and TypeScript pull request.

Each pull request will target `main` through the official GitHub stack workflow.

## Evidence from the earlier draft stack

The earlier six pull requests contain useful implementation evidence.

- PR 528 provides a useful per-job relayer and retry shape.
- PR 529 shows the mapping reduction for one Portal and token.
- PR 543 shows the first-prover and claim-state move into Portal.
- PR 531 shows useful typed argument conversions and `Decoder` removal tests.
- Current `main` requires every relayer flow to keep the shared L1 submission batcher.

The earlier stack also contains rejected boundaries.

- PR 527 removes deposit and prover subsidies too early.
- PR 528 uses `PlainWithdrawalExecutor` as a Portal relay wrapper.
- PR 544 relies on removing Portal's Pool binding before the gateway split.
- PR 531 keeps `process*`, `_run*`, and processor reward return values.
- Several branches delete farm-safety tests instead of replacing their measurements.

Create a fresh stack. Keep the earlier branches available as read-only implementation references until the new drafts exist.

Close the earlier pull requests only after the replacement stack is visible on GitHub.

## Change graph

```text
identity removal
      |
single-exit relayer
      |
single-Portal Pool
      |
Portal prover state
      |
DepositGateway -> swap adapters
      |
OperationExecutor hardening
      |
payload broadcast -> executor primitives
      |
legacy exit subsidy removal
      |
direct Portal exits and Pool deletion
      |
withdraw-and-execute protocol hinge
      |
plain executor subsidy
      |
transition cleanup
```

Use one ordered implementation lane. Most tasks edit Portal, deployment, ABI, or relayer integration files.

Run each task's focused checks before starting its dependent task.

## Traceability

| Design claim                      | Tasks         | Main evidence                          |
| --------------------------------- | ------------- | -------------------------------------- |
| `INV-1`, Portal authority         | 11, 12        | Typed exit tests and removal searches  |
| `INV-2`, withdrawal commitment    | 8, 9, 12      | Cross-language hash fixtures           |
| `INV-3`, payload integrity        | 8, 12         | Payload mismatch and recovery tests    |
| `INV-4`, atomic execution         | 9, 12         | Executor revert and re-entry tests     |
| `INV-5`, exact withdrawal value   | 9, 12, 13     | Conservation and donation tests        |
| `INV-6`, refund value             | 10, 11        | Refund payout tests                    |
| `INV-7`, prover reward            | 4, 12         | Claim replay and eligibility tests     |
| `INV-8`, replay protection        | 4, 11, 12     | Duplicate identifier fuzz tests        |
| `INV-9`, executor isolation       | 7, 9, 12      | Caller and target tests                |
| `INV-10`, subsidy isolation       | 1, 4, 5, 13   | Authorization and farming measurements |
| `INV-11`, donation isolation      | 1, 5, 6, 7, 9 | Balance-delta tests                    |
| `INV-12`, freeze boundary         | 4, 11, 12     | Existing and renamed freeze suites     |
| `INV-13`, no policy selectors     | 10, 11, 14    | Removed-symbol searches                |
| `INV-14`, no batch coupling       | 2, 12         | One-job retry and reorg tests          |
| `INV-15`, permissionless deposits | 1, 5, 6       | Caller-funded routing tests            |

## Tasks

### Task 1: Remove protocol identity pinning

**Outcome:** Any caller can route its current deposit funds through Pool.

**Design trace:** Goals, permissionless deposit farm safety, `INV-10`, `INV-15`.

**Scope:** `Pool`, deposit subsidy pricing, deposit tests, SIPA compatibility, and deposit relayer errors.

**Changes:**

- Remove Resolver-based SIPA authentication from `Pool.relayedDeposit`.
- Keep `ACCOUNT_REGISTRY` for `RegistrationSIPA` lookup compatibility.
- Keep every current SIPA function signature.
- Require `approximateMinProfit <= minFee` in subsidy configuration.
- Replace the cheapest-SIPA gas constant with a direct-call measurement.
- Preserve sender-funded fees, subsidy caps, and zero-subsidy failure behavior.

**Dependencies:** None.

**Validation:**

- Run focused Pool deposit and subsidy tests.
- Measure repeated warm direct calls for each supported input token.
- Prove the configured subsidy cannot make self-deposits profitable.

**Completion:** Pool performs no registry or Resolver authorization during deposits.

### Task 2: Remove exit batching

**Outcome:** The relayer submits one current-format exit per Ethereum transaction.

**Design trace:** Why batching can go first, `INV-14`.

**Scope:** Pool exit entrypoints, Atlatl withdrawal jobs, relayer configuration, deployment manifests, and exit tests.

**Changes:**

- Replace `processWithdrawals` with one `relayExit` call.
- Keep current withdrawal and refund data unchanged.
- Quote the existing withdrawal subsidy with one successful operation.
- Keep the current `OperationExecutor` payout wrapper.
- Keep every job in the shared L1 submission batcher.
- Remove batch selection, partial success, rollback, and batch profit options.

**Dependencies:** Task 1.

**Validation:**

- Run Pool exit tests with success and revert cases.
- Run relayer job, retry, restart, reorg, and replacement tests.
- Confirm withdrawal and refund hashes remain unchanged.

**Completion:** No exit path accepts an array of operations.

### Task 3: Make Pool single-Portal and single-token

**Outcome:** Pool serves one Portal and one immutable underlying token.

**Design trace:** Single-Portal Pool transition.

**Scope:** Pool state, interfaces, deployment, TypeScript wrappers, relayer configuration, and registration tests.

**Changes:**

- Pin the underlying token in Pool's constructor.
- Replace Portal and token mappings with one Portal slot.
- Add one-time `bindPortal` after Portal deployment.
- Check Portal's Pool, token, Rollup, Outbox, and version.
- Remove Portal arguments from exit and prover calls.
- Renounce Pool ownership after binding.

**Dependencies:** Task 2.

**Validation:**

- Reject zero, repeated, and mismatched bindings.
- Run direct-token and mainnet swap deposit tests.
- Run exit and prover tests without Portal arguments.

**Completion:** Pool has no multi-Portal mapping or mutable registration authority.

### Task 4: Move prover state and claims into Portal

**Outcome:** Portal owns first-prover state, replay state, tip payout, and claim validation.

**Design trace:** Prover claims and first-prover capture, `INV-7`, `INV-8`, `INV-12`.

**Scope:** Portal, `ProverClaimLib`, `FirstProverProofSubmitter`, prover subsidy, TypeScript collectors, and prover tests.

**Changes:**

- Add Portal `claimProverTips` with typed claims.
- Move first-prover state and capture functions into Portal.
- Move claim replay state into Portal.
- Point the existing proof submitter at Portal.
- Add a narrow `ProverSubsidyManager` authorized by Portal.
- Keep a zero-manager claim path.
- Delete Pool's prover responsibilities.

**Dependencies:** Task 3.

**Validation:**

- Run claim eligibility, range, replay, freeze, and proof-length tests.
- Run proof submitter partial-proof and full-proof tests.
- Run prover collector retry and confirmation tests.

**Completion:** Pool contains no prover state or claim code.

### Task 5: Extract DepositGateway

**Outcome:** A permissionless gateway owns deposit routing outside Portal custody.

**Design trace:** Early deposit extraction, `INV-10`, `INV-15`.

**Scope:** New gateway, Pool deposit code, SIPA deployment configuration, deposit subsidy, manifests, and deposit tests.

**Changes:**

- Add ownerless `DepositGateway` with immutable Portal and registry bindings.
- Move `relayedDeposit`, fee handling, and current swap routes from Pool.
- Derive the underlying token and Rollup values from Portal.
- Re-gate `DepositSubsidyManager` on the gateway.
- Point new SIPA configurations at the gateway.
- Leave Pool with only its single-exit path.

**Dependencies:** Task 4.

**Validation:**

- Run direct caller, SIPA, registration SIPA, fee, and subsidy tests.
- Run deployment and manifest tests.
- Confirm old deployment addresses remain readable for pending sweeps.

**Completion:** Pool contains no deposit or swap code.

### Task 6: Extract immutable deposit swap adapters

**Outcome:** Each input-token route uses one constructor-defined external adapter.

**Design trace:** Deposit swap adapters, `INV-11`, `INV-15`.

**Scope:** Gateway routes, Curve adapter, approvals, mainnet fork tests, and subsidy measurements.

**Changes:**

- Add a fixed adapter interface.
- Add the mainnet Curve USDC and USDT adapter.
- Configure token and adapter pairs during gateway construction.
- Use exact approvals and remove remaining allowances.
- Measure consumed input and underlying output with balance deltas.

**Dependencies:** Task 5.

**Validation:**

- Run donation, partial-consumption, output, revert, and re-entry tests.
- Run mainnet fork tests for USDC and USDT.
- Update final deposit subsidy measurements.

**Completion:** Gateway contains no hard-coded swap protocol calls.

### Task 7: Harden OperationExecutor

**Outcome:** The generic wrapper pays only the current call's balance increase.

**Design trace:** What `OperationExecutor` is, `INV-9`, `INV-11`.

**Scope:** `OperationExecutor`, errors, unit tests, and current relayer users.

**Changes:**

- Record payout-token balance before the target call.
- Require the current balance increase to meet `minPayout`.
- Transfer only the current balance increase.
- Add a re-entry guard.
- Keep the existing generic call interface.

**Dependencies:** Task 6.

**Validation:**

- Test donations, re-entry, target revert, minimum payout, and zero payout.
- Run L1 operation and FPC funding tests.

**Completion:** Donations cannot satisfy or increase a current relayer payout.

### Task 8: Add withdrawal payload broadcast

**Outcome:** Clients and relayers can publish and retain future executor payloads without changing withdrawal settlement.

**Design trace:** Withdrawal payload availability, `INV-2`, `INV-3`.

**Scope:** L2 broadcast contract, client helper, relayer discovery, persistence, and availability tests.

**Changes:**

- Add 1 KiB and 16 KiB typed payload broadcast variants.
- Key broadcasts by the future withdrawal content hash.
- Add a client helper that broadcasts a supplied content hash and payload.
- Persist exact payload bytes before transaction data expires.
- Store candidates by `(contentHash, payloadHash)` until the new withdrawal message identifies the committed hash.
- Store the computed payload hash with the bytes.
- Keep out-of-band payload recovery.
- Do not change the current withdrawal API or message.

**Dependencies:** Task 7.

**Validation:**

- Test normal, missing, corrupt, duplicate, and later-supplied payloads.
- Test restart and reorg behavior.
- Confirm the current withdrawal message remains unchanged.

**Completion:** A future withdrawal job can recover payload bytes and authenticate them against its committed payload hash.

### Task 9: Add withdrawal executor primitives

**Outcome:** The executor interface and canonical payout executor exist without Portal integration.

**Design trace:** Executor interface, canonical plain withdrawal executor, `INV-4`, `INV-5`, `INV-9`, `INV-11`.

**Scope:** New core interface, plain executor, mock Portal tests, ABI generation, and deployment helpers.

**Changes:**

- Add `IWithdrawalExecutor.execute(asset, amount, userPayload, relayerPayload)`.
- Add ownerless `PlainWithdrawalExecutor` with immutable Portal and asset.
- Decode recipient and relayer tip from the committed payload.
- Decode tip recipient and optional manager from relayer data.
- Transfer only the exact current withdrawal amount.
- Reject unauthorized callers, assets, recipients, and tips.

**Dependencies:** Task 8.

**Validation:**

- Test caller, asset, amount, payload, tip, manager, and donation boundaries.
- Generate and verify Solidity and TypeScript ABIs.

**Completion:** Executor tests pass without calling the production Portal withdrawal path.

### Task 10: Retire the legacy exit subsidy

**Outcome:** Current withdrawals and refunds use user-funded tips only.

**Design trace:** Subsidies after the protocol hinge, `INV-10`, `INV-13`.

**Scope:** Pool, Portal reward contexts, withdrawal manager, relayer configuration, manifests, and subsidy tests.

**Changes:**

- Remove withdrawal and refund subsidy calls.
- Remove caller-supplied exit subsidy contexts.
- Delete the legacy withdrawal subsidy manager, mixed exit pricing, and selector policy structures.
- Deploy the prover subsidy manager through its own script.
- Delete relayer policy selectors and stored policy data.
- Keep the Solidity selector dispatcher until Task 11 deletes Pool.
- Keep deposit and prover subsidies active.
- Keep every current user-funded tip.

**Dependencies:** Task 9.

**Validation:**

- Run current withdrawal and refund payout tests.
- Confirm deposit and prover subsidy tests remain active.
- Search for exit policy selectors and mixed pricing fields.

**Completion:** No current exit operation can draw manager funds.

### Task 11: Make Portal exits direct and typed

**Outcome:** Callers use one typed Portal function per exit family, and Pool disappears.

**Design trace:** Names and selectors, refund flows, `INV-1`, `INV-6`, `INV-13`, `INV-14`.

**Scope:** Portal interfaces, Pool deletion, clients, relayer calldata, deployment, manifests, and exit tests.

**Changes:**

- Use `withdraw` and the three direct refund names.
- Pay each processor tip to the successful caller.
- Delete `processWithdrawal`, `Decoder`, and reward contexts.
- Delete Portal `release`, `POOL`, and direct-call restrictions.
- Delete every `_run*` helper.
- Delete Pool and its deployment artifacts.

**Dependencies:** Task 10.

**Validation:**

- Compare refund public inputs before and after the change.
- Run withdrawal, refund, freeze, and replay tests.
- Search Portal for `process*`, `_run*`, `release`, and `POOL`.

**Completion:** Portal escrow moves only through typed Portal operations.

### Task 12: Implement withdraw-and-execute

**Outcome:** Normal withdrawals commit an executor and payload hash across L2 and L1.

**Design trace:** Withdrawal message, Portal flow, value conservation, `INV-1` through `INV-9`, `INV-12`, `INV-14`.

**Scope:** Noir token, content hashing, effects, Portal, clients, TEE decoding, relayer jobs, generated outputs, and end-to-end tests.

**Changes:**

- Replace L2 `withdraw` with `withdraw_and_execute`.
- Commit executor, payload hash, amount, prover tip, and randomness.
- Verify the payload hash in Portal.
- Apply the current FPC cut before executor transfer.
- Transfer the exact executor amount and call the executor atomically.
- Add the selective settlement re-entry guard.
- Keep deposit re-entry available.
- Route relays through `OperationExecutor` and generic calldata jobs.
- Decode and relay canonical `PlainWithdrawalExecutor` payloads in the automated withdrawal flow.
- Require an explicit relayer-payload codec before another executor enters the automated flow.
- Reject canonical relayer tips above the calculated executor amount before L2 submission.
- Keep each job in the shared L1 submission batcher.
- Remove the normal withdrawal processor tip.
- Keep all refund circuits unchanged.

**Dependencies:** Task 11.

**Validation:**

- Run Noir, TypeScript, and Solidity content-hash parity tests.
- Run payload mismatch, executor revert, re-entry, freeze, and conservation tests.
- Run relayer discovery, simulation, retry, restart, and reorg tests.
- Run wallet and end-to-end plain withdrawal tests.
- Accept a canonical tip equal to the executor amount and reject one unit above it.
- Test normal and frozen FPC bounds without restricting generic executor payloads.

**Completion:** One new-version withdrawal format works end to end.

### Task 13: Add plain executor subsidy

**Outcome:** Plain withdrawals can draw one executor-specific subsidy budget.

**Design trace:** Subsidies after the protocol hinge, `INV-10`.

**Scope:** Plain executor, new manager, relayer payload, deployment, pricing, and farm-safety tests.

**Changes:**

- Add a manager pinned to Portal, asset, and `PlainWithdrawalExecutor`.
- Price a conservative gas lower bound at the current transaction gas price.
- Cap each payment by configuration and the manager balance.
- Let the relayer select a compatible manager.
- Pay the selected tip recipient directly.
- Return zero for disabled, exhausted, or invalid-price states.
- Keep the zero-manager path available.
- Do not add refund subsidies.

**Dependencies:** Task 12.

**Validation:**

- Measure the cheapest repeated warm outer transaction.
- Test farming bounds, authorization, exhaustion, donations, and manager mismatch.
- Run relayer profitability tests with and without subsidy.

**Completion:** Plain subsidy contains no Portal selector or refund policy.

### Task 14: Remove transition surfaces

**Outcome:** The repository contains only final-version names, interfaces, artifacts, and configuration.

**Design trace:** Deployment and compatibility, names and selectors, `INV-13`.

**Scope:** Legacy types, exports, generated outputs, manifests, CLI options, tests, and conceptual documentation.

**Changes:**

- Remove stale Pool, batch, selector, reward-context, and old withdrawal artifacts.
- Remove obsolete CLI and manifest fields.
- Regenerate ABIs, constants, fixtures, and schemas from canonical sources.
- Update conceptual documentation for final behavior.
- Keep old deployed-version operational guidance separate.
- Keep SQLite row isolation for legacy withdrawal records. It prevents the new executor from reading old-format jobs.
- Add a read-only legacy job exporter. Document the version-pinned manual completion procedure.

**Dependencies:** Task 13.

**Validation:**

- Run removed-symbol searches.
- Run generated-output checks.
- Run all affected format, lint, build, unit, and end-to-end checks.

**Completion:** No transition-only surface remains in the new deployment. Operators can inspect and complete quarantined legacy jobs with the pinned old release.

## Final integration

Run `./l1-contracts/bootstrap.sh build` and focused L1 tests for each L1 pull request.

Run `./noir-projects/bootstrap.sh test` for the protocol hinge.

Run each affected TypeScript workspace build and test.

Run full TypeScript lint after shared ABI, export, configuration, or generated-output changes.

Run `./bootstrap.sh format --check` before every pushed branch.

Run generated-output checks against the canonical generated paths.

Run an independent design-conformance review after the top branch passes integration checks.

## Residual risk

Private builders can still include or leak a reverting relayer transaction.

Payload withholding can delay a withdrawal until another party supplies matching bytes.

Mainnet fork measurements depend on current external protocol behavior and configured RPC access.

No test can prove future third-party executor safety. Users must commit only reviewed executors.
