# Multi-Token Enclave

One enclave image and one fleet that serve every Oxide token. Enclave trust moves out of each portal into a shared TEE registry; portals come from an immutable factory; the only choice in the system is which version users follow.

Status: Reviewed and waiting to be implemented.

---

## Today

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

| Contract                   | Holds                                                              | Written by                                                                            |
| -------------------------- | ------------------------------------------------------------------ | ------------------------------------------------------------------------------------- |
| `TeeRegistry` (L1)         | Allow-list of PCR0 measurements, fixed at construction.            | Nobody. The list is a constructor argument and never changes.                         |
|                            | Binding map: signer key → PCR0.                                    | Anyone with a valid attestation for an allow-listed PCR0 (in practice the registrar). |
| `PortalFactory` (L1)       | Deployed portals, one per L1 underlying token. Pins one L2 token class id and one `TeeRegistry`. | Anyone, with a derivation proof for the L2 token address (see Token deployment).      |
| `TeeRegistryMirror` (L2)   | Copy of the allow-list and the binding map.                        | Anyone, by consuming the L1→L2 messages `TeeRegistry` emits.                          |
| `PortalFactoryMirror` (L2) | Copy of L2 token → portal.                                         | Anyone, by consuming the messages `PortalFactory` emits.                              |

### Versions and factory choice

A **version** is one deployment set: a `TeeRegistry` with its PCR0 list (a registry can serve more than one version), a `PortalFactory` bound to it, their two mirrors, and the token class the factory pins. Every contract in the set is immutable, so a version never changes after deployment — it can only be joined or left.

A factory implies the complete map from L1 asset to L2 token and portal (see Token deployment), so there is nothing to curate inside a version. The only choice is which version to follow. Each account records a **factory choice**; the app sets the default for new and unregistered accounts. A new choice changes where future deposits go.

---

## Flows

### New enclave version

```mermaid
flowchart LR
    Deployer -- "1 · deploy (PCR0 list)" --> TeeRegistry2["TeeRegistry v2"]
    Deployer -- "1 · deploy" --> Factory2["PortalFactory v2"]
    TeeRegistry2 -- "2 · L1→L2 msgs" --> Mirror2["TeeRegistryMirror v2"]
    Instance["Enclave instance<br/>(fresh keys, attestation)"] --> Registrar
    Registrar -- "3 · registerTee(attestation)" --> TeeRegistry2
    App -- "4 · switch default factory" --> Users
```

1. A code change produces a new image and a new PCR0. Because the allow-list is fixed at construction, shipping it means deploying a new **version** (see Versions and factory choice): anyone deploys a `TeeRegistry` carrying the new PCR0 list and a `PortalFactory` bound to it. No existing contract changes.
2. The new registry emits its allow-list as L1→L2 messages at deployment; anyone consumes them into the new **TeeRegistryMirror**.
3. A new fleet boots with the new image. At boot each **enclave instance** generates fresh keys and obtains a Nitro attestation that commits to them; the **registrar** submits it to `TeeRegistry.registerTee`. The registry verifies the attestation, requires the PCR0 to be allow-listed, stores the binding signer → PCR0, and emits one more L1→L2 message into the mirror. The instance then serves every token of its version; the image contains no token or portal address, only chain ID and rollup version.
4. The app switches its default factory to the new version and users migrate at their own pace by moving funds from deprecated version's portals to new ones.

Old instances keep serving until they retire: an instance has a fixed signature budget, then shuts down and its keys are gone. The binding map only grows and keys are never revoked. Registration against an old registry stays permissionless, so anyone can boot instances of an old image and keep an old version serviceable for as long as its users need it. The same permanence cuts the other way: a vulnerability found in an image can never be revoked — its registry keeps accepting registrations and its portals keep honoring its signatures, so funds left in that version stay exposed until their owners move them to a new one.

### Withdrawal

```mermaid
flowchart LR
    Wallet -- "1 · addresses" --> Token["L2 token"]
    Wallet -- "2 · pinned key, note signers" --> Mirror[TeeRegistryMirror]
    Wallet -- "3 · sealed request for (portal, token)" --> Router
    Router --> Enclave
    Enclave -- "4 · WITHDRAWAL signature" --> Wallet
    Wallet -- "5 · L2 tx" --> Token
    Token -- "6 · msg + WITHDRAWAL_FINALIZED signature" --> Processor
    Processor -- "7 · withdraw()" --> Portal
    Portal -- "8 · isRegisteredSigner" --> TeeRegistry
```

