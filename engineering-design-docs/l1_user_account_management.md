# L1 User Account Management

ZK money needs an on chain source of truth for user accounts: whether a user is registered, which name they hold, and the metadata a sender needs to send funds to them (their L2 address, the rollup version it lives on, their SIPA public key, and the resolver operator that serves them).

However, we also need to be able to iterate rapidly with constantly changing requirements. As such, we should design the system in a way where users can self migrate in almost all cases, avoiding the need for us to create new contracts with prefilled data to migrate users over.

The one part that is extremely unlikely to ever change is the user -> domain name association storage. Everything else is metadata and pinned contracts that are subject to change. For example, when SIPA derivation uses different curve points, we'll want to change the user metadata structure, and have users migrate writing the new key format in a metadata registry.

In order to achieve this, we use as the pinned contract that we expect never changes a `NameRegistry`. It's a glorified store of user -> domainName, domainOwner and some updatable contracts by the domainOwner (which would be ZK money for zk.money). All other user related contracts are subject to change in future migrations. As a note, we could in the future technically replace the `NameRegistry`, we'd just have to prefill the mapping of user->domainName. But it's extremely unlikely that we want to wipe the address -> domainName association.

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

## OxideAccount

The owner of a name is an `OxideAccount`, an ERC-4337 smart account that holds the user's passkeys. `OxideAccountFactory` deploys one clone for each user. Its address follows from the user's bootstrap key, which follows from the user's master secret (MSK) - this allows for recovery just from the MSK.

Registration installs the first passkey. After that, only the passkeys control the account and the lower-security bootstrap key is deprecated.

The account is a convenience. The contracts could use a hash of the passkey as the owner, move the name when the passkeys change, and emit an event at registration that links the bootstrap key to the owner. The account gives this in one place: the wallet computes its address from the MSK, the address does not change across rollups or passkey changes, and contracts can check its consent with ERC-1271.

## AccountMetadataRegistry

Contract that stores, keyed by user address, everything we know about a user that is not their domain name:

- `l2Address` and `rollupVersion`, updated in tandem.
- `publicKey`, the key used for SIPA derivation. A SIPA commits to the key it was resolved under, so a later update of this field does not rebind earlier SIPAs. The recipient must therefore be able to re-derive every key it has ever recorded: the current one for new SIPAs, and the earlier ones to find older deposits. The record and its update events tell the recipient which keys those are.
- `resolverOperator`, the gateway operator that serves this user.

It also stores the `ResolverOperator` entries (operator public key, L2 address, gateway URL and forwarding table), keyed by operator address and written by the operators themselves. The forwarding table of the entry is the table of the deposit SIPA factory that the operator serves. The resolver does not read it: a name resolves to a SIPA of the resolver's deposit SIPA factory. They live in this contract as the format for the Resolver operator entries is tightly coupled with user metadata entries, as their role is to create SIPAs for users. The operator L2 address must be the account that sends the SIPA notifications. The operator tags them with a secret from its own and the recipient address keys, so no log names the recipient. A recipient finds them only after it registers this address as a sender.

