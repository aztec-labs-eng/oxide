// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;
import {stdError} from "forge-std/StdError.sol";
import {OxidePortal} from "@core/OxidePortal.sol";
import {Caps} from "@core/Caps.sol";
import {IInbox} from "@aztec/core/interfaces/messagebridge/IInbox.sol";
import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";
import {DataStructures} from "@aztec/core/libraries/DataStructures.sol";
import {Errors as AztecErrors} from "@aztec/core/libraries/Errors.sol";
import {Inbox, INBOX_BUCKET_RING_SIZE} from "@aztec/core/messagebridge/Inbox.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {IExecutor} from "@core/interfaces/IExecutor.sol";
import {MessageRootLib} from "@core/lib/MessageRootLib.sol";
import {OxidePortalBase} from "@test/core/OxidePortalBase.t.sol";
import {TestDepositor} from "@test/mocks/TestDepositor.sol";
import {Errors} from "@core/lib/Errors.sol";

contract OxidePortalDepositTest is OxidePortalBase {
  function test_GivenAmountExceedsTxLimit_WhenDepositIsCalled() external {
    vm.expectRevert(Errors.Caps__TxLimitSurpassed.selector);
    vm.prank(USER);
    portal.deposit(bytes32(uint256(1)), TX_AMOUNT_CAP + 1);
  }

  function test_GivenValidDeposit_WhenDepositIsCalled() external {
    bytes32 recipientCommitment = bytes32(uint256(0xDEADBEEF));
    uint256 amount = 100 ether;
    bytes32 expectedContentHash = Hash.sha256ToField(abi.encodeWithSignature("deposit(uint256)", amount));
    bytes32 primedKey = bytes32(uint256(0x1234));
    uint256 primedIndex = 42;
    inbox.primeNext(primedKey, primedIndex);

    uint256 userBalanceBefore = underlying.balanceOf(USER);

    vm.expectEmit(true, true, true, true, address(portal));
    emit Deposit(recipientCommitment, amount, primedKey, primedIndex);

    vm.prank(USER);
    (bytes32 key, uint256 index, uint256 creditedAmount) = portal.deposit(recipientCommitment, amount);

    assertEq(key, primedKey);
    assertEq(index, primedIndex);
    assertEq(creditedAmount, amount);
    assertEq(underlying.balanceOf(USER), userBalanceBefore - amount);
    assertEq(underlying.balanceOf(address(portal)), amount);

    assertEq(inbox.callCount(), 1);
    (bytes32 recipientActor, uint256 recipientVersion, bytes32 contentHash, bytes32 secretHash) = inbox.calls(0);
    assertEq(recipientActor, L2_TOKEN);
    assertEq(recipientVersion, ROLLUP_VERSION);
    assertEq(contentHash, expectedContentHash);
    assertEq(secretHash, recipientCommitment);
    assertEq(portal.getCurrentAvailable(), GLOBAL_LIMIT - amount);
    assertEq(portal.$depositMessageIndex(primedKey), primedIndex + 1);
  }

  function test_GivenInboxIndexIsZero_WhenDepositIsCalled() external {
    bytes32 primedKey = bytes32(uint256(0x5678));
    inbox.primeNext(primedKey, 0);

    vm.prank(USER);
    portal.deposit(bytes32(uint256(0xDEADBEEF)), 10 ether);

    assertEq(portal.$depositMessageIndex(primedKey), 1);
  }

  function test_GivenPortalIsFrozen_WhenDepositIsCalled() external givenPortalIsFrozen {
    vm.expectRevert(Errors.OxidePortal__FrozenPortal.selector);
    vm.prank(USER);
    portal.deposit(bytes32(uint256(1)), 10 ether);
  }

  function test_GivenZeroRecipientCommitment_WhenDepositIsCalled() external {
    vm.expectRevert(Errors.OxidePortal__ZeroRecipientCommitment.selector);
    vm.prank(USER);
    portal.deposit(bytes32(0), 10 ether);
  }

  function test_GivenZeroAmount_WhenDepositIsCalled() external {
    vm.expectRevert(Errors.OxidePortal__ZeroAmount.selector);
    vm.prank(USER);
    portal.deposit(bytes32(uint256(1)), 0);
  }
}