1. The **wallet** knows only the token address, as today. It asks the **L2 token** for its portal (which the token reads from `PortalFactoryMirror`) and for its `TeeRegistryMirror`.
2. It fetches an attestation from the fleet (the router hands out one enclave) and pins that enclave, as today. It then looks up two things in **TeeRegistryMirror**: the pinned key, and the signer key of each note it will spend. Each must be bound to an allow-listed PCR0.
3. It seals a request to that enclave, naming the `(portal, token)` pair, and sends it through the **router**.
4. The **enclave** validates the request as today. It also checks that its own key is bound in the token's **TeeRegistryMirror** (today it checks the token's signer list). It returns the `WITHDRAWAL` signature.
5. The wallet sends the L2 transaction; the **L2 token** emits the L2→L1 message.
6. The **processor** (relayer) picks up the message together with the `WITHDRAWAL_FINALIZED` signature.
7. It calls `withdraw()` on the **portal**, which recovers the signer from the signature.
8. The portal asks **TeeRegistry** `isRegisteredSigner(signer)` — the one step that replaces the portal's own binding map. Two signatures, two domains, one check.

### Token deployment

```mermaid
flowchart LR
    Anyone -- "1 · deployPortal(underlying, proof)" --> Factory[PortalFactory]
    Factory -- "1 · verify derivation" --> Factory
    Factory -- "2 · one L1→L2 msg" --> Mirror[PortalFactoryMirror]
    Anyone2["Anyone"] -- "3 · consume" --> Mirror
    Token["L2 token"] -- "4 · reads its portal" --> Mirror
```

1. The **L2 token** carries the underlying L1 token in its immutables hash. With everything else fixed per version, the token address is a pure function of the underlying. Anyone calls `PortalFactory.deployPortal(underlying, proof)`; the factory verifies that the claimed L2 address derives from its pinned class id with `underlying` in the immutables hash, deploys the portal, records it (one portal per underlying), and emits one L1→L2 message. The portal is immutable from birth, bound to the token and to `TeeRegistry` for its signer check; there is no `initialize`, no owner, nothing to renounce.
2. The factory's message carries the (underlying, token, portal) binding.
3. Anyone consumes the message into **PortalFactoryMirror**.
4. The **L2 token** reads its portal from the mirror whenever it needs it (L2→L1 messages, deposit claims) and is live. Before step 3, those calls fail, which is the intended behaviour.

The derivation check makes squatting impossible: for a given class and underlying exactly one token address exists, and only a genuine instance of the pinned class can prove it. A contract of any other class has a different class id, so its proof fails and no portal can ever bind to it.

The factory pins portal bytecode and the token class id, so a change to either is a new version (see Versions and factory choice). Because the token's immutables commit to its version, a new version also means new L2 token addresses; old tokens keep their old portal and their old fleet.

---

## What a change redeploys

Every contract is immutable and the token's immutables commit to its version, so a change never edits anything in place — it deploys new things beside the old. What each kind of change forces:

| Change                                 | Redeploys                                                                                                                                                                    | Users see                                       |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- |
| List a new asset                       | Nothing. Anyone calls `deployPortal` on the existing factory.                                                                                                                 | Nothing.                                        |
| Fleet operations (boot, retire, scale) | Nothing. Instances register permissionlessly against their version's registry.                                                                                                | Nothing.                                        |
| New enclave image (new PCR0)           | `TeeRegistry`, `PortalFactory`, both mirrors, all portals — a full new version.                                                                                               | New L2 token addresses; users migrate by moving funds to the new version's tokens.  |
| New L2 token class                     | `PortalFactory`, its mirror, all portals. The `TeeRegistry` and fleet stay, if the enclave still understands the new class; an incompatible class change is also a new image.  | New L2 token addresses; users migrate by moving funds to the new version's tokens.  |
| New L1 portal code                     | `PortalFactory`, its mirror, all portals — and, because the token's immutables commit to its version, new L2 token addresses too.                                    | New L2 token addresses; users migrate by moving funds to the new version's tokens.  |
| New rollup version                     | Everything, fleet included: portals pin the Outbox version, the image bakes the rollup version, and recompilation changes the class id anyway.                                 | New L2 token addresses; users migrate by moving funds to the new version's tokens.  |

The table has a sharp edge worth stating plainly: **every code change, on either layer, ends in new L2 token addresses.** The token address commits to its version, and the version commits to the code — so there is no such thing as an in-place fix, only a new version users migrate into. The rows that stay free are the ones we expect to be frequent (listings, fleet churn); the rows that force migration are the ones we plan to batch into rollup upgrades.
