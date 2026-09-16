# L1 User Account Management

ZK money needs an on chain source of truth for user accounts: whether a user is registered, which name they hold, and the metadata a sender needs to send funds to them (their L2 address, the rollup version it lives on, their SIPA public key, and the resolver operator that serves them).

However, we also need to be able to iterate rapidly with constantly changing requirements. As such, we should design the system in a way where users can self migrate in almost all cases, avoiding the need for us to create new contracts with prefilled data to migrate users over.

The one part that is extremely unlikely to ever change is the user -> domain name association storage. Everything else is metadata and pinned contracts that are subject to change. For example, when SIPA derivation uses different curve points, we'll want to change the user metadata structure, and have users migrate writing the new key format in a metadata registry.

In order to achieve this, we use as the pinned contract that we expect never changes a NameRegistry. It's a glorified store of user -> domainName, domainOwner and some updatable contracts by the domainOwner (which would be ZK money for zk.money). All other user related contracts are subject to change in future migrations. As a note, we could in the future technically replace the NameRegistry, we'd just have to prefill the mapping of user->domainName. But it's extremely unlikely that we want to wipe the address -> domainName association.

## NameRegistry

Ownable contract that stores:

- `nameHash -> owner` and `owner -> nameHash`. One owner holds at most one name.
- The `domainOwner` public key, that signs NameClaims. Updatable by the Owner.
- The consumed NameClaim nonces.
- The current pointers: `accountMetadataRegistry`, `resolver`, and `registrationController`. Updatable by the Owner.

A name claim, at signup or on a name change, requires a domain-owner authorization: an EIP-712 signature by the `domainOwner` that binds the `nameHash` to the claiming address. 

The `NameRegistry` has two write methods. Both consume a NameClaim signature, and they are callable only by the current `registrationController`:

- `claimName(nameHash, owner, domainAuth)`. Claims a domain name for a given owner.
- `changeName(owner, newNameHash, domainAuth)`. Changes the domain name for a given owner.

The registrationController is responsible for establishing which policy is needed to register a name or change a name. It might be a no op, and a domainAuth signature is sufficient, or it might impose extra constraints.

The `NameRegistry` also holds the pointers to the relevant contract of the system. It exposes methods so the contract owner can change the `accountMetadataRegistry`, `resolver`, and `registrationController`. They can be changed by the Owner and not the domainOwner key, as the Owner can be a multisig or cold wallet but the domainOwner key needs to be hot to sign domainAuth claims.

The requirement of the signature by the domain owner can be disabled by the owner by setting the domain owner address to zero.

## AccountMetadataRegistry

Contract that stores, keyed by user address, everything we know about a user that is not their domain name:

- `l2Address` and `rollupVersion`, updated in tandem.
- `publicKey`, the key used for SIPA derivation. A SIPA commits to the key it was resolved under, so a later update of this field does not rebind earlier SIPAs. The recipient must therefore be able to re-derive every key it has ever recorded: the current one for new SIPAs, and the earlier ones to find older deposits. The record and its update events tell the recipient which keys those are.
- `resolverOperator`, the gateway operator that serves this user.

It also stores the `ResolverOperator` entries (operator public key, L2 address, gateway URL, portal and deposit fee store), keyed by operator address and written by the operators themselves. They live in this contract as the format for the Resolver operator entries is tightly coupled with user metadata entries, as their role is to create SIPAs for users. 

