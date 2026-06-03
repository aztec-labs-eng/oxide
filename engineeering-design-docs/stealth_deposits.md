# Oxide stealth deposit design

## Summary

This document defines the Oxide stealth deposit system, to achieve:

- ENS-CCIP resolution of deposit addresses
- Deposit addresses should be hiding the L2 recipient from L1 observers

The system is designed such that:

- Users don't need to submit L1 transactions
- Incentives for relayers are embedded in the deposit itself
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

The resulting `recipientHash` can only be associated with the `recipientL2Address` by the resolver, the recipient, the sender, the sender wallet and the l2 node the sender wallet contacts with during name resolution.

We will also have a more typical stealth address derivation on top of `recipientHash` for the funds recovery address:

```rust
let recoveryAddress = to_address(recipientPublicKey + sharedSecret * G);
```

The stealth deposit contract can be constructed with knowledge of this `recipientHash` and `recoveryAddress`.
A relayer looking to bridge funds for the recipient needs to construct the deposit contract and call `sweep(token)` with a token where the contract holds funds.

## Entities

### Registry

For a given ENS domain name, like zk.money, a registry contract is deployed. This registry contract stores information about `users` and `resolvers`.

```solidity
struct User {
    l2Address: L2Address,
    publicKey: K1Point,
    resolver: address,
    relayerTipBps: uint32,
}

struct Resolver {
    publicKey: K1Point,
    url: string
}

mapping(NameHash => User) public users;
mapping(address => Resolver) public resolvers;
mapping(address => address) public portalForToken;

```

The registry contract performs CCIP name resolution:

```solidity
function resolve(bytes calldata name, bytes calldata data) returns(bytes memory) {
    bytes nameHash = extractNameHash(data);
    User storage user = this.users[nameHash];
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
    User storage user = this.users[nameHash];
    Resolver storage resolver = this.resolvers[user.resolver];

    (Proof proof, PublicInputs publicInputs) = decodeResponse(response);

    (bytes32 recipientHash, address recoveryAddress, uint32 day, K1Point userPublicKey, K1Point resolverPublicKey, L2Address userL2Address) = decodePublicInputs(publicInputs);

    // Validate recipientHash and recoveryAddress
    verify(proof, publicInputs);
    assert(day == (block.timestamp / SECONDS_PER_DAY));
    assert(userPublicKey == user.publicKey);
    assert(resolverPublicKey == resolver.publicKey);
    assert(userL2Address = user.l2Address);

    // Predict the create2 address
    address derived = deriveDepositAddress(recipientHash, recoveryAddress, user.relayerTipBps, this);

    return abi.encode(derived);
}

```

### Resolver

#### Resolution

The resolver will receive a request with the registry parameters, and its job is to derive recipientHash and recoveryAddress, and generate a honk proof for it:

```rust

fn resolve(&mut self, Vec<u8> data, Vec<u8> name) {
    let name_hash = extract_name_hash(data);
    let user_public_key = contract.users[name_hash].public_key.read();
    let user_l2_address = contract.users[name_hash].l2_address.read();
    let nonce = self.db.next_nonce_for(name_hash);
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

#### Publishing

The second job of the resolver is to publish resolutions. Publishing of resolutions happens on an L2 contracts. In practice, if the resolver published all resolutions, they'd be open to griefing attacks, since anybody can ask them to resolve. So the resolver only publishes resolutions that actually ended up in deposits of funds by senders.

Whenever the resolver creates a recipient_hash and recovery_address, he predicts what the stealth_deposit_address would result when deploying the counterfactual deposit contract. The resolver watches token transfers to the deposit contract, and whenever he sees that some sender made a transfer to one of the deposit contracts resolved, he calls a l2 function of a Publisher contract:

```rust

contract Publisher {

    #[private]
    fn publish_resolution_and_create_reminder(recipient: AztecAddress, shared_secret: Field, recovery_address: Field, tip_bps: Field, registry: EthAddress) {
        create_reminder_note(recipient, shared_secret, tip_bps, registry);
        let recipient_hash = compute_recipient_hash(recipient, shared_secret);
        self.publish_resolution(recipient_hash, recovery_address, tip_bps, registry);
    }

    #[public]
    #[only_self]
    fn publish_resolution(recipient_hash: Field, recovery_address: Field, tip_bps: Field, registry: EthAddress) {
        self.context.emit_public_log([recipient_hash, recovery_address, tip_bps, registry]);
    }

}

