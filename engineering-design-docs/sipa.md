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

```rust

contract SIPABroadcaster {

    #[private]
    fn broadcast_sipa(
        recipient: AztecAddress,
        shared_secret_salt: Field,
        recovery_address: EthAddress,
        deposit_pool: EthAddress,
        deposit_fee_store: EthAddress,
        resweepable: bool,
    ) {
        create_sipa_note(recipient, shared_secret_salt, resweepable);
        let recipient_commitment = compute_recipient_commitment(recipient, shared_secret_salt);
        emit_private_unencrypted_log(self.context, [recipient_commitment, recovery_address, deposit_pool, deposit_fee_store, resweepable]);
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

SIPA logic is deployed once as a shared implementation owned by the registry; each SIPA is an ERC-1167 clone of it with the six creation args embedded in the clone's bytecode as immutable args. The args are part of the create2 init code (salt zero), so the SIPA address commits to them exactly as constructor args would, while a deployment only pays for the ~200-byte proxy instead of the full contract runtime. The bare implementation carries no args and never holds funds; it reverts if called directly.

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

A name is registered by depositing to a SIPA whose address commits to the name, its owner, and the owner's consent. The `registration` arg is `keccak256(registrationData)`, where `registrationData` is the full record the registry writes: `abi.encode(nameHash, owner, publicKey, l2Address, resolver, rollupVersion, beneficiaryId)`. `beneficiaryId` selects which allowlisted funder the fee flows to (see below). Because the SIPA address commits to that hash, a variant with swapped routing keys — or a swapped `beneficiaryId` — is a different address the payer never funded.

`SIPA.sweep` has a second form for these SIPAs:

```solidity
function sweep(
    address token,
    address relayer,
    address subsidyManager,
    bytes registrationData,
    bytes consentSig,
    DomainAuth domainAuth,
    FeeWaiver feeWaiver
);
```

It reverts unless `keccak256(registrationData) == args.registration`, reads the `AccountRegistry` from its own deposit pool, approves the registry for the fee, calls `AccountRegistry.register`, then forwards the remainder through `relayedDeposit` exactly as a plain sweep does. When `registration` is nonzero the plain three-argument `sweep` reverts, so a front-runner cannot mark the SIPA swept with a plain deposit and brick the name.

`AccountRegistry.register(token, registrationData, consentSig, domainAuth, feeWaiver)` authenticates the caller as one of its own SIPA clones and that `registrationData` hashes to that clone's `registration`; requires `token == FEE_TOKEN` (the funder's input token — DAI on mainnet — so the fee cannot strand); checks `consentSig` over `keccak256(registrationData, chainId, registryAddress)` recovers to a bootstrap key whose `OxideAccountFactory.predictAccountAddress` equals `owner`; enforces `balance >= REGISTRATION_MIN + REGISTRATION_FEE`; transfers `REGISTRATION_FEE` to the allowlisted beneficiary the record's `beneficiaryId` selects; consumes the `domainAuth` claim; writes the whole record, so the name resolves immediately; and deploys the owner's 4337 account through the factory if it has no code yet, so the account is live for its XMTP binding and later ops (idempotent — a no-op if already deployed). The bootstrap key recovered for the consent check is reused for the deploy, so the record is never recovered twice. An operator-signed `FeeWaiver` over `(nameHash, owner)` — a separate EIP-712 signature from `domainAuth`, single-use per nonce with a deadline — drops the fee term from the floor and skips the transfer; the floor and bridge still apply.

The fee beneficiary is an operator-curated allowlist, not a rate-limited sink. The registry holds `beneficiaries[id] → funder`, add-only via `addBeneficiary(funder)` (`onlyDomainOwner`); the constructor seeds the initial funder as id 0. Each registration selects one by the `beneficiaryId` committed in its record, and `register` reverts on an id that is not allowlisted, then transfers the fee straight to that funder — fee → funder → L2, exactly as `OxidePortal` sends its skim to `FPC_FUNDER`. There is no drip and no per-day rate: the funder already meters its own conversion to Fee Juice (`MIN_FUNDABLE_BALANCE` plus a permissionless bounty), so throttling the token transfer in front of it buys nothing. The allowlist is add-only because a registration commits to its id in the SIPA address, so a de-listed id would brick every registration bound to it; on an FPC roll the operator adds the new funder and new registrations select it, with no registry redeploy.

`RegistrationRouter` is a permissionless one-transaction helper for self-custody deposits: it pulls the caller's tokens, deploys the SIPA clone through the registry, and sweeps with the caller as relayer. It holds no authority; the registry re-verifies everything.

#### Broadcasting a registration SIPA

A third-party relayer must obtain the four sweep arguments — `registrationData`, `consentSig`, `domainAuth`, and `feeWaiver` — that the plain SIPA fields do not carry. Together they are about 992 bytes (a 256-byte record and three 65-byte signatures, abi-encoded). The private broadcast log holds at most 15 fields (`PRIVATE_LOG_CIPHERTEXT_LEN`), far too few, so this payload cannot ride it. `SIPABroadcaster.broadcast_registration_sipa` instead carries it the same way an L1 operation broadcast does: it enqueues a public `registration_sipa_event()` call whose arguments are the five plain SIPA fields the relayer predicts the address from, the payload byte length, and the abi-encoded sweep arguments packed into 31-byte field chunks. The call emits a `RegistrationSIPA` event as the discovery signal; its arguments are held node-side only until the tx finalizes, which is all the window a relayer needs. Nothing here is secret: `AccountRegistry.register` writes the whole record publicly and the sweep re-verifies every field, so publishing the payload only lets anyone relay the deposit — the same permissionless property a plain SIPA has. The registering wallet publishes this broadcast itself (the registration flow has no resolver). Like `broadcast_sipa`, it also delivers a recipient `SIPANote` — carrying the `registration` commitment the SIPA address is derived from — so the depositor's own wallet rediscovers the deposit through the same `get_sipa_notes` path. The plain `broadcast_sipa` private-log path is unchanged.

### Relayer

The relayer entity watches the L2 network for new public logs of the SIPABroadcaster contract. When a new log is discovered, it checks on L1 that the resulting SIPA does actually hold funds in one of the input tokens the Pool accepts (DAI, USDC or USDT).

If the relayer is convinced by the tip to cover l1 submission cost, he makes a multicall that first deploys the SIPA contract and then calls `sweep` with the token the SIPA holds (the Pool swaps USDC/USDT into the portal token during the deposit) and the subsidy manager it chooses to fund the tip subsidy, receiving the tip to be able to pay for tx submission, and sending the funds to the L2 inbox.

A registration SIPA is swept the same way, with one difference in discovery: the relayer reads it from the `RegistrationSIPA` event rather than the plain broadcast log, takes the sweep payload from the broadcast tx's public call arguments, and persists it. It recomputes `registration = keccak256(registrationData)`, predicts the address with that commitment, and once funds arrive deploys the clone (with its nonzero `registration`) and calls the seven-argument `sweep`, passing `registrationData`, `consentSig`, `domainAuth`, and `feeWaiver` from the persisted payload. Persisting the payload at discovery is what lets the sweep still run after the L2 broadcast arguments are pruned; if a relayer never saw the broadcast, the client re-broadcasts.

### Recipient

The recipient syncs the chain normally, and eventually sees that a new SIPA note (`SIPANote`) has been created for him in the SIPABroadcaster contract.
The note carries the shared secret salt, the SIPA's `resweepable` flag, and `registration` (`0` for a plain SIPA, `keccak256(registrationData)` for a registration SIPA — the `bytes32` word the SIPA address commits to, which the recipient cannot otherwise derive). A full 256-bit keccak word does not fit a single BN254 `Field`, so it rides two big-endian `u128` limbs. Every other creation arg is resolver-selected metadata or derivable by the recipient, so the note stays minimal:

```rust
struct SIPANote {
    shared_secret_salt: Field, // the secret shared between resolver and recipient using our "stealth address" derivation scheme
    resweepable: bool,
    registration_hi: u128, // keccak256(registrationData) high 128 bits (0 for a plain SIPA)
    registration_lo: u128, // keccak256(registrationData) low 128 bits
}
```

The recipient recomputes the SIPA contract's create2 address by reconstructing its creation args (six for a plain SIPA; a registration SIPA adds a seventh):

- `recipient_commitment = poseidon2(DOM_SEP, shared_secret_salt, recipient_l2_address)` — the note's owner is the recipient, so the L2 address is known.
- `recovery_address = to_address(recipient_public_key + shared_secret_salt * G)` — the recipient holds the private key behind `recipient_public_key`.
- `rollup_version` — implicit in where the note was emitted: it is the version of the rollup instance the recipient synced the note from.
- `deposit_pool` — read from the SIPA's broadcast creation args; it came from the resolver's L1 registry entry when the address was resolved.
- `deposit_fee_store` — read from the SIPA's broadcast creation args; it came from the resolver's L1 registry entry when the address was resolved.
- `resweepable` — carried in the SIPA note (registry resolutions always set it true).
- `registration` — carried in the SIPA note; `0` for a plain SIPA (so the six args above suffice), `keccak256(registrationData)` for a registration SIPA, which the recipient cannot otherwise reconstruct.

These values, embedded as immutable args in the clone init code together with the fixed deployer and SIPA implementation address, determine the create2 address (the same `deriveDepositAddress` computation the registry performs during resolution).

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
