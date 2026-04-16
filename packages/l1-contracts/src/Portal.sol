// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.27;

import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {SafeERC20} from "@oz/token/ERC20/utils/SafeERC20.sol";
import {Ownable} from "@oz/access/Ownable.sol";
import {IInbox} from "@aztec/core/interfaces/messagebridge/IInbox.sol";
import {IOutbox} from "@aztec/core/interfaces/messagebridge/IOutbox.sol";
import {DataStructures} from "@aztec/core/libraries/DataStructures.sol";
import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";
import {Epoch} from "@aztec/shared/libraries/TimeMath.sol";

import {Caps} from "./Caps.sol";
import {IPredicate} from "./IPredicate.sol";

contract Portal is Caps, Ownable {
    using SafeERC20 for IERC20;

    // Paired with the `CONSTANT_SECRET` preimage used by the L2 claim flow in Phase 2.
    // Parity is pinned by `oxide_bridge_test/src/lib.nr::constant_secret_matches_portal`
    // and the cross-chain e2e test in `packages/l2-contracts/test/e2e/claim.test.ts`.
    // See also `oxide_bridge_contract/src/content_hash.nr::CONSTANT_SECRET`.
    bytes32 public constant CONSTANT_SECRET_HASH =
        bytes32(0x1f8eff65d91ed781c2e7a28a2ff99b7f7506b7293121b5ffcf3cd339c84d2250);

    IPredicate public immutable PREDICATE;
    // Must be a standard ERC20 - fee-on-transfer / rebasing tokens are not supported,
    // since the content hash commits to the caller-supplied `_amount`.
    IERC20 public immutable UNDERLYING;
    IInbox public immutable INBOX;
    IOutbox public immutable OUTBOX;
    uint256 public immutable ROLLUP_VERSION;

    bytes32 public $l2Bridge;
    bool public $initialized;

    mapping(bytes32 digest => bool spent) public $isWithdrawalSpent;

    event Initialized(bytes32 l2Bridge);
    event Deposit(bytes32 indexed recipientHash, uint256 amount, bytes32 key, uint256 index);
    event WithdrawFromAztec(address indexed recipient, uint256 amount);

    error AlreadyInitialized();
    error Uninitialized();
    error ZeroL2Bridge();
    error PredicateFailed();

    constructor(
        address _owner,
        IPredicate _predicate,
        IERC20 _underlying,
        IInbox _inbox,
        IOutbox _outbox,
        uint256 _rollupVersion,
        uint256 _rate,
        uint256 _globalLimit,
        uint256 _txLimit
    ) Caps(_rate, _globalLimit, _txLimit) Ownable(_owner) {
        PREDICATE = _predicate;
        UNDERLYING = _underlying;
        INBOX = _inbox;
        OUTBOX = _outbox;
        ROLLUP_VERSION = _rollupVersion;
    }

    function initialize(bytes32 _l2Bridge) external onlyOwner {
        require(!$initialized, AlreadyInitialized());
        require(_l2Bridge != bytes32(0), ZeroL2Bridge());
        $l2Bridge = _l2Bridge;
        $initialized = true;
        emit Initialized(_l2Bridge);
    }

    function deposit(bytes32 _recipientHash, uint256 _amount, bytes calldata _predicateAuth)
        external
        returns (bytes32 key, uint256 index)
    {
        require($initialized, Uninitialized());
        require(PREDICATE.verify(msg.sender, _predicateAuth), PredicateFailed());
        _markUsage(_amount);

        // Canonical content hash shape for the L1 -> L2 claim message. The Noir mirror
        // lives in `oxide_bridge_contract/src/content_hash.nr::get_claim_content_hash` -
        // both sides must produce the same 68-byte `selector || recipientHash || amount`
        // preimage or the L2 `consume_l1_to_l2_message` call cannot find the message.
        bytes32 contentHash = Hash.sha256ToField(
            abi.encodeWithSignature("claim(bytes32,uint256)", _recipientHash, _amount)
        );

        UNDERLYING.safeTransferFrom(msg.sender, address(this), _amount);

        (key, index) = INBOX.sendL2Message(
            DataStructures.L2Actor({actor: $l2Bridge, version: ROLLUP_VERSION}),
            contentHash,
            CONSTANT_SECRET_HASH
        );

        emit Deposit(_recipientHash, _amount, key, index);
    }

    // Reconstructs the L2 -> L1 message emitted by `OxideBridge.withdraw` (see
    // `oxide_bridge_contract/src/content_hash.nr::get_withdraw_content_hash`), asks the
    // rollup's Outbox to verify the sibling path, and releases underlying exactly once
    // per Outbox leaf. The Outbox itself is the replay guard - consuming a leaf twice
    // reverts inside `OUTBOX.consume`.
    //
    // TEE_SEAM: Phase 5 extends this function with:
    //   - `(uint256 l1BlockNumber, bytes32 withdrawalDigest, bytes teeSignature)` trailing args
    //   - an EIP-2935 lookup for `l1BlockHash = HISTORY.get(l1BlockNumber)`
    //   - `digest = keccak256(abi.encode(withdrawalDigest, l1BlockNumber, l1BlockHash, message, epochNumber, leafIndex))`
    //   - `ECDSA.recover(digest, teeSignature)` checked against `TEE_REGISTRY.isRegisteredTee`
    //   - a `$isWithdrawalSpent[withdrawalDigest]` check + set to dedupe at the digest level
    // The straight-line body below is deliberately minimal so that wiring is additive.
    // See `docs/phase-4-l1-withdrawal.md` for the full Phase 5 sketch.
    function withdraw(
        address _recipient,
        uint256 _amount,
        uint256 _epochNumber,
        uint256 _leafIndex,
        bytes32[] calldata _path
    ) external {
        require($initialized, Uninitialized());

        DataStructures.L2ToL1Msg memory message = DataStructures.L2ToL1Msg({
            sender: DataStructures.L2Actor({actor: $l2Bridge, version: ROLLUP_VERSION}),
            recipient: DataStructures.L1Actor({actor: address(this), chainId: block.chainid}),
            content: Hash.sha256ToField(
                abi.encodeWithSignature("withdraw(address,uint256)", _recipient, _amount)
            )
        });

        OUTBOX.consume(message, Epoch.wrap(_epochNumber), _leafIndex, _path);

        UNDERLYING.safeTransfer(_recipient, _amount);

        emit WithdrawFromAztec(_recipient, _amount);
    }
}
