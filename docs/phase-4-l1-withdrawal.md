# Phase 4 - L1 withdrawal claim

## Status

Done. `Portal.withdraw(recipient, amount, epochNumber, leafIndex, path)` lives in `packages/l1-contracts/src/Portal.sol` - it reconstructs the `DataStructures.L2ToL1Msg` emitted by `OxideBridge.withdraw`, calls `OUTBOX.consume` (which is also the replay guard), and `safeTransfer`s the underlying to the recipient. Tests in `packages/l1-contracts/test/Portal.t.sol` cover the happy path and the uninitialized / outbox-revert branches with `MockOutbox`. The e2e test in `packages/l2-contracts/test/e2e/claim.test.ts` now runs the full deposit -> claim -> replay-guard -> withdraw -> L1-claim chain: it polls `computeL2ToL1MembershipWitness` until the epoch is proven, calls `Portal.withdraw` via viem, and checks both the recipient's underlying balance and `IOutbox.hasMessageBeenConsumedAtEpoch`. `TEE_SEAM:` comments on the withdraw function mark the Phase 5 extension points (EIP-2935 block hash, `withdrawalDigest` dedup, TEE signature recover + registry check).

Turn on the L1 withdrawal path as a standard message-consumption flow.

Source of truth for the final shape: [`ObsidionTokenPortal.sol`](https://github.com/obsidionlabs/obsidion-wallet/blob/Ch/l1tol2/packages/l1-bridge/contracts/ObsidionTokenPortal.sol).

## Scope

- reconstruct the expected L2 -> L1 message
- consume the outbox proof
- release underlying exactly once

## Deliverable

- one working L2 withdrawal -> L1 claim path
- no real TEE signature or registry verification required yet

## Reference - Portal withdraw sketch

```solidity file="Portal.sol withdraw"
contract Portal is Caps {
    IERC20 immutable UNDERLYING;
    IOutbox immutable OUTBOX;
    uint256 immutable ROLLUP_VERSION;
    TeeRegistry immutable TEE_REGISTRY;

    bytes32 public $l2Bridge;
    bool public $initialized;
    mapping(bytes32 digest => bool spent) public $isWithdrawalSpent;

    error NotRegisteredTee(address signer);
    error NotInitialized();
    error AlreadySpent(bytes32 digest);

    function withdraw(
        address recipient,
        uint256 amount,
        uint256 epochNumber,
        uint256 leafIndex,
        bytes32[] calldata path,
        uint256 l1BlockNumber,
        bytes32 withdrawalDigest,
        Signature calldata teeSignature
    ) external {
        require($initialized, NotInitialized());
        require(
            !$isWithdrawalSpent[withdrawalDigest],
            AlreadySpent(withdrawalDigest)
        );

        DataStructures.L2ToL1Msg memory message = DataStructures.L2ToL1Msg({
            sender: DataStructures.L2Actor({actor: $l2Bridge, version: ROLLUP_VERSION}),
            recipient: DataStructures.L1Actor({actor: address(this), chainId: block.chainid}),
            content: _sha256ToField(abi.encodeWithSignature("withdraw(address,uint256)", recipient, amount))
        });

        bytes32 l1BlockHash = EIP2935Wrapper.get(l1BlockNumber);

        bytes32 digest = keccak256(
            abi.encode(
                withdrawalDigest,
                l1BlockNumber,
                l1BlockHash,
                message,
                epochNumber,
                leafIndex
            )
        );

        address signer = teeSignature.recover(digest);
        require(
            TEE_REGISTRY.isRegisteredTee(signer),
            NotRegisteredTee(signer)
        );

        $isWithdrawalSpent[withdrawalDigest] = true;

        OUTBOX.consume(message, epochNumber, leafIndex, path);

        UNDERLYING.safeTransfer(recipient, amount);
        emit WithdrawFromAztec(recipient, amount);
    }
}
```

## Reference - EIP-2935 wrapper

https://eips.ethereum.org/EIPS/eip-2935

The EIP allows getting the last 8191 block hashes. Should give plenty of time to reach the last finalized block in all non-catastrophic cases - roughly 27 hours under full block production.

```solidity file="EIP2935Wrapper.sol"
contract EIP2935Wrapper {
    address public constant HISTORY = 0x0000F90827F1C53a10cb7A02335B175320002935;

    error EIP2935BlockHashUnavailable(uint256 blockNumber);

    function get(uint256 blockNumber) external view returns (bytes32) {
        (bool success, bytes memory ret) = HISTORY.staticcall(abi.encode(blockNumber));
        require(success, EIP2935BlockHashUnavailable(blockNumber));
        return abi.decode(ret, (bytes32));
    }
}
```
