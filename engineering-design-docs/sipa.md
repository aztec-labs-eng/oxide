# Oxide SIPA design

## Summary

Quick excalidraw: https://excalidraw.com/#json=wx71hN1SeG52_48eBbzzW,GHhQXJefreCBdpR6WmEptg

This document defines the Oxide SIPA (Segregated Incoming Payment Address) system, to achieve:

- ENS-CCIP resolution of deposit addresses
- Deposit addresses should be hiding the L2 recipient from L1 observers

The system is designed such that:

- Users don't need to submit L1 transactions
- Resolver operators are trustless and permissionless
- Deposit executors (relayers) are trustless and permissionless

## Deposit stealth address cryptography

Deposit addresses are create2 contracts associated with a `recipientCommitment`, which hides the L2 recipient from L1 observers.
In order to achieve the hiding property, the resolver service and the recipient perform some stealth address tricks:

```rust
let sharedSecretSalt = derive_sh(recipientPublicKey, resolverPrivateKey, day, nonce);
let recipientCommitment = poseidon2(DOM_SEP__SECRET_HASH, sharedSecretSalt, recipientL2Address);
```

Day and nonce are rate limiters, meant to create a bounded set of derivable shared secret salts. This rate limit allows the recipient to discover by himself his own deposits, in case the resolver service fails to communicate the resolution.

The resulting `recipientCommitment` can only be associated with the `recipientL2Address` by the resolver service, the recipient, the sender, the sender wallet and the L1 node the sender wallet contacts with during name resolution.

We will also have a more typical stealth address derivation on top of `recipientCommitment` for the funds recovery address:

```rust
let recoveryAddress = to_address(recipientPublicKey + sharedSecretSalt * G);
```

The SIPA contract can be constructed with knowledge of this `recipientCommitment` and `recoveryAddress`.
A relayer looking to deposit funds for the recipient needs to construct the SIPA contract and call `sweep(token, relayer, subsidyManager)`, picking the subsidy manager that funds the tip subsidy for this sweep.

## Entities

Terminology: the *resolver contract* (`Resolver`) is the on-chain CCIP resolution module (the resolver in the ENS sense) the `NameRegistry` points to; the *resolver service* is the off-chain CCIP gateway + deposit watcher; a *resolver operator* is the entity that operates a resolver service, and its registry record (`ResolverOperator`) carries the operator's CCIP gateway URL, keys, and deposit contracts.

### NameRegistry and AccountMetadataRegistry

For a given ENS domain name, like zk.money, two registry contracts are deployed. The permanent `NameRegistry` stores which user holds which name and points at the current resolution module, registration controller and metadata registry. The replaceable `AccountMetadataRegistry` stores the per-user metadata a resolution needs and the resolver operator entries. [L1 User Account Management](./l1_user_account_management.md) describes the why.

A user is identified by an Ethereum address.

```solidity
// NameRegistry
mapping(NameHash => address) public ownerOf; // nameHash => account address
mapping(address => NameHash) public nameOf;  // account address => nameHash

// AccountMetadataRegistry
struct UserRecord {
    l2Address: L2Address,
    rollupVersion: uint256, // To be updated in tandem with l2Address
    publicKey: K1Point,
    resolverOperator: address,
}

struct ResolverOperator {
    publicKey: K1Point,
    l2Address: bytes32, // L2 account the resolver operator broadcasts SIPA notes from
    url: string, // CCIP gateway URL of the operator's resolver service
    oxidePortal: address, // Routes deposits into the per-token portals and pays relayer rewards
    depositFeeStore: address, // Store serving the flat protocol deposit fee
}

mapping(address => UserRecord) public userRecords; // account address => UserRecord
mapping(address => ResolverOperator) public resolverOperators;

```

A name claim — at registration or on a name change — additionally requires a domain-owner authorization: an EIP-712 secp256k1 signature by the domain owner binding the `nameHash` to the claiming address. Because only that address can issue the claim, it cannot be front-run. The domain owner is a hot service key that only signs: the registry itself is `Ownable` by a cold-storage key, which administers the contract (resolver contract, registration controller) and rotates the domain-owner key when it leaks or rolls.

The resolver contract — a swappable, stateless module the `NameRegistry` points to — performs CCIP name resolution, reading names off the `NameRegistry` and records off the `AccountMetadataRegistry` it points at:

