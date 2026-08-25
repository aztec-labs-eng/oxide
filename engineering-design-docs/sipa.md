# Oxide SIPA design

## Summary

Quick excalidraw: https://excalidraw.com/#json=wx71hN1SeG52_48eBbzzW,GHhQXJefreCBdpR6WmEptg

This document defines the Oxide SIPA (Segregated Incoming Payment Address) system, to achieve:

- ENS-CCIP resolution of deposit addresses
- Deposit addresses should be hiding the L2 recipient from L1 observers

The system is designed such that:

- Users don't need to submit L1 transactions
- Name resolvers are trustless and permissionless
- Deposit executors (relayers) are trustless and permissionless

## Deposit stealth address cryptography

Deposit addresses are create2 contracts associated with a `recipientCommitment`, which hides the L2 recipient from L1 observers.
In order to achieve the hiding property, the resolver and the recipient perform some stealth address tricks:

```rust
let sharedSecretSalt = derive_sh(recipientPublicKey, resolverPrivateKey, day, nonce);
let recipientCommitment = poseidon2(DOM_SEP__SECRET_HASH, sharedSecretSalt, recipientL2Address);
```

Day and nonce are rate limiters, meant to create a bounded set of ephemeral resolver addresses uses to create the shared secret. This rate limit allows the recipient to discover by himself his own deposits, in case the resolver fails to communicate the resolution.

The resulting `recipientCommitment` can only be associated with the `recipientL2Address` by the resolver, the recipient, the sender, the sender wallet and the L1 node the sender wallet contacts with during name resolution.

We will also have a more typical stealth address derivation on top of `recipientCommitment` for the funds recovery address:

```rust
let recoveryAddress = to_address(recipientPublicKey + sharedSecretSalt * G);
```

The SIPA contract can be constructed with knowledge of this `recipientCommitment` and `recoveryAddress`.
A relayer looking to deposit funds for the recipient needs to construct the SIPA contract and call `sweep(token, relayer, subsidyManager)`, picking the subsidy manager that funds the tip subsidy for this sweep.

## Entities

### AccountRegistry

For a given ENS domain name, like zk.money, a registry contract is deployed. This registry contract stores information about `users` and `resolvers`.

A user is identified by an Ethereum address.

```solidity
struct User {
    nameHash: NameHash,
    l2Address: L2Address,
    rollupVersion: uint256, // To be updated in tandem with l2Address
    publicKey: K1Point,
    resolver: address,
}

struct Resolver {
    publicKey: K1Point,
    l2Address: bytes32, // L2 account the resolver broadcasts SIPA notes from
    url: string,
    depositPool: address, // Routes deposits into the per-token portals and pays relayer rewards
    depositFeeStore: address, // Store serving the flat protocol deposit fee
}

mapping(address => User) public users; // account address => User
mapping(NameHash => address) public userByNameHash; // nameHash => account address
mapping(address => Resolver) public resolvers;

```

A name claim — at signup or on a name change — additionally requires a domain-owner authorization: an EIP-712 secp256k1 signature by the domain owner binding the `nameHash` to the claiming address. Because only that address can issue the claim, it cannot be front-run.

The registry contract performs CCIP name resolution:

```solidity
function resolve(bytes calldata name, bytes calldata data) returns(bytes memory) {
    bytes nameHash = extractNameHash(data);
    User storage user = this.users[this.userByNameHash[nameHash]];
    Resolver storage resolver = this.resolvers[user.resolver];

    bytes memory callData = abi.encodeWithSelector(IResolverService.resolve.selector, name, data);
    string[] memory urls = new string[](1);
    urls[0] = resolver.url;
    revert OffchainLookup(
        address(this),
        urls,
        callData,
        AccountRegistry.resolveWithProof.selector,
        callData
    );
}

```

Which triggers the sender to call the resolver url, and the sender comes back with resolution + proof

