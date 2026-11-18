# Oxide trust model

## Core boundary

- Private Aztec execution is attacker-controlled.
- Public execution and TxEffect derivation are trusted.
- Committee-enforced tree rules are trusted.
- L1-to-L2, public-data, and archive trees are trusted.
- Nullifier uniqueness is trusted; values are not.
- Nitro hardware and its root certificate are trusted.
- Enclaves that run the `TeeRegistry`'s PCR0 are trusted to run honestly.
- Every registered signer runs the one approved PCR0, so a signature made before the signer registered is as trustworthy as one made after.
- A registration is permanent and a key is never revoked, so a vulnerability in an enclave image cannot be revoked either. Funds in that image's portals stay exposed until their owners move them.
- Fund theft needs both private Aztec and TEE failure.
- The wallet note validator and the enclave validator must accept exactly the same inputs.
- Enclave hosts and network proxies are untrusted.
- The `PortalFactory` deployer is trusted to choose a `TeeRegistry` with the correct PCR0, and the factory owner is trusted to pair each portal with its L2 token. A portal's `TeeRegistry` and the registry's PCR0 cannot change after construction.
- Anyone can freeze the portal once the registry makes another rollup canonical.
- The portal has no owner.

## Authorization

- The NHK is transfer authority after an L2 compromise.
- Account abstraction cannot protect escrowed notes.
- Authwits bind a caller and exact call parameters.
- Delegation does not authorize loss of owner change.
- PXE privacy keys are not normal spending keys.
- PXE services may hold user privacy keys.
- One delegated call can affect one owner change note.
- Note delivery is unconstrained. An authorized execution that is otherwise valid can omit or corrupt the delivery of any note it creates, including the owner's change note. That loss is accepted delivery behaviour. It is not an authorization expansion, an invalid note, or a value diversion; those stay defects.
- A passkey signature proves that the key holder approved the message. It does not prove which page asked for the approval.
  - The browser is trusted to enforce the relying-party scope of a passkey. A passkey signs only for its relying-party ID, for the subdomains of that ID, and for the related origins that the relying party publishes.
  - The relying-party domain owner is trusted to keep that origin set small and to protect every origin in it.
  - The circuits and the portal do not enforce the origin. This keeps them usable by any relying party.
  - A passkey under a different relying-party ID is a different key and makes a different account.

## Recovery

- Frozen recovery pays out only against proven archive state.
- Frozen recovery reads that state from a node or a snapshot service and it trusts these to answer honestly (without an honest answer a recovery is not possible).
- A freeze is terminal and does not make a stranded note recoverable.
- Any passkey of the account's passkey set authorizes frozen-fund recovery. A passkey removed from the set keeps that authority over the old address (the expectation here is that in case of passkey leak user quickly transfers funds to a new l2 account).
- Account whose address commits no passkey uses the master fallback key instead.
- Refund entry points work only after a freeze.
- The L2 token contract must enforce a maximum note size at or below every withdrawal and refund limit, because a frozen portal refunds only whole notes.
- Portal freeze is terminal and can follow each Aztec rollup upgrade. The old rollup can keep running, but the portal ignores L2 state after the freeze checkpoint.
- Recovery-kit builds refund proofs locally.
- Raw refund witnesses stay with the user.
- Relayers receive final refund requests only.
- Recovery claims are first-come, first-served.

## Services and operations

- Resolver operators are trusted only for broadcast liveness.
- A depositor accepts the resolver-selected SIPA configuration of an otherwise valid resolution by funding the address. The address commits to the pool, the pinned fee, and the routing. Proof, identity, recovery-key, and address-binding checks in the resolver are not part of that acceptance.
- Resolver deposits retain a recovery path.
- Oxide deploys its L1 contracts only on Ethereum mainnet and Sepolia.
- A deposit sent to a SIPA address on another EVM chain stays recoverable with the account bootstrap key.
- Current CCIP deposit addresses are resweepable.
- Owners are trusted to set subsidy fees and gas ceilings safely.
- Operators must set safe log-scan windows.
- Relayers are untrusted and protect their own profit.
- Sender RPC nodes can link SIPAs to recipients.
- The party that chooses an Aztec node or a snapshot trusts it to serve honestly, and not to leak information about the queries made (e.g. what IP, timing of individual requests etc.),
- TEE proxies can deny service but cannot forge signatures.
- The forwarding-table owner cannot change the terms of a token and SIPA type that the table already lists. A deposit address keeps its table, so these terms stay fixed for every deposit to it
- The forwarding-table owner is trusted to choose the values for rows it lists later. Funds that wait at a SIPA address for an unlisted token or SIPA type get the terms that the owner lists later.
- A resolver predicts every deposit address with one fixed SIPA factory, and a SIPA factory has one implementation and no owner. Thus no owner action changes the code behind the deposit addresses that a resolver gives.
- A SIPA factory pins one forwarding table, so a party that trusts a factory also trusts its table. The deposit-subsidy owner and the name-registry owner are trusted to list only factories whose table has honest rows. The deployer of a resolver is trusted to give it a deposit factory whose table has honest rows.
- The name-registry owner is trusted to remove a registration SIPA factory from the controller's whitelist only when none of its SIPAs waits for a sweep.

## Privacy, supply chain, and economics

- Sealed channels hide content, not message length.
- The token is not autonomously composable.
- Lockfiles pin npm package bytes.
- Package signers are trusted build inputs.
- Enclave code is a second authorization layer.
- Prover-tip competition is currently low.
