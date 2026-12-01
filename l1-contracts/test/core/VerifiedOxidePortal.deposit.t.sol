// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;
import {IInbox} from "@aztec/core/interfaces/messagebridge/IInbox.sol";
import {IOutbox} from "@aztec/core/interfaces/messagebridge/IOutbox.sol";
import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";
import {DataStructures} from "@aztec/core/libraries/DataStructures.sol";
import {Errors as AztecErrors} from "@aztec/core/libraries/Errors.sol";
import {Inbox, INBOX_BUCKET_RING_SIZE} from "@aztec/core/messagebridge/Inbox.sol";
import {Outbox} from "@aztec/core/messagebridge/Outbox.sol";
import {Epoch} from "@aztec/shared/libraries/TimeMath.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {IExecutor} from "@core/interfaces/IExecutor.sol";
import {Errors} from "@core/lib/Errors.sol";
import {MessageRootLib} from "@core/lib/MessageRootLib.sol";
import {VerifiedOxidePortalBase} from "@test/core/VerifiedOxidePortalBase.t.sol";
import {TestDepositor} from "@test/mocks/TestDepositor.sol";

contract VerifiedOxidePortalDepositTest is VerifiedOxidePortalBase {
  bytes32 internal constant RECIPIENT = bytes32(uint256(0xD3905));
  bytes32 internal constant OTHER_RECIPIENT = bytes32(uint256(0xD3906));
  address internal constant OTHER_USER = address(0xB0B);
  uint256 internal constant MAX_AMOUNT = 100 ether;

  function setUp() public override {
    super.setUp();
    underlying.mint(OTHER_USER, MAX_AMOUNT);
    vm.prank(OTHER_USER);
    underlying.approve(address(portal), type(uint256).max);
  }

  function test_GivenAuthorizationOfAnotherCallerRecipientAmountOrDeadline_WhenPresentAuthorizationIsCalled() external {
    uint256 deadline = vm.getBlockTimestamp() + 1 hours;
    MessageRootLib.Witness memory witness = _authorize(USER, RECIPIENT, MAX_AMOUNT, deadline);

    vm.expectPartialRevert(AztecErrors.MerkleLib__InvalidRoot.selector);
    vm.prank(OTHER_USER);
    _verifiedPortal().presentAuthorization(RECIPIENT, MAX_AMOUNT, deadline, witness);

    vm.expectPartialRevert(AztecErrors.MerkleLib__InvalidRoot.selector);
    vm.prank(USER);
    _verifiedPortal().presentAuthorization(OTHER_RECIPIENT, MAX_AMOUNT, deadline, witness);

    vm.expectPartialRevert(AztecErrors.MerkleLib__InvalidRoot.selector);
    vm.prank(USER);
    _verifiedPortal().presentAuthorization(RECIPIENT, MAX_AMOUNT + 1, deadline, witness);

    vm.expectPartialRevert(AztecErrors.MerkleLib__InvalidRoot.selector);
    vm.prank(USER);
    _verifiedPortal().presentAuthorization(RECIPIENT, MAX_AMOUNT, deadline + 1, witness);

    vm.prank(USER);
    _verifiedPortal().presentAuthorization(RECIPIENT, MAX_AMOUNT, deadline, witness);
  }

  function test_GivenDeadlineHasPassed_WhenPresentAuthorizationIsCalled() external {
    uint256 deadline = vm.getBlockTimestamp() + 1 hours;
    MessageRootLib.Witness memory witness = _authorize(USER, RECIPIENT, MAX_AMOUNT, deadline);

    vm.warp(deadline);
    vm.prank(USER);
    _verifiedPortal().presentAuthorization(RECIPIENT, MAX_AMOUNT, deadline, witness);

    vm.warp(deadline + 1);
    vm.expectRevert(Errors.VerifiedPortal__AuthorizationExpired.selector);
    vm.prank(USER);
    _verifiedPortal().presentAuthorization(RECIPIENT, MAX_AMOUNT, deadline, witness);
  }

  function test_GivenNoCapForTheCallerAndRecipient_WhenDepositIsCalled() external {
    _expectAmountAboveCap(USER, RECIPIENT, 1);

    _presentAuthorization(USER, RECIPIENT, MAX_AMOUNT);
    _expectAmountAboveCap(OTHER_USER, RECIPIENT, 1);
    _expectAmountAboveCap(USER, OTHER_RECIPIENT, 1);
    _expectAmountAboveCap(USER, RECIPIENT, MAX_AMOUNT + 1);
  }

  function test_GivenOnePresentation_WhenDepositIsCalledTwice() external {
    _presentAuthorization(USER, RECIPIENT, MAX_AMOUNT);

    vm.prank(USER);
    portal.deposit(RECIPIENT, MAX_AMOUNT);
    vm.prank(USER);
    portal.deposit(RECIPIENT, MAX_AMOUNT);

    assertEq(underlying.balanceOf(address(portal)), 2 * MAX_AMOUNT);
  }

  function test_GivenSecondPresentationWithLowerCap_WhenDepositIsCalled() external {
    _presentAuthorization(USER, RECIPIENT, MAX_AMOUNT);
    _presentAuthorization(USER, RECIPIENT, MAX_AMOUNT - 1);

    _expectAmountAboveCap(USER, RECIPIENT, MAX_AMOUNT);
    vm.prank(USER);
    portal.deposit(RECIPIENT, MAX_AMOUNT - 1);
  }

  function test_GivenPortalIsFrozen_WhenDepositIsCalled() external {
    _presentAuthorization(USER, RECIPIENT, MAX_AMOUNT);
    _freeze();

    vm.expectRevert(Errors.OxidePortal__FrozenPortal.selector);
    vm.prank(USER);
    portal.deposit(RECIPIENT, MAX_AMOUNT);
  }

  function test_GivenZeroRecipientCommitment_WhenDepositIsCalled() external {
    _presentAuthorization(USER, bytes32(0), MAX_AMOUNT);

    vm.expectRevert(Errors.OxidePortal__ZeroRecipientCommitment.selector);
    vm.prank(USER);
    portal.deposit(bytes32(0), MAX_AMOUNT);
  }

  function test_GivenZeroAmount_WhenDepositIsCalled() external {
    _presentAuthorization(USER, RECIPIENT, MAX_AMOUNT);

    vm.expectRevert(Errors.OxidePortal__ZeroAmount.selector);
    vm.prank(USER);
    portal.deposit(RECIPIENT, 0);
  }

  function test_GivenAmountAtAndAboveTxAmountCap_WhenDepositIsCalled_ThenEachPartIsOneMessage() external {
    uint256[] memory parts = new uint256[](1);
    parts[0] = TX_AMOUNT_CAP;
    _depositInParts(parts);

    parts = new uint256[](2);
    parts[0] = TX_AMOUNT_CAP;
    parts[1] = 1;
    _depositInParts(parts);

    parts = new uint256[](_verifiedPortal().MAX_PARTS());
    for (uint256 i = 0; i < parts.length; i++) {
      parts[i] = TX_AMOUNT_CAP;
    }
    _depositInParts(parts);
  }

  function test_GivenAmountAboveMaxParts_WhenDepositIsCalled() external {
    uint256 amount = _verifiedPortal().MAX_PARTS() * uint256(TX_AMOUNT_CAP) + 1;
    underlying.mint(USER, amount);
    _presentAuthorization(USER, RECIPIENT, amount);

    vm.expectRevert(Errors.OxidePortal__AmountTooLarge.selector);
    vm.prank(USER);
    portal.deposit(RECIPIENT, amount);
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

  /// forge-config: default.isolate = true
  function test_GivenPresentationInAnEarlierTransaction_WhenDepositIsCalled() external {
    uint256 deadline = vm.getBlockTimestamp() + 1 hours;
    MessageRootLib.Witness memory witness = _authorize(USER, RECIPIENT, MAX_AMOUNT, deadline);
    vm.prank(USER);
    _verifiedPortal().presentAuthorization(RECIPIENT, MAX_AMOUNT, deadline, witness);

    vm.expectRevert(Errors.VerifiedPortal__AmountAboveCap.selector);
    vm.prank(USER);
    portal.deposit(RECIPIENT, MAX_AMOUNT);

    TestDepositor depositor = new TestDepositor();
    underlying.mint(address(depositor), MAX_AMOUNT);
    witness = _authorize(address(depositor), RECIPIENT, MAX_AMOUNT, deadline);
    depositor.presentAndDeposit(
      _verifiedPortal(), IERC20(address(underlying)), RECIPIENT, MAX_AMOUNT, deadline, witness, MAX_AMOUNT
    );
    assertEq(underlying.balanceOf(address(portal)), MAX_AMOUNT);
  }

  function _setupInbox() internal override {
    wiredInbox =
      IInbox(address(new Inbox(address(rollup), IERC20(address(underlying)), ROLLUP_VERSION, INBOX_BUCKET_RING_SIZE)));
  }

  function _setupOutbox() internal override {
    wiredOutbox = IOutbox(address(new Outbox(address(rollup), ROLLUP_VERSION)));
  }

  function _insertOutboxRoot(uint256 _epoch, bytes32 _root) internal override {
    vm.prank(address(rollup));
    wiredOutbox.insert(Epoch.wrap(_epoch), 1, _root);
  }

  function _expectAmountAboveCap(address _depositor, bytes32 _recipientCommitment, uint256 _amount) internal {
    vm.expectRevert(Errors.VerifiedPortal__AmountAboveCap.selector);
    vm.prank(_depositor);
    portal.deposit(_recipientCommitment, _amount);
  }

  function _depositInParts(uint256[] memory _parts) internal returns (bytes32[] memory keys, uint256[] memory indexes) {
    uint256 amount;
    for (uint256 i = 0; i < _parts.length; i++) {
      amount += _parts[i];
    }
    underlying.mint(USER, amount);
    _presentAuthorization(USER, RECIPIENT, amount);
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
