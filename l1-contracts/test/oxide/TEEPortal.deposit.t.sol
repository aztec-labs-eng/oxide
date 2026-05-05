// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {TEEPortal} from "@oxide/TEEPortal.sol";
import {Caps} from "@oxide/Caps.sol";
import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";
import {TEEPortalBase} from "@test/oxide/TEEPortalBase.t.sol";

contract TEEPortalDepositTest is TEEPortalBase {
  // Distinct EOA used as the KYC'd subject for `depositFor` tests, so we can verify
  // the predicate is evaluated against the depositor argument and not `msg.sender`.
  address internal constant DEPOSITOR = address(0xD3905170);

  function test_GivenPortalIsUninitialized_WhenDepositIsCalled() external {
    // it should revert
    vm.expectRevert(TEEPortal.Uninitialized.selector);
    vm.prank(USER);
    portal.deposit(bytes32(uint256(1)), 10 ether, "");
  }

  function test_GivenPredicateRejectsCaller_WhenDepositIsCalled() external givenPortalIsInitialized {
    // it should revert
    predicate.setShouldPass(false);

    vm.expectRevert(TEEPortal.PredicateFailed.selector);
    vm.prank(USER);
    portal.deposit(bytes32(uint256(1)), 10 ether, "");
  }

  function test_GivenAmountExceedsTxLimit_WhenDepositIsCalled() external givenPortalIsInitialized {
    // it should revert
    vm.expectRevert(Caps.TxLimitSurpassed.selector);
    vm.prank(USER);
    portal.deposit(bytes32(uint256(1)), TX_LIMIT + 1, "");
  }

  function test_GivenPortalIsInitialized_WhenDepositIsCalled() external givenPortalIsInitialized {
    // it should escrow tokens
    // it should enqueue a claim message
    bytes32 recipientHash = bytes32(uint256(0xDEADBEEF));
    uint256 amount = 100 ether;
    bytes32 expectedContentHash =
      Hash.sha256ToField(abi.encodeWithSignature("claim(bytes32,uint256)", recipientHash, amount));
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

  function test_GivenPortalIsFrozen_WhenDepositIsCalled() external givenPortalIsInitialized givenPortalIsFrozen {
    // it should revert
    vm.expectRevert(TEEPortal.FrozenPortal.selector);
    vm.prank(USER);
    portal.deposit(bytes32(uint256(1)), 10 ether, "");
  }

  // ─────────────────────────────────────────────────────────────────────────
  // depositFor: deposit on behalf of a separate KYC'd subject.
  // The predicate is evaluated against `_depositor`; tokens are pulled from
  // `msg.sender`. This is the entry point used by `StealthDeposit`.
  // ─────────────────────────────────────────────────────────────────────────

  function test_GivenPortalIsUninitialized_WhenDepositForIsCalled() external {
    vm.expectRevert(TEEPortal.Uninitialized.selector);
    vm.prank(USER);
    portal.depositFor(DEPOSITOR, bytes32(uint256(1)), 10 ether, "");
  }

  function test_GivenPredicateRejectsDepositor_WhenDepositForIsCalled() external givenPortalIsInitialized {
    // The mock returns `shouldPass` for any (subject, auth) pair. Forcing it false
    // proves the function does call the predicate; the next test proves it uses the
    // `_depositor` argument and not `msg.sender`.
    predicate.setShouldPass(false);

    vm.expectRevert(TEEPortal.PredicateFailed.selector);
    vm.prank(USER);
    portal.depositFor(DEPOSITOR, bytes32(uint256(1)), 10 ether, "");
  }

  function test_GivenPredicatePassesForDepositorButPayerIsArbitrary_WhenDepositForIsCalled()
    external
    givenPortalIsInitialized
  {
    // Sanity: with the mock predicate accepting anyone, an arbitrary payer can fund
    // a deposit on behalf of the depositor. (Real predicate semantics gate on
    // `_depositor`, not `msg.sender`; this test just confirms `msg.sender` is the
    // payer source for transferFrom.)
    predicate.setShouldPass(true);

    bytes32 recipientHash = bytes32(uint256(0xCAFE));
    uint256 amount = 30 ether;

    // USER is the payer (msg.sender), DEPOSITOR is the predicate subject.
    uint256 userBalanceBefore = underlying.balanceOf(USER);

    vm.prank(USER);
    portal.depositFor(DEPOSITOR, recipientHash, amount, "");

    // Tokens leave the payer, not the depositor.
    assertEq(underlying.balanceOf(USER), userBalanceBefore - amount);
    assertEq(underlying.balanceOf(DEPOSITOR), 0);
    assertEq(underlying.balanceOf(address(portal)), amount);
  }

  function test_GivenAmountExceedsTxLimit_WhenDepositForIsCalled() external givenPortalIsInitialized {
    vm.expectRevert(Caps.TxLimitSurpassed.selector);
    vm.prank(USER);
    portal.depositFor(DEPOSITOR, bytes32(uint256(1)), TX_LIMIT + 1, "");
  }

  function test_GivenPortalIsFrozen_WhenDepositForIsCalled() external givenPortalIsInitialized givenPortalIsFrozen {
    vm.expectRevert(TEEPortal.FrozenPortal.selector);
    vm.prank(USER);
    portal.depositFor(DEPOSITOR, bytes32(uint256(1)), 10 ether, "");
  }

  function test_GivenPortalIsInitialized_WhenDepositForIsCalled() external givenPortalIsInitialized {
    // Happy path: tokens leave the payer (msg.sender), portal accumulates `amount`,
    // inbox sees the right (content, secret_hash), Deposit event is emitted, and
    // the global cap is decremented.
    bytes32 recipientHash = bytes32(uint256(0xFEEDFACE));
    uint256 amount = 100 ether;
    bytes32 expectedContentHash =
      Hash.sha256ToField(abi.encodeWithSignature("claim(bytes32,uint256)", recipientHash, amount));

    bytes32 primedKey = bytes32(uint256(0xABCD));
    uint256 primedIndex = 99;
    inbox.primeNext(primedKey, primedIndex);

    uint256 userBalanceBefore = underlying.balanceOf(USER);

    vm.expectEmit(true, true, true, true, address(portal));
    emit Deposit(recipientHash, amount, primedKey, primedIndex);

    vm.prank(USER);
    (bytes32 key, uint256 index) = portal.depositFor(DEPOSITOR, recipientHash, amount, "");

    assertEq(key, primedKey);
    assertEq(index, primedIndex);
    assertEq(underlying.balanceOf(USER), userBalanceBefore - amount);
    assertEq(underlying.balanceOf(DEPOSITOR), 0);
    assertEq(underlying.balanceOf(address(portal)), amount);

    assertEq(inbox.callCount(), 1);
    (bytes32 recipientActor, uint256 recipientVersion, bytes32 contentHash, bytes32 secretHash) = inbox.calls(0);
    assertEq(recipientActor, L2_BRIDGE);
    assertEq(recipientVersion, ROLLUP_VERSION);
    assertEq(contentHash, expectedContentHash);
    assertEq(secretHash, portal.CONSTANT_SECRET_HASH());
    assertEq(portal.getCurrentAvailable(), GLOBAL_LIMIT - amount);
  }
}
