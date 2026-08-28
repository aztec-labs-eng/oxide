# Curve-neutral account records and resolution profiles

Status: proposed

## Decision

Oxide will keep `AccountRegistry` as the durable source of name ownership and profile records. It will not define curve points or resolution record structs.

`AccountRegistry` will store version-specific user and resolver-operator data as validated, opaque profile records. Each record belongs to an immutable resolution profile.

Oxide will replace the version-specific `Resolver` with a stable `ResolverRouter`. ENS will point to this router during normal profile upgrades.

Each resolution profile will use one immutable module. The module will own record codecs, key validation, proof verification, recovery derivation, and resolution policy.

The main downside is weaker ABI type safety at the registry boundary. SDKs and profile modules must decode opaque records by profile identifier.

## Problem

The current `AccountRegistry` combines durable identity state with SIPA v1 cryptography. Its `User` and `ResolverOperator` structs contain `K1Point` values.

The registry also validates secp256k1 points. Its registration ABI decodes the complete typed `User` struct.

[PR 583](https://github.com/aztec-labs-eng/oxide/pull/583) adds BN254 point structs, generator constants, and pairing checks to the registry. A later key scheme would require another registry code change.

The current `Resolver` already separates circuit and resolution policy from the registry. However, each resolver deployment still carries one proof format and one key layout.

A resolver deployment also requires an ENS update. Module-local operator keys require every operator to seed each new resolver deployment.

The per-user `resolver` field preserves old resolver addresses. It also requires users and gateways to manage two resolver selection paths.

The registry address is durable for operational reasons. Name records, signed consents, registration controllers, pools, services, and deployment data refer to it.

## Purpose of `AccountRegistry`

`AccountRegistry` answers four durable questions:

- Which account owns a name hash?
- Which resolution profile does that account currently use?
- What validated profile records did an account or resolver operator publish?
- Which generic modules and SIPA implementations did the Oxide owner authorize?

The registry also consumes domain-owner name claims. It keeps the registration controller and resolver-router pointers.

The registry does not answer scheme-specific questions. It does not define curves, key roles, proof inputs, recovery math, gateway record layouts, or SIPA intent logic.

## Goals

- Add SIPA v2 and later key schemes without redeploying `AccountRegistry`.
- Add resolution schemes without redeploying `ResolverRouter` or changing the ENS resolver.
- Keep write-time validation for user and resolver-operator records.
- Validate related keys and fields as one atomic record.
- Let old and new resolution profiles operate at the same time.
- Preserve the sweep path for SIPAs created by an old profile.
- Keep owner consent bound to every registration field.
- Fail closed when validation, proof verification, or profile routing fails.

## Non-goals

- This design does not change the Aztec protocol, contracts, interfaces, or tooling.
- This design does not define the SIPA v2 cryptographic protocol.
- This design does not make profile upgrades automatic for existing users.
- This design does not make a compromised resolver operator available.
- This design does not remove the emergency authority of the Oxide owner.
- This design does not preserve the current typed registry ABI.

## Terms

A _resolution profile_ defines one complete record schema and resolution protocol. A profile has one immutable identifier and one immutable module.

A _profile record_ is an opaque byte string stored for one subject and one profile. A subject is a user account or resolver operator.

The _profile module_ validates profile records and performs scheme-specific resolution. It contains no mutable user or operator records.

The _resolver router_ is the stable ENSIP-10 and EIP-3668 contract. It routes a query to the active profile module.

## Component boundaries

| Component                | Owns                                                                                                   | Trusts                                                                | Must not own                                             |
| ------------------------ | ------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------- | -------------------------------------------------------- |
| `AccountRegistry`        | Names, claim nonces, profiles, opaque records, revisions, module catalog, SIPA catalog, admin pointers | Owner for catalog changes, registration controller for consent checks | Curve types, proof formats, record codecs, recovery math |
| `ResolverRouter`         | Stable ENS and CCIP entry points, snapshot routing, canonical SIPA clone checks                        | Registry catalogs, immutable profile modules                          | User records, keys, proof rules, mutable profile policy  |
| Profile module           | Record codecs, record validation, proof verification, recovery derivation, query policy                | Its immutable verifier and constants                                  | Mutable user records, upgrade authority, asset custody   |
| `RegistrationController` | SIPA authentication, owner consent, payment policy, account deployment                                 | Registry, account factory, signed terms                               | Profile decoding beyond the registration envelope        |
| Resolver operator        | Gateway, watcher, private scheme keys, profile records                                                 | Selected profile rules                                                | Name ownership, user records, asset custody              |
| SDK and wallet           | Profile codecs, profile selection, migration, recovery history                                         | Registry events and profile identifiers                               | On-chain authorization                                   |

## Registry state

The durable user identity contains only a name and an active profile.

```solidity
struct UserIdentity {
    bytes32 nameHash;
    bytes32 activeProfileId;
}

struct OpaqueRecord {
    uint64 revision;
    bytes data;
}

mapping(address user => UserIdentity) users;
mapping(bytes32 nameHash => address user) userByNameHash;
mapping(address user => mapping(bytes32 profileId => OpaqueRecord)) userProfileRecords;
mapping(address operator => mapping(bytes32 profileId => OpaqueRecord)) operatorProfileRecords;
```

The registry stores profile definitions in an append-only catalog.

```solidity
struct Profile {
    address module;
    bytes32 moduleCodeHash;
    uint32 maxUserRecordBytes;
    uint32 maxOperatorRecordBytes;
    uint64 validationGasLimit;
    uint64 resolutionGasLimit;
    bool resolutionEnabled;
}

mapping(bytes32 profileId => Profile) profiles;
bytes32 recommendedProfileId;
```

The profile identifier defines record meaning. A registered identifier can never point to another module.

Each module defines its identifier as `keccak256("oxide.resolution.profile:<name>:<revision>")`. Any semantic or code revision uses a new identifier.

The registry records the module code hash during profile registration. Every module call requires the same code hash.

Profile modules must use direct, non-proxy deployments. A proxy can change behavior without changing its proxy code hash.

The owner can change `recommendedProfileId`. This value guides clients and new registration requests. It does not change any user record.

The recommended profile must exist and be enabled.

The owner can disable resolution for a profile. Disablement blocks activation and resolution but keeps all profile records readable.

The owner can re-enable the same profile. It cannot change that profile's module, code hash, record limits, or gas limits.

The registry permits record updates while resolution is disabled. This rule lets users and operators prepare a corrected profile state.

Each profile sets lower record limits. The registry enforces an absolute limit of 4,096 bytes for each opaque record.

The record limit bounds storage, event, and ABI-copy costs. It leaves space for a 2,048-byte URL and current key bundles.

Each profile also sets validation and resolution gas limits. Registry and router calls use these limits and retain enough gas to report failure.

The registry rejects a revision increment after `type(uint64).max`. This limit cannot occur during normal operation.

## Profile module interface

The registry uses two validation functions through `staticcall`.

```solidity
interface IResolutionProfile {
    function profileId() external pure returns (bytes32);

    function validateUserRecord(address user, bytes calldata data)
        external view returns (bytes4 magic);

    function validateOperatorRecord(address operator, bytes calldata data)
        external view returns (bytes4 magic);

    function resolverOperator(bytes calldata userData)
        external pure returns (address operator);
}
```

Each validation function returns a fixed magic value. Empty return data does not pass validation.

Profile registration requires `module.profileId()` to equal the catalog identifier.

The module rejects non-canonical encodings. Two byte strings cannot represent the same accepted record.

The module validates every relationship inside one profile record. This includes relationships between keys with one secret scalar.

The resolver router uses one stable snapshot and two additional profile functions.

```solidity
struct ResolutionSnapshot {
    bytes32 nameHash;
    address owner;
    bytes32 profileId;
    uint64 userRevision;
    address resolverOperator;
    uint64 operatorRevision;
    bytes32 queryHash;
}
```

```solidity
interface IResolutionProfile {
    function prepareQuery(
        ResolutionSnapshot calldata snapshot,
        bytes calldata name,
        bytes calldata resolverCall,
        bytes calldata userData,
        bytes calldata operatorData
    ) external view returns (string[] memory urls, bytes memory request, bytes memory context);

    function resolveWithProof(
        ResolutionSnapshot calldata snapshot,
        bytes calldata response,
        bytes calldata context,
        bytes calldata userData,
        bytes calldata operatorData
    ) external view returns (bytes memory result);
}
```

The profile module defines supported resolver selectors. The initial modules support only `addr(bytes32)`.

The module also defines URL limits, key encodings, rollup checks, proof age, and response encoding.

## Registry interfaces

The stable registry interface exposes these state changes.

```solidity
function registerProfile(bytes32 profileId, Profile calldata profile) external onlyOwner;
function setProfileResolutionEnabled(bytes32 profileId, bool enabled) external onlyOwner;
function setRecommendedProfile(bytes32 profileId) external onlyOwner;

function setUserProfile(bytes32 profileId, bytes calldata data) external;
function activateUserProfile(bytes32 profileId) external;
function setAndActivateUserProfile(bytes32 profileId, bytes calldata data) external;
function setOperatorProfile(bytes32 profileId, bytes calldata data) external;
```

Read functions return identity, profile definitions, record revisions, and record bytes. SDKs do not depend on generated tuple getters for opaque records.

## Profile records

Profile records bundle fields by protocol role. They do not store independent values under general curve identifiers.

This rule makes related updates atomic. It also lets a validator enforce cross-field relationships before any value becomes visible.

The SIPA v1 user record contains the current L2 address, rollup version, secp256k1 user key, and resolver-operator address.

The SIPA v1 operator record contains its secp256k1 circuit key, L2 address, gateway URL, portal, and deposit fee store.

The SIPA v1 operator key remains in its v1 profile record. A new router or module deployment does not require operator reseeding.

The proposed SIPA v2 user record contains its recovery key, BN254 `B2` key, L2 address, rollup version, and resolver-operator address.

The proposed SIPA v2 operator record contains BN254 `A1` and `A2`, its L2 address, gateway URL, portal, and deposit fee store.

The SIPA v2 validator checks all BN254 point requirements. It also checks `e(A1, g2) = e(g1, A2)` in one operator-record write.

A future SIPA version registers a new profile identifier and module. It does not add fields or validators to the registry or router.

## Record writes

A user can write a profile record only for its own account. An operator can write a profile record only for its own address.

The registry checks the profile record limit before it calls the module. The registry rejects missing profiles and code-hash mismatches.

The registry performs validation with `staticcall`. A validator cannot change registry state or call another state-changing contract.

The registry increments the record revision after successful validation. It emits the profile identifier, revision, and complete record data.

Complete events preserve public record history for SIPA discovery and recovery. Wallets must retain old private keys after any public-key update.

A user can store records for several profiles. One separate call changes `activeProfileId`.

An atomic `setAndActivateUserProfile` call supports ordinary migration. It validates and writes the record before it activates the profile.

Activation requires an enabled profile and a valid user record. It also requires the referenced operator record for that profile.

The registry never deletes profile records. A user can replace a record with another valid record.

## Registration

Registration keeps one stable envelope.

```solidity
recordData = abi.encode(owner, nameHash, profileId, profileData);
```

The owner consent digest remains `keccak256(abi.encode(recordData, chainId, registryAddress))`. The consent covers the profile identifier and complete profile record.

The `RegistrationController` decodes only the stable envelope. It uses `owner` and `nameHash` for consent, terms, and account deployment.

The registry decodes the same envelope. It validates `profileData` through the named module.

The registry requires an enabled profile and an existing operator profile record. It then consumes the name claim and writes all registration state.

The registration controller remains the only caller that can create a user identity. Users manage later profile writes directly.

### Authentication and replay boundaries

The domain-owner claim remains EIP-712 `NameClaim(nameHash,userAddress,nonce,deadline)`. Its domain binds the chain, registry address, contract name, and version.

The registry accepts only the current `domainOwner` signer. It rejects expired claims and globally used claim nonces.

The bootstrap key signs the complete registration record, chain identifier, and registry address. The account factory maps that key to `owner`.

The registry binding lets a controller change without replaying consent on another registry. The chain binding prevents cross-chain replay.

Signed registration terms keep their current controller domain, signer, deadline, and single-use nonce rules.

### Registration sequence

1. `RegistrationSIPA` authenticates `intentData` against its committed intent hash.
2. `RegistrationController` authenticates the SIPA and checks the payment token.
3. `RegistrationController` verifies owner consent over the complete `recordData`.
4. `RegistrationController` verifies terms and the deposit floor.
5. `AccountRegistry` checks name uniqueness and the domain-owner claim.
6. `AccountRegistry` validates the selected profile record through `staticcall`.
7. `AccountRegistry` requires the selected operator profile record.
8. `AccountRegistry` writes the name, profile record, revision, and active profile.
9. `RegistrationController` deploys the owner account when required.
10. `SIPABase` transfers the fee and bridges the remainder.

All steps occur in one L1 transaction. A failure reverts claim nonces, terms nonces, registry state, and token movement.

If registration fails, the SIPA keeps its funds. The recovery key can use the existing SIPA recovery path.

## Stable resolver router

ENS points the parent domain to one `ResolverRouter`. Normal profile upgrades do not change this ENS record.

The registry stores the router address in `resolverRouter`. The owner can replace it only for a router defect or interface change.

The router supports ENSIP-10 and EIP-3668. It remains the `OffchainLookup.sender` and callback target for every profile.

The router assumes each supported resolver call places the name hash in the first ABI word after the selector. A future incompatible ENS interface requires a router change.

### Query sequence

1. The router extracts the name hash from the resolver call.
2. The router loads the owner, active profile, and user-record revision.
3. The router requires an enabled profile and the registered module code hash.
4. The module extracts the resolver-operator address from the user record.
5. The router loads that operator's record and revision for the same profile.
6. The module prepares gateway URLs, a module request, and callback context.
7. The router wraps the request with the profile, name, query hash, and record revisions.
8. The router reverts with `OffchainLookup(address(this), ...)`.
9. The CCIP client calls a gateway and returns the response to the router callback.
10. The router reloads the name, profile, records, and revisions.
11. The router rejects any snapshot change.
12. The module verifies the response and returns the encoded resolver result.

The query hash is `keccak256(abi.encode(name, resolverCall))`. The callback context binds this hash to the gateway request.

The profile module must bind every proof input to the current user and operator records. It must derive the returned SIPA from those bound values.

The router makes all module calls with `staticcall`. Neither the router nor a module changes state during resolution.

A module call that exceeds its cataloged gas limit fails closed. The router returns no resolver result.

### Stale queries

A user or operator can update a profile record between the initial query and callback. The router detects the revision change and reverts.

The client starts a new query after a stale-query revert. The router never applies a response to a different record snapshot.

## SIPA authentication

`Pool` will call the stable router for `isSIPA`. A profile change must not strand a funded SIPA from an older profile.

The registry keeps an append-only SIPA implementation catalog. Each entry stores the implementation, its code hash, its permanent factory, and an enabled flag.

The implementation, code hash, and factory never change. The owner can change only the enabled flag.

The router reads the implementation address from the canonical OpenZeppelin clone runtime. It treats this address only as a dispatch hint.

The router then checks the exact runtime prefix and suffix. It reads the immutable arguments from the remaining runtime bytes.

The router predicts the clone address from the cataloged implementation, immutable arguments, zero salt, and cataloged factory. The caller must equal this address.

This check supports new intent implementations without a router deployment. Old catalog entries remain valid after profile migration.

The owner can disable a SIPA implementation after an authentication defect. Disablement blocks pool sweeps for that implementation.

SIPA recovery does not call the pool gate. A recovery-key holder can recover assets after an implementation disablement.

## Upgrade flow

1. Deploy a new immutable profile module and its immutable verifier dependencies.
2. Register the new profile identifier, module code hash, record limits, and enabled state.
3. Register any new SIPA implementations and their permanent factory.
4. Let resolver operators publish validated records for the new profile.
5. Start gateways and watchers for both profiles.
6. Set `recommendedProfileId` after readiness checks pass.
7. Let new registrations and existing users select the new profile.
8. Keep the old profile enabled until its support period ends.

This flow does not deploy a registry or router. It does not change ENS.

Each user migration is explicit. The owner cannot change an existing user's active profile.

A user can keep valid records for old profiles. This permits a user-controlled rollback while the old profile remains enabled.

## Failure behavior

| Failure                                                    | Result                             | Recovery                                                     |
| ---------------------------------------------------------- | ---------------------------------- | ------------------------------------------------------------ |
| Validator reverts, returns wrong magic, or runs out of gas | Record write reverts               | Correct the data or deploy a new profile                     |
| Profile module code hash changes                           | Writes and resolution fail closed  | Restore code when possible, or migrate to a new profile      |
| Operator record is absent                                  | Activation and registration revert | Operator publishes its record                                |
| Gateway is unavailable                                     | Resolution returns no address      | Retry another supported gateway or change operator           |
| Record changes during CCIP lookup                          | Callback reverts as stale          | Start a new lookup                                           |
| Proof or record binding fails                              | Callback reverts                   | Gateway regenerates a valid response                         |
| Profile is disabled                                        | Activation and resolution fail     | User selects another enabled profile                         |
| SIPA implementation is disabled                            | Pool sweep fails                   | Use SIPA recovery, or re-enable after a fix                  |
| Router has a defect                                        | Normal resolution can stop         | Deploy a router, update the registry pointer, and update ENS |

All failures occur before a sender transfers funds to a newly resolved address. A sender receives no address after a failed resolution.

Updates affect future resolutions only. They do not change a deployed or counterfactual SIPA address that a sender already funded.

## Trust and authority

The registry owner can register profiles, set the recommendation, disable resolution, manage the SIPA catalog, and replace admin pointers.

A compromised owner can stop resolution or authorize a malicious profile. It cannot change an existing user's active profile or profile record directly.

The domain owner can authorize name claims. It cannot select a profile or change a user record.

The registration controller verifies bootstrap-key consent. The registry trusts the blessed controller for this check.

A faulty controller can bypass owner consent. It still needs a valid domain-owner claim for the selected name and owner.

A resolver operator controls its gateway and operator profile records. Its changes affect future resolutions for users that selected it.

A profile module is trusted for its profile's record meaning and resolution checks. The module holds no upgrade key and no assets.

The registry and router hold no user funds. SIPA and pool contracts keep the existing asset boundaries.

## Invariants

- `INV-1`: One nonzero name hash maps to at most one user.
- `INV-2`: A name claim changes ownership only with a live domain-owner signature and an unused nonce.
- `INV-3`: A profile identifier always names one module address and one module code hash.
- `INV-4`: Every stored profile record passed its immutable profile validator before the revision changed.
- `INV-5`: Only a user changes its later user records, and only an operator changes its operator records.
- `INV-6`: An active profile has a valid user record and a resolver-operator record for the same profile.
- `INV-7`: A CCIP callback uses the same name owner, profile, user revision, operator, and operator revision as its request.
- `INV-8`: A profile module binds its proof and derived SIPA to the current profile records.
- `INV-9`: `isSIPA` accepts only a cataloged implementation clone from its cataloged factory and immutable arguments.
- `INV-10`: A profile change does not invalidate the pool gate for an enabled SIPA implementation from another profile.
- `INV-11`: Registration either writes all identity state and routes all funds, or writes and routes nothing.

## Validation

Foundry tests will cover `INV-1` and `INV-2` with duplicate names, expired claims, spent nonces, and wrong signers.

Catalog tests will cover `INV-3` with duplicate identifiers, different modules, changed code hashes, and missing code.

Deployment checks will reject known proxy bytecode. Security review must confirm that each module has no delegate path or mutable logic dependency.

Record tests will cover `INV-4` and `INV-5` with malformed bytes, wrong magic, validator reverts, re-entry attempts, oversized records, and wrong callers.

Activation tests will cover `INV-6` with absent, disabled, malformed, and cross-profile operator records.

Router tests will cover `INV-7` with changes to every snapshot field between request and callback.

Each profile suite will cover `INV-8`. It will mutate every public input and every decoded record field independently.

The SIPA v1 suite will cover secp256k1 bounds, curve membership, proof age, record binding, and recovery-address derivation.

The SIPA v2 suite will cover canonical BN254 fields, infinity, curve and twist membership, subgroup membership, and the `A1` to `A2` relation.

Clone tests will cover `INV-9` and `INV-10`. They will use wrong factories, implementations, salts, runtime prefixes, arguments, and disabled catalog entries.

Registration integration tests will cover `INV-11`. Each test will inject one failure after an earlier nonce or state write.

End-to-end tests will run v1 and v2 at the same time. They will migrate one user without changing the ENS resolver address.

Gas tests will measure maximum profile writes and the BN254 pairing checks. Profile limits will keep each accepted write within the deployment gas budget.

## Compatibility and adoption

This design assumes the current typed registry is not the production-canonical registry. The first deployment should use the profile model directly.

The current `User` and `ResolverOperator` ABI changes. SDK code must select a codec by profile identifier.

The registration record encoding also changes. Owner consent continues to bind the exact record bytes, chain, and registry.

`RegistrationController` changes once to decode the stable envelope. Later profile additions do not require another controller deployment.

[PR 583](https://github.com/aztec-labs-eng/oxide/pull/583) should place the BN254 structs and pairing checks in the SIPA v2 profile module. It should not add them to `AccountRegistry`.

The current secp256k1 operator key should move into the SIPA v1 operator profile record. It should not move into mutable resolver-module storage.

If a typed registry already owns production names, this document does not authorize a direct cutover. A separate migration design must define the canonical snapshot and old-registry freeze.

## Alternatives

### Independent key entries with mutable validators

This option stores `mapping(subject => mapping(keyType => bytes))`. The owner can replace each key validator.

This design rejects that option. A validator replacement can change the meaning of old data without a user update.

Independent entries also make related-key updates non-atomic. The BN254 `A1` and `A2` relation belongs to one operator record.

### Separate key registry

This option moves opaque keys into another permanent contract.

This design rejects that option. It moves the durable-state problem and adds cross-contract authorization and failure paths.

It adds migration work without adding an upgrade boundary. Opaque profile records already remove scheme code from `AccountRegistry`.

### Store only key commitments

This option stores a key hash and carries the full key in each resolution response.

This design rejects that option. Gateways, wallets, and recovery tools need an additional data-availability path for every historical key.

The storage saving is small relative to the operational cost. Profile record limits already bound storage growth.

### No write-time validation

This option lets resolution modules reject malformed records during reads.

This design rejects that option. A malformed operator pair can produce an unrecoverable address if one path uses each inconsistent key.

Write-time validation also gives operators and users immediate failure at the action that caused the bad record.

### Store keys on each resolver module

This option keeps the registry small and puts scheme records beside proof logic.

This design rejects that option. Every module deployment requires state reseeding and creates another mutable source of operator truth.

User records would also require migration before a new module could resolve existing names.

### Redeploy `Resolver` for every scheme

This option matches the current split and keeps the resolver implementation smaller.

This design rejects it for routine upgrades. It requires ENS coordination and keeps module addresses in user and gateway behavior.

The stable router adds a small permanent surface. Its profile dispatch removes these repeated coordination steps.

### Upgradeable proxies

This option keeps contract addresses while replacing registry or resolver code.

This design rejects it. A proxy upgrade can reinterpret durable records and bypass the immutable profile identifier.

It also makes storage layout correctness and proxy administration part of every future protocol change.

## Open operational precondition

The team must confirm that no production-canonical typed registry requires migration. A confirmed production deployment requires a separate migration design before implementation.
