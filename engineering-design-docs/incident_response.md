# Incident response

This document tells an operator what to do when a prod alert fires. It covers where alerts go, the levers that remain after the deploy renounces portal ownership, and how to trace one stuck deposit, withdrawal or swap.

## Where alerts go

Each deployment environment posts its alarms to its own Slack channel through Amazon Q in chat. The routes are in `infra/bootstrap/alerting.tf`.

- A critical alert starts with `:rotating_light:`. It means users cannot use a core path, or funds may be at risk.
- A warning starts with `:warning:`. It means something needs work soon, or a compliance event occurred.
- Each alert thread gets a recovery message when the alarm clears.
- The AWS budget posts to the same channel.

Nobody is paged. The team watches the channel. Every message names the condition, the impact, a first step, and links to the dashboard and the alarm.

## Critical alerts

| Alert | What it means | First step |
|---|---|---|
| Portal frozen | Deposits and withdrawals on that portal stop. Users can only take refunds. | Read the portal's `Frozen` event and check the canonical rollup in the Aztec Registry. |
| Portal escrow draining | More than the threshold left one portal, net of deposits, in about one hour. | List the portal's recent `WithdrawalOrRefund` and token `Transfer` events. Compare them with the TEE router logs. |
| Unknown TEE registered | A key that our registrar did not register can now sign withdrawals on a portal. | Find the `TEEAdded` transaction. Confirm whether the enclave belongs to our fleet. |
| Enclave image approved | A portal allow-listed a new PCR0. After renounce, nobody should be able to do this. | Find the `TEEPcr0Approved` transaction. |
| Deposit not swept | A funded, broadcast SIPA still holds its deposit after the threshold. | See [Trace a stuck deposit](#trace-a-stuck-deposit). |
| L1 observer stale | The freeze, drain and balance alerts cannot fire. | Read the observer Lambda log group, then check the L1 RPC. |
| Withdrawal not executed, Swap not executed | A burned withdrawal, or a swap escrow, has not settled on L1 in time. | See [Trace a stuck withdrawal](#trace-a-stuck-withdrawal) or [Trace a stuck swap](#trace-a-stuck-swap). |
| No routable TEE, TEE requests failing | Transfers and withdrawals cannot get a signature. | Check the version's router, Auto Scaling group and host boot logs. |
| Resolver down, failing or slow, watcher stopped, broadcasts failing | Users cannot start a deposit, or funded deposits do not reach L2. | Check the resolver dashboard, then the gateway Lambda or watcher logs. |
| Telemetry pipeline stopped | Every metric alarm is blind. | Check the collector ECS service and its logs. |

## Levers that remain

The deploy renounces portal ownership after it approves the PCR0. The owner freeze path stays in the contract, but nobody can call it. Know what each remaining lever does and what it does not stop.

- **Scale the TEE fleet to zero.** Set the version's Auto Scaling group capacity to 0. Our enclaves stop signing. This does not stop a withdrawal that an enclave already signed. It does not stop an enclave that someone else registered with the approved PCR0.
- **Stop the resolver watcher.** Stop the `oxide-resolver-watcher` unit on the service host. New deposits stop being broadcast. Funds already in SIPAs stay there, and users can recover them.
- **Stop resolves.** Set the gateway's reserved concurrency to 0. Users cannot get new deposit addresses.
- **Freeze the portal.** Anyone can call `freeze()` once the Aztec Registry moves the canonical rollup away from the portal's rollup. Only Aztec can move the canonical rollup.
- **Relayer kill switch.** `DISABLE_SUBMISSION` stops a Labs relayer. Prod runs no Labs relayer, so this lever does not exist in prod.

Record the Aztec contact for a canonical-rollup move here before launch.

## Trace a stuck deposit

1. Find the SIPA address. The user's wallet shows it.
2. Search the resolver gateway log group for `sipa <address>`. The `resolved` line gives the portal.
3. Search the resolver watcher log group for the SIPA:
   - `sipa <address> funded`: the watcher saw the deposit on L1.
   - `broadcast sipa <address> (..., l2 tx <hash>)`: the watcher broadcast the sweep operation on L2.
   - `broadcast finalized but not swept`: the L2 broadcast finalized, and no relayer swept the SIPA on L1.
   - `settled on L1; dropped resolution`: the SIPA holds no deposit token at the finalized block. The sweep, or a user recovery, settled.
4. If the deposit is not swept, check that a relayer is executing L1 operations. Prod runs no Labs relayer, so a third-party relayer must sweep it. Check the deposit subsidy balance on the L1 observer dashboard.
5. On L1, a sweep emits `Sweep` from the SIPA and `Deposit` from the portal.

## Trace a stuck withdrawal

1. Get the L2 burn transaction hash from the user.
2. Search the TEE router log group for the request. Every router response carries `x-request-id`. The enclave writes no logs that an operator can read in prod.
3. Check that the rollup proved the burn's checkpoint. A "Rollup proving stalled" alert means every withdrawal waits.
4. Search the resolver watcher log group for the L2 tx hash. The L1 operation monitor logs `settled` when the L1 Outbox consumes the withdrawal message. The "Withdrawal not executed" alert names this case.
5. On L1, the portal emits `WithdrawalOrRefund` when the withdrawal executes.

## Trace a stuck swap

A swap-on-withdraw withdrawal pays into a swap escrow. A second L1 operation then swaps from the escrow to the user.

1. Get the escrow address from the user's wallet.
2. Check the escrow's token balance on L1. A balance means the withdrawal executed but the swap did not.
3. Look for `SwapEscrowExecuted` for the escrow on the swap escrow factory, and `SwapEscrowRecovered` from the escrow. The "Swap not executed" alert fires when neither happens in time.
4. If neither exists, the user can recover the funds with their account passkey.
