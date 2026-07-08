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

Deposit addresses are create2 contracts associated with a `recipientHash`, which hides the L2 recipient from L1 observers.
In order to achieve the hiding property, the resolver and the recipient perform some stealth address tricks:

```rust
let sharedSecret = derive_sh(recipientPublicKey, resolverPrivateKey, day, nonce);
let recipientHash = hash(sharedSecret || recipientL2Address);
```

Day and nonce are rate limiters, meant to create a bounded set of ephemeral resolver addresses uses to create the shared secret. This rate limit allows the recipient to discover by himself his own deposits, in case the resolver fails to communicate the resolution.

The resulting `recipientHash` can only be associated with the `recipientL2Address` by the resolver, the recipient, the sender, the sender wallet and the L1 node the sender wallet contacts with during name resolution.

We will also have a more typical stealth address derivation on top of `recipientHash` for the funds recovery address:

```rust
let recoveryAddress = to_address(recipientPublicKey + sharedSecret * G);
```

The SIPA contract can be constructed with knowledge of this `recipientHash` and `recoveryAddress`.
A relayer looking to deposit funds for the recipient needs to construct the SIPA contract and call `sweep(token, relayer, subsidyManager)`, picking the subsidy manager that funds the tip subsidy for this sweep.

## Entities

### Registry

For a given ENS domain name, like zk.money, a registry contract is deployed. This registry contract stores information about `users` and `resolvers`.

A user is identified by an Ethereum address.

```solidity
struct User {
    nameHash: NameHash,
    l2Address: L2Address,
    rollupVersion: uint256, // To be updated in tandem with l2Address
    publicKey: K1Point, // used for stealth address derivation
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
        Registry.resolveWithProof.selector,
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

    (bytes32 recipientHash, address recoveryAddress, uint32 day, K1Point userPublicKey, K1Point resolverPublicKey, L2Address userL2Address) = decodePublicInputs(publicInputs);

    // Validate recipientHash and recoveryAddress
    verify(proof, publicInputs);
    // `day` must match some instant within DAY_BOUNDARY_GRACE (30 min) of now
    assert(
        day >= (block.timestamp - DAY_BOUNDARY_GRACE) / SECONDS_PER_DAY
            && day <= (block.timestamp + DAY_BOUNDARY_GRACE) / SECONDS_PER_DAY
    );
    assert(userPublicKey == user.publicKey);
    assert(resolverPublicKey == resolver.publicKey);
    assert(userL2Address == user.l2Address);

    // Predict the create2 address
    address derived = deriveDepositAddress(
        recipientHash,
        recoveryAddress,
        user.rollupVersion,
        resolver.depositPool,
        resolver.depositFeeStore
    );

    return abi.encode(derived);
}

```

### Resolver