```

With that operation, the recipient will receive a reminder note about a successful resolution and any relayer watching l2 can fulfill the deposit to L2 on behalf of the user.

The resolver can't possibly wait forever until a token transfer happens for the addresses he's watching. He'll wait a configurable time and after that any funds sent will need to be discovered via brute force trial and error by the recipient using `day` and exploring `nonce`s.

Since there is a possible griefing vector still, an entity passing as a sender exhausts all the nonces for a recipient on a given day, or just generating watching work for the resolver, the resolver should rate limit requester ips, and MAX_NONCE should be carefully chosen to strike a balance between possibility of self discovery and avoiding griefing attacks.

### Stealth deposit contract

It's a counterfactual contract predicted by the resolver and deployed and swept by a relayer:

```solidity
contract StealthDeposit {
    bytes32 public immutable recipientHash;
    address public immutable recoveryAddress;
    uint32 public immutable tipBps;
    address public immutable registry;

    constructor(bytes32 _recipientHash, address _recoveryAddress, uint32 _tipBps, address _registry) {
        recipientHash = _recipientHash;
        recoveryAddress = _recoveryAddress;
        tipBps = _tipBps;
        registry = _registry;
    }

    function sweep(address token, address relayer) {
        uint256 balance = ERC20(token).balanceOf(this);
        assert(balance > 0);

        uint256 tip = computeTip(balance);
        uint256 deposit = balance - tip;

        uint256 portal = registry.portalForToken(token);
        token.approve(portal, deposit);
        let inbox_index = portal.deposit(this.recipientHash, deposit);

        emit Deposit(portal.l2Token, deposit, inbox_index);

        token.transfer(relayer, tip);
    }

    function recover(bytes signature, address target, address token) {
        uint256 balance = ERC20(token).balanceOf(this);
        assert(balance > 0);

        // Maybe we need to prevent signature reuse with a nonce
        assert(this.recoveryAddress == recover_signer(signature, target, token));

        token.transfer(target, balance);
    }
}

```

### Relayer

The relayer entity watches the L2 network for new public logs of the Publisher contract. When a new log is discovered, corroborates on L1 that the resulting create2 address from the (recipient_hash, recovery_address, tip_bps, registry) does actually hold funds in one of the tokens associated with portals in the registry.

If the relayer is convinced by the tip to cover l1 submission cost, he makes a multicall that first deploys the counterfactual and then sweeps, receiving the tip to be able to pay for tx submission, and sending the funds to the L2 inbox.

### Recipient

The recipient syncs the chain normally, and eventually sees that a new reminder note has been created for him in the Publisher contract. He then searches for logs of the counterfactual deposit contract until a Deposit event has been emitted.

When the deposit event has been emitted, he waits until the specified inbox_index is mirrored on L2 state. When the message is ready to consume in the inbox, he makes a utility call to the concrete token contract:

```rust
contract Token {
    #[utility]
    fn store_unclaimed_deposit(inbox_index: u32, shared_secret: Field, recipient: AztecAddress) {
        // Persistent storage
        CapsuleArray::at(UNCLAIMED_DEPOSITS_SLOT).push(UnclaimedDeposit {
            inbox_index,
            shared_secret,
            recipient
        });
    }
}
```

Later, when consuming notes for transfer or withdrawal, the Token will not only look at unspent notes, but also at persistent storage looking for unclaimed deposits to claim to consume the required balance.

## Weak points

- Nonces can be exhausted. But if we remove nonce and day, then it's impossible for the deposit to be recovered if the resolver doesn't publish.
- Resolvers make unpaid work (monitoring, l2 publishing, etc)
  - Griefing
- If we pick a to high MAX_NONCE, then is it really feasible for recovering deposits if the resolver fails to publish?
- Relayers can be frontrun, or race among themselves.
- How will portalForToken in the registry be updated? by whom?
- How will user entries be updated in the registry? using a k1 signature from the public key?
- How will resolver entries be updated in the registry? using a k1 signature from the public key?
- Should we remove recipientHash and instead do everything with the recoveryAddress?
  - Probably more expensive to claim on l2, since it requires a signature. But removes L2 address from the registry.
