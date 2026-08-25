# Registration by deposit

## Summary

This document defines registration by deposit: a signup flow that replaces the X-login gate with a funded deposit.
Instead of funding the RegistrationSIPA as Joe proposed I would have the user funds the predicted address of their 4337 `OxideAccount` with at least the registration floor of the fee token (mainnet DAI; a test token elsewhere). We leverage the generality of ERC4337 here and one sponsored UserOp then does the full signup atomically via a newly introduced `RegistrationController` contract (called RegistrationTerms in Joe's approach).

Given that the registration flow requirements are likely to change we can give the AccountRegistry owner the ability to set a new RegistrationController contract. That way we should not ever need to upgrade AccountRegistry which I perceive as core requirement to try to satisfy as migrating AccountRegistry is not straightforward as it's stateful.

Below is the flow. In one bundle we:
1. Deploys the `OxideAccount` (ERC-4337 `initCode` through the canonical v0.8 EntryPoint).
2. Approves the `RegistrationController` for the funded amount.
3. Calls `RegistrationController.registerAndDeposit(amount, record, domainAuth)`, which pays the registration fee, writes the name into the `AccountRegistry`, and bridges the remainder to L2 through `Pool.relayedDeposit`.
4. Installs the first r1 (passkey) key, which retires the bootstrap key.
5. Writes account data (for example an xmtp handle).


The sponsorship is the existing `OxidePaymaster`; the batch is plain ERC-7821 execution signed by the bootstrap key. If any leg reverts (name taken, amount below the floor), the whole call phase rolls back: the funds stay in the account and a corrected retry succeeds (hey user the name was taken, do you want a different one or withdraw the funds somewhere?).

ERC4337 allows us to deploy the contract and execute the registration flow in one atomic bundle.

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
- `amount - REGISTRATION_FEE` goes through `Pool.relayedDeposit` into the portal, credited to `record.recipientCommitment`. The `feeRecipient` doubles as the deposit relayer, so the pool's deposit fee also lands there.
- The controller pins a dedicated, never-funded `DepositSubsidyManager`: `relayedDeposit` requires a nonzero manager, and an unfunded one quotes a zero subsidy, so registration deposits draw no relayer subsidy.

## Why forcing the concept of SIPA here doesn't make sense?

SIPA stands for Segregated Incoming Payment Address and it makes sense to use explicitly in situations where we need the full intent to be encoded in the address itself.
This requirement has been forced on us by the resolver flow.
Here there is no requirement like that because the account contract has keys and hence can sign whatever operation.
In the resolver flow we specifically needed to avoid the sender in any way manipulating what happens with the funds once he sends them to the address.
Here this is not a concern so using this CREATE2 contract is an overhead.