# Registration by deposit

## Summary

This document defines registration by deposit: a signup flow that replaces the X-login gate with a funded deposit. The user funds the predicted address of their 4337 `OxideAccount` with at least the registration floor of the fee token (mainnet DAI; a test token elsewhere). One sponsored UserOp then does the full signup atomically:

1. Deploys the account (ERC-4337 `initCode` through the canonical v0.8 EntryPoint).
2. Approves the `RegistrationController` for the funded amount.
3. Calls `RegistrationController.registerAndDeposit(amount, record, domainAuth)`, which pays the registration fee, writes the name into the `AccountRegistry`, and bridges the remainder to L2 through `Pool.relayedDeposit`.
4. Installs the first r1 (passkey) key, which retires the bootstrap key.
5. Writes account data (for example an xmtp handle).

The sponsorship is the existing `OxidePaymaster`; the batch is plain ERC-7821 execution signed by the bootstrap key. If any leg reverts (name taken, amount below the floor), the whole call phase rolls back: the funds stay in the account and a corrected retry succeeds.

## Flow

```
user                                  operator                      L1
 |                                       |                           |
 | fund predicted account with >= floor  |                           |
 |-------------------------------------------------------------->   | (plain ERC-20 transfer)
 |                                       |                           |
 | request signup (name, keys)           |                           |
 |-------------------------------------> |                           |
 |                                       | sign NameClaim (EIP-712)  |
 |                                       | sponsor + bundle UserOp   |
 |                                       |-------------------------> | EntryPoint.handleOps
 |                                       |                           |  -> deploy account (initCode)
 |                                       |                           |  -> approve controller
 |                                       |                           |  -> registerAndDeposit
 |                                       |                           |     -> fee to feeRecipient
 |                                       |                           |     -> AccountRegistry.writeRegistration
 |                                       |                           |     -> Pool.relayedDeposit -> Portal
 |                                       |                           |  -> addAuthKey (first r1 key)
 |                                       |                           |  -> setData
```

In `registerAndDeposit`:

- `amount` must be at least `REGISTRATION_MIN + REGISTRATION_FEE`.
- `REGISTRATION_FEE` goes to `feeRecipient` (the FPC funder).
- `amount - REGISTRATION_FEE` goes through `Pool.relayedDeposit` into the portal, credited to `record.recipientCommitment`. The `feeRecipient` doubles as the deposit relayer, so the pool's deposit fee also lands there.
- The controller pins a dedicated, never-funded `DepositSubsidyManager`: `relayedDeposit` requires a nonzero manager, and an unfunded one quotes a zero subsidy, so registration deposits draw no relayer subsidy.

## Trust model

- **UserOp signature as consent.** `registerAndDeposit` reads the owner as `msg.sender`. Only an op signed for the owner account reaches this call, so no separate consent signature is necessary. The record has no `owner` field.
- **NameClaim as name authorization.** The domain owner signs an EIP-712 `NameClaim(nameHash, userAddress, nonce, deadline)`. The domain owner only signs claims for predicted `OxideAccount` addresses, so owner-binding rides the NameClaim itself. The nonce is single-use.
- **The fee as the sybil gate.** The registration fee replaces the X-login check: it prices sponsored signups so an attacker cannot drain the paymaster with free registrations. The fee is sized to cover the paymaster gas plus the sponsorship subsidy.
- **The controller as the replaceable policy module.** The registry must never be redeployed once names exist — a redeploy re-pins every record. Everything likely to change (fee schedule, token support, deposit routing) lives in the `RegistrationController`. The domain owner swaps controllers with one `setRegistrationController` call; `writeRegistration` accepts only the CURRENT controller, so a swapped-out controller is rejected the moment the pointer moves.
- **`userSignup` stays.** The wallet's current flow keeps working during the transition; removal is a follow-up.

## What this changes on the Pool

`Pool.relayedDeposit` is permissionless: the SIPA-caller gate was removed so the controller can reuse the deposit rail as-is. This removes the DepositSubsidy farm protection — a direct caller runs cheaper than the modeled cheapest SIPA sweep and can farm the difference. The mitigation is operational: deposit subsidy managers are operator-funded and stay unfunded or tightly capped. Re-gating `relayedDeposit` is an explicit follow-up.

The SIPA system is unchanged: SIPA remains a single-type deposit forwarder, and `sipa.md` needs no changes.

## Deployment

The controller is version-scoped: it binds the version's Pool, so each version deploy creates a fresh controller (plus its dedicated subsidy manager) and the domain owner re-points the registry at it. The deployment-env manifest publishes the address as `registrationController` in the version entry; the wallet repo (account-service gate and front-core op builder) consumes it there.

## Out of scope (deferred)

- USDC/USDT support (per-token terms table plus the Pool's existing 3pool swap path).
- Fee waiver and a beneficiary allowlist.
- Re-gating `relayedDeposit`.
- Removal of `userSignup` and the X-login surface once the wallet cuts over.
- A sponsored "evacuate" op policy for underfunded accounts (wallet / account-service concern).
