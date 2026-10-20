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

It also stores the `ResolverOperator` entries (operator public key, L2 address, gateway URL and forwarding table), keyed by operator address and written by the operators themselves. A name resolves to the user's SIPA on the forwarding table of the user's operator entry. To move users to a new table, the operator writes its entry again with the new table. They live in this contract as the format for the Resolver operator entries is tightly coupled with user metadata entries, as their role is to create SIPAs for users. The operator L2 address must be the account that sends the SIPA notifications. The operator tags them with a secret from its own and the recipient address keys, so no log names the recipient. A recipient finds them only after it registers this address as a sender.

This contract is replaceable, in the case that we need to change what metadata is stored about a user, for example, when changing how SIPA resolution works. In those cases, users can still realize the fact by reading `NameRegistry` state (they are registered, there is an `AccountMetadataRegistry`, and they're not set up there) and they can rewrite their metadata there. The contract is built pointing to the `NameRegistry` immutably.

Write methods for users:

- `setUserRecord(user, record)`, which writes the whole record.
- Granular updaters (`updateL2Address(user, ...)`, `updatePublicKey(user, ...)`, ...), for partial updates.

They are authorized as: `msg.sender` must be either the `user` itself or the current `registrationController`. That way our registration contract can set up accounts or update them, or the users individually can on migration using the 4337 account.

Retired deployments recover resolver senders from `ResolverOperatorUpdated` events. Each event contains the complete entry, including the sender and forwarding table. Later writes replace current storage but preserve this history. Recovery registers every trusted sender for the retired table, including senders from rotations. It does not substitute the current deployment's sender. The `@oxide/l1-contracts/resolver_operator_history.js` module reads these entries over an explicit block range. Callers select the deployment and apply their operator trust policy.

Write methods for resolver operators:

- `setResolverOperator(entry)`, which writes the caller's whole operator entry, keyed by `msg.sender`.

## Resolver

The resolver module is the contract that does the CCIP resolution, the one the zk.money ENS record points at.

The resolver answers only the Ethereum address record. `addr(node)` and `addr(node, 60)` resolve to the same SIPA, as ENSIP-9 requires. `addr(node, coinType)` returns empty bytes for every other coin type, because a SIPA exists only on L1. The resolver reverts for every other record.

The resolver doesn't hold state: it holds the `NameRegistry` address as an immutable to go from `nameHash -> user`, and reads the current `AccountMetadataRegistry` pointer from the `NameRegistry` at call time to go from `user -> record` and `user -> resolver operator entry`.

The resolver reads the forwarding table from the operator entry. It reverts when the table's `ROLLUP_VERSION` is not the rollup version of the user record. It reverts when the `SIPAFactory` did not approve the table. It predicts the deposit SIPA with the factory's current deposit implementation, and with the table in the clone arguments.

## RegistrationController

The registration controller is where all the registration policy lives, and it's the contract we expect to change most often. Today it does the registration SIPA dance, but in the future we might have different requirements for registration.

The registration controller is permissioned in both the `NameRegistry` and the `AccountMetadataRegistry`, so it needs to check that the changes it's making have user consent via signatures, and prevent replayability if necessary.

The registration controller checks the payment but never sets it. A registration SIPA commits the exact fee, the beneficiary and the L2 recipient in its intent; the SIPA base pays exactly those values, and the controller only verifies them against its schedule or the operator-signed terms. The `NameRegistry` owner can swap the controller at any time, and a swapped controller can refuse a funded registration, but it cannot re-price it or redirect its funds.

On mainnet a registration SIPA accepts DAI, USDC and USDT. The deposit and registration SIPAs settle a USDC or USDT funding into DAI before the controller runs, and the controller checks its schedule against that settled balance minus the table's `beneficiaryFee` (see [ForwardingTable](#forwardingtable)). The controller does not learn which token the payer sent. The quoted figure sits above the floor by more than the swap's maximum slippage of 1 percent, so one quote covers all three tokens. The fee is paid in full from the settled balance, and the conversion loss comes out of the bridged remainder. The swap's min-out rejects a depegged funding before the controller sees it. A domain owner who signs terms for a payer who funds in a stablecoin has to leave the same 1 percent of headroom under the figure they quote.

The registration fee pays only a beneficiary the controller allowlists. The allowlist is add-only, keyed by a sequential id, and only the `NameRegistry` owner can add to it. The allowlist is registry configuration, as the controller and resolver pointers are, so the `domainOwner` key only signs name claims and terms. The constructor seeds an initial beneficiary as id 0. Each `FPCFunder` exists only after its deployment, so the deployment adds it with the `NameRegistry` owner key. The manifest publish refuses a version whose funder is not on the allowlist of the controller the `NameRegistry` names, because the wallet asks for id 1 and falls back to the newest allowlisted id when that id is empty.

The registration controller also holds the address of the current `NamePortal` as an immutable. When a registration names an L2 recipient, the controller notifies that recipient about the name claim.

## NamePortal

The name portal tells an L2 recipient which name a user holds. `notify(user, l2Recipient, rollupVersion)` sends `sha256ToField(abi.encodePacked(bootstrap, nameHash))` with the constant public secret. `bootstrap` is the bootstrap address of the user's account, so the recipient can prove ownership with the bootstrap key alone. Anyone can call `notify`.

A new Aztec Registry or inbox format needs a new portal and a new registration controller.

## Metadata updates

An account that already holds a name in `NameRegistry` can update its metadata through an `UpdateMetadata` SIPA. The wallet prepares the complete metadata record. The controller checks the account's signature and writes the record to the current `AccountMetadataRegistry`.

After the `AccountMetadataRegistry` is replaced, the account keeps its name in `NameRegistry` and uses the same update flow to create its metadata record in the new `AccountMetadataRegistry`.

The signature authorizes only that update and SIPA. The controller rejects the update if the `NameRegistry` no longer points to the destination `AccountMetadataRegistry` or its record no longer matches the state the account authorized. The SIPA can be swept only once to prevent replay.

A new metadata format requires a compatible wallet and controller; the relayer only forwards the data. The update keeps the existing name and has no name registration fee.

The intent's `rollupVersion` identifies the destination rollup. It must match the rollup version in the SIPA arguments and in the metadata record. The SIPA arguments must match the rollup version of the forwarding table. The optional name notification goes to that rollup's inbox. The destination controller defines the metadata format; `rollupVersion` does not select the format.

The controller sends this version to the name portal and compares it with the SIPA arguments. The account signs all of these values together. A difference between them shows an error in the wallet. A controller that replaces `_writeMetadata` for a new metadata format must also compare the rollup version in its record with the version in the intent. These comparisons make a wallet error fail closed. Without them, the controller writes a record that breaks the account without a warning.

For a migration from a frozen rollup, the source refund uses the old deployment and sends funds to the destination metadata SIPA. The SIPA updates the metadata and deposits the remaining funds into the new rollup.

A new deployment on the same rollup requires a metadata update only when it replaces the `AccountMetadataRegistry`. The metadata record does not contain the portal address, so the record stays valid when the `AccountMetadataRegistry` does not change. The resolver operator entry contains the forwarding table address, and the operator updates it when the deployment has a new table.

A same-rollup update keeps the rollup version and the L2 address. The old portal stays live. A portal freezes only once its rollup is no longer canonical. The account withdraws from the old portal to the destination metadata SIPA.

The metadata update, optional name notification, and deposit form one operation. All steps must succeed. If a step fails, no partial result remains.

A refund or a withdrawal from an old deployment, or external funds, can pay for the operation. The funds must cover the applicable fees and leave an amount to deposit. No name registration fee applies.

The source deposit decides how the account funds the migration:

- The source deposit covers the fees: move it to the SIPA and use it to fund the migration. On a new rollup, the frozen refund moves it. On the same rollup, a withdrawal from the old portal moves it.
- No source deposit, or a source deposit that does not cover the fees: fund the migration with an external L1 transfer.

A source deposit that does not cover the fees stays in the old deployment. The account can refund or withdraw it later, separately from the migration. In that case, the migration does not read or change the source portal.

The recipient finds the deposit through the SIPA notification. It predicts the SIPA from the notified intent hash and salt, and then reads the sweeps of that SIPA. A notification with a wrong salt or intent hash finds no deposit.

Later deposits do not require another metadata update.

When a new controller uses a different SIPA factory, pending registration and metadata update SIPAs from the old factory can no longer settle. Claimed names remain valid. Funds at retired SIPAs remain recoverable, so their recovery data and dependencies must remain available. A replacement `AccountMetadataRegistry` needs a new update authorized by the account; consent for the old `AccountMetadataRegistry` does not transfer.

## User operations

A `UserOp` SIPA runs one ERC-4337 user operation for an account through the EntryPoint, and then deposits the funds.

The intent can name a precondition and a postcondition: the expected hashes of a view call result before and after the operation. A zero hash skips that condition. If a condition fails, the sweep reverts and the funds stay in the SIPA. If someone already submitted the operation, the SIPA does not run it again.

## SIPAFactory

The `SIPAFactory` deploys each SIPA as a clone of an intent implementation. The clone arguments are the intent hash, the recovery commitment, the rollup version, the resweepable flag and the forwarding table. The implementations have no portal and no fee. A clone reads its portal and its tip from its table.

The factory keeps implementations and tables separately:

- `implementationFor[intent]` is the implementation that new SIPAs of an intent use. One implementation serves all approved tables. `blessImplementation(implementation)` reads the intent from the implementation, records it in `intentOf[implementation]`, and points the intent to the implementation. The owner can point an intent to a new implementation.
- `approvedTable[table]` lists the tables that SIPAs can commit to. `blessTable(table)` approves a table. A new table does not need new implementations.

The factory has no function that removes an implementation or a table. Thus `intentOf` keeps each earlier implementation.

A new pointing changes the deposit address of every user at the same time, because the address of a SIPA comes from its implementation. A SIPA of an earlier implementation stays blessed, and it can still sweep. But `DepositSubsidy.deployAndSweepForSubsidy` deploys only with the current implementation. After a new pointing, a funded SIPA of an earlier implementation that has no code must be deployed with `deploySIPA`, and that deploy gets no subsidy ([OX-2101](https://linear.app/aztec-labs/issue/OX-2101/subsidized-deploy-of-a-sipa-that-uses-an-earlier-implementation)).

`sipaIntentOf` admits a clone only when all these conditions are true:

1. `intentOf` has an intent for the clone's implementation.
2. The clone arguments have the correct length.
3. The factory deployed the clone at its address with these arguments.
4. The factory approved the table in the clone arguments.

Otherwise it returns `None`.

`DepositSubsidy.deployAndSweepForSubsidy` takes the table as an argument, because a SIPA keeps the table that it was created with. It reverts when the factory did not approve the table. A sweep through the subsidy requires that the SIPA's row for the subsidy's token names the subsidy's portal. The subsidy reads the portal and the fee from the SIPA's `route` for that token.

## ForwardingTable

The `ForwardingTable` lists the tokens that a deposit address accepts. A row maps a token to the portal that holds the token. For each SIPA intent (deposit, registration, metadata update, user operation), the row also holds a `sweepTip` for the relayer that sweeps the token and a `beneficiaryFee` for the beneficiary. An intent with no `sweepTip` in the row is not configured, and `rowFor` reverts for it. The amounts are fixed amounts of the token, not percentages, because one sweep can move many transfers for the same work. The table also names one fee beneficiary for all rows. Until the fee pool exists, the beneficiary is the `FPCFunder`.

A SIPA commits to a table, not to a portal, so that one address accepts every token in the table. A sweep reads the row of the swept token for the SIPA's intent. It pays the `beneficiaryFee` to the beneficiary and the `sweepTip` to the relayer, and it deposits the remainder in the row's portal. When the intent names a fee (a registration), the SIPA pays the fee minus the `sweepTip` to the fee recipient of the intent. A token that has no row for the intent makes the sweep revert, and the funds stay in the SIPA for the recovery path. On mainnet, every SIPA swaps a USDC or USDT funding into DAI, and then reads the DAI row. Thus a USDC or USDT row has no effect on mainnet. A SIPA does not swap other tokens. The registration SIPA gives the controller the balance after the row's `beneficiaryFee`. Thus the controller's minimum applies to the bridged amount plus the registration fee, and a nonzero `beneficiaryFee` in the registration row cannot push the bridged amount below the minimum. The SIPA view `forwardingTable()` returns the table. The SIPA view `route(token)` reads the row one time and returns the portal, the `sweepTip` and the `beneficiaryFee` for the SIPA's intent.

The table is pinned to one rollup version, because a SIPA commits to a rollup version. A new rollup version needs a new table.

The constructor takes the owner, the rollup version, the beneficiary, and the initial rows, so that one transaction deploys a complete table. Each initial row passes the same checks as `addRow`.

One sweep moves one token. A client that broadcasts a sweep before the funds arrive broadcasts one sweep for each token that it accepts. The resolver broadcasts one sweep for each token that it sees in a SIPA, and each sweep goes through the deposit subsidy of that token's portal. The relayer settles each sweep as it is broadcast, and it does not change the token of a sweep.

The owner has three writes:

- `addRow` lists a new token with its portal and intents. The portal must hold the token as `UNDERLYING` and have the table's `ROLLUP_VERSION`.
- `addIntents` adds intents to a listed token.
- `setBeneficiary` changes the beneficiary.

Each intent that `addRow` or `addIntents` gets must be new for the token, must not be `None`, and must have a `sweepTip` that is not zero.

The table is append-only: a token keeps its portal, and an intent keeps its fees. Thus, for a listed token and intent, the owner cannot send funds that wait in a SIPA to another portal, or raise the fees on them.

## Other contracts

A contract that needs an address the owner can change reads it through the `NameRegistry` at call time. The resolver follows the `accountMetadataRegistry` pointer on every resolution.

Admission is the exception. The `SIPAFactory` answers `isBlessed` and `sipaIntentOf` itself, so the deposit subsidy and the registration controller ask it directly rather than through a pointer the owner can re-aim. A funded SIPA stays reachable whichever module the `NameRegistry` names.

That distinction matters because a `NameRegistry` can outlive a contract generation. A deployment env that redeploys its generation and keeps its `NameRegistry` keeps every claimed name and its `ClaimFPC`, and the pointers that the `NameRegistry` carries are then read by the generation already on chain. The SIPA implementations of an earlier generation read the `resolver` pointer to admit a sweep, and a module of a later generation does not answer that call, so moving the pointer would leave those implementations' funded SIPAs unable to settle. The pointer stays where the earlier implementations need it.

Every reader outside the chain must name the same module: the ENS record, the CCIP gateway's sender check, and the operational resolution scripts. The gateway answers only for the module it is configured with, so a reader that names a different one fails every resolution through it. The deploy owns the ENS record for this reason. It points the record at the module it deploys, and it configures the gateway with that same address, so the record and the gateway cannot disagree after a deploy completes. The operational scripts take the environment contracts from the published manifest entry whose resolution module the ENS record names, and they refuse when no entry names it.
