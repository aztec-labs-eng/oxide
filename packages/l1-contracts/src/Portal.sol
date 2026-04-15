// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.27;

import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {SafeERC20} from "@oz/token/ERC20/utils/SafeERC20.sol";
import {Ownable} from "@oz/access/Ownable.sol";
import {IInbox} from "@aztec/core/interfaces/messagebridge/IInbox.sol";
import {DataStructures} from "@aztec/core/libraries/DataStructures.sol";
import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";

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
    uint256 public immutable ROLLUP_VERSION;

    bytes32 public $l2Bridge;
    bool public $initialized;

    mapping(bytes32 digest => bool spent) public $isWithdrawalSpent;

    event Initialized(bytes32 l2Bridge);
    event Deposit(bytes32 indexed recipientHash, uint256 amount, bytes32 key, uint256 index);

    error AlreadyInitialized();
    error Uninitialized();
    error ZeroL2Bridge();
    error PredicateFailed();
    error NotImplemented();

    constructor(
        address _owner,
        IPredicate _predicate,
        IERC20 _underlying,
        IInbox _inbox,
        uint256 _rollupVersion,
        uint256 _rate,
        uint256 _globalLimit,
        uint256 _txLimit
    ) Caps(_rate, _globalLimit, _txLimit) Ownable(_owner) {
        PREDICATE = _predicate;
        UNDERLYING = _underlying;
        INBOX = _inbox;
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

    // Phase 4 surface - signature kept to document the final shape. Body is deferred.
    // The real type for `teeSignature` and the TeeRegistry dependency come in with Phase 4.
    function withdraw(
        address, /* recipient */
        uint256, /* amount */
        uint256, /* epochNumber */
        uint256, /* leafIndex */
        bytes32[] calldata, /* path */
        uint256, /* l1BlockNumber */
        bytes32, /* withdrawalDigest */
        bytes calldata /* teeSignature */
    ) external pure {
        revert NotImplemented();
    }
}