```solidity
function resolveWithProof(bytes calldata response, bytes calldata extraData) external view returns(bytes memory) {
    bytes nameHash = extractNameHash(data);
    User storage user = this.users[this.userByNameHash[nameHash]];
    Resolver storage resolver = this.resolvers[user.resolver];

    // The user has not yet migrated to the version that the portals support
    assert(resolver.depositPool.rollupVersion() == user.rollupVersion);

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
    assert(resolverPublicKey == resolver.publicKey);
    assert(userL2Address == user.l2Address);
    address recoveryAddress = ecrecoverStealthAdd(user.publicKey, sharedSecretSalt);

    // Predict the create2 address
    address derived = deriveDepositAddress(
        recipientCommitment,
        recoveryAddress,
        user.rollupVersion,
        resolver.depositPool,
        resolver.depositFeeStore,
        true // resweepable
    );

    return abi.encode(derived);
}

```

### Resolver

The resolver runs as a long-running service sharing one persistent store (per-`(user, day)` nonce counters, resolution records, the watcher's L1 cursor): a CCIP gateway that answers resolution requests, and a watcher that on each poll detects deposits to predicted SIPAs and, in the same pass, broadcasts the newly funded SIPAs on L2.

#### Trust model

The resolver holds the resolver private key and is the only party (other than the recipient) that can derive the `sharedSecretSalt` that is used to hide `recipient` on L1 and whose knowledge is essential to be able to predict the SIPA.
We need to constrain this salt to be derived from the recipient and resolver keys, given day and bounded nonce as that is the only way we can guarantee the recipient to get be able to find his money if the resolver doesn't cooperate by broadcasting on L2 (that L2 tx sends recipient a note with the `sharedSecretSalt`).
This gives us this guarantee because that allows the recipient to brute-force SIPAs for a given day and find the money in a reasonable time.

The salt is public to the sender and the L1 node the sender uses.
Sender being aware of this linkage is not a problem as he already knows who he is sending money to.
The L1 node being aware of this link is not ideal but it's not a big deal anyway as the core purpose of this system is to break the public link between sent money and the recipient's ENS domain.

The resolver is also not trusted with funds.
The create2 address (referred to as SIPA) commits to the SIPA contract's full configuration, so the sender sees every parameter — deposit pool, fee store, resweepable flag — before any value moves, and approves that configuration by sending funds to the address; a resolution carrying unacceptable parameters is declined by simply not depositing.
A resolver changing its registry entry affects only future resolutions, never funds already sent.

It **is**, however, trusted for broadcasting — but only weakly: if the resolver never broadcasts the SIPA (via the SIPABroadcaster contract), or the SIPANote informing the recipient of the funds is malformed, the recipient can recover the funds using the [recovery kit](#recovery-kit).

Per-`(IP, name)` rate limiting plus a bounded `MAX_NONCE` cap the griefing an adversary posing as a sender can inflict.

#### Resolution

The resolver will receive a request with the registry parameters, and its job is to derive `sharedSecretSalt` and `recipientCommitment`, prove those derivations, and predict the SIPA the sender should pay:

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
The registry derives `recoveryAddress` from the proven salt during the CCIP callback.

#### Broadcasting

The second job of the resolver is to broadcast SIPAs. Broadcasting happens on an L2 contract. Broadcasting every SIPA would open the resolver to griefing, since anybody can ask them to resolve, so the resolver only broadcasts SIPAs that actually ended up in deposits of funds by senders.

Whenever the resolver creates a recipient_commitment and recovery_address, he predicts what the SIPA would result when deploying the counterfactual SIPA contract. The resolver watches token transfers to the SIPA contract, and whenever he sees that some sender made a transfer to one of the SIPA contracts resolved, he calls an l2 function of a SIPABroadcaster contract:

The broadcast is intent-generic. A deposit is the **deposit intent** (`intentData = abi.encode(recipientCommitment)`, empty `proofs`); a future intent rides the same broadcast with a larger payload. The payload is sized at `SIPA_INTENT_PAYLOAD_FIELDS` (40) fields and a deposit uses 6 of them; the headroom lets a future intent carry a full record and signed proofs without a change of the broadcast shape. Every SIPA commits to `intentHash = keccak256(intentData)` and a clone of a per-intent `implementation`; only the `intentHash` and the opaque payload travel on the broadcast. The deposit intent accepts exactly 32 bytes of `intentData`: `abi.decode` takes the first word of a longer buffer and drops the rest, so without the length check a clone committed to an overlong buffer's hash would bridge the funds to a truncated commitment that nobody can spend.

```rust

contract SIPABroadcaster {

    #[private]
    fn broadcast_sipa(
        recipient: AztecAddress,
        shared_secret_salt: Field,
        intent_hash_hi: u128,       // keccak256(intentData), big-endian: high 16 bytes
        intent_hash_lo: u128,       // ...low 16 bytes
        implementation: EthAddress, // the intent type
        recovery_address: EthAddress,
        deposit_pool: EthAddress,
        deposit_fee_store: EthAddress,
        resweepable: bool,
        intent_payload_bytes_len: u32,
        intent_payload: [Field; SIPA_INTENT_PAYLOAD_FIELDS], // abi.encode(intentData, proofs), 31 bytes/field
    ) {
        // The recipient's discovery note: carries the intentHash it re-derives the SIPA address from.
        create_sipa_note(recipient, shared_secret_salt, resweepable, intent_hash_hi, intent_hash_lo);
        // The relayer's intent: metadata plus the opaque payload, enqueued as a public call's arguments (short-lived DA
        // held until the tx finalizes), signalled by the SIPABroadcast public log.
        enqueue_sipa_broadcast_event(
            [implementation, recovery_address, deposit_pool, deposit_fee_store, resweepable, intent_payload_bytes_len],
            intent_payload,
        );
    }

}

```

With that operation, the recipient will receive a SIPA note about a successful resolution and any relayer watching l2 can fulfill the deposit to L2 on behalf of the user.

The resolver can't possibly wait forever until a token transfer happens for the addresses he's watching. He'll wait a configurable time and after that any funds sent will need to be discovered via brute force trial and error by the recipient using `day` and exploring `nonce`s.

Since there is a possible griefing vector, an entity passing as a sender exhausts all the nonces for a recipient on a given day, or just generating watching work for the resolver, the resolver rate limits per `(requester IP, recipient name)`, and MAX_NONCE should be carefully chosen to strike a balance between possibility of self discovery and avoiding griefing attacks.

### Pool

A pool is a contract that coordinates tipped withdrawals and prover claims (see [tipped_withdrawal.md](./tipped_withdrawal.md)) as well as incentivized deposits (incentivizes relayers to relay deposits).

The pool is pinned to a single rollup version.

The deposit fee lives in a standalone `DepositFeeStore` contract. The fee is immutable and each SIPA pins the store's address, so the fee applied at sweep is the fee the sender approved by depositing (see the resolver trust model).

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
This functionality lives in the Pool rather than the SIPA contract: the Pool is easier to update than the SIPA contract because updating SIPA bytcode requires re-deploying Account Registry that contains user state.

### SIPA contract

It's a counterfactual contract predicted by the resolver and deployed and swept by a relayer.

If the relayer is convinced by the tip to cover l1 submission cost, he makes a multicall that first deploys the counterfactual and then sweeps, receiving the tip to be able to pay for tx submission, and sending the funds to the L2 inbox.

SIPA custody logic lives in one abstract `SIPABase` contract. Each intent is a small implementation of it (`DepositSIPA` for a plain deposit) that only supplies `_execute`, which does the intent's non-fund action and returns a `Routing` plan; the base owns all fund movement, so a new intent adds no custody audit surface. The registry blesses intent implementations through an add-only allowlist; only a clone of a blessed implementation may be deployed there or authenticate to the Pool. The registry authenticates a caller with `isRegistrySIPA`: it re-derives the caller's address from the caller's own clone args against each blessed implementation, with the registry as the create2 deployer. A byte-identical clone from a different deployer or an unblessed implementation lands at a different address, so a caller cannot fake the check. The allowlist protects the deposit subsidy: the subsidy models the gas cost of the audited sweep, and an unaudited implementation that sweeps below the modeled gas floor could farm the difference. Because SIPA addresses commit to their implementation, an allowlist entry is never removed. The Pool delegates the caller check to the registry, so a new intent changes no Pool code.

Each SIPA is an ERC-1167 clone of an intent implementation with the six creation args embedded in the clone's bytecode as immutable args. The args are part of the create2 init code (salt zero), so the SIPA address commits to `(implementation, args)` exactly as constructor args would, while a deployment only pays for the ~200-byte proxy instead of the full contract runtime. The bare implementation carries no args and never holds funds; it reverts if called directly.

SIPAs can be `resweepable` or not.
A resweepable SIPA can be swept any number of times, while non-resweepable only once.
Non-resweepable SIPA are currently only used by zk.money for self-broadcast payment links.

```solidity
abstract contract SIPABase {
    // Embedded in each clone's bytecode as immutable args, read back from the clone's own code. `intentHash` is the
    // single committed word: keccak256 of the abi-encoded intent record, revealed at sweep.
    struct Args {
        bytes32 intentHash;
        address recoveryAddress;
        uint256 rollupVersion;
        IDepositPool depositPool;
        address depositFeeStore;
        bool resweepable;
    }

    // The fund-movement plan `_execute` returns: the base pays `fee` to `feeRecipient` (skipped at zero) and bridges
    // the remainder to the L2 `remainderRecipient` commitment.
    struct Routing {
        address feeRecipient;
        uint256 fee;
        bytes32 remainderRecipient;
    }

    mapping(bytes32 => bool) usedNonces;
    // Set on the first sweep of a non-resweepable SIPA; blocks further sweeps.
    bool swept;

    // Lets the recipient discover the inbox index and bridged amount of each deposit from L1 logs
    // alone — see "Deposit spending" under Recipient.
    event Sweep(uint256 index, uint256 amount);

    // The relayer picks the subsidy manager the pool draws the tip subsidy from. `intentData` must hash to the
    // committed `intentHash`; `proofs` is extra non-committed data the intent consumes (empty for a deposit).
    function sweep(address token, address relayer, address subsidyManager, bytes intentData, bytes proofs) {
        Args memory args = fetch_clone_args();

        // The pool must still target the rollup version the recipient registered for.
        assert(args.depositPool.rollupVersion() == args.rollupVersion);

        // A non-resweepable SIPA sweeps exactly once.
        if (!args.resweepable) {
            assert(!swept);
            swept = true;
        }

        // The revealed intent must be the one the SIPA address commits to.
        assert(keccak256(intentData) == args.intentHash);

        // The intent hook does its non-fund action and returns the routing; the base moves the funds.
        Routing memory routing = _execute(token, intentData, proofs);

        // Pay the fee (when nonzero), then deposit the remaining balance of the output token; the pool rejects
        // tokens it has no portal for. The fee must leave a nonzero remainder to bridge, so an underfunded
        // intent fails with a named error instead of an arithmetic panic.
        uint256 balance = ERC20(token).balanceOf(this);
        assert(balance > 0);
        assert(routing.fee < balance);
        if (routing.fee > 0) ERC20(token).transfer(routing.feeRecipient, routing.fee);
        balance -= routing.fee;

        ERC20(token).approve(address(args.depositPool), balance);
        (, uint256 index, uint256 creditedAmount) = args.depositPool.relayedDeposit(
            token,
            relayer,
            balance,
            routing.remainderRecipient,
            subsidyManager,
            args.depositFeeStore
        );

        emit Sweep(index, creditedAmount);
    }

    // Implemented per intent. Never moves tokens; custody stays in the base.
    function _execute(address token, bytes intentData, bytes proofs) internal virtual returns (Routing memory);

    function recover(bytes signature, address target, address token, bytes32 nonce) {
        uint256 balance = ERC20(token).balanceOf(this);
        assert(balance > 0);
        assert(!usedNonces[nonce]);

        assert(fetch_clone_args().recoveryAddress == recover_signer(signature, target, token, nonce));
        usedNonces[nonce] = true;

        token.transfer(target, balance);
    }
}

// The deposit intent: the record is the recipient commitment alone, the routing bridges the whole balance to it with
// zero fee, so a deposit sweep is behaviorally the plain forward.
contract DepositSIPA is SIPABase {
    function _execute(address, bytes intentData, bytes) internal override returns (Routing memory) {
        assert(intentData.length == 32);
        return Routing({feeRecipient: address(0), fee: 0, remainderRecipient: abi.decode(intentData, (bytes32))});
    }
}

```

The version check and the intent-data check in `sweep` come before the balance check. A sweep of a SIPA that is pinned to a superseded rollup fails with the version error, and a sweep with `intentData` that does not hash to the committed `intentHash` fails with the mismatch error — not the empty-balance error. Those two faults are permanent (the clone address commits the version and the hash), while an empty balance is retryable: a relayer retries an empty SIPA later, but must not retry a permanent fault.

### Registration by deposit

A user registers a name with a deposit to a registration SIPA. The SIPA address commits to the name, the owner, and the payment terms. The SIPA is a clone of the `RegistrationSIPA` implementation that commits to `intentHash = keccak256(registrationData)`, where `registrationData` is the full record: `abi.encode(RegistrationRecord{ nameHash, owner, publicKey, l2Address, resolver, rollupVersion, beneficiaryId, recipientCommitment, terms })`. The record carries the routing keys (`publicKey`, `l2Address`, `resolver`), so the name resolves for inbound payments the moment the registry writes it. `recipientCommitment` is the L2 recipient the deposit remainder bridges to. `beneficiaryId` selects the fee beneficiary, and the current terms accept id 0 only. Because the address commits to the record hash, a record variant with swapped routing keys, a swapped beneficiary id, a swapped recipient, or swapped terms is a different address that the payer never funded.

The record pins the payment terms: `terms` names the `RegistrationTerms` contract the payer agrees to, and `register` rejects a record that names a different contract (`RegistrationTerms__TermsMismatch`). The terms contract holds the price list as immutables, so the pin fixes the exact price at the moment the payer funds the SIPA. This mirrors the deposit intent, which pins its fee source through the `depositFeeStore` address in `Args`. When the operator replaces the terms with `setRegistrationTerms`, a funded but unswept registration SIPA that pins the old terms does not settle at the new price: its sweep reverts with `RegistrationTerms__TermsMismatch`, the funds exit through the recovery signature, and the user registers again under the new terms. Before the operator replaces the terms, the operator sweeps or drains the in-flight registration SIPAs.

A registration SIPA is swept through the generic `sweep(token, relayer, subsidyManager, intentData, proofs)` with `intentData = registrationData` and `proofs = abi.encode(consentSig, domainAuth, feeWaiver)`. The base verifies `keccak256(intentData) == intentHash`, runs `RegistrationSIPA._execute`, and moves the funds per the returned `Routing`: the fee to the beneficiary, the remainder through `relayedDeposit`, exactly as a plain deposit sweep does. `_execute` reads the registry from its deposit pool (`Pool.ACCOUNT_REGISTRY`), reads `registry.registrationTerms()`, and calls `RegistrationTerms.register(token, balance, registrationData, proofs)`. It moves no tokens itself; custody stays in the base. Until the operator sets the terms, `_execute` reverts with `RegistrationSIPA__TermsNotSet`.

`RegistrationTerms` owns the payment policy: `FEE_TOKEN`, `REGISTRATION_MIN` (the floor that funds the bridge, set above the pool deposit fee), `REGISTRATION_FEE`, and the single fee `BENEFICIARY` (id 0). It also holds `REGISTRATION_SIPA_IMPLEMENTATION` and authenticates its caller as a genuine registration SIPA clone: it re-derives the caller address from the caller's own clone args against that implementation with the registry as the create2 deployer, and it checks the clone's `intentHash` equals `keccak256(registrationData)`. A byte-identical clone from another deployer or another implementation lands at a different address, so only a funded registration SIPA can register, and the operator's `NameClaim` is never consumed without a deposit. `register` then checks the terms pin, the beneficiary id and the fee token, applies the fee waiver if the payer supplies one, resolves the fee (`REGISTRATION_FEE` routes to `BENEFICIARY`), enforces `balance >= REGISTRATION_MIN + fee`, and calls `AccountRegistry.writeRegistration(registrationData, consentSig, domainAuth)`. It moves no tokens: it returns `Routing{ feeRecipient, fee, remainderRecipient = recipientCommitment }` and the base transfers.

`register` checks `beneficiaryId` on every registration sweep, before it applies the waiver. The check is not conditional on a fee, because the payer signs the record and the SIPA address commits to it: a field that the payer commits to has one meaning on all paths. A waived registration with an unknown id therefore fails closed with `RegistrationTerms__BeneficiaryNotAllowlisted` and the funds stay recoverable.

One immutable `BENEFICIARY` at id 0 is the deliberate end state, and the record keeps `beneficiaryId` as a reserved field. A set of beneficiaries would let the operator move the registration fee to a new FPC funder with no terms swap, but a funder change cannot occur alone: `OxidePortal.FPC_FUNDER` is immutable and has no setter, and `Pool.registerPortal` accepts one portal for each token one time only. A new funder therefore needs a new portal and a new pool — a version cutover that moves every SIPA address — and a terms redeploy is part of that cutover at no extra cost. A beneficiary set gives nothing that the cutover does not already give. The reserved `beneficiaryId` keeps the record layout stable, so a set can arrive later in a terms contract with no change to the record, the payload constants or the client.

The operator can waive the registration fee. A `FeeWaiver` is the third element of `proofs`: `{ nonce, deadline, signature }`. The domain owner signs an EIP-712 `FeeWaiver(bytes32 nameHash,address owner,uint256 nonce,uint256 deadline)` under the terms contract's own EIP-712 domain, `Oxide RegistrationTerms` version `1`. The operator issues a waiver together with the `NameClaim`, because both bind the same `(nameHash, owner)` pair and the operator signs both before the payer builds the full record. An empty `signature` means that there is no waiver, and the registration pays the fee. A waiver is valid one time only: `register` records its `nonce` in `usedWaiverNonces`, emits `FeeWaived`, and rejects a second use with `RegistrationTerms__WaiverNonceAlreadyUsed`. A waiver after its `deadline` gives `RegistrationTerms__WaiverExpired`. A signature from a different key, or over a different `(nameHash, owner)` pair, gives `RegistrationTerms__InvalidWaiverSignature`, so a waiver is not transferable to a different registration.

A waiver only makes the fee zero. The floor becomes `REGISTRATION_MIN` and stays applicable, so the deposit always funds the bridge. The EIP-712 domain includes the terms contract address, thus a waiver that the operator issues against one terms contract is not valid on its successor. Waiver nonces are also related to one terms contract: `usedWaiverNonces` is storage of that contract, and it is independent of the registry's `NameClaim` nonces. A new terms contract therefore starts with an empty spent set. This is safe, because the EIP-712 domain makes a waiver for the old terms invalid against the new terms, but it means that an unredeemed waiver must be issued again after a terms swap. No operator flow issues waivers today, thus this becomes operationally important when such a flow exists.

The registry gates `writeRegistration` on `msg.sender == registrationTerms`, the single operator-settable slot blessed with `setRegistrationTerms`. `writeRegistration` recovers `consentSig` over `keccak256(abi.encode(registrationData, chainId, registryAddress))` to a bootstrap key, requires `OxideAccountFactory.predictAccountAddress(bootstrapKey)` to equal the record's `owner`, requires the name and the owner to be free, consumes the `domainAuth` NameClaim (nonce burn plus the `NameClaimed` event), writes the whole record, and deploys the owner's 4337 account through the factory when the owner has no code yet (the factory deploy is idempotent). The consent digest covers the full record bytes, the chain, and the registry, so the payer's signature also names the pinned terms and cannot replay on another chain or registry.

The registration price list and the fee policy change without a registry redeploy: the operator deploys a new `RegistrationTerms` and points the registry at it with `setRegistrationTerms`. The registry, the pool, the account factory, the two SIPA implementations and every deposit SIPA keep their addresses, so a terms change is not an environment-breaking cutover. But the record pins the terms, thus a new terms contract gives a different `intentHash` and a different address for each new registration SIPA, and it makes each in-flight registration SIPA not usable. The operator sweeps or drains the in-flight registration SIPAs before the swap. A new intent implementation also arrives without a registry redeploy: the operator deploys the implementation and blesses it with `addSIPAImplementation`. The registry constructor takes the deposit implementation and the account factory as addresses and deploys neither, so no intent change forces the registry — and with it every SIPA address — to move.

The deploy order is: deposit and registration SIPA implementations and `OxideAccountFactory`; `AccountRegistry(verifier, domainOwner, factory, depositSIPAImplementation)`; `addSIPAImplementation(registrationSIPAImplementation)`; `RegistrationTerms(registry, registrationSIPAImplementation, feeToken, registrationMin, registrationFee, beneficiary)`; `setRegistrationTerms(terms)`. Registration reverts until the last transaction lands, so the deploy step sends it as part of the same sequence.

The relayer sweeps a registration SIPA through the same intent-agnostic path as a deposit. A registration sweep costs more gas than a deposit sweep (two signature recoveries, the record write, and the account deploy), while the deposit subsidy models the deposit sweep cost. A registration sweep measures approximately 600,000 gas, against the 174,000 to 224,000 gas that `CHEAPEST_SIPA_SWEEP_GAS` and `SWEEP_GAS_USDC`/`SWEEP_GAS_USDT` model. The subsidy pays the relayer for the modeled gas only, thus the operator pays the difference. The subsidy model prices the cheapest sweep on purpose, to prevent a farm attack, and the operator gives the budget to the operator's own relayer. The operator includes this difference in the subsidy budget. The operator-run relayer accepts the difference; a per-intent subsidy model is future work if third-party relayers become important.

### Relayer

The relayer entity watches the L2 network for `SIPABroadcast` public logs of the SIPABroadcaster contract. The log is only a signal: the intent lives in the broadcast tx's public call arguments (short-lived DA the node holds until the tx finalizes). The relayer reads the metadata and the opaque payload from those arguments, decodes `(intentData, proofs)`, recomputes `intentHash = keccak256(intentData)`, predicts the SIPA address, and checks on L1 that it holds funds in one of the input tokens the Pool accepts (DAI, USDC or USDT). It is intent-agnostic: it never decodes the intent — the SIPA implementation does that on-chain. Everything the relayer reads from a broadcast is public and unconstrained, and the sweep re-verifies every field on-chain, so a forged broadcast only wastes the gas of whoever acts on it.

Because the payload is short-lived, the relayer scans through the pending L2 head to read it before the node prunes it, and commits its cursor only to the proven tip. The unproven window is re-scanned on each poll. A relayer that starts with a fresh store begins at the proven tip: older payloads are already pruned, so a historical scan cannot recover them.

If the relayer is convinced by the tip to cover l1 submission cost, he makes a multicall that first deploys the SIPA contract and then calls `sweep(token, relayer, subsidyManager, intentData, proofs)` with the token the SIPA holds (the Pool swaps USDC/USDT into the portal token during the deposit) and the subsidy manager it chooses to fund the tip subsidy, receiving the tip to be able to pay for tx submission, and sending the funds to the L2 inbox.

### Recipient

The recipient syncs the chain normally, and eventually sees that a new SIPA note (`SIPANote`) has been created for him in the SIPABroadcaster contract.
The note carries the shared secret salt, the SIPA's `resweepable` flag, and the committed intent hash as two u128 limbs. The other creation args are deployment-constant or derivable, so the note stays minimal:

```rust
struct SIPANote {
    shared_secret_salt: Field, // the secret shared between resolver and recipient using our "stealth address" derivation scheme
    resweepable: bool,
    intent_hash_hi: u128,      // keccak256(intentData) as two big-endian u128 limbs
    intent_hash_lo: u128,
}
```

The recipient recomputes the SIPA contract's create2 address from `(implementation, intentHash, plumbing)`:

- `intentHash` — carried on the note as `(intent_hash_hi, intent_hash_lo)`. It is the single word the clone commits to, so the recipient re-derives the address without ever holding the `intentData`.
- `implementation` — the intent type. A payment discovered through this note is the deposit intent, so the recipient uses the deployment-constant `DepositSIPA` implementation; the note therefore carries no implementation word. A self-initiated intent is tracked locally by the initiating wallet, which already knows the implementation it built the intent with.
- `recovery_address = to_address(recipient_public_key + shared_secret_salt * G)` — the recipient holds the private key behind `recipient_public_key`.
- `rollup_version` — implicit in where the note was emitted: it is the version of the rollup instance the recipient synced the note from.
- `deposit_pool`, `deposit_fee_store` — deployment-constant, known to the recipient's wallet from config (the resolver's L1 registry entry for the deployment).
- `resweepable` — carried in the SIPA note (registry resolutions always set it true).

These values, embedded as immutable args in the clone init code together with the fixed deployer and the intent `implementation`, determine the create2 address (the same computation the registry's `predictSIPA` performs during resolution).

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

The recovery kit lets the recipient find and spend SIPA deposits without the resolver's collaboration — the fallback when the resolver withholds a broadcast or emits a malformed SIPANote. It works because the stealth derivation is bounded and symmetric: the shared secret is an ECDH between the recipient's key and the resolver's registry public key, tweaked by `(day, nonce)` with `nonce < MAX_NONCE`, so the recipient can enumerate every candidate `shared_secret_salt` for a given day from their own private key alone.

Recovery starts from whatever the recipient knows:

- **Sender-assisted**: the sender knows the SIPA address it paid. Given that address (or its `recipientCommitment`), the recipient brute-forces `(day, nonce)` until the derived address matches — cheap when the deposit day is roughly known.
- **Self-discovery**: with no sender input, the recipient enumerates `(day, nonce)` over the plausible date range, derives each candidate SIPA address, and checks L1 for balances or `Sweep` events. `MAX_NONCE` (~1M) keeps a full day scannable in well under a minute (see the side note below).

Once the `shared_secret_salt` is recovered, the normal paths apply: an unswept SIPA can be swept by anyone (or drained directly via `recover`, since the recipient can compute the recovery address's private key), and a swept deposit is recorded via `store_deposit` exactly as in deposit spending.

> **Side note — sizing `MAX_NONCE`.** Deriving the expected address for every nonce in a day is the heavy part of brute-force discovery: ~4k nonces per core per second in wasm, up to ~10k without constant-time computation. Checking the resulting balances is a non-issue by comparison — ~1.5M balances per second on a free-tier RPC with a bespoke multicall. That makes ~1M nonces checkable every 30 seconds, so a `MAX_NONCE` around 1M strikes a good balance between feasible brute-force recovery and enough space that nonce exhaustion stays impractical (given the resolver's per-`(IP, name)` rate limiting).