The resolver runs as a long-running service sharing one persistent store (per-`(user, day)` nonce counters, resolution records, the watcher's L1 cursor): a CCIP gateway that answers resolution requests, and a watcher that on each poll detects deposits to predicted SIPAs and, in the same pass, broadcasts the newly funded SIPAs on L2. The gateway throttles resolution requests with an in-memory token bucket keyed per `(requester IP, resolved name)`.

Trust model: the resolver holds the resolver private key and is the only party that can derive the shared secret. It is **not** trusted for SIPA correctness — every response carries a circuit proof the Registry verifies on-chain, so a sender accepts a SIPA only if the proof checks out. It **is** trusted for liveness of broadcasting, but only weakly: funds deposited to a SIPA the resolver never broadcasts remain recoverable by the recipient through brute-force `nonce` self-discovery under that day. Per-`(IP, name)` rate limiting plus a bounded `MAX_NONCE` cap the griefing an adversary posing as a sender can inflict.

#### Resolution

The resolver will receive a request with the registry parameters, and its job is to derive recipientHash and recoveryAddress, and generate a honk proof for it:

```rust

fn resolve(&mut self, Vec<u8> data, Vec<u8> name) {
    let name_hash = extract_name_hash(data);
    let user_address = contract.user_by_name_hash[name_hash].read();
    let user_public_key = contract.users[user_address].public_key.read();
    let user_l2_address = contract.users[user_address].l2_address.read();
    let nonce = self.db.next_nonce_for(user_address);
    assert(nonce < MAX_NONCE);
    let shared_secret = self.derive_shared_secret(user_public_key, self.private_key, current_day(), nonce);

    let recovery_address = to_address(user_public_key + G * shared_secret);
    let recipient_hash = hash([shared_secret, user_l2_address].serialize());

    let proof = generate_resolution_honk_proof(shared_secret, recovery_address, day, user_public_key, user_l2_address, self.private_key, nonce);


    encode_response(
        proof,
        // Public inputs
        [recipient_hash, recovery_address, day, user_public_key, self.public_key, user_l2_address],
    )
}

fn derive_shared_secret(user_public_key: K1Point, private_key: Vec<u8>, day: u32, nonce: u32) {
    let k = hash([day, nonce].serialize());
    let shared_point = user_public_key * to_scalar(private_key) * to_scalar(k);
    return hash(shared_point.serialize())
}

```

With that, requesters (senders) can verify that the resolver actually created a proper stealth address for the recipient. In practice, they'll delegate that verification to the registry CCIP callback.

#### Broadcasting

The second job of the resolver is to broadcast SIPAs. Broadcasting happens on an L2 contract. Broadcasting every SIPA would open the resolver to griefing, since anybody can ask them to resolve, so the resolver only broadcasts SIPAs that actually ended up in deposits of funds by senders.

Whenever the resolver creates a recipient_hash and recovery_address, he predicts what the SIPA would result when deploying the counterfactual SIPA contract. The resolver watches token transfers to the SIPA contract, and whenever he sees that some sender made a transfer to one of the SIPA contracts resolved, he calls an l2 function of a SIPABroadcaster contract:

```rust

contract SIPABroadcaster {

    #[private]
    fn broadcast_sipa(
        recipient: AztecAddress,
        shared_secret: Field,
        recovery_address: EthAddress,
        deposit_pool: EthAddress,
        deposit_fee_store: EthAddress,
    ) {
        create_sipa_note(recipient, shared_secret);
        let recipient_hash = compute_recipient_hash(recipient, shared_secret);
        emit_private_unencrypted_log(self.context, [recipient_hash, recovery_address, deposit_pool, deposit_fee_store]);
    }

}

```

With that operation, the recipient will receive a SIPA note about a successful resolution and any relayer watching l2 can fulfill the deposit to L2 on behalf of the user.

The resolver can't possibly wait forever until a token transfer happens for the addresses he's watching. He'll wait a configurable time and after that any funds sent will need to be discovered via brute force trial and error by the recipient using `day` and exploring `nonce`s.

Since there is a possible griefing vector, an entity passing as a sender exhausts all the nonces for a recipient on a given day, or just generating watching work for the resolver, the resolver rate limits per `(requester IP, recipient name)`, and MAX_NONCE should be carefully chosen to strike a balance between possibility of self discovery and avoiding griefing attacks.

### Deposit pool

The deposit pool is the Atlatl `Pool`, the same L1 contract that coordinates tipped withdrawals and prover claims (see [tipped_withdrawal.md](./tipped_withdrawal.md)), exposing an additional deposit entry point. It routes swept funds into the L2 portals through the same per-token portal registry it uses for withdrawals, so a portal is registered once and serves deposits, withdrawals, and prover claims alike. The pool is pinned to a single rollup version.

The deposit fee lives in a standalone `DepositFeeStore` whose value is a flat source constant, with no owner and no setter. Each SIPA pins the store address in its creation args; a resolver replacing its store address affects only future resolutions and future SIPA addresses, never funds already sent.

Relayer incentives are a sender-funded amount plus a subsidy-manager top-up, both paid to the worker:

- a **deposit fee** — the flat protocol constant the pool reads from the SIPA's `DepositFeeStore`, deducts from the swept balance, and pays in full to the relayer that submits the sweep. It is the sender's flat cost of depositing and the relayer's base reward. Senders have no fee parameter of their own; their only action is transferring tokens to the deposit address.
- a **subsidy** — an extra reward the relayer receives on top of the fee, decided by a **subsidy manager** the relayer selects for the sweep. The pool asks the manager how much to add via a `depositSubsidy` query and then has it release that amount to the relayer; the manager owns the subsidy policy and budget. The canonical manager tops the reward up to the modeled sweep cost plus a configured relayer profit: the protocol constant `CHEAPEST_SIPA_SWEEP_GAS` priced at live `block.basefee` and converted to USD through a deploy-time Chainlink ETH/USD feed, capped per sweep and at the manager's token balance. Any priority fee the relayer pays comes out of the profit margin. The manager trusts the feed as reported: it applies no staleness or answer-validity checks.

`CHEAPEST_SIPA_SWEEP_GAS` prices the cheapest achievable sweep — an already-deployed SIPA with warm steady-state slots, batched so the intrinsic tx gas amortizes away — and an e2e test that measures a real warm sweep fails when the constant drifts from that cost. The relayer decides whether `fee + subsidy` covers its submission cost by simulating the sweep before sending it. The configured relayer profit stays at or below the fee: a self-sweeper funds the fee out of its own deposit, and since the gas leg never exceeds a self-sweeper's real cost, farming the subsidy budget nets at most `profit - fee`, which that bound keeps non-positive. Honest relayers on cold or first-deploy sweeps absorb the shortfall from the fee.

A SIPA contract hands its entire balance to the pool's `tippedDeposit`:

```solidity
interface IDepositPool {
    // Reject if amount <= deposit fee for the token, so the forwarded amount is nonzero.
    // Pay the relayer the deposit fee plus whatever the subsidyManager grants for this deposit.
    // Forward the remaining amount to the token's portal; return the inbox key, index, and forwarded amount.
    function tippedDeposit(
        address token,
        address relayer,
        uint256 amount,
        bytes32 recipientHash,
        address subsidyManager,
        address depositFeeStore
    )
        external returns (bytes32 key, uint256 index, uint256 forwardedAmount);

    function rollupVersion() external view returns (uint256);
}

interface IDepositFeeStore {
    function depositFee(address token) external view returns (uint256);
}
```

Since zk.money will not accept all the stablecoins the `tippedDeposit` function is then expected to handle swap to the target one (DAI).
This functionality lives in the Pool rather than the SIPA contract: the Pool is easier to update than a counterfactual SIPA, and keeping it out of SIPA keeps SIPA's bytecode lean and stable.

```solidity
// The Pool's deposit side; the same contract handles tipped withdrawals and prover claims.
contract Pool is IDepositPool {
    // Input stablecoins; DAI is the swap target for the ones without a portal.
    address constant DAI = ...;
    address constant USDC = ...;
    address constant USDT = ...;

    // Curve 3pool (DAI/USDC/USDT), coins: (0) DAI, (1) USDC, (2) USDT.
    ICurvePool constant CURVE_3POOL = ...;
    int128 constant DAI_IDX = 0;
    int128 constant USDC_IDX = 1;
    int128 constant USDT_IDX = 2;

    uint256 constant MIN_STABLE_6DEC = ...; // dust floor: below this a swap doesn't amortize its gas
    uint256 constant SLIPPAGE_BPS = 50; // 0.5% per swap
    uint256 constant SIX_TO_EIGHTEEN = 1e12; // USDC/USDT are 6-decimal, DAI is 18-decimal

    ...

    function sweep(address token, address relayer) {
        // The pool must still target the rollup version the recipient registered for.
        assert(depositPool.rollupVersion() == rollupVersion);

        if (token == USDC || token == USDT) {
            uint256 usdcBalance = ERC20(USDC).balanceOf(this);
            if (usdcBalance >= MIN_STABLE_6DEC) {
                uint256 minDai = usdcBalance * SIX_TO_EIGHTEEN * (10_000 - SLIPPAGE_BPS) / 10_000;
                ERC20(USDC).approve(address(CURVE_3POOL), usdcBalance);
                CURVE_3POOL.exchange(USDC_IDX, DAI_IDX, usdcBalance, minDai);
            }

            uint256 usdtBalance = ERC20(USDT).balanceOf(this);
            if (usdtBalance >= MIN_STABLE_6DEC) {
                uint256 minDai = usdtBalance * SIX_TO_EIGHTEEN * (10_000 - SLIPPAGE_BPS) / 10_000;
                ERC20(USDT).approve(address(CURVE_3POOL), usdtBalance);
                CURVE_3POOL.exchange(USDT_IDX, DAI_IDX, usdtBalance, minDai);
            }
        }

       uint256 fee = IDepositFeeStore(depositFeeStore).depositFee(token);
       assert(amount > fee);

       // handle subsidy and actual deposit
    }
```

### SIPA contract

It's a counterfactual contract predicted by the resolver and deployed and swept by a relayer.

If the relayer is convinced by the tip to cover l1 submission cost, he makes a multicall that first deploys the counterfactual and then sweeps, receiving the tip to be able to pay for tx submission, and sending the funds to the L2 inbox.

SIPA logic is deployed once as a shared implementation owned by the registry; each SIPA is an ERC-1167 clone of it with the five creation args embedded in the clone's bytecode as immutable args. The args are part of the create2 init code (salt zero), so the SIPA address commits to them exactly as constructor args would, while a deployment only pays for the ~200-byte proxy instead of the full contract runtime. The bare implementation carries no args and never holds funds; it reverts if called directly.

```solidity
contract SIPA {
    // Embedded in each clone's bytecode as immutable args, read back from the clone's own code.
    struct Args {
        bytes32 recipientHash;
        address recoveryAddress;
        uint256 rollupVersion;
        IDepositPool depositPool;
        address depositFeeStore;
    }

    mapping(bytes32 => bool) usedNonces;

    // Lets the recipient discover the inbox index and bridged amount of each deposit from L1 logs
    // alone — see "Lazy claiming" under Recipient.
    event Sweep(uint256 index, uint256 amount);

    // The relayer picks the subsidy manager the pool draws the tip subsidy from.
    function sweep(address token, address relayer, address subsidyManager) {
        Args memory args = fetch_clone_args();

        // The pool must still target the rollup version the recipient registered for.
        assert(args.depositPool.rollupVersion() == args.rollupVersion);

        // Deposit the full balance of the output token; the pool rejects tokens it has no portal for.
        uint256 balance = ERC20(token).balanceOf(this);
        assert(balance > 0);

        ERC20(token).approve(address(args.depositPool), balance);
        (, uint256 index, uint256 forwardedAmount) = args.depositPool.tippedDeposit(
            token,
            relayer,
            balance,
            args.recipientHash,
            subsidyManager,
            args.depositFeeStore
        );

        emit Sweep(index, forwardedAmount);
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

### Relayer

The relayer entity watches the L2 network for new public logs of the SIPABroadcaster contract. When a new log is discovered, corroborates on L1 that the resulting create2 address from the (recipient_hash, recovery_address, rollup_version, deposit_pool, deposit_fee_store) does actually hold funds in one of the input tokens the SIPA contract accepts (USDC, USDT or DAI).

If the relayer is convinced by the tip to cover l1 submission cost, he makes a multicall that first deploys the counterfactual and then calls `sweep` with the pool-supported token to deposit (DAI when the funds arrived as USDC or USDT, since a DAI sweep swaps those in) and the subsidy manager it chooses to fund the tip subsidy, receiving the tip to be able to pay for tx submission, and sending the funds to the L2 inbox.

### Recipient

The recipient syncs the chain normally, and eventually sees that a new SIPA note (`SIPANote`) has been created for him in the SIPABroadcaster contract.
The note only carries the message secret. The other creation args are the resolver-selected metadata broadcast for the SIPA, so the note stays minimal:

```rust
struct SIPANote {
    message_secret: Field, // the secret shared between resolver and recipient using our "stealth address" derivation scheme
}
```

The recipient recomputes the SIPA contract's create2 address by reconstructing its five creation args:

- `recipient_hash = hash(message_secret || recipient_l2_address)` — the note's owner is the recipient, so the L2 address is known.
- `recovery_address = to_address(recipient_public_key + message_secret * G)` — the recipient holds the private key behind `recipient_public_key`.
- `rollup_version` — implicit in where the note was emitted: it is the version of the rollup instance the recipient synced the note from.
- `deposit_pool` — read from the SIPA's broadcast creation args; it came from the resolver's L1 registry entry when the address was resolved.
- `deposit_fee_store` — read from the SIPA's broadcast creation args; it came from the resolver's L1 registry entry when the address was resolved.

These five values, embedded as immutable args in the clone init code together with the fixed deployer and SIPA implementation address, determine the create2 address (the same `deriveDepositAddress` computation the registry performs during resolution).

#### Lazy claiming

For a given L2 token, the wallet discovers claimable deposits as follows:

1. Fetch all SIPA notes through the SIPABroadcaster's `get_sipa_notes(recipient, offset)` utility, and compute the corresponding SIPA addresses.
2. Fetch all `Sweep` events emitted by those SIPA contracts. Each event carries the inbox index and the bridged amount, which together with the SIPA note is enough to recreate the L1-to-L2 message hash.
3. For each discovered deposit, once its message is mirrored into L2 state, make a utility call on the token contract to record it:

```rust
contract Token {
    #[utility]
    fn store_unclaimed_deposit(
        inbox_index: u32,
        amount: u128,
        recipient: AztecAddress, // owner of the SIPANote
        note: SIPANote,
    ) {
        // Recompute the message hash exactly as `claim` -> `consume_l1_to_l2_message` will.
        let content_hash = get_claim_content_hash(note.message_secret, recipient, amount);
        let message_hash = compute_l1_to_l2_message_hash(
            self.storage.portal_address.read(), // L1 sender, same as `claim` passes to `consume_l1_to_l2_message`
            self.context.chain_id(),
            self.context.this_address(),
            self.context.version(),
            content_hash,
            compute_secret_hash(CONSTANT_SECRET),
            inbox_index as Field,
        );

        // Verify the message exists to prevent bugs.
        let sibling_path = get_l1_to_l2_membership_witness(message_hash, inbox_index);
        assert(
            compute_merkle_root(message_hash, inbox_index, sibling_path)
                == get_block_header().l1_to_l2_message_tree_root(),
            "deposit message does not exist",
        );

        // Recompute the message nullifier exactly as `claim` will emit it, and revert if the message
        // was already consumed.
        let inner_nullifier = compute_l1_to_l2_message_nullifier(message_hash, CONSTANT_SECRET);
        // `check_nullifier_exists` (aztec::oracle::nullifiers) silos the inner nullifier with the current
        // contract address — the same siloing the kernel applies to the nullifier `claim` emits.
        assert(!check_nullifier_exists(inner_nullifier), "deposit already claimed");

        // Persistent storage
        CapsuleArray::at(UNCLAIMED_DEPOSITS_SLOT).push(UnclaimedDeposit {
            inbox_index,
            amount,
            note,
        });
    }
}
```

4. `balance_of` returns the sum of actual notes and unclaimed deposits.
5. `transfer_private_to_private` preferentially spends real notes, and starts claiming deposits when the note balance is insufficient.

## Weak points and possible answers

- MAX_NONCE
  - See explorations below
- Resolvers make unpaid work (monitoring, l2 broadcasting, etc)
  - Initially we'll run a resolver, so it's fine. For third party resolvers maybe the user has to pay them?
- Relayers can be frontrun, or race among themselves.
  - Pretty much unavoidable i think.
- How will resolver entries be created in the registry?
  - I'd say anybody can input an entry, given that resolvers should be permissionless and users can choose.
- How will resolver entries be updated in the registry?
  - using a k1 signature from the public key?

## Explorations

### MAX_NONCE

Computing the expected address for all nonces possible in a day is the heavy part of brute force discovery. We can do around 4k nonces per core per second in wasm, and up to 10k nonces per core per second if we don't care about constant time computations.

Checking the balance of those addresses after is pretty much a non issue compared with computing the addresses: we can check 1.5M balances per second on alchemy with the free tier with a bespoke multicall implementation for balance checks.

That means that we can realistically check 1M nonces every 30 seconds. A MAX_NONCE of around 1M should strike a good balance of feasible brute force recovery and enough space to avoid somebody exhausting your nonces (provided the resolver rate limits per `(IP, name)`, etc).

## Units of work

I pulled some time estimations out of nowhere, take them with a kilogram of salt.

### 1. SIPA contract

Development of the SIPA contract to be used by the name registry.
Needs to also consider:

- Swapping tokens before portalling
- The deposit pool and `DepositFeeStore`: the flat deposit fee, the gas-priced tip subsidy, and interfacing with the deposit portals

2-3 days

### 2. Name registry and core resolver logic

The ENS compatible name registry and the resolution logic as a library. Do not consider resolver infra or the honk proof. Use a mock verifier initially, to paralellize work.

one week

### 3. Resolution circuit

The honk circuit that verifies correct resolution of recipient hash and the stealth address.

2-3 days

### 4. Resolver infra

Everything around the core resolution logic. Rate limiting, orchestrating proof generation, DB for nonces, the SIPABroadcaster L2 contract and interfacing with it. Chain monitoring for funds arriving to addresses generated and broadcasting when funds arrive.

two weeks

### 5. Relayer software

Depends on 1 and 4 to have defined interfaces for sweeping and event formats. The relayer software must corroborate the data in the event and consider if profitable to sweep. If so, do so in a way that minimizes frontrunning if possible. Maybe private mempools?

two weeks

### 6. Lazy claiming

The oxide token needs to support lazy claiming of deposits, a utility function to record unspent deposits, etc.

3 days

### 7. App integration

Depends on 4 and 6. SIPA notes will be discovered from the work in 4, and a new token API appears after unit of work 6 to add the deposit to the token.

if everything goes well, a week?

### 8. Recovery kit - Deposits

The recovery kit must allow users to find SIPA deposits without collaboration from the resolver. It should be able to allow users to recover funds stuck in any state, however the execution time will vary depending on the task. Some possible states:

- I have a SIPA note for a deposit address that hasn't been swept or that can't be swept.
- Somebody sent funds to me, resolver didn't broadcast, but I know the deposit address
- Somebody sent funds to me, resolver didn't broadcast, i don't know to which address but i know when
- Somebody sent funds to me, resolver didn't broadcast, i don't know to which address nor exactly when

The UI should be flexible enough to accommodate all states.

Two weeks
