// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";
import {OxidePortalBase} from "@test/core/OxidePortalBase.t.sol";
import {Errors} from "@core/lib/Errors.sol";

/// @notice FPC funding fee skim behavior: a portal constructed with a non-zero FPC funder skims the constant fee on
///         deposits and withdrawals. The zero-funder (skim-off) behavior is covered by every other portal test.
contract OxidePortalFpcSkimTest is OxidePortalBase {
  address internal constant FPC_FUNDER = address(0xF9C);

  /// @dev Construct the fixture portal with a live funder; everything else identical to the base fixture.
  function _fpcFunder() internal pure override returns (address) {
    return FPC_FUNDER;
  }

  function test_GivenLiveFunder_WhenDepositIsCalled_ItSkimsAndCreditsNet() external givenPortalIsInitialized {
    bytes32 recipientCommitment = bytes32(uint256(0xDEADBEEF));
    uint256 amount = 100 ether;
    uint256 fee = portal.FPC_FUNDING_FEE();
    uint256 net = amount - fee;
    bytes32 expectedContentHash = Hash.sha256ToField(abi.encodeWithSignature("deposit(uint256)", net));
    inbox.primeNext(bytes32(uint256(0x1234)), 42);

    vm.expectEmit(true, true, true, true, address(portal));
    emit Deposit(recipientCommitment, net, bytes32(uint256(0x1234)), 42);

    vm.prank(USER);
    portal.deposit(recipientCommitment, amount);

    // Escrow equals the credited (net) amount; the fee moved to the funder.
    assertEq(underlying.balanceOf(address(portal)), net);
    assertEq(underlying.balanceOf(FPC_FUNDER), fee);
    (,, bytes32 contentHash,) = inbox.calls(0);
    assertEq(contentHash, expectedContentHash);
    // Caps are marked on the gross amount.
    assertEq(portal.getCurrentAvailable(), GLOBAL_LIMIT - amount);
  }

  function test_GivenAmountAtOrBelowFee_WhenDepositIsCalled_ItReverts() external givenPortalIsInitialized {
    uint256 fee = portal.FPC_FUNDING_FEE();
    vm.expectRevert(Errors.OxidePortal__DepositBelowFpcFee.selector);
    vm.prank(USER);
    portal.deposit(bytes32(uint256(1)), fee);
  }

  function test_GivenLiveFunder_WhenWithdrawIsCalled_ItSkimsFromRecipient()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-skim")
  {
    WithdrawParams memory p = _defaultWithdrawParams();
    uint256 fee = portal.FPC_FUNDING_FEE();
    bytes32[] memory path = _dummyPath();
    underlying.mint(address(portal), p.amount);
    uint256 recipientBefore = underlying.balanceOf(p.recipient);
    bytes memory sig = _signTee(teePk, _finalDigest(p));

    vm.expectEmit(true, true, true, true, address(portal));
    emit WithdrawFromAztec(p.recipient, p.amount - fee);

    _withdraw(p, path, sig);

    assertEq(underlying.balanceOf(p.recipient), recipientBefore + p.amount - fee);
    assertEq(underlying.balanceOf(FPC_FUNDER), fee);
    assertEq(underlying.balanceOf(address(portal)), 0);
  }

  function test_GivenNetAtOrBelowFee_WhenWithdrawIsCalled_ItSkipsSkimAndFinalizes()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-skim-small")
  {
    // A withdrawal whose net does not exceed the fee must still finalize — the burn is spent on L2, so a revert
    // would permanently brick it. The skim is skipped rather than reverting; the recipient receives the full net.
    WithdrawParams memory p = _defaultWithdrawParams();
    p.amount = portal.FPC_FUNDING_FEE();
    p.withdrawalId = bytes32(uint256(0xF00));
    bytes32[] memory path = _dummyPath();
    underlying.mint(address(portal), p.amount);
    uint256 recipientBefore = underlying.balanceOf(p.recipient);
    bytes memory sig = _signTee(teePk, _finalDigest(p));

    vm.expectEmit(true, true, true, true, address(portal));
    emit WithdrawFromAztec(p.recipient, p.amount);

    _withdraw(p, path, sig);

    assertEq(underlying.balanceOf(p.recipient), recipientBefore + p.amount);
    assertEq(underlying.balanceOf(FPC_FUNDER), 0);
  }
}