This contract is replaceable, in the case that we need to change what metadata is stored about a user, for example, when changing how SIPA resolution works. In those cases, users can still realize the fact by reading `NameRegistry` state (they are registered, there is an `AccountMetadataRegistry`, and they're not set up there) and they can rewrite their metadata there. The contract is built pointing to the `NameRegistry` immutably.

Write methods for users:

- `setUserRecord(user, record)`, which writes the whole record.
- Granular updaters (`updateL2Address(user, ...)`, `updatePublicKey(user, ...)`, ...), for partial updates.

They are authorized as: `msg.sender` must be either the `user` itself or the current `registrationController`. That way our registration contract can set up accounts or update them, or the users individually can on migration using the 4337 account.

Retired deployments recover resolver senders from `ResolverOperatorUpdated` events. Each event contains the complete entry, including the sender and forwarding table. Later writes replace current storage but preserve this history. Recovery registers senders recorded for the retired forwarding table, including senders from rotations. It does not substitute the current deployment's sender. The `@oxide/l1-contracts/resolver_operator_history.js` module reads these entries over an explicit block range. Callers select the retired deployment.

Write methods for resolver operators:

- `setResolverOperator(entry)`, which writes the caller's whole operator entry, keyed by `msg.sender`.

## Resolver

The resolver module is the contract that does the CCIP resolution, the one the zk.money ENS record points at.

The resolver answers only the Ethereum address record. `addr(node)` and `addr(node, 60)` resolve to the same SIPA, as ENSIP-9 requires. `addr(node, coinType)` returns empty bytes for every other coin type, because a SIPA exists only on L1. The resolver reverts for every other record.

The resolver doesn't hold state: it holds the `NameRegistry` address as an immutable to go from `nameHash -> user`, and reads the current `AccountMetadataRegistry` pointer from the `NameRegistry` at call time to go from `user -> record` and `user -> resolver operator entry`.

The resolver has no owner. It predicts the deposit SIPA with its deposit SIPA factory, and that factory pins one forwarding table. It reverts when the table's `ROLLUP_VERSION` is not the rollup version of the user record. Thus one resolver serves the users of one rollup version. A new table needs a new deposit SIPA factory, and thus a new resolver.

The gateway refuses a name when the table's rollup version differs from the user record. It also refuses a name when no deposit token has a table row whose portal is open on the canonical rollup. An account that did not migrate to the new rollup does not resolve.

## RegistrationController

The registration controller is where all the registration policy lives, and it's the contract we expect to change most often. The registration SIPA does the registration steps and calls the controller to apply the policy. In the future we might have different requirements for registration.

The registration controller is permissioned in both the `NameRegistry` and the `AccountMetadataRegistry`. It accepts a registration only from a registration SIPA of a factory that the `NameRegistry` owner allows. The controller trusts that SIPA to verify the owner's consent: the SIPA deploys the owner's account from the bootstrap key and checks the consent signature of the account before it calls the controller. Thus the `NameRegistry` owner must allow only a factory whose SIPA verifies consent. The same owner can replace the controller, so an allowed factory adds no trusted party.

The controller holds the registration policy that the `NameRegistry` owner can change: the fee schedule, the operator-signed terms and their nonces, and the factory allowlist. The registration SIPA holds the steps that the user's signatures commit to: the consent check, the account deploy, the name notification and the passkey install. The SIPA holds the address of the `NamePortal` and of the account factory as immutables. After the controller claims the name, the SIPA notifies the L2 recipient through the `NamePortal` when the registration names one, and then installs the owner's passkey through the EntryPoint. The bootstrap key signs the install user operation, and the SIPA implementation sets the gas limits of that operation. A new controller checks its policy again for a pending SIPA, but it cannot change these steps, so it cannot make a signed passkey install fail.

The registration controller checks the payment but never sets it. A registration SIPA commits the exact fee and the L2 recipient in its intent; the SIPA base pays exactly those values, and the controller only verifies the fee against its schedule or the operator-signed terms. The `NameRegistry` owner can swap the controller at any time, and a swapped controller can refuse a funded registration, but it cannot re-price it or redirect its remainder.

On mainnet a registration SIPA accepts DAI, USDC and USDT. The deposit and registration SIPAs settle a USDC or USDT funding into DAI before the controller runs, and the controller checks its schedule against that settled balance minus the table's `beneficiaryFee` (see [ForwardingTable](#forwardingtable)). Thus a nonzero `beneficiaryFee` in the registration row cannot push the bridged amount below the controller's minimum. The controller does not learn which token the payer sent. The quoted figure sits above the floor by more than the swap's maximum slippage of 1 percent, so one quote covers all three tokens. The fee is paid in full from the settled balance, and the conversion loss comes out of the bridged remainder. The swap's min-out rejects a depegged funding before the controller sees it. A domain owner who signs terms for a payer who funds in a stablecoin has to leave the same 1 percent of headroom under the figure they quote.

The registration fee goes to the beneficiary of the `ForwardingTable` (see [ForwardingTable](#forwardingtable)), which is the `FPCFunder` of the fee token's bridge. The intent does not name a fee recipient, so a payer cannot pay the fee back to themselves. The SIPA reads the beneficiary when it sweeps, so a registration that is not swept yet pays the funder that the table names at that time, also after a new funder or a new controller. The table owner can change the beneficiary, and so can send the fee of a funded registration to another address. The payer pays the same fee in all cases.

## NamePortal

The name portal tells an L2 recipient which name a user holds. `notify(user, l2Recipient, rollupVersion)` sends `sha256ToField(abi.encodePacked(bootstrap, nameHash))` with the constant public secret. `bootstrap` is the bootstrap address of the user's account, so the recipient can prove ownership with the bootstrap key alone. Anyone can call `notify`.

A new Aztec Registry or inbox format needs a new portal, and new registration and AddPasskey SIPA factories.

## Metadata updates

An account writes its own record: the `AccountMetadataRegistry` accepts a write from the account itself. The account signs an ERC-4337 user operation that writes the complete record in the format of the current `AccountMetadataRegistry`, and that can notify L2 through the `NamePortal`.

After the `AccountMetadataRegistry` is replaced, the account keeps its name in `NameRegistry` and writes its record into the new registry the same way. A new deployment on the same rollup requires a record update only when it replaces the `AccountMetadataRegistry`, because the record does not contain the portal address. The operator updates its resolver operator entry when the deployment has a new forwarding table. A same-rollup update keeps the rollup version and the L2 address.

### Migration

A migration from a frozen deployment to a new rollup moves the record and the funds in two independent steps. Neither step charges the account a fee or needs a deposit.

The migration moves all users to the new rollup at the same time. When the `NameRegistry` points at the resolver of the new rollup, a name resolves only after its account has done the record update of step 1. Until then, the resolver reverts for that name.

1. The record update. The account writes its own record: the `AccountMetadataRegistry` accepts a write from the account itself. The passkey of the account signs one ERC-4337 user operation that has zero fees and no paymaster. The operation writes the complete record to the current `AccountMetadataRegistry`, in the format of that registry, and then calls the `NamePortal`. The `NamePortal` sends the name notification to the ClaimFPC of the destination rollup. The wallet broadcasts the operation on the destination L2 as an L1 operation with no payout. A relayer submits it through the EntryPoint. This broadcast uses the one sponsored transaction that the ClaimFPC gives an account before its name notification. The notification opens the registered rail of the ClaimFPC, which then pays for the broadcasts of step 2.
2. The funds. Each refund of the frozen deployment names the `MigrationExecutor` of the destination, which deposits the funds into the new portal in the same L1 transaction. The migration subsidy pays the relayer. An account that has no funds does only step 1.

A portal freezes only when its rollup is no longer canonical. On the same rollup, the old portal stays live, and the funds leave it through withdrawals. The record update is the same.

The record update has no check that the record did not change after the account signed it, so a pending update can overwrite a newer record. The wallet therefore sends one record update for each account at a time, and it puts all user operations of the account, passkey additions included, in one nonce sequence.

The EntryPoint does not revert when the call of the account fails, and the failed operation still uses its nonce. The wallet therefore simulates the operation before the broadcast and reads the result after it. The L2 sponsorship is spent when the broadcast lands, even if the L1 operation never runs. To recover, an operator pays for a name notification on L1, which gives the account its sponsorship back. The wallet then broadcasts the same operation again if it did not run, or signs a new operation if its nonce is used.

The relayer gets no payout for a record update, so only a relayer that runs without a profit floor submits it.

## AddPasskey SIPA

An `AddPasskey` SIPA runs one fixed user operation: it adds one passkey to the account, writes the new record to the current `AccountMetadataRegistry` and notifies the `NamePortal`. The SIPA builds the operation itself, so a relayer runs only that operation, and only for an account of the account factory.

## SIPA factories

Each SIPA type has its own factory: `DepositSIPAFactory`, `RegistrationSIPAFactory` and `AddPasskeySIPAFactory`. A factory has no owner and deploys its one implementation in its constructor, so a new implementation needs a new factory. The forwarding table, the deposit subsidy, the resolver and the registration controller identify a SIPA by its factory.

Each factory pins one forwarding table, and gives it to its implementation. The factory deploys each SIPA as a clone of its implementation. The clone arguments are the intent hash, the recovery commitment and the resweepable flag. The implementations have no portal and no fee. A clone reads its portal and its tip from the table of its factory. Thus a contract that trusts a factory also trusts the table of that factory. A new token needs only a new row on the table. A new table needs new factories, and thus new SIPA addresses.

`isSIPA` admits a clone only when all these conditions are true:

1. The clone's implementation is the factory's implementation.
2. The clone arguments have the correct length.
3. This factory deployed the clone at its address with these arguments.

`DepositSubsidy.deployAndSweepForSubsidy` takes the factory as an argument, because the SIPA has no code before the deploy. The subsidy accepts only a factory that its owner listed, and reverts when the factory does not admit the SIPA. A sweep through the subsidy requires that the SIPA's row for the subsidy's token names the subsidy's portal. The subsidy reads the portal and the fee from the SIPA's `route` for that token. The table of a listed factory is fixed, and the fee cap of the subsidy makes sure that a farmer who relays the sweep of their own SIPA gains nothing.

## ForwardingTable

The `ForwardingTable` routes the funds at a SIPA to the portal of each token. The contract comment in `ForwardingTable.sol` describes the rows and what the owner can change. [trust_model.md](./trust_model.md) states what the owner is trusted with.

A sweep reads the fees of the SIPA's factory in the row of the swept token. It pays the `beneficiaryFee` to the beneficiary and the `sweepTip` to the relayer, and it deposits the remainder in the row's portal. When the intent data of the SIPA names a fee, the SIPA pays the fee minus the `sweepTip` to the beneficiary. On mainnet, every SIPA swaps a USDC or USDT funding into DAI, and then reads the DAI row.

The table is pinned to one rollup version, so the SIPAs of a factory serve one rollup version. A new rollup version needs a new table and new factories.

One sweep moves one token. A client that broadcasts a sweep before the funds arrive broadcasts one sweep for each token that it accepts. The resolver broadcasts one sweep for each token that it sees in a SIPA, and each sweep goes through the deposit subsidy of that token's portal. The relayer settles each sweep as it is broadcast, and it does not change the token of a sweep.

## Other contracts

A contract that needs an address the owner can change reads it through the `NameRegistry` at call time. The resolver follows the `accountMetadataRegistry` pointer on every resolution.

Admission is the exception. Each SIPA factory answers `isSIPA` itself, so the deposit subsidy and the registration controller ask the factories that they hold directly rather than through a pointer the owner can re-aim. A funded SIPA stays reachable whichever module the `NameRegistry` names.

That distinction matters because a `NameRegistry` can outlive a contract generation. A deployment env that redeploys its generation and keeps its `NameRegistry` keeps every claimed name and its `ClaimFPC`. The deploy then points the `resolver` pointer at the module of the new generation. No SIPA implementation reads that pointer, so a funded SIPA of an earlier generation still settles after the pointer moves.

Every reader outside the chain must name the same module: the ENS record, the CCIP gateway's sender check, and the operational resolution scripts. The gateway answers only for the module it is configured with, so a reader that names a different one fails every resolution through it. A deploy that deploys a new module configures the gateway with the new module, but it does not move the ENS record. ENS resolution fails from that point until an operator moves the record with the ENS cutover operation, which refuses unless the `NameRegistry` already names the new module. The deploy warns when it moves the module. The module moves only when its code, its verifier or its deposit SIPA factory changes, and the deposit SIPA factory changes only with the deposit SIPA code or the forwarding table. These changes are rare, so the cutover is a manual step and not a deploy step. The operational scripts take the environment contracts from the published manifest entry whose resolution module the ENS record names, and they refuse when no entry names it.
