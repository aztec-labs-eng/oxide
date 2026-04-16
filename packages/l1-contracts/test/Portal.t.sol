// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.27;

import {Test} from "forge-std/Test.sol";
import {Portal} from "../src/Portal.sol";
import {Caps} from "../src/Caps.sol";
import {IPredicate} from "../src/IPredicate.sol";
import {MockPredicate} from "../src/mocks/MockPredicate.sol";
import {MockERC20} from "../src/mocks/MockERC20.sol";
import {MockInbox} from "./fixtures/MockInbox.sol";
import {MockOutbox} from "./fixtures/MockOutbox.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {Ownable} from "@oz/access/Ownable.sol";
import {IInbox} from "@aztec/core/interfaces/messagebridge/IInbox.sol";
import {IOutbox} from "@aztec/core/interfaces/messagebridge/IOutbox.sol";
import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";

contract PortalTest is Test {
    Portal internal portal;
    MockERC20 internal underlying;
    MockInbox internal inbox;
    MockOutbox internal outbox;
    MockPredicate internal predicate;

    bytes32 internal constant L2_BRIDGE = bytes32(uint256(0xB12D6E));
    uint256 internal constant ROLLUP_VERSION = 7;

    uint256 internal constant RATE = 1 ether;
    uint256 internal constant GLOBAL_LIMIT = 500_000 ether;
    uint256 internal constant TX_LIMIT = 2_500 ether;

    address internal constant OWNER = address(0x0FFE);
    address internal constant USER = address(0xA11CE);

    event Initialized(bytes32 l2Bridge);
    event Deposit(bytes32 indexed recipientHash, uint256 amount, bytes32 key, uint256 index);
    event WithdrawFromAztec(address indexed recipient, uint256 amount);

    function setUp() public {
        underlying = new MockERC20();
        inbox = new MockInbox();
        outbox = new MockOutbox();
        predicate = new MockPredicate(true);
        portal = new Portal(
            OWNER,
            IPredicate(address(predicate)),
            IERC20(address(underlying)),
            IInbox(address(inbox)),
            IOutbox(address(outbox)),
            ROLLUP_VERSION,
            RATE,
            GLOBAL_LIMIT,
            TX_LIMIT
        );

        underlying.mint(USER, TX_LIMIT * 10);
        vm.prank(USER);
        underlying.approve(address(portal), type(uint256).max);
    }

    function _initialize() internal {
        vm.prank(OWNER);
        portal.initialize(L2_BRIDGE);
    }

    function test_initialize_setsBridgeAndEmitsEvent() public {
        vm.expectEmit(true, true, true, true, address(portal));
        emit Initialized(L2_BRIDGE);
        _initialize();
        assertEq(portal.$l2Bridge(), L2_BRIDGE);
        assertTrue(portal.$initialized());
    }

    function test_initialize_revertsOnSecondCall() public {
        _initialize();
        vm.expectRevert(Portal.AlreadyInitialized.selector);
        vm.prank(OWNER);
        portal.initialize(L2_BRIDGE);
    }

    function test_initialize_revertsOnZeroBridge() public {
        vm.expectRevert(Portal.ZeroL2Bridge.selector);
        vm.prank(OWNER);
        portal.initialize(bytes32(0));
    }

    function test_initialize_revertsWhenNotOwner() public {
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, USER));
        vm.prank(USER);
        portal.initialize(L2_BRIDGE);
    }

    function test_deposit_revertsWhenUninitialized() public {
        vm.expectRevert(Portal.Uninitialized.selector);
        vm.prank(USER);
        portal.deposit(bytes32(uint256(1)), 10 ether, "");
    }

    function test_deposit_revertsWhenPredicateFails() public {
        _initialize();
        predicate.setShouldPass(false);
        vm.expectRevert(Portal.PredicateFailed.selector);
        vm.prank(USER);
        portal.deposit(bytes32(uint256(1)), 10 ether, "");
    }

    function test_deposit_revertsWhenOverTxLimit() public {
        _initialize();
        vm.expectRevert(Caps.TxLimitSurpassed.selector);
        vm.prank(USER);
        portal.deposit(bytes32(uint256(1)), TX_LIMIT + 1, "");
    }

    function test_deposit_happyPath() public {
        _initialize();

        bytes32 recipientHash = bytes32(uint256(0xDEADBEEF));
        uint256 amount = 100 ether;

        bytes32 expectedContentHash = Hash.sha256ToField(
            abi.encodeWithSignature("claim(bytes32,uint256)", recipientHash, amount)
        );
        bytes32 primedKey = bytes32(uint256(0x1234));
        uint256 primedIndex = 42;
        inbox.primeNext(primedKey, primedIndex);

        uint256 userBalanceBefore = underlying.balanceOf(USER);

        vm.expectEmit(true, true, true, true, address(portal));
        emit Deposit(recipientHash, amount, primedKey, primedIndex);

        vm.prank(USER);
        (bytes32 key, uint256 index) = portal.deposit(recipientHash, amount, "");

        assertEq(key, primedKey);
        assertEq(index, primedIndex);

        assertEq(underlying.balanceOf(USER), userBalanceBefore - amount);
        assertEq(underlying.balanceOf(address(portal)), amount);

        assertEq(inbox.callCount(), 1);
        (bytes32 recipientActor, uint256 recipientVersion, bytes32 contentHash, bytes32 secretHash) = inbox.calls(0);
        assertEq(recipientActor, L2_BRIDGE);
        assertEq(recipientVersion, ROLLUP_VERSION);
        assertEq(contentHash, expectedContentHash);
        assertEq(secretHash, portal.CONSTANT_SECRET_HASH());

        assertEq(portal.getCurrentAvailable(), GLOBAL_LIMIT - amount);
    }

    function test_withdraw_revertsWhenUninitialized() public {
        bytes32[] memory path = new bytes32[](0);
        vm.expectRevert(Portal.Uninitialized.selector);
        portal.withdraw(USER, 1 ether, 0, 0, path);
    }

    function test_withdraw_happyPath() public {
        _initialize();

        uint256 amount = 75 ether;
        uint256 epochNumber = 9;
        uint256 leafIndex = 3;
        bytes32[] memory path = new bytes32[](4);
        path[0] = bytes32(uint256(0x1111));
        path[1] = bytes32(uint256(0x2222));
        path[2] = bytes32(uint256(0x3333));
        path[3] = bytes32(uint256(0x4444));

        // Fund the portal as if the L1 side had received the deposit counterpart.
        underlying.mint(address(portal), amount);
        uint256 userBalanceBefore = underlying.balanceOf(USER);

        bytes32 expectedContent = Hash.sha256ToField(
            abi.encodeWithSignature("withdraw(address,uint256)", USER, amount)
        );

        vm.expectEmit(true, true, true, true, address(portal));
        emit WithdrawFromAztec(USER, amount);

        portal.withdraw(USER, amount, epochNumber, leafIndex, path);

        assertEq(underlying.balanceOf(USER), userBalanceBefore + amount);
        assertEq(underlying.balanceOf(address(portal)), 0);

        assertEq(outbox.callCount(), 1);
        (
            bytes32 senderActor,
            uint256 senderVersion,
            address recipientActor,
            uint256 recipientChainId,
            bytes32 content,
            uint256 epoch,
            uint256 calledLeafIndex,
            uint256 pathLength
        ) = outbox.calls(0);
        assertEq(senderActor, L2_BRIDGE);
        assertEq(senderVersion, ROLLUP_VERSION);
        assertEq(recipientActor, address(portal));
        assertEq(recipientChainId, block.chainid);
        assertEq(content, expectedContent);
        assertEq(epoch, epochNumber);
        assertEq(calledLeafIndex, leafIndex);
        assertEq(pathLength, path.length);
    }

    function test_withdraw_propagatesOutboxRevert() public {
        _initialize();
        bytes32[] memory path = new bytes32[](0);

        // Any outbox-side revert (unproven epoch, bad path, already consumed) should
        // bubble up to the caller unchanged - the portal has no state to roll back here.
        bytes memory customErr = abi.encodeWithSignature("OutboxReverted()");
        outbox.primeRevert(customErr);

        vm.expectRevert(customErr);
        portal.withdraw(USER, 1 ether, 0, 0, path);
    }
}