contract OxidePortalAuthorizedDepositTest is OxidePortalBase {
  bytes32 internal constant RECIPIENT = bytes32(uint256(0xD3905));
  bytes32 internal constant OTHER_RECIPIENT = bytes32(uint256(0xD3906));
  address internal constant OTHER_USER = address(0xB0B);
  uint256 internal constant MAX_AMOUNT = 100 ether;
  uint256 internal constant ABOVE_TX_CAP = uint256(TX_AMOUNT_CAP) + 1;

  function setUp() public override {
    super.setUp();
    underlying.mint(OTHER_USER, ABOVE_TX_CAP);
    vm.prank(OTHER_USER);
    underlying.approve(address(portal), type(uint256).max);
  }

  function testFuzz_GivenAuthorization_WhenDepositIsCalled_ThenTheBucketIsNotReadOrCharged(uint256 _amount) external {
    portal = _buildPortal(address(underlying), type(uint256).max, 0, DEPOSIT_AUTH);
    vm.prank(USER);
    underlying.approve(address(portal), type(uint256).max);
    vm.warp(vm.getBlockTimestamp() + 2);
    uint256 amount = bound(_amount, 1, portal.MAX_PARTS() * uint256(TX_AMOUNT_CAP));
    underlying.mint(USER, amount);
    uint256 cachedAvailable = portal.$cachedAvailable();
    uint256 lastUpdatedTime = portal.$lastUpdatedTime();

    vm.expectRevert(stdError.arithmeticError);
    vm.prank(USER);
    portal.deposit(RECIPIENT, 1);

    _allowDeposit(USER, RECIPIENT, amount);
    vm.prank(USER);
    portal.deposit(RECIPIENT, amount);

    assertEq(portal.$cachedAvailable(), cachedAvailable);
    assertEq(portal.$lastUpdatedTime(), lastUpdatedTime);
  }

  function test_GivenAmountAboveTheAuthorizedCap_WhenDepositIsCalled() external {
    _allowDeposit(USER, RECIPIENT, MAX_AMOUNT);

    vm.expectRevert(Errors.OxidePortal__AmountAboveAuthorizedCap.selector);
    vm.prank(USER);
    portal.deposit(RECIPIENT, MAX_AMOUNT + 1);

    vm.prank(USER);
    portal.deposit(RECIPIENT, MAX_AMOUNT);
  }

  function test_GivenAmountAboveMaxParts_WhenDepositIsCalled() external {
    uint256 amount = portal.MAX_PARTS() * uint256(TX_AMOUNT_CAP) + 1;
    underlying.mint(USER, amount);
    _allowDeposit(USER, RECIPIENT, amount);

    vm.expectRevert(Errors.OxidePortal__AmountTooLarge.selector);
    vm.prank(USER);
    portal.deposit(RECIPIENT, amount);
  }

  /// forge-config: default.isolate = true
  function test_GivenAuthorizationInAnEarlierTransaction_WhenDepositIsCalled() external {
    uint256 deadline = vm.getBlockTimestamp() + 1 hours;
    MessageRootLib.Witness memory witness = _authorize(USER, RECIPIENT, ABOVE_TX_CAP, deadline);
    vm.prank(USER);
    portal.authorizeDeposit(RECIPIENT, ABOVE_TX_CAP, deadline, witness);

    vm.expectRevert(Errors.Caps__TxLimitSurpassed.selector);
    vm.prank(USER);
    portal.deposit(RECIPIENT, ABOVE_TX_CAP);

    TestDepositor depositor = new TestDepositor();
    underlying.mint(address(depositor), ABOVE_TX_CAP);
    witness = _authorize(address(depositor), RECIPIENT, ABOVE_TX_CAP, deadline);
    depositor.authorizeAndDeposit(
      portal, IERC20(address(underlying)), RECIPIENT, ABOVE_TX_CAP, deadline, witness, ABOVE_TX_CAP
    );
    assertEq(underlying.balanceOf(address(portal)), ABOVE_TX_CAP);
  }

  function test_GivenZeroDepositAuth_WhenAuthorizeDepositIsCalled() external {
    portal = _buildPortal(address(underlying), RATE, GLOBAL_LIMIT, bytes32(0));
    uint256 deadline = vm.getBlockTimestamp();
    MessageRootLib.Witness memory witness = _authorizeFrom(bytes32(0), USER, RECIPIENT, MAX_AMOUNT, deadline);

    vm.expectRevert(Errors.OxidePortal__NoDepositAuth.selector);
    vm.prank(USER);
    portal.authorizeDeposit(RECIPIENT, MAX_AMOUNT, deadline, witness);
  }

  function test_GivenAuthorizationOfAnotherCallerRecipientAmountOrDeadline_WhenAuthorizeDepositIsCalled() external {
    uint256 deadline = vm.getBlockTimestamp() + 1 hours;
    MessageRootLib.Witness memory witness = _authorize(USER, RECIPIENT, MAX_AMOUNT, deadline);

    vm.expectPartialRevert(AztecErrors.MerkleLib__InvalidRoot.selector);
    vm.prank(OTHER_USER);
    portal.authorizeDeposit(RECIPIENT, MAX_AMOUNT, deadline, witness);

    vm.expectPartialRevert(AztecErrors.MerkleLib__InvalidRoot.selector);
    vm.prank(USER);
    portal.authorizeDeposit(OTHER_RECIPIENT, MAX_AMOUNT, deadline, witness);

    vm.expectPartialRevert(AztecErrors.MerkleLib__InvalidRoot.selector);
    vm.prank(USER);
    portal.authorizeDeposit(RECIPIENT, MAX_AMOUNT + 1, deadline, witness);

    vm.expectPartialRevert(AztecErrors.MerkleLib__InvalidRoot.selector);
    vm.prank(USER);
    portal.authorizeDeposit(RECIPIENT, MAX_AMOUNT, deadline + 1, witness);

    vm.prank(USER);
    portal.authorizeDeposit(RECIPIENT, MAX_AMOUNT, deadline, witness);
  }

  function test_GivenMessageFromAnotherL2Sender_WhenAuthorizeDepositIsCalled() external {
    uint256 deadline = vm.getBlockTimestamp() + 1 hours;
    bytes32 otherSender = bytes32(uint256(DEPOSIT_AUTH) + 1);
    MessageRootLib.Witness memory foreign = _authorizeFrom(otherSender, USER, RECIPIENT, MAX_AMOUNT, deadline);

    vm.expectPartialRevert(AztecErrors.MerkleLib__InvalidRoot.selector);
    vm.prank(USER);
    portal.authorizeDeposit(RECIPIENT, MAX_AMOUNT, deadline, foreign);

    MessageRootLib.Witness memory own = _authorize(USER, RECIPIENT, MAX_AMOUNT, deadline);
    vm.prank(USER);
    portal.authorizeDeposit(RECIPIENT, MAX_AMOUNT, deadline, own);
  }

  function test_GivenCapForAnotherCallerOrRecipient_WhenDepositIsCalled_ThenItTakesTheBucketGate() external {
    _allowDeposit(USER, RECIPIENT, ABOVE_TX_CAP);

    _expectBucketGate(OTHER_USER, RECIPIENT);
    _expectBucketGate(USER, OTHER_RECIPIENT);

    vm.prank(USER);
    portal.deposit(RECIPIENT, ABOVE_TX_CAP);
  }

  function test_GivenAmountAtAndAboveTxAmountCap_WhenDepositIsCalled_ThenEachPartIsOneMessage() external {
    uint256[] memory parts = new uint256[](1);
    parts[0] = TX_AMOUNT_CAP;
    _depositInParts(parts);

    parts = new uint256[](2);
    parts[0] = TX_AMOUNT_CAP;
    parts[1] = 1;
    _depositInParts(parts);

    parts = new uint256[](portal.MAX_PARTS());
    for (uint256 i = 0; i < parts.length; i++) {
      parts[i] = TX_AMOUNT_CAP;
    }
    _depositInParts(parts);
  }

  function test_GivenSplitDepositAndFrozenPortal_WhenEachPartIsRefunded() external givenTeeIsRegistered("tee-parts") {
    uint256[] memory parts = new uint256[](2);
    parts[0] = TX_AMOUNT_CAP;
    parts[1] = 1 ether;
    (bytes32[] memory keys, uint256[] memory indexes) = _depositInParts(parts);
    _freeze();

    for (uint256 i = 0; i < parts.length; i++) {
      WithdrawParams memory p = _defaultWithdrawParams();
      p.amount = parts[i];
      bytes32 nullifier = bytes32(uint256(0xBEEF01) + i);
      bytes memory proof = hex"c0ffee";
      unprocessedDepositRefundVerifier.setExpected(
        proof,
        _unprocessedDepositRefundPublicInputs(p.executor, p.userPayloadHash, p.amount, keys[i], indexes[i], nullifier)
      );
      bytes memory signature = _signTee(teePk, _unprocessedDepositRefundFinalDigest(p, keys[i], indexes[i], nullifier));
      uint256 balanceBefore = underlying.balanceOf(p.recipient);

      vm.expectEmit(true, true, true, true, address(portal));
      emit WithdrawalOrRefund(IExecutor.Flow.UnprocessedDepositRefund, nullifier, p.executor, p.amount);
      _refundUnprocessedDeposit(p, nullifier, keys[i], indexes[i], proof, signature);

      assertEq(underlying.balanceOf(p.recipient), balanceBefore + parts[i]);
    }
    assertEq(underlying.balanceOf(address(portal)), 0);
  }

  function test_GivenDeadlineHasPassed_WhenAuthorizeDepositIsCalled() external {
    uint256 deadline = vm.getBlockTimestamp() + 1 hours;
    MessageRootLib.Witness memory witness = _authorize(USER, RECIPIENT, MAX_AMOUNT, deadline);

    vm.warp(deadline);
    vm.prank(USER);
    portal.authorizeDeposit(RECIPIENT, MAX_AMOUNT, deadline, witness);

    vm.warp(deadline + 1);
    vm.expectRevert(Errors.OxidePortal__AuthorizationExpired.selector);
    vm.prank(USER);
    portal.authorizeDeposit(RECIPIENT, MAX_AMOUNT, deadline, witness);
  }

  function test_GivenOneAuthorization_WhenDepositIsCalledTwice() external {
    _allowDeposit(USER, RECIPIENT, ABOVE_TX_CAP);

    vm.prank(USER);
    portal.deposit(RECIPIENT, ABOVE_TX_CAP);
    vm.prank(USER);
    portal.deposit(RECIPIENT, ABOVE_TX_CAP);

    assertEq(underlying.balanceOf(address(portal)), 2 * ABOVE_TX_CAP);
  }

  function test_GivenSecondAuthorizationWithLowerCap_WhenDepositIsCalled() external {
    _allowDeposit(USER, RECIPIENT, ABOVE_TX_CAP + 1);
    _allowDeposit(USER, RECIPIENT, ABOVE_TX_CAP);

    vm.expectRevert(Errors.OxidePortal__AmountAboveAuthorizedCap.selector);
    vm.prank(USER);
    portal.deposit(RECIPIENT, ABOVE_TX_CAP + 1);

    vm.prank(USER);
    portal.deposit(RECIPIENT, ABOVE_TX_CAP);
  }

  function _setupInbox() internal override {
    wiredInbox =
      IInbox(address(new Inbox(address(rollup), IERC20(address(underlying)), ROLLUP_VERSION, INBOX_BUCKET_RING_SIZE)));
  }

  function _allowDeposit(address _depositor, bytes32 _recipientCommitment, uint256 _maxAmount) internal {
    uint256 deadline = vm.getBlockTimestamp();
    MessageRootLib.Witness memory witness = _authorize(_depositor, _recipientCommitment, _maxAmount, deadline);
    vm.prank(_depositor);
    portal.authorizeDeposit(_recipientCommitment, _maxAmount, deadline, witness);
  }

  function _expectBucketGate(address _depositor, bytes32 _recipientCommitment) internal {
    vm.expectRevert(Errors.Caps__TxLimitSurpassed.selector);
    vm.prank(_depositor);
    portal.deposit(_recipientCommitment, ABOVE_TX_CAP);

    uint256 available = portal.getCurrentAvailable();
    vm.prank(_depositor);
    portal.deposit(_recipientCommitment, 1);
    assertEq(portal.getCurrentAvailable(), available - 1);
  }

  function _depositInParts(uint256[] memory _parts) internal returns (bytes32[] memory keys, uint256[] memory indexes) {
    uint256 amount;
    for (uint256 i = 0; i < _parts.length; i++) {
      amount += _parts[i];
    }
    underlying.mint(USER, amount);
    _allowDeposit(USER, RECIPIENT, amount);
    uint256 balanceBefore = underlying.balanceOf(address(portal));
    uint256 firstIndex = wiredInbox.getTotalMessagesInserted();

    keys = new bytes32[](_parts.length);
    indexes = new uint256[](_parts.length);
    for (uint256 i = 0; i < _parts.length; i++) {
      indexes[i] = firstIndex + i;
      keys[i] = Hash.sha256ToField(
        DataStructures.L1ToL2Msg({
          sender: DataStructures.L1Actor({actor: address(portal), chainId: block.chainid}),
          recipient: DataStructures.L2Actor({actor: L2_TOKEN, version: ROLLUP_VERSION}),
          content: Hash.sha256ToField(abi.encodeWithSignature("deposit(uint256)", _parts[i])),
          secretHash: RECIPIENT,
          index: indexes[i]
        })
      );
      vm.expectEmit(true, true, true, true, address(portal));
      emit Deposit(RECIPIENT, _parts[i], keys[i], indexes[i]);
    }

    vm.prank(USER);
    (bytes32 key, uint256 index, uint256 creditedAmount) = portal.deposit(RECIPIENT, amount);

    assertEq(key, keys[0]);
    assertEq(index, indexes[0]);
    assertEq(creditedAmount, amount);
    assertEq(underlying.balanceOf(address(portal)), balanceBefore + amount);
    assertEq(wiredInbox.getTotalMessagesInserted(), firstIndex + _parts.length);
    for (uint256 i = 0; i < _parts.length; i++) {
      assertEq(portal.$depositMessageIndex(keys[i]), indexes[i] + 1);
    }
  }
}
