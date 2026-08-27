# Multi-Token Enclave

One enclave image and one fleet that serve every Oxide token. Enclave trust moves out of each portal into a shared TEE registry; portals come from a factory.

Status: draft for review.

---

## Today

- The L1 portal and L2 token addresses are build arguments of the enclave image.
- AWS Nitro measures the image into PCR0, so the measurement itself is specific to one portal.
- Each portal holds an allow-list of PCR0 measurements. The owner approves them at deployment and then renounces, so the allow-list is immutable.
- A change in the enclave code produces a new PCR0 that no live portal can accept. It therefore requires new portals for every token, each with its own fleet and registrations.

## Goals

- One image and one fleet serve every Oxide token, including tokens deployed after the fleet is running.
- An enclave code upgrade does not require redeploying portals or tokens.
- An enclave version can be revoked (for example, after a vulnerability is found).
- New token deployments are simpler: portals are immutable from birth, with no `initialize` step.

---

## Design

| Contract                   | Holds                                                         | Written by                                                                            |
| -------------------------- | ------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `TeeRegistry` (L1)         | Allow-list of PCR0 measurements.                              | The owner (see open questions).                                                       |
|                            | Binding map: signer key → PCR0.                               | Anyone with a valid attestation for an allow-listed PCR0 (in practice the registrar). |
| `PortalFactory` (L1)       | Deployed portals and their L2 token, one portal per L2 token. | Its controller (see open questions).                                                  |
| `TeeRegistryMirror` (L2)   | Copy of the allow-list and the binding map.                   | Anyone, by consuming the L1→L2 messages `TeeRegistry` emits.                          |
| `PortalFactoryMirror` (L2) | Copy of L2 token → portal.                                    | Anyone, by consuming the messages `PortalFactory` emits.                              |

---

## Flows

### New enclave version, and revocation

```mermaid
flowchart LR
    Owner -- "1 · approve / revoke PCR0" --> TeeRegistry
    TeeRegistry -- "2 · one L1→L2 msg" --> TeeRegistryMirror
    Instance["Enclave instance<br/>(fresh keys, attestation)"] --> Registrar
    Registrar -- "3 · registerTee(attestation)" --> TeeRegistry
```

1. A code change produces a new image and a new PCR0. The **owner** calls `TeeRegistry.approvePcr0`. Revocation is the same edge in reverse: `revokePcr0`, for example after a vulnerability is found. Revocation is terminal: a revoked PCR0 is never approved again, and a fixed image ships as a new PCR0.
2. **TeeRegistry** emits one L1→L2 message; anyone consumes it into **TeeRegistryMirror**. Nothing on any portal or token changes: portals see the new allow-list on their next signature check, wallets on their next note check (see Withdrawal).
3. A new fleet boots with the new image. At boot each **enclave instance** generates fresh keys and obtains a Nitro attestation that commits to them; the **registrar** submits it to `TeeRegistry.registerTee`. The registry verifies the attestation, requires the PCR0 to be allow-listed, stores the binding signer → PCR0, and emits one more L1→L2 message into the mirror. The instance then serves every token; the image contains no token or portal address, only chain ID and rollup version, so there is one fleet per rollup.

Old instances keep serving until they retire: an instance has a fixed signature budget, then shuts down and its keys are gone. The binding map only grows and individual keys are never revoked; a PCR0 revocation retires every instance of that image at once.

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
    Portal -- "8 · isActiveSigner" --> TeeRegistry