```solidity
function resolve(bytes calldata name, bytes calldata data) returns(bytes memory) {
    bytes nameHash = extractNameHash(data);
    AccountMetadataRegistry registry = nameRegistry.accountMetadataRegistry();
    UserRecord storage user = registry.userRecords[nameRegistry.ownerOf[nameHash]];
    ResolverOperator storage resolverOperator = registry.resolverOperators[user.resolverOperator];

    bytes memory callData = abi.encodeWithSelector(IResolverService.resolve.selector, name, data);
    string[] memory urls = new string[](1);
    urls[0] = resolverOperator.url;
    revert OffchainLookup(
        address(this),
        urls,
        callData,
        Resolver.resolveWithProof.selector,
        callData
    );
}

```

Which triggers the sender to call the resolver operator's CCIP gateway URL, and the sender comes back with resolution + proof

```solidity
function resolveWithProof(bytes calldata response, bytes calldata extraData) external view returns(bytes memory) {
    bytes nameHash = extractNameHash(data);
    AccountMetadataRegistry registry = nameRegistry.accountMetadataRegistry();
    UserRecord storage user = registry.userRecords[nameRegistry.ownerOf[nameHash]];
    ResolverOperator storage resolverOperator = registry.resolverOperators[user.resolverOperator];

    // The user has not yet migrated to the version that the portals support
    assert(resolverOperator.oxidePortal.rollupVersion() == user.rollupVersion);

    (Proof proof, PublicInputs publicInputs) = decodeResponse(response);

    (bytes32 recipientCommitment, bytes32 sharedSecretSalt, K1Point userPublicKey, L2Address userL2Address, K1Point resolverPublicKey, uint32 day) = decodePublicInputs(publicInputs);

    // Validate the salt was derived by ECDH between the two registered keys, and the commitment from that salt
    verify(proof, publicInputs);
    // `day` must match some instant within DAY_BOUNDARY_GRACE (30 min) of now
    assert(
        day >= (block.timestamp - DAY_BOUNDARY_GRACE) / SECONDS_PER_DAY
            && day <= (block.timestamp + DAY_BOUNDARY_GRACE) / SECONDS_PER_DAY
    );
    assert(userPublicKey == user.publicKey);
    assert(resolverPublicKey == resolverOperator.publicKey);
    assert(userL2Address == user.l2Address);
    address recoveryAddress = ecrecoverStealthAdd(user.publicKey, sharedSecretSalt);

    // Predict the create2 address
    address derived = deriveDepositAddress(
        recipientCommitment,
        recoveryAddress,
        user.rollupVersion,
        resolverOperator.oxidePortal,
        resolverOperator.depositFeeStore,
        true // resweepable
    );

    return abi.encode(derived);
}

```

### Resolver service

