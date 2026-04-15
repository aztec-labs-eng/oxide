# Phase 1 - L1 portal

Build one L1 `Portal` contract with the full final section layout visible early, but only `deposit(...)` live in the first milestone.

Source of truth for the final shape: [`ObsidionTokenPortal.sol`](https://github.com/obsidionlabs/obsidion-wallet/blob/Ch/l1tol2/packages/l1-bridge/contracts/ObsidionTokenPortal.sol).

## Scope

- include deposit logic
- include cap enforcement
- keep the future withdrawal / shutdown / TEE-related surface visible
- defer all non-deposit execution paths

## Deliverable

- underlying is transferred in
- caps are enforced
- the L1 -> L2 message is enqueued
- deposit metadata is emitted

## Deferred

- `withdraw(...)`
- shutdown / panic / escape flows
- TEE-backed validation

## Reference - Portal deposit sketch

```solidity file="Portal.sol deposit"
contract Portal is Caps {
    bytes32 public constant CONSTANT_SECRET_HASH =
        bytes32(0x1f8eff65d91ed781c2e7a28a2ff99b7f7506b7293121b5ffcf3cd339c84d2250);

    address immutable PREDICATE;
    IERC20 immutable UNDERLYING;
    IInbox immutable INBOX;
    uint256 immutable ROLLUP_VERSION;

    bytes32 public $l2Bridge;
    bool public $initialized;

    event Deposit(
        bytes32 indexed recipientHash,
        uint256 amount,
        bytes32 key,
        uint256 index
    );

    error Uninitialized();
    error PredicateFailed();

    function deposit(
        bytes32 _recipientHash,
        uint256 _amount,
        bytes memory _predicateAuth
    )
        external
        returns (bytes32 key, uint256 index)
    {
        require($initialized, Uninitialized());
        require(PREDICATE.verify(msg.sender, _predicateAuth), PredicateFailed());
        _markUsage(_amount);

        bytes32 contentHash = _sha256ToField(
            abi.encodeWithSignature("deposit(bytes32,uint256)", _recipientHash, _amount)
        );

        UNDERLYING.safeTransferFrom(msg.sender, address(this), _amount);

        (key, index) = INBOX.sendL2Message(
            DataStructures.L2Actor({actor: $l2Bridge, version: ROLLUP_VERSION}),
            contentHash,
            CONSTANT_SECRET_HASH
        );

        emit Deposit(_recipientHash, _amount, key, index);
    }
}
```

## Reference - Portal caps

Caps are measured in **token throughput**, not deposit count. The underlying is assumed to be a stablecoin, so the limits below are effectively dollar values.

- Per-transaction cap: `amount <= 2.5K` $ of underlying
- Global throughput: less than 500k $ of underlying per month, accrued linearly

Fee-on-transfer and rebasing tokens are explicitly **not** supported - the content hash commits to the caller-supplied `_amount`, so any mismatch between the declared amount and the amount actually received would orphan the L1 -> L2 message.

Should really just be injected; written here as a separate contract because it makes reading it simpler.

```solidity file=Compliance.sol
contract Caps {
    uint256 public immutable RATE;
    uint256 public immutable GLOBAL_LIMIT;
    uint256 public immutable TX_LIMIT;

    uint256 public $lastUpdatedTime;
    uint256 public $cachedAvailable;

    error UNAUTHORIZED_CALLER();
    error TX_LIMIT_SURPASSED();
    error GLOBAL_LIMIT_SURPASSED();

    constructor(uint256 _rate, uint256 _globalLimit) {
        RATE = _rate;
        GLOBAL_LIMIT = _globalLimit;

        $lastUpdatedTimed = block.timestamp;
        // Initiate full available
        $cachedAvailable = _globalLimit;
    }

    function getCurrentAvailable() public view returns (uint256) {
        uint256 increase = (block.timestamp - $lastUpdatedTime) * RATE;
        return Math.min($cachedAvailable + increase, GLOBAL_LIMIT);
    }

    function _markUsage(uint256 _amount) internal {
        require(_amount <= TX_LIMIT, TX_LIMIT_SURPASSED());
        uint256 available = getCurrentAvailable();
        require(_amount <= available, GLOBAL_LIMIT_SURPASSED());

        $lastUpdatedTimed = block.timestamp;
        $cachedAvailable = available - _amount;
    }
}
```

> Note: the sketch above has known bugs (`$lastUpdatedTimed` typo, `TX_LIMIT` never assigned). Fix them during implementation.