```

1. The **wallet** knows only the token address, as today. It asks the **L2 token** for its portal (which the token reads from `PortalFactoryMirror`) and for its `TeeRegistryMirror`.
2. It fetches an attestation from the fleet (the router hands out one enclave) and pins that enclave, as today. It then looks up two things in **TeeRegistryMirror**: the pinned key, and the signer key of each note it will spend. Each must be bound to an allow-listed PCR0.
3. It seals a request to that enclave, naming the `(portal, token)` pair, and sends it through the **router**.
4. The **enclave** validates the request as today. It also checks that its own key is bound in the token's **TeeRegistryMirror** (today it checks the token's signer list). It returns the `WITHDRAWAL` signature.
5. The wallet sends the L2 transaction; the **L2 token** emits the L2→L1 message.
6. The **processor** (relayer) picks up the message together with the `WITHDRAWAL_FINALIZED` signature.
7. It calls `withdraw()` on the **portal**, which recovers the signer from the signature.
8. The portal asks **TeeRegistry** `isActiveSigner(signer)` — the one step that replaces the portal's own binding map. Two signatures, two domains, one check.

### Token deployment

```mermaid
flowchart LR
    Deployer -- "1 · deploy (underlying, mirrors)" --> Token["L2 token"]
    Controller["Factory controller"] -- "2 · deployPortal(underlying, l2Token)" --> Factory[PortalFactory]
    Factory -- "2 · one L1→L2 msg" --> Mirror[PortalFactoryMirror]
    Anyone -- "3 · consume" --> Mirror
    Token -- "4 · reads its portal" --> Mirror
```

1. The **L2 token** is deployed first, knowing only the underlying L1 token and the two mirrors. Its address is now fixed. It keeps no signer list and no portal address of its own.
2. On L1, the **factory** controller calls `PortalFactory.deployPortal(underlying, l2Token)`. The portal is immutable from birth, bound to `l2Token` and to `TeeRegistry` for its signer check; there is no `initialize`, no owner, nothing to renounce. The factory records the pair (one portal per L2 token) and emits one L1→L2 message.
3. Anyone consumes the message into **PortalFactoryMirror**.
4. The **L2 token** reads its portal from the mirror whenever it needs it (L2→L1 messages, deposit claims) and is live. Before step 3, those calls fail, which is the intended behaviour.

The factory pins portal bytecode, so a portal code change is a new **PortalFactory** with its own mirror; old tokens keep their old portal.

---

## Trade-offs

**A new standing power.** Today, control over which enclave code a portal trusts ends when the deployer renounces. This design replaces that with an owner whose allow-list every portal and token reads: whoever holds `approvePcr0` can make a new enclave version trusted by every token in one call.

**Revocation window.** A compromised enclave could have signed withdrawals before its PCR0 is revoked; those signatures are checked when the withdrawal reaches the portal, so an immediate revocation is what bounds the window. On L2 the revocation is visible only once someone consumes the message; until then a wallet may accept a revoked signer's notes.

---

## Open questions

**TEE Registry governance.** Who owns it? Is there a timelock on `approvePcr0`, and is revocation exempt from it?

**Portal deployment.** Is `deployPortal` permissioned? Can anyone deploy new portals? Just us?

**Revocation and notes.** Wallets check the signer of every note against the allow-list, so revoking a PCR0 makes every note that image ever signed unspendable, across all tokens. Do we want revocation at all, and how do we bound it? One option: notes created before the revocation stay valid, only notes created after it are rejected.

**Freeze.** Today the owner can force a freeze, even though we renounce ownership immediately. Do we want portals to have an owner at all? Should freeze only happen on a rollup migration?

**Enclave pair check.** The enclave signs for whatever `(portal, token)` pair a request names. A signature for a fake pair is harmless: the digest pins the pair, so it is worthless at a real portal. What a fake pair can cost is enclave signature budget and CPU — a denial-of-service concern, and not a new one: anyone can already call an enclave, gated only by the router's per-IP byte budget.

That leaves two separate questions:

- **Is the pair genuine?** The enclave can check it against allow-listed `PortalFactoryMirror`s. Do we want it to?
- **Do we serve every genuine pair?** If anyone can deploy a portal, the fleet serves anyone's token. This follows from the "Portal deployment" question.

There are other options for the enclave-side gate. Some examples:

- The router signs `(portal, token, expiry)` and the enclave checks that against a baked-in router key. No chain reads, per-wallet rate limits become possible, one more operator key.
- The signature budget is sliced per pair. This bounds the waste but does not stop it.
