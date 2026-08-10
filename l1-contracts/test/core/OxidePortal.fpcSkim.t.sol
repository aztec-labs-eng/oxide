// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {OxidePortal} from "@core/OxidePortal.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {IVerifier} from "@aztec/core/interfaces/IVerifier.sol";
import {IRegistry} from "@aztec/governance/interfaces/IRegistry.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";
import {OxidePortalBase} from "@test/core/OxidePortalBase.t.sol";
import {Errors} from "@core/lib/Errors.sol";

/// @notice FPC funding fee skim behavior: a portal constructed with a non-zero FPC funder skims the constant fee on
///         deposits and withdrawals. The zero-funder (skim-off) behavior is covered by every other portal test.
contract OxidePortalFpcSkimTest is OxidePortalBase {
  address internal constant FPC_FUNDER = address(0xF9C);

  function setUp() public override {
    super.setUp();
    // Redeploy the portal with a live FPC funder; everything else identical to the base fixture.
    portal = new OxidePortal(
      OWNER,
      address(pool),
      certManager,
      nitroValidator,
      IERC20(address(underlying)),
      IRegistry(address(registry)),
      ROLLUP_VERSION,
      OxidePortal.RefundVerifiers({
        frozenNotes: IVerifier(address(frozenNotesRefundVerifier)),
        frozenDeposit: IVerifier(address(frozenDepositRefundVerifier)),
        unprocessedDeposit: IVerifier(address(unprocessedDepositRefundVerifier))
      }),
      RATE,
      GLOBAL_LIMIT,
      FPC_FUNDER
    );
    // The base fixture's USER approval targets the base portal; re-approve the redeployed one.
    vm.prank(USER);
    underlying.approve(address(portal), type(uint256).max);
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

  function test_GivenNetAtOrBelowFee_WhenWithdrawIsCalled_ItReverts()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-skim-small")
  {
    WithdrawParams memory p = _defaultWithdrawParams();
    p.amount = portal.FPC_FUNDING_FEE();
    p.withdrawalId = bytes32(uint256(0xF00));
    bytes32[] memory path = _dummyPath();
    underlying.mint(address(portal), p.amount);
    bytes memory sig = _signTee(teePk, _finalDigest(p));

    vm.expectRevert(Errors.OxidePortal__WithdrawalBelowFpcFee.selector);
    _withdraw(p, path, sig);
  }
}