This contract is replaceable, in the case that we need to change what metadata is stored about a user, for example, when changing how SIPA resolution works. In those cases, users can still realize the fact by reading NameRegistry state (they are registered, there is a AccountMetadataRegistry, and they're not set up there) and they can rewrite their metadata there. The contract is built pointing to the NameRegistry immutably.

Write methods for users:

- `setUserRecord(user, record)`, which writes the whole record.
- Granular updaters (`updateL2Address(user, ...)`, `updatePublicKey(user, ...)`, ...), for partial updates.

They are authorized as: `msg.sender` must be either the `user` itself or the current `registrationController`. That way our registration contract can set up accounts or update them, or the users individually can on migration using the 4337 account.

Write methods for resolver operators:

- `setResolverOperator(entry)`, which writes the caller's whole operator entry, keyed by `msg.sender`.


## Resolver

The resolver module is the contract that does the CCIP resolution, the one the zk.money ENS record points at. 

The resolver doesn't hold state: it holds the NameRegistry address as an immutable to go from `nameHash -> user`, and reads the current AccountMetadataRegistry pointer from the NameRegistry at call time to go from `user -> record` and `user -> resolver operator entry`.

## RegistrationController

The registration controller is where all the registration policy lives, and it's the contract we expect to change most often. Today it does the registration SIPA dance, but in the future we might have different requirements for registration.

The registration controller is permissioned in both the NameRegistry and the AccountMetadataRegistry, so it needs to check that the changes it's making have user consent via signatures, and prevent replayability if necessary.

The registration controller checks the payment but never sets it. A registration SIPA commits the exact fee, the beneficiary and the L2 recipient in its intent; the SIPA base pays exactly those values, and the controller only verifies them against its schedule or the operator-signed terms. The registry owner can swap the controller at any time, and a swapped controller can refuse a funded registration, but it cannot re-price it or redirect its funds.

On mainnet a registration SIPA accepts DAI, USDC and USDT. The deposit and registration SIPAs settle a USDC or USDT funding into DAI before the controller runs, and the controller checks its schedule against that settled balance. The controller does not learn which token the payer sent. The quoted figure sits above the floor by more than the swap's maximum slippage of 1 percent, so one quote covers all three tokens. The fee is paid in full from the settled balance, and the conversion loss comes out of the bridged remainder. The swap's min-out rejects a depegged funding before the controller sees it. A domain owner who signs terms for a payer who funds in a stablecoin has to leave the same 1 percent of headroom under the figure they quote.

The registration fee pays only a beneficiary the controller allowlists. The allowlist is add-only, keyed by a sequential id, and only the `domainOwner` can add to it. The constructor seeds the domain owner as id 0. Each version's `FPCFunder` exists only after the version deploy, so the version deploy adds it when the seeded hot key still holds `domainOwner`, and prints the call for the domain owner otherwise. The manifest publish refuses a version whose funder is not on the allowlist of the controller the `NameRegistry` names, because the wallet asks for id 1 and falls back to the newest allowlisted id when that id is empty.

The registration controller also holds the address of the current `NamePortal` as an immutable. When a registration names an L2 recipient, the controller notifies that recipient about the name claim.

### Deployment and legacy settlement

Deploy the destination factory and controller from the same contract generation. Earlier factories cannot decode the new intent identifier. New factories expose `getImplementations(pool)` so a relayer can discover all supported intent implementations without decoding their payloads. The client falls back to the two original intent pointers when this getter is absent. RPC failures do not select that fallback.

The version deployment deploys and blesses `UpdateMetadataSIPA` alongside DepositSIPA and RegistrationSIPA. It records `updateMetadataSIPAImplementation` in deployment state and the manifest. The field is optional for historical manifests. Deployment verification checks the implementation's pool, fee, factory entry, and active metadata controller. The subsidy manager must use the same destination factory.

A controller-only rotation can preserve registrations from the previous factory. The NameRegistry owner calls `addLegacyRegistrationController` on the new controller before changing the active pointer. The controllers must share the NameRegistry, account factory, NamePortal, and fee token. The new controller uses the legacy policy's fee, minimum deposit, beneficiary list, signed-terms domain, and consumed nonces for those registrations. It records newly consumed legacy terms separately. The deployment command accepts `--preserve-legacy-registrations <active-controller>` for this operation. The preserve and retire options are mutually exclusive. The legacy factory is admitted for registration only, not for metadata updates.

Preservation rejects a previous controller that already admits a legacy controller. For example, after a preserving rotation from A to B, a preserving rotation from B to C fails before the active pointer changes. B remains active, so A's pending registrations and the terms nonces consumed by B keep their existing checks. To rotate again with the current contracts, explicitly select `--retire-legacy-registrations <active-controller>`. This option retires registrations from the active controller's factory and all factories it inherited.

Preserving a controller does not authorize moving records into a replacement registry. User consent remains bound to the original metadata registry. Before a schema replacement, account for outstanding registrations and retain the old deployment's discovery and recovery data. Do not reinterpret a funded old intent under a new schema. Earlier resolver and pool dependencies must also remain available for old funds.

The relayer stores the operation and SIPA payloads independently, even when both come from one new-L2 transaction. Worker ordering does not establish a dependency: the source refund funds the already-known destination SIPA, and the deposit worker sweeps it when funded. Neither worker accepts a direct wallet submission for this flow.

## NamePortal

The name portal sends an L1 -> L2 message that reports the name a user holds. `notify(user, l2Recipient, rollupVersion)` reads `nameOf(user)` from the `NameRegistry`, resolves the inbox of `rollupVersion` through the Aztec Registry, and sends `sha256ToField(abi.encodeWithSignature("name_ownership_verified(address,bytes32)", user, nameHash))` to `l2Recipient` with the constant public secret. It reverts when the user holds no name. Anyone can call it, because it only reports registry state.

The portal is replaceable. A new Aztec Registry or a new inbox format needs a new portal and a new registration controller that binds it, and the owner blesses the controller with `updateRegistrationController`. The registries do not change.

## Metadata updates

An account that already holds a name in `NameRegistry` can update its metadata through an `UpdateMetadata` SIPA. The wallet prepares the complete metadata record. The controller checks the account's signature and writes the record to the current `AccountMetadataRegistry`.

After the metadata registry is replaced, the account keeps its name in `NameRegistry` and uses the same update flow to create its metadata record in the new registry.

The signature authorizes only that update and SIPA. The controller rejects the update if the destination registry is no longer current or its record no longer matches the state the account authorized. The SIPA can be swept only once to prevent replay.

A new metadata format requires a compatible wallet and controller; the relayer only forwards the data. The update keeps the existing name and has no name registration fee.

The update intent contains the rollup version. The controller sends this version to the name portal and compares it with the SIPA arguments. The account signs all of these values together. A difference between them shows an error in the wallet. A controller that replaces `_writeMetadata` for a new metadata format must also compare the rollup version in its record with the version in the intent. These comparisons make a wallet error fail closed. Without them, the controller writes a record that breaks the account without a warning.

The metadata update, optional name notification, and deposit form one operation. All steps must succeed. If a step fails, no partial result remains.

Refunds from an old deployment or external funds can pay for the operation. The funds must cover the applicable fees and leave an amount to deposit. No name registration fee applies.

Later deposits do not require another metadata update.

## Other contracts

A contract that needs an address the owner can change reads it through the NameRegistry at call time. The resolver follows the `accountMetadataRegistry` pointer on every resolution.

Admission is the exception. The SIPAFactory answers `isBlessed` and `sipaIntentOf` itself, so the deposit subsidy and the registration controller ask it directly rather than through a pointer the owner can re-aim. A funded SIPA stays reachable whichever module the registry names.

That distinction matters because a NameRegistry can outlive a contract generation. A deployment env that redeploys its generation and keeps its registry keeps every claimed name and its ClaimFPC, and the pointers the registry carries are then read by the generation already on chain. The SIPA implementations of an earlier generation read the `resolver` pointer to admit a sweep, and a module of a later generation does not answer that call, so moving the pointer would leave those implementations' funded SIPAs unable to settle. The pointer stays where the earlier implementations need it.

Every reader outside the chain must name the same module: the ENS record, the CCIP gateway's sender check, and the operational resolution scripts. The gateway answers only for the module it is configured with, so a reader that names a different one fails every resolution through it. The deploy owns the ENS record for this reason. It points the record at the module it deploys, and it configures the gateway with that same address, so the record and the gateway cannot disagree after a deploy completes.