The resolver service is a long-running service sharing one persistent store (per-`(user, day)` nonce counters, resolution records, the watcher's L1 cursor): a CCIP gateway that answers resolution requests, and a watcher that on each poll detects deposits to predicted SIPAs and, in the same pass, broadcasts the newly funded SIPAs on L2.

#### Trust model

The resolver service holds the resolver operator's private key and is the only party (other than the recipient) that can derive the `sharedSecretSalt` that is used to hide `recipient` on L1 and whose knowledge is essential to be able to predict the SIPA.
We need to constrain this salt to be derived from the recipient's and resolver operator's keys, given day and bounded nonce as that is the only way we can guarantee the recipient to get be able to find his money if the resolver service doesn't cooperate by broadcasting on L2 (that L2 tx sends recipient a note with the `sharedSecretSalt`).
This gives us this guarantee because that allows the recipient to brute-force SIPAs for a given day and find the money in a reasonable time.

The salt is public to the sender and the L1 node the sender uses.
Sender being aware of this linkage is not a problem as he already knows who he is sending money to.
The L1 node being aware of this link is not ideal but it's not a big deal anyway as the core purpose of this system is to break the public link between sent money and the recipient's ENS domain.

The resolver operator is also not trusted with funds.
The create2 address (referred to as SIPA) commits to the SIPA contract's full configuration, so the sender sees every parameter — deposit pool, fee store, resweepable flag — before any value moves, and approves that configuration by sending funds to the address; a resolution carrying unacceptable parameters is declined by simply not depositing.
A resolver operator changing its registry record affects only future resolutions, never funds already sent.

It **is**, however, trusted for broadcasting — but only weakly: if the resolver service never broadcasts the SIPA (via the SIPABroadcaster contract), or the SIPANote informing the recipient of the funds is malformed, the recipient can recover the funds using the [recovery kit](#recovery-kit).

Per-`(IP, name)` rate limiting plus a bounded `MAX_NONCE` cap the griefing an adversary posing as a sender can inflict.

#### Resolution

The resolver service will receive a request with the registry parameters, and its job is to derive `sharedSecretSalt` and `recipientCommitment`, prove those derivations, and predict the SIPA the sender should pay:

```rust

fn resolve(&mut self, Vec<u8> data, Vec<u8> name) {
    let name_hash = extract_name_hash(data);
    let user_address = contract.user_by_name_hash[name_hash].read();
    let user_public_key = contract.users[user_address].public_key.read();
    let user_l2_address = contract.users[user_address].l2_address.read();
    let nonce = self.db.next_nonce_for(user_address);
    assert(nonce < MAX_NONCE);
    let shared_secret_salt = self.derive_shared_secret_salt(user_public_key, self.private_key, current_day(), nonce);
    let recipient_commitment = compute_recipient_commitment(shared_secret_salt, user_l2_address);

    let proof = generate_resolution_honk_proof(day, user_public_key, self.public_key, user_l2_address, self.private_key, nonce);


    encode_response(
        proof,
        // Public inputs
        [recipient_commitment, shared_secret_salt, user_public_key, user_l2_address, self.public_key, day],
    )
}

fn derive_shared_secret_salt(user_public_key: K1Point, private_key: Vec<u8>, day: u32, nonce: u32) {
    let k = sha256_to_field([DOM_SEP__STEALTH_K, day, nonce]);
    let shared_point = user_public_key * to_scalar(private_key) * to_scalar(k);
    return sha256_to_field(shared_point.serialize())
}

```

The proof covers the salt and the commitment over it.
The resolver contract derives `recoveryAddress` from the proven salt during the CCIP callback.

#### Broadcasting

The second job of the resolver service is to broadcast SIPAs. Broadcasting happens on an L2 contract. Broadcasting every SIPA would open the resolver service to griefing, since anybody can ask it to resolve, so the resolver service only broadcasts SIPAs that actually ended up in deposits of funds by senders.

Whenever the resolver service creates a recipient_commitment and recovery_address, it predicts what the SIPA would result when deploying the counterfactual SIPA contract. The resolver service watches token transfers to the SIPA contract, and whenever it sees that some sender made a transfer to one of the SIPA contracts resolved, he calls an l2 function of a SIPABroadcaster contract:

The broadcast is intent-generic. A deposit is the **deposit intent** (`intentData = abi.encode(recipientCommitment)`, empty `proofs`); registration and future intents ride the same broadcast with a larger payload. Every SIPA commits to `intentHash = keccak256(intentData)` and a clone of a per-intent `implementation`; only the `intentHash` and the opaque payload travel on the broadcast.

The payload rides a fixed-size Noir array, and the declared array size is what a broadcast pays for in enqueued-call DA whether or not it fills it, so there is one entrypoint per payload size tier — `broadcast_sipa_small` (`SIPA_INTENT_PAYLOAD_FIELDS_SMALL` = 8 fields, 248 bytes), `broadcast_sipa_large` (80 fields, 2480 bytes) and `broadcast_sipa_xlarge` (800 fields, 24800 bytes) — exactly as an L1 operation broadcast is tiered. A deposit payload is 160 bytes and fits the small tier; the widest registration is 1248 bytes and fits the large one; the xlarge tier is headroom for an intent codec that outgrows both. The ceiling on any tier is the protocol's `MAX_FR_CALLDATA_TO_ALL_ENQUEUED_CALLS` (16000 fields), which every enqueued call in a tx shares: at 800 fields a broadcast spends 807 of that budget and still batches with the fee-payment calls beside it. Clients pick the smallest tier that fits (`packIntentPayload`), and all three enqueue the same `sipa_broadcast_event()`.

```rust

contract SIPABroadcaster {

    // One entrypoint per payload tier; _large and _xlarge differ only in the intent_payload array size.
    #[private]
    fn broadcast_sipa_small(
        recipient: AztecAddress,
        shared_secret_salt: Field,
        intent_hash_hi: u128,       // keccak256(intentData), big-endian: high 16 bytes
        intent_hash_lo: u128,       // ...low 16 bytes
        implementation: EthAddress, // the intent type (deposit, registration, ...)
        recovery_address: EthAddress,
        deposit_pool: EthAddress,
        deposit_fee_store: EthAddress,
        resweepable: bool,
        intent_payload_bytes_len: u32,
        intent_payload: [Field; SIPA_INTENT_PAYLOAD_FIELDS_SMALL], // abi.encode(intentData, proofs), 31 bytes/field
    ) {
        // The recipient's discovery note: carries the intentHash it re-derives the SIPA address from.
        create_sipa_note(recipient, shared_secret_salt, resweepable, intent_hash_hi, intent_hash_lo);
        enqueue_sipa_broadcast(
            implementation, recovery_address, deposit_pool, deposit_fee_store, resweepable,
            intent_payload_bytes_len, intent_payload,
        );
    }

    // The relayer's intent: metadata plus the opaque payload, enqueued as a public call's arguments (short-lived DA
    // held until the tx finalizes), signalled by the SIPABroadcast public log. Generic over the tier's array size.
    fn enqueue_sipa_broadcast<let N: u32>(/* ... */ intent_payload: [Field; N]) {
        enqueue_sipa_broadcast_event(
            [implementation, recovery_address, deposit_pool, deposit_fee_store, resweepable, intent_payload_bytes_len],
            intent_payload,
        );
    }

}

```

With that operation, the recipient will receive a SIPA note about a successful resolution and any relayer watching l2 can fulfill the deposit to L2 on behalf of the user.

Before it broadcasts a funded SIPA, the resolver screens it against the OFAC SDN list: every sender in its local, reorg-aware deposit-token transfer index, and the SIPA's recovery address, must be absent from the list. A match moves the resolution to a durable blocked state without a broadcast, so the deposit stays in the SIPA and the recipient's only path to it is the recovery kit. A resolution reaches the funded state only because the index saw a transfer into it, so an index that supplies no funder is a gap in the evidence and not a clean SIPA: the screen refuses, and the SIPA waits unbroadcast until the index can answer. The list is downloaded at startup and refreshed daily; either fetch failing terminates the process for its supervisor to restart. The watcher records a shared heartbeat after each completed L1 scan, and gateways refuse new resolutions when that heartbeat is older than ten poll intervals.

The resolver service can't possibly wait forever until a token transfer happens for the addresses it is watching. It will wait a configurable time and after that any funds sent will need to be discovered via brute force trial and error by the recipient using `day` and exploring `nonce`s.

Since there is a possible griefing vector, an entity passing as a sender exhausts all the nonces for a recipient on a given day, or just generating watching work for the resolver service, the resolver service rate limits per `(requester IP, recipient name)`, and MAX_NONCE should be carefully chosen to strike a balance between possibility of self discovery and avoiding griefing attacks.

### Pool

A pool is a contract that coordinates tipped withdrawals and prover claims (see [tipped_withdrawal.md](./tipped_withdrawal.md)) as well as incentivized deposits (incentivizes relayers to relay deposits).

The pool is pinned to a single rollup version.

The deposit fee lives in a standalone `DepositFeeStore` contract. The fee is immutable and each SIPA pins the store's address, so the fee applied at sweep is the fee the sender approved by depositing (see the resolver service's trust model).

Relayer incentives are paid for by the sender from the transferred `amount` (fixed deposit fee) and a subsidy.
The subsidy is computed based on gas price, estimated gas costs and a Chainlink eth/usd price and the goal for it is to have relaying be "almost always" profitable while having the sender pay a fixed fee.
A self-relayer's fee is a wash (paid out of their own deposit, received back as relayer), so the manager quotes no subsidy for fees below its configured fee floor (deployed at the sender-funded deposit fee) — a depositor-pinned fee store serving a cheap fee cannot be used to farm the subsidy budget.

For more details on how the subsidy is computed see `depositSubsidy` function of [`DepositSubsidyManager`](../l1-contracts/src/periphery/DepositSubsidyManager.sol).

A SIPA contract hands its entire balance to the pool's `relayedDeposit`:

```solidity
interface IDepositPool {
    // Reject if amount <= deposit fee for the token, so the forwarded amount is nonzero.
    // Pay the relayer the deposit fee plus whatever the subsidyManager grants for this deposit.
    // Forward the remaining amount to the token's portal; return the inbox key, index, and the
    // L2-credited amount the portal reports (net of its FPC funding cut).
    function relayedDeposit(
        address token,
        address relayer,
        uint256 amount,
        bytes32 recipientCommitment,
        address subsidyManager,
        address depositFeeStore
    )
        external returns (bytes32 key, uint256 index, uint256 creditedAmount);

    function rollupVersion() external view returns (uint256);
}

interface IDepositFeeStore {
    function depositFee(address token) external view returns (uint256);
}
```

The portal itself skims a second amount, the FPC funding cut (see [fpc_funding.md](./fpc_funding.md)), from the amount forwarded to it. A swept deposit therefore credits `sweptAmount - depositFee - FPC_FUNDING_CUT` on L2.

The portal escrows a single token (mainnet: DAI) while senders pay SIPAs in any supported stablecoin, so `relayedDeposit` swaps the swept balance into the portal token before depositing.
This functionality lives in the Pool rather than the SIPA contract: the Pool is easier to update than the SIPA contract because updating SIPA bytecode requires a new resolution module.

### SIPA contract

It's a counterfactual contract predicted by the resolver service and deployed and swept by a relayer.

If the relayer is convinced by the tip to cover l1 submission cost, he makes a multicall that first deploys the counterfactual and then sweeps, receiving the tip to be able to pay for tx submission, and sending the funds to the L2 inbox.

SIPA logic is deployed once as a shared implementation owned by the `SIPAFactory`; each SIPA is an ERC-1167 clone of it with the six creation args embedded in the clone's bytecode as immutable args. The args are part of the create2 init code (salt zero), so the SIPA address commits to them exactly as constructor args would, while a deployment only pays for the ~200-byte proxy instead of the full contract runtime. The bare implementation carries no args and never holds funds; it reverts if called directly.

SIPAs can be `resweepable` or not.
A resweepable SIPA can be swept any number of times, while non-resweepable only once.
Non-resweepable SIPA are currently only used by zk.money for self-broadcast payment links.

```solidity
contract SIPA {
    // Embedded in each clone's bytecode as immutable args, read back from the clone's own code.
    struct Args {
        bytes32 recipientCommitment;
        address recoveryAddress;
        uint256 rollupVersion;
        IDepositPool depositPool;
        address depositFeeStore;
        bool resweepable;
        // 0 for a plain deposit; else keccak256(registrationData) — see "Registration by deposit".
        bytes32 registration;
    }

    mapping(bytes32 => bool) usedNonces;
    // Set on the first sweep of a non-resweepable SIPA; blocks further sweeps.
    bool swept;

    // Lets the recipient discover the inbox index and bridged amount of each deposit from L1 logs
    // alone — see "Deposit spending" under Recipient.
    event Sweep(uint256 index, uint256 amount);

    // The relayer picks the subsidy manager the pool draws the tip subsidy from.
    function sweep(address token, address relayer, address subsidyManager) {
        Args memory args = fetch_clone_args();

        // The pool must still target the rollup version the recipient registered for.
        assert(args.depositPool.rollupVersion() == args.rollupVersion);

        // A non-resweepable SIPA sweeps exactly once.
        if (!args.resweepable) {
            assert(!swept);
            swept = true;
        }

        // Deposit the full balance of the output token; the pool rejects tokens it has no portal for.
        uint256 balance = ERC20(token).balanceOf(this);
        assert(balance > 0);

        ERC20(token).approve(address(args.depositPool), balance);
        (, uint256 index, uint256 creditedAmount) = args.depositPool.relayedDeposit(
            token,
            relayer,
            balance,
            args.recipientCommitment,
            subsidyManager,
            args.depositFeeStore
        );

        emit Sweep(index, creditedAmount);
    }

    function recover(bytes signature, address target, address token, bytes32 nonce) {
        uint256 balance = ERC20(token).balanceOf(this);
        assert(balance > 0);
        assert(!usedNonces[nonce]);

        assert(fetch_clone_args().recoveryAddress == recover_signer(signature, target, token, nonce));
        usedNonces[nonce] = true;

        token.transfer(target, balance);
    }
}

```

### Registration by deposit

A name is registered by depositing to a registration SIPA whose address commits to the name, its owner, and the payment routing. The SIPA is a clone of the `RegistrationSIPA` implementation committing to `intentHash = keccak256(registrationData)`, where `registrationData` splits into an identity part and a routing part: `abi.encode(recordData, beneficiaryId, recipientCommitment, namePortalRecipient)` with `recordData = abi.encode(owner, nameHash, UserRecord{ l2Address, rollupVersion, publicKey, resolverOperator })`. The identity record is the only part the registries ever see — they stay pure name and metadata directories. `beneficiaryId` selects which allowlisted funder the fee flows to (see below); `recipientCommitment` is the owner's L2 recipient the deposit remainder bridges to; `namePortalRecipient` is the L2 address the `NamePortal` notifies of the claimed name (zero for none). All three are payer-side routing only `RegistrationController` reads. Because the SIPA address commits to the full hash, a variant with swapped routing keys, a swapped `beneficiaryId`, or a swapped recipient is a different address the payer never funded.

A registration SIPA is swept through the generic `sweep(token, relayer, subsidyManager, intentData, proofs)` with `intentData = registrationData` and `proofs = abi.encode(consentSig, domainAuth, signedTerms)`. The base verifies `keccak256(intentData) == intentHash`, runs `RegistrationSIPA._execute`, and moves the funds per the `Routing` it returns: the fee to the beneficiary and the remainder through `relayedDeposit`, exactly as a plain deposit sweep does. `_execute` reads the SIPA balance, reads the `RegistrationController` from its deposit pool's `NameRegistry`, and calls `RegistrationController.register(token, balance, registrationData, proofs)`, returning that `Routing`. It moves no tokens itself; custody stays in the base.

`RegistrationController.register(token, balance, registrationData, proofs)` owns everything except the name and record writes themselves: SIPA authentication, owner consent, the payment policy, and the owner-account deploy. It authenticates the caller as a genuine `RegistrationSIPA` clone whose `intentHash` commits to `registrationData` (re-derived against the `SIPAFactory`'s `registrationSIPAImplementation`), so a name is never claimed, and the funder's `NameClaim` never consumed, without a real funded deposit; requires `token == FEE_TOKEN` (the funder's input token, DAI on mainnet, so the fee cannot strand); checks `consentSig` over `keccak256(recordData, chainId, accountMetadataRegistry)` recovers to a bootstrap key whose `OxideAccountFactory.predictAccountAddress` equals `owner` — the consent covers only the identity record, not the payment routing, which the payer already controls unilaterally through the funded address, and binds to the metadata registry rather than the controller so consents survive a controller roll; consumes the optional `signedTerms` and sets the schedule: valid signed terms DEFINE the fee and the minimum deposit (present-but-invalid terms revert, never fall back), absent terms use the immutable `REGISTRATION_FEE`/`REGISTRATION_MIN`; enforces `balance >= minDeposit + fee` off that schedule; resolves the allowlisted beneficiary the intent's `beneficiaryId` selects; and returns `Routing{ feeRecipient, fee, remainderRecipient = recipientCommitment }`. Before returning it calls `NameRegistry.claimName(nameHash, owner, domainAuth)` and `AccountMetadataRegistry.setUserRecord(owner, record)`, which both registries gate on `msg.sender == registrationController`; when `namePortalRecipient` is non-zero it calls `NamePortal.notify(owner, namePortalRecipient, record.rollupVersion)` on the portal it binds immutably, so the recipient learns the claimed name on the rollup version the record points at; and deploys the owner's 4337 account through the factory if it has no code yet (idempotent), reusing the bootstrap key recovered for the consent check. `claimName` is the only path that creates a name — there is no self-service signup — and consumes the `domainAuth` claim (the `NameClaimed` event, binding `(nameHash, owner)` under the domain owner's signature — so even a compromised controller cannot register a name without an operator-issued claim) ; `setUserRecord` writes the metadata record, so the name resolves immediately. The registries hold no fee logic and no factory: the base performs the fee transfer and bridge from the returned `Routing`. An operator-signed `SignedTerms` over `(nameHash, owner, fee, minDeposit)`, a separate EIP-712 signature from `domainAuth` verified against the `RegistrationController` domain, single-use per nonce with a deadline, replaces both the fee and the floor with the signed values; a fully-waived grant (0/0) admits any funded deposit, and the bridge minimum still applies physically.

The fee beneficiary is an operator-curated allowlist on `RegistrationController`, not a rate-limited sink. It holds `beneficiaries[id] → funder`, add-only via `addBeneficiary(funder)` (gated by the name registry's domain owner, the single operator across the contracts); the constructor seeds the initial funder as id 0. Each registration selects one by the `beneficiaryId` committed in its intent, and `register` reverts on an id that is not allowlisted, then routes the fee straight to that funder, fee → funder → L2, exactly as `OxidePortal` sends its skim to `FPC_FUNDER`. There is no drip and no per-day rate: the funder already meters its own conversion to Fee Juice (`MIN_FUNDABLE_BALANCE` plus a permissionless bounty), so throttling the token transfer in front of it buys nothing. The allowlist is add-only because a registration commits to its id in the SIPA address, so a de-listed id would brick every registration bound to it. On an FPC roll the operator adds the new funder; a full fee-schedule change is a fresh `RegistrationController` deploy plus `updateRegistrationController(terms)`, with no registry redeploy and no name re-pin.

`RegistrationRouter` is a permissionless one-transaction helper for self-custody deposits: it pulls the caller's tokens, deploys the SIPA clone through the `SIPAFactory`, and sweeps with the caller as relayer. It holds no authority; `RegistrationController` and the registries re-verify everything.

### Relayer

The relayer entity watches the L2 network for `SIPABroadcast` public logs of the SIPABroadcaster contract. The log is only a signal: the intent lives in the broadcast tx's public call arguments (short-lived DA the node holds until the tx finalizes). The relayer reads the metadata and the opaque payload from those arguments, decodes `(intentData, proofs)`, recomputes `intentHash = keccak256(intentData)`, predicts the SIPA address, and checks on L1 that it holds funds in one of the input tokens the Pool accepts (DAI, USDC or USDT). It is intent-agnostic: it never decodes the intent — the SIPA implementation does that on-chain.

It finds those arguments by matching an enqueued call's argument count against the set of per-tier calldata lengths (selector + metadata + the tier's payload fields) and its selector against `sipa_broadcast_event()`. The match is a filter, not an assertion: a call that matches no tier is skipped in silence, so a tier the relayer does not know is an un-swept SIPA with no error anywhere. Adding a broadcast tier means adding it to `SIPA_INTENT_BROADCAST_TIERS`, which is the single list both the client's tier choice and the relayer's length set are built from.

Before it sweeps, the relayer applies the same OFAC SDN screen as the resolver to the SIPA's funders and recovery address. It reads that funder history from a window that starts a fixed number of L1 blocks below the discovery block and ends at the chain tip. The start of the window never moves, so a delayed sweep cannot age the funding out of it. The relayer also screens the sender of each deposit when it ingests the `Transfer`, so a listed sender blocks the SIPA before a sweep is queued. A match blocks the SIPA permanently, and while the funder history cannot be read the sweep waits. This is the second, independent gate: it also covers SIPAs broadcast by third-party resolvers.

Two risks are accepted. A deposit mined between the last funder scan and the sweep transaction is swept before its sender is screened; the screen then blocks the SIPA, but that deposit is already through. A SIPA funded only below the window start defers forever; but when one clean funder exists inside the window, the sweep releases the full balance, which can include older, unscreened funds.

If the relayer is convinced by the tip to cover l1 submission cost, he makes a multicall that first deploys the SIPA contract and then calls `sweep(token, relayer, subsidyManager, intentData, proofs)` with the token the SIPA holds (the Pool swaps USDC/USDT into the portal token during the deposit) and the subsidy manager it chooses to fund the tip subsidy, receiving the tip to be able to pay for tx submission, and sending the funds to the L2 inbox.

### Recipient

The recipient syncs the chain normally, and eventually sees that a new SIPA note (`SIPANote`) has been created for him in the SIPABroadcaster contract.
The note carries the shared secret salt and the SIPA's `resweepable` flag. The other creation args are the metadata the resolver service selected and broadcast for the SIPA, so the note stays minimal:

```rust
struct SIPANote {
    shared_secret_salt: Field, // the secret shared between the resolver service and recipient using our "stealth address" derivation scheme
    resweepable: bool,
    intent_hash_hi: u128,      // keccak256(intentData) as two big-endian u128 limbs
    intent_hash_lo: u128,
}
```

The recipient recomputes the SIPA contract's create2 address from `(implementation, intentHash, plumbing)`:

- `intentHash` — carried on the note as `(intent_hash_hi, intent_hash_lo)`. It is the single word the clone commits to, so the recipient re-derives the address without ever holding the `intentData`.
- `implementation` — the intent type. A payment discovered through this note is the deposit intent, so the recipient uses the deployment-constant `DepositSIPA` implementation; the note therefore carries no implementation word. Self-initiated intents (registration, migration) are tracked locally by the initiating wallet, which already knows the implementation it built the intent with.
- `recovery_address = to_address(recipient_public_key + shared_secret_salt * G)` — the recipient holds the private key behind `recipient_public_key`.
- `rollup_version` — implicit in where the note was emitted: it is the version of the rollup instance the recipient synced the note from.
- `deposit_pool`, `deposit_fee_store` — deployment-constant, known to the recipient's wallet from config (the resolver operator's L1 registry entry for the deployment).
- `resweepable` — carried in the SIPA note (registry resolutions always set it true).

These values, embedded as immutable args in the clone init code together with the fixed deployer and the intent `implementation`, determine the create2 address (the same computation the `SIPAFactory`'s `predictSIPA` performs during resolution).

#### Deposit spending

For a given L2 token, the wallet discovers spendable deposits as follows:

1. Fetch all SIPA notes through the SIPABroadcaster's `get_sipa_notes(recipient, offset)` utility, and compute the corresponding SIPA addresses.
2. Fetch all `Sweep` events emitted by those SIPA contracts. Each event carries the inbox index and the bridged amount, which together with the SIPA note is enough to recreate the L1-to-L2 message hash.
3. For each discovered deposit, once its message is mirrored into L2 state, make a utility call on the token contract to record it:

```rust
contract Token {
    #[utility]
    fn store_deposit(
        inbox_index: u32,
        amount: u128,
        recipient: AztecAddress, // owner of the SIPANote
        shared_secret_salt: Field, // from the SIPANote; all a spend needs
    ) {
        let message_hash = compute_deposit_message_hash(
            self.storage.portal_address.read(),
            self.context.chain_id(),
            self.context.this_address(),
            self.context.version(),
            shared_secret_salt,
            recipient,
            amount,
            inbox_index as Field,
        );

        // Verify the message exists to prevent bugs.
        let sibling_path = get_l1_to_l2_membership_witness(message_hash, inbox_index);
        assert(
            compute_merkle_root(message_hash, inbox_index, sibling_path)
                == get_block_header().l1_to_l2_message_tree_root(),
            "deposit message does not exist",
        );

        let nhk_app = get_nhk_app(get_public_keys(recipient).npk_m_hash);
        let inner_nullifier = compute_deposit_message_nullifier(message_hash, nhk_app);
        // `check_nullifier_exists` (aztec::oracle::nullifiers) silos the inner nullifier with the current
        // contract address — the same siloing the kernel applies to the nullifier a spend emits.
        assert(!check_nullifier_exists(inner_nullifier), "deposit already spent");

        // Persistent storage
        CapsuleArray::at(DEPOSITS_SLOT).push(Deposit {
            inbox_index,
            amount,
            shared_secret_salt,
        });
    }
}
```

4. `balance_of` returns the sum of actual notes and unspent deposits.
5. `transfer` preferentially spends real notes, and starts spending deposits when the note balance is insufficient.

#### Recovery kit

The recovery kit lets the recipient find and spend SIPA deposits without the resolver service's collaboration — the fallback when the resolver service withholds a broadcast or emits a malformed SIPANote. It works because the stealth derivation is bounded and symmetric: the shared secret is an ECDH between the recipient's key and the resolver operator's registry public key, tweaked by `(day, nonce)` with `nonce < MAX_NONCE`, so the recipient can enumerate every candidate `shared_secret_salt` for a given day from their own private key alone.

Recovery starts from whatever the recipient knows:

- **Sender-assisted**: the sender knows the SIPA address it paid. Given that address (or its `recipientCommitment`), the recipient brute-forces `(day, nonce)` until the derived address matches — cheap when the deposit day is roughly known.
- **Self-discovery**: with no sender input, the recipient enumerates `(day, nonce)` over the plausible date range, derives each candidate SIPA address, and checks L1 for balances or `Sweep` events. `MAX_NONCE` (~1M) keeps a full day scannable in well under a minute (see the side note below).

Once the `shared_secret_salt` is recovered, the normal paths apply: an unswept SIPA can be swept by anyone (or drained directly via `recover`, since the recipient can compute the recovery address's private key), and a swept deposit is recorded via `store_deposit` exactly as in deposit spending.

> **Side note — sizing `MAX_NONCE`.** Deriving the expected address for every nonce in a day is the heavy part of brute-force discovery: ~4k nonces per core per second in wasm, up to ~10k without constant-time computation. Checking the resulting balances is a non-issue by comparison — ~1.5M balances per second on a free-tier RPC with a bespoke multicall. That makes ~1M nonces checkable every 30 seconds, so a `MAX_NONCE` around 1M strikes a good balance between feasible brute-force recovery and enough space that nonce exhaustion stays impractical (given the resolver service's per-`(IP, name)` rate limiting).
