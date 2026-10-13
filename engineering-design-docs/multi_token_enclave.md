# Multi-Token Enclave

One enclave image and one fleet that serve every Oxide token. Enclave trust moves out of each portal into a shared TEE registry. Portals come from an immutable factory. The only choice in the system is which version users follow.

Status: Implemented in the L1 contracts, the token and the deployer, with the differences in [Implementation](#implementation).

---

## Before this design

- The L1 portal and L2 token addresses are build arguments of the enclave image.
- AWS Nitro measures the image into PCR0, so the measurement itself is specific to one portal.
- Each portal holds an allow-list of PCR0 measurements. The owner approves them at deployment and then renounces, so the allow-list is immutable.
- A change in the enclave code produces a new PCR0 that no live portal can accept. It therefore requires new portals for every token, each with its own fleet and registrations.

## Goals

- One image and one fleet serve every Oxide token, including tokens deployed after the fleet is running.
- No standing power on-chain: nobody can change what a deployed contract trusts. The one power left is the app's default factory choice, which steers only where new and unregistered accounts deposit.
- New token deployments are permissionless and simple: portals are immutable from birth, with no `initialize` step.
- Enclave code upgrades ship as new versions that live beside the old ones. Users move by changing their factory choice.

---

## Design

| Contract             | Holds                                                                                            | Written by                                                                        |
| -------------------- | ------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------- |
| `TeeRegistry` (L1)   | The one PCR0 measurement it trusts, fixed at construction.                                       | Nobody. The measurement is a constructor argument and never changes.              |
|                      | Binding map: signer address → the keys it attested to.                                           | Anyone with a valid attestation for that measurement (in practice the registrar). |
| `PortalFactory` (L1) | Deployed portals, one per L1 underlying token. Pins one L2 token class id and one `TeeRegistry`. | Anyone, with a derivation proof for the L2 token address (see Token deployment).  |

### Signer registration proof

`TeeRegistry.registerTee` emits an L1→L2 message with the signer's keys. No contract consumes it. The rollup adds it to the L1→L2 message tree and it stays there, so the binding needs no L2 copy. To check a signer, the wallet and the enclave prove that the message is in the tree of a block header they trust, the same way the enclave checks deposit messages today. The message hash includes the leaf index, so the enclave publishes its leaf index together with its key.

### Versions and factory choice

A **version** is one deployment set: a `TeeRegistry` with its PCR0 (a registry can serve more than one version), a `PortalFactory` bound to it, and the token class the factory pins. Every contract in the set is immutable, so a version never changes after deployment. It can only be joined or left.

A factory implies the complete map from L1 asset to L2 token and portal (see Token deployment), so there is nothing to curate inside a version. The only choice is which version to follow. Each account records a **factory choice**, and the app sets the default for new and unregistered accounts. A new choice changes where future deposits go.

### Deposit addresses

The `ForwardingTable` lists the tokens that a user's deposit address accepts, with the portal, the tip and the deposit fee of each token. One deposit address then accepts every listed token. See [ForwardingTable](./l1_user_account_management.md#forwardingtable).

---

## Flows

### New enclave version

```mermaid
flowchart LR
    Deployer -- "1 · deploy (PCR0)" --> TeeRegistry2["TeeRegistry v2"]
    Deployer -- "1 · deploy" --> Factory2["PortalFactory v2"]
    Instance["Enclave instance<br/>(fresh keys, attestation)"] --> Registrar
    Registrar -- "2 · registerTee(attestation)" --> TeeRegistry2
    TeeRegistry2 -- "2 · L1→L2 msg (signer keys)" --> Tree["L1→L2 message tree"]
    App -- "3 · switch default factory" --> Users
```

1. A code change produces a new image and a new PCR0. Because the measurement is fixed at construction, shipping it means deploying a new **version** (see Versions and factory choice): anyone deploys a `TeeRegistry` carrying the new PCR0 and a `PortalFactory` bound to it. No existing contract changes.
2. A new fleet boots with the new image. At boot each **enclave instance** generates fresh keys and obtains a Nitro attestation that commits to them, and the **registrar** submits it to `TeeRegistry.registerTee`. The registry verifies the attestation, requires the PCR0 to match its own, stores the binding signer → keys, and emits the L1→L2 message that records it on L2 (see Signer registration proof). The instance then serves every token of its version. The image contains no token or portal address, only chain ID and rollup version.
3. The app switches its default factory to the new version and users migrate at their own pace by moving funds from deprecated version's portals to new ones.

Old instances keep serving until they retire: an instance has a fixed signature budget, then shuts down and its keys are gone. The binding map only grows and keys are never revoked. Registration against an old registry stays permissionless, so anyone can boot instances of an old image and keep an old version serviceable for as long as its users need it. The same permanence cuts the other way: a vulnerability found in an image can never be revoked. Its registry keeps accepting registrations and its portals keep honoring its signatures, so funds left in that version stay exposed until their owners move them to a new one.

### Withdrawal

```mermaid
flowchart LR
    Wallet -- "1 · addresses" --> Token["L2 token"]
    Wallet -- "2 · registration proofs: pinned key, note signers" --> Node["L2 node<br/>(L1→L2 message tree)"]
    Wallet -- "3 · sealed request for (portal, token)" --> Router
    Router --> Enclave
    Enclave -- "4 · WITHDRAWAL signature" --> Wallet
    Wallet -- "5 · L2 tx" --> Token
    Token -- "6 · msg + WITHDRAWAL_FINALIZED signature" --> Processor
    Processor -- "7 · withdraw()" --> Portal
    Portal -- "8 · isRegisteredSigner" --> TeeRegistry
```

1. The **wallet** knows only the token address, as today. It asks the **L2 token** for its portal and for its version's `TeeRegistry`.
2. It fetches an attestation from the fleet (the router hands out one enclave) and pins that enclave, as today. It then proves two registrations against the **L1→L2 message tree**: the pinned key, and the signer key of each note it will spend (see Signer registration proof).
3. It seals a request to that enclave, naming the `(portal, token)` pair, and sends it through the **router**.
4. The **enclave** validates the request as today. It also proves its own registration in the L1→L2 message tree of the anchor header, as it does for deposits (today it checks the token's signer list). It returns the `WITHDRAWAL` signature.
5. The wallet sends the L2 transaction, and the **L2 token** emits the L2→L1 message.
6. The **processor** (relayer) picks up the message together with the `WITHDRAWAL_FINALIZED` signature.
7. It calls `withdraw()` on the **portal**, which recovers the signer from the signature.
8. The portal asks **TeeRegistry** `isTeeRegistered(signer)`, the one step that replaces the portal's own binding map. Two signatures, two domains, one check.

### Token deployment

```mermaid
flowchart LR
    Anyone -- "1 · compute portal address from underlying" --> Anyone
    Anyone -- "2 · deploy (portal address in immutables)" --> Token["L2 token"]
    Anyone -- "3 · deployPortal(underlying, token, proof)" --> Factory[PortalFactory]
    Factory -- "4 · verify derivation" --> Factory
    Factory -- "5 · CREATE2" --> Portal
    Portal -- "6 · reads L2 token address" --> Factory
```

1. Anyone computes the portal address from the underlying. The portal address is a CREATE2 function of the factory and the underlying alone, so it is computable before anything is deployed.
2. They deploy the **L2 token** with that portal address in its immutables hash. We believe the deployment step itself can go too. Today the token's only public functions are its constructor and the `name`/`symbol`/`decimals` getters; if those move into the address preimage, the token has no public bytecode and is usable from its address alone. We will explore that as part of this change.
3. They call `PortalFactory.deployPortal(underlying, token, proof)`, naming the L2 token address explicitly.
4. The factory recomputes the portal address for `underlying` and verifies that `token` derives from its pinned class id with that portal address in the immutables hash.
5. The factory deploys the portal with CREATE2 and records the pair (one portal per underlying). The portal's constructor takes only the underlying, which is what keeps its address a function of the underlying alone.
6. During construction the portal calls back into the factory for the L2 token address (the UniswapV3 pattern). The portal is immutable from birth, bound to the token and to `TeeRegistry` for its signer check. There is no `initialize`, no owner, nothing to renounce.

## What a change redeploys

### Derivation chain

Every identifier in a version commits to the one before it:

```mermaid
flowchart LR
    PCR0 -- "constructor arg" --> Registry[TeeRegistry]
    Registry -- "pinned at construction, with the token class id" --> Factory[PortalFactory]
    Factory -- "CREATE2 preimage, with the underlying" --> Portal["Portal address"]
    Portal -- "immutables hash" --> Token["L2 token address"]
```

Change one link and every identifier to its right changes. Every contract is immutable, so a change never edits anything in place: it deploys new things beside the old. What each kind of change forces:

| Change                                 | Redeploys                                                                                                                                                         | Users see                                                                          |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| List a new asset                       | Nothing. Anyone calls `deployPortal` on the existing factory.                                                                                                     | Nothing.                                                                           |
| Fleet operations (boot, retire, scale) | Nothing. Instances register permissionlessly against their version's registry.                                                                                    | Nothing.                                                                           |
| New enclave image (new PCR0)           | A full new version: `TeeRegistry`, `PortalFactory`, all portals.                                                                                                  | New L2 token addresses. Users migrate by moving funds to the new version's tokens. |
| New L2 token class                     | `PortalFactory`, all portals. The `TeeRegistry` and fleet stay, if the enclave still understands the new class. An incompatible class change is also a new image. | New L2 token addresses. Users migrate by moving funds to the new version's tokens. |
| New L1 portal code                     | `PortalFactory`, all portals, and new L2 token addresses too, because the token's immutables commit to its portal and so to its version.                          | New L2 token addresses. Users migrate by moving funds to the new version's tokens. |
| New rollup version                     | Everything, fleet included: portals pin the Outbox version, the image bakes the rollup version, and recompilation changes the class id anyway.                    | New L2 token addresses. Users migrate by moving funds to the new version's tokens. |

The table has a sharp edge worth stating plainly: **every code change, on either layer, ends in new L2 token addresses.** The token address commits to its version, and the version commits to the code, so there is no such thing as an in-place fix, only a new version users migrate into. The rows that stay free are the ones we expect to be frequent (listings, fleet churn). The rows that force migration are the ones we plan to batch into rollup upgrades.

## Implementation

The implementation is different from the design above in these points:

- `PortalFactory.deployPortal(underlying, l2Token, caps)` is `onlyOwner`. The factory owner pairs each portal with its L2 token, and the factory does not verify a derivation proof. The trust model lists this trust in the owner.
- The portal constructor takes the underlying and the caps (`txAmountCap`, `rate`, `globalLimit`), and the CREATE2 salt is fixed. Thus the portal address is a function of the factory, the underlying and the caps, and a factory has one portal for each underlying and set of caps. `PortalFactory.predictPortalAddress(underlying, caps)` gives the address before deployment.
- No contract records a per-account factory choice. An app selects its deployment from the deployment manifests.
- The L2 token has no constructor. Its address commits to its immutables: the portal, the `TeeRegistry`, the name, the symbol, the decimals and the max note amount, which is equal to `txAmountCap`. The deploy publishes the token and locks its class-update delay before it deploys the portal.

### Deployment

The deployer deploys one version as a **bridge factory** unit (`bfc-`): the `TeeRegistry` for the PCR0 of one enclave build, the `PortalFactory` bound to it, the refund verifiers, and the `CertManager` and `NitroValidator`. Its deploy waits for a person to approve the PCR0. This replaces the PCR0 approval and the owner renounce on each portal.

A **bridge** unit (`brg-`) is one portal of a bridge factory and its L2 token. A **fleet** unit (`flt-`) runs the enclave image of one bridge factory and serves every bridge of that factory. Each row of [What a change redeploys](#what-a-change-redeploys) that redeploys the `TeeRegistry` or the `PortalFactory` is a new bridge factory, with new bridges and a new fleet. A new asset is a new bridge on the current bridge factory. See [Changing a deployment](../deployer/docs/changing-a-deployment.md).
