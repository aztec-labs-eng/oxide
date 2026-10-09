// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {TestERC20} from "@aztec/mock/TestERC20.sol";
import {IVerifier} from "@aztec/core/interfaces/IVerifier.sol";
import {IRegistry} from "@aztec/governance/interfaces/IRegistry.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {DepositSIPA} from "@periphery/DepositSIPA.sol";
import {RegistrationSIPA} from "@periphery/RegistrationSIPA.sol";
import {ForwardingTable} from "@periphery/ForwardingTable.sol";
import {TableSIPABase} from "@periphery/TableSIPABase.sol";
import {IForwardingTable} from "@periphery/interfaces/IForwardingTable.sol";
import {INameRegistry} from "@periphery/interfaces/INameRegistry.sol";
import {OxidePortal} from "@core/OxidePortal.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {Errors as CoreErrors} from "@core/lib/Errors.sol";

import {DEPOSIT_TIP} from "@test/helpers/SIPAConstants.sol";
import {OxidePortalBase} from "@test/core/OxidePortalBase.t.sol";
import {Errors} from "@periphery/Errors.sol";

contract DepositSIPASweepTest is OxidePortalBase {
  address internal relayer = makeAddr("relayer");
  bytes32 internal constant RECIPIENT_HASH = keccak256("recipient");
  uint256 internal constant DEPOSIT_AMOUNT = 100 ether;
  uint128 internal constant PROTOCOL_FEE = 0.1 ether;

  event Sweep(address indexed token, address indexed portal, uint256 index, uint256 amount);

  function test_sweepPaysTheTipToTheRelayerAndBridgesTheRest() external {
    DepositSIPA sipa = _sipa();
    underlying.mint(address(sipa), DEPOSIT_AMOUNT);
    uint256 portalBefore = underlying.balanceOf(address(portal));

    vm.expectEmit(true, true, false, false, address(sipa));
    emit Sweep(address(underlying), address(portal), 0, 0);
    sipa.sweep(address(underlying), relayer, _depositIntent(), "");

    assertEq(underlying.balanceOf(address(portal)) - portalBefore, DEPOSIT_AMOUNT - DEPOSIT_TIP);
    assertEq(underlying.balanceOf(relayer), DEPOSIT_TIP);
    assertEq(underlying.balanceOf(address(sipa)), 0, "the SIPA must keep nothing");
    assertEq(underlying.balanceOf(FEE_BENEFICIARY), 0, "a zero fee pays the beneficiary nothing");
  }

  function test_sweepPaysTheRowFeeToTheTableBeneficiary() external {
    _setRow(DEPOSIT_TIP, PROTOCOL_FEE);
    DepositSIPA sipa = _sipa();
    underlying.mint(address(sipa), DEPOSIT_AMOUNT);
    uint256 portalBefore = underlying.balanceOf(address(portal));

    sipa.sweep(address(underlying), relayer, _depositIntent(), "");

    assertEq(underlying.balanceOf(address(portal)) - portalBefore, DEPOSIT_AMOUNT - DEPOSIT_TIP - PROTOCOL_FEE);
    assertEq(underlying.balanceOf(relayer), DEPOSIT_TIP);
    assertEq(underlying.balanceOf(FEE_BENEFICIARY), PROTOCOL_FEE);
    assertEq(underlying.balanceOf(address(sipa)), 0);
  }

  function test_revertsWhenTheBalanceIsBelowTheTipAndFee() external {
    _setRow(DEPOSIT_TIP, PROTOCOL_FEE);
    DepositSIPA sipa = _sipa();
    uint256 fees = DEPOSIT_TIP + PROTOCOL_FEE;
    underlying.mint(address(sipa), fees - 1);

    vm.expectRevert(abi.encodeWithSelector(Errors.SIPA__SweepBelowFees.selector, fees - 1, fees));
    sipa.sweep(address(underlying), relayer, _depositIntent(), "");
  }

  function test_revertsWhenTheBalanceEqualsTheTipAndFee() external {
    _setRow(DEPOSIT_TIP, PROTOCOL_FEE);
    DepositSIPA sipa = _sipa();
    uint256 fees = DEPOSIT_TIP + PROTOCOL_FEE;
    underlying.mint(address(sipa), fees);

    vm.expectRevert(abi.encodeWithSelector(Errors.SIPA__SweepBelowFees.selector, fees, fees));
    sipa.sweep(address(underlying), relayer, _depositIntent(), "");
    assertEq(underlying.balanceOf(address(sipa)), fees, "the funds stay in the SIPA");
  }

  function test_aBalanceOneWeiAboveTheTipBridgesOneWei() external {
    DepositSIPA sipa = _sipa();
    underlying.mint(address(sipa), DEPOSIT_TIP + 1);
    uint256 portalBefore = underlying.balanceOf(address(portal));

    sipa.sweep(address(underlying), relayer, _depositIntent(), "");

    assertEq(underlying.balanceOf(address(portal)) - portalBefore, 1);
    assertEq(underlying.balanceOf(relayer), DEPOSIT_TIP);
  }

  function test_aTokenWithNoRowStaysInTheSIPA() external {
    DepositSIPA sipa = _sipa();
    TestERC20 other = new TestERC20("Other", "OTH", address(this));
    other.mint(address(sipa), DEPOSIT_AMOUNT);
    underlying.mint(address(sipa), DEPOSIT_AMOUNT);
    uint256 portalBefore = underlying.balanceOf(address(portal));

    vm.expectRevert(abi.encodeWithSelector(Errors.ForwardingTable__TokenNotListed.selector, address(other)));
    sipa.sweep(address(other), relayer, _depositIntent(), "");

    assertEq(underlying.balanceOf(address(portal)), portalBefore, "nothing bridged");
    assertEq(other.balanceOf(address(sipa)), DEPOSIT_AMOUNT, "the unlisted token stays for recovery");
    assertEq(underlying.balanceOf(address(sipa)), DEPOSIT_AMOUNT, "the underlying is untouched");
  }

  function test_fundsSentBeforeTheTokenIsListedSweepOnceItIsListed() external {
    TestERC20 other = new TestERC20("Other", "OTH", address(this));
    OxidePortal otherPortal = _buildPortal(address(other));
    DepositSIPA sipa = _sipa();
    other.mint(address(sipa), DEPOSIT_AMOUNT);

    vm.expectRevert(abi.encodeWithSelector(Errors.ForwardingTable__TokenNotListed.selector, address(other)));
    sipa.sweep(address(other), relayer, _depositIntent(), "");

    vm.prank(OWNER);
    forwardingTable.setRow(address(other), IOxidePortal(address(otherPortal)), DEPOSIT_TIP, 0);
    sipa.sweep(address(other), relayer, _depositIntent(), "");

    assertEq(other.balanceOf(address(otherPortal)), DEPOSIT_AMOUNT - DEPOSIT_TIP);
    assertEq(other.balanceOf(relayer), DEPOSIT_TIP);
  }

  function test_oneSIPASweepsEveryListedTokenIntoItsOwnPortal() external {
    TestERC20 other = new TestERC20("Other", "OTH", address(this));
    OxidePortal otherPortal = _buildPortal(address(other));
    uint128 otherTip = 3e5;
    vm.prank(OWNER);
    forwardingTable.setRow(address(other), IOxidePortal(address(otherPortal)), otherTip, 0);
    DepositSIPA sipa = _sipa();
    underlying.mint(address(sipa), DEPOSIT_AMOUNT);
    other.mint(address(sipa), DEPOSIT_AMOUNT);
    uint256 portalBefore = underlying.balanceOf(address(portal));

    vm.expectEmit(true, true, false, false, address(sipa));
    emit Sweep(address(other), address(otherPortal), 0, 0);
    sipa.sweep(address(other), relayer, _depositIntent(), "");
    sipa.sweep(address(underlying), relayer, _depositIntent(), "");

    assertEq(other.balanceOf(address(otherPortal)), DEPOSIT_AMOUNT - otherTip);
    assertEq(other.balanceOf(relayer), otherTip);
    assertEq(underlying.balanceOf(address(portal)) - portalBefore, DEPOSIT_AMOUNT - DEPOSIT_TIP);
    assertEq(underlying.balanceOf(relayer), DEPOSIT_TIP);
  }

  function test_aResweepableSIPASweepsAgainAfterMoreFundsArrive() external {
    DepositSIPA sipa = _sipa();
    underlying.mint(address(sipa), DEPOSIT_AMOUNT);
    sipa.sweep(address(underlying), relayer, _depositIntent(), "");
    underlying.mint(address(sipa), DEPOSIT_AMOUNT);
    uint256 portalBefore = underlying.balanceOf(address(portal));

    sipa.sweep(address(underlying), relayer, _depositIntent(), "");

    assertEq(underlying.balanceOf(address(portal)) - portalBefore, DEPOSIT_AMOUNT - DEPOSIT_TIP);
    assertEq(underlying.balanceOf(relayer), 2 * DEPOSIT_TIP);
  }

  function test_aNonResweepableSIPASweepsOnlyOnce() external {
    DepositSIPA sipa = _sipaWith(forwardingTable, ROLLUP_VERSION, false);
    underlying.mint(address(sipa), DEPOSIT_AMOUNT);
    sipa.sweep(address(underlying), relayer, _depositIntent(), "");
    underlying.mint(address(sipa), DEPOSIT_AMOUNT);

    vm.expectRevert(Errors.SIPA__AlreadySwept.selector);
    sipa.sweep(address(underlying), relayer, _depositIntent(), "");
  }

  function test_aRowChangeAppliesToFundsAlreadyWaiting() external {
    DepositSIPA sipa = _sipa();
    underlying.mint(address(sipa), DEPOSIT_AMOUNT);
    uint128 newTip = 1 ether;
    _setRow(newTip, PROTOCOL_FEE);

    sipa.sweep(address(underlying), relayer, _depositIntent(), "");

    assertEq(underlying.balanceOf(relayer), newTip);
    assertEq(underlying.balanceOf(FEE_BENEFICIARY), PROTOCOL_FEE);
  }

  function test_aRowRepointedToANewPortalSendsWaitingFundsThere() external {
    DepositSIPA sipa = _sipa();
    underlying.mint(address(sipa), DEPOSIT_AMOUNT);
    OxidePortal newPortal = _portalWithCaps(TX_AMOUNT_CAP, RATE, GLOBAL_LIMIT - 1);
    vm.prank(OWNER);
    forwardingTable.setRow(address(underlying), IOxidePortal(address(newPortal)), DEPOSIT_TIP, 0);

    sipa.sweep(address(underlying), relayer, _depositIntent(), "");

    assertEq(underlying.balanceOf(address(newPortal)), DEPOSIT_AMOUNT - DEPOSIT_TIP);
  }

  function test_aRemovedRowLeavesTheFundsInTheSIPA() external {
    DepositSIPA sipa = _sipa();
    underlying.mint(address(sipa), DEPOSIT_AMOUNT);
    vm.prank(OWNER);
    forwardingTable.removeRow(address(underlying));

    vm.expectRevert(abi.encodeWithSelector(Errors.ForwardingTable__TokenNotListed.selector, address(underlying)));
    sipa.sweep(address(underlying), relayer, _depositIntent(), "");
    assertEq(underlying.balanceOf(address(sipa)), DEPOSIT_AMOUNT);
  }

  function test_aFrozenPortalLeavesTheFundsInTheSIPA() external {
    DepositSIPA sipa = _sipa();
    underlying.mint(address(sipa), DEPOSIT_AMOUNT);
    _freeze();

    vm.expectRevert(CoreErrors.OxidePortal__FrozenPortal.selector);
    sipa.sweep(address(underlying), relayer, _depositIntent(), "");
    assertEq(underlying.balanceOf(address(sipa)), DEPOSIT_AMOUNT);
  }

  function test_aFullGlobalBucketLeavesTheFundsInTheSIPA() external {
    OxidePortal smallPortal = _portalWithCaps(TX_AMOUNT_CAP, 0, 10 ether);
    vm.prank(OWNER);
    forwardingTable.setRow(address(underlying), IOxidePortal(address(smallPortal)), DEPOSIT_TIP, 0);
    DepositSIPA sipa = _sipa();
    underlying.mint(address(sipa), DEPOSIT_AMOUNT);

    vm.expectRevert(CoreErrors.Caps__GlobalLimitSurpassed.selector);
    sipa.sweep(address(underlying), relayer, _depositIntent(), "");
    assertEq(underlying.balanceOf(address(sipa)), DEPOSIT_AMOUNT);
  }

  function test_aBalanceAboveTheTxCapIsSweptInChunks() external {
    _setRow(DEPOSIT_TIP, PROTOCOL_FEE);
    DepositSIPA sipa = _sipa();
    uint256 fees = DEPOSIT_TIP + PROTOCOL_FEE;
    uint256 rest = 100 ether;
    uint256 funded = uint256(TX_AMOUNT_CAP) + fees + rest;
    underlying.mint(address(sipa), funded);
    uint256 portalBefore = underlying.balanceOf(address(portal));

    sipa.sweep(address(underlying), relayer, _depositIntent(), "");

    assertEq(underlying.balanceOf(address(portal)) - portalBefore, TX_AMOUNT_CAP, "the first chunk is the cap");
    assertEq(underlying.balanceOf(address(sipa)), rest, "the rest waits for the next sweep");

    sipa.sweep(address(underlying), relayer, _depositIntent(), "");

    assertEq(underlying.balanceOf(address(portal)) - portalBefore, TX_AMOUNT_CAP + rest - fees);
    assertEq(underlying.balanceOf(relayer), 2 * DEPOSIT_TIP, "each chunk pays its own tip");
    assertEq(underlying.balanceOf(FEE_BENEFICIARY), 2 * PROTOCOL_FEE, "each chunk pays its own fee");
    assertEq(underlying.balanceOf(address(sipa)), 0);
  }

  function test_aRemainderNotAboveTheFeesStaysAfterAPartialSweep() external {
    DepositSIPA sipa = _sipa();
    uint256 funded = uint256(TX_AMOUNT_CAP) + DEPOSIT_TIP + DEPOSIT_TIP;
    underlying.mint(address(sipa), funded);
    sipa.sweep(address(underlying), relayer, _depositIntent(), "");
    assertEq(underlying.balanceOf(address(sipa)), DEPOSIT_TIP);

    vm.expectRevert(abi.encodeWithSelector(Errors.SIPA__SweepBelowFees.selector, DEPOSIT_TIP, DEPOSIT_TIP));
    sipa.sweep(address(underlying), relayer, _depositIntent(), "");
    assertEq(underlying.balanceOf(address(sipa)), DEPOSIT_TIP, "the remainder stays for recovery or a top-up");
  }

  function test_aNonResweepableSIPADoesNotSweepPartially() external {
    DepositSIPA sipa = _sipaWith(forwardingTable, ROLLUP_VERSION, false);
    uint256 funded = uint256(TX_AMOUNT_CAP) + DEPOSIT_TIP + 1;
    underlying.mint(address(sipa), funded);

    vm.expectRevert(CoreErrors.Caps__TxLimitSurpassed.selector);
    sipa.sweep(address(underlying), relayer, _depositIntent(), "");
    assertEq(underlying.balanceOf(address(sipa)), funded);
    assertFalse(sipa.swept());
  }

  function test_revertsWhenTheTableIsForAnotherRollupVersion() external {
    DepositSIPA sipa = _sipaWith(forwardingTable, ROLLUP_VERSION + 1, true);
    underlying.mint(address(sipa), DEPOSIT_AMOUNT);

    vm.expectRevert(Errors.SIPA__RollupVersionMismatch.selector);
    sipa.sweep(address(underlying), relayer, _depositIntent(), "");
  }

  function test_revertsWhenTheIntentDataDoesNotMatch() external {
    DepositSIPA sipa = _sipa();
    underlying.mint(address(sipa), DEPOSIT_AMOUNT);

    vm.expectRevert(Errors.SIPA__IntentDataMismatch.selector);
    sipa.sweep(address(underlying), relayer, abi.encode(keccak256("other")), "");
  }

  function test_theCloneReportsItsTable() external {
    DepositSIPA sipa = _sipa();
    assertEq(address(sipa.forwardingTable()), address(forwardingTable));
    assertTrue(sipa.isTableBased());
  }

  function test_theImplementationCannotSweep() external {
    vm.expectRevert(Errors.SIPA__NotClone.selector);
    depositSIPAImplementation.sweep(address(underlying), relayer, _depositIntent(), "");
  }

  function test_aRegistrationImplementationRefusesAZeroFee() external {
    vm.expectRevert(Errors.SIPA__ZeroDepositFee.selector);
    new RegistrationSIPA(IOxidePortal(address(portal)), INameRegistry(address(nameRegistry)), 0);
  }

  function test_aRegistrationImplementationRefusesAZeroNameRegistry() external {
    vm.expectRevert(Errors.RegistrationSIPA__ZeroNameRegistry.selector);
    new RegistrationSIPA(IOxidePortal(address(portal)), INameRegistry(address(0)), DEPOSIT_TIP);
  }

  function _setRow(uint128 _tip, uint128 _fee) internal {
    vm.prank(OWNER);
    forwardingTable.setRow(address(underlying), IOxidePortal(address(portal)), _tip, _fee);
  }

  function _portalWithCaps(uint128 _txAmountCap, uint256 _rate, uint256 _globalLimit) internal returns (OxidePortal) {
    return new OxidePortal(
      teeRegistry,
      IERC20(address(underlying)),
      IRegistry(address(registry)),
      ROLLUP_VERSION,
      OxidePortal.RefundVerifiers({
        frozenNotes: IVerifier(address(frozenNotesRefundVerifier)),
        frozenDeposit: IVerifier(address(frozenDepositRefundVerifier)),
        unprocessedDeposit: IVerifier(address(unprocessedDepositRefundVerifier))
      }),
      _txAmountCap,
      _rate,
      _globalLimit
    );
  }

  function _depositIntent() internal pure returns (bytes memory) {
    return abi.encode(RECIPIENT_HASH);
  }

  function _sipa() internal returns (DepositSIPA) {
    return _sipaWith(forwardingTable, ROLLUP_VERSION, true);
  }

  function _sipaWith(IForwardingTable _table, uint256 _rollupVersion, bool _resweepable)
    internal
    returns (DepositSIPA)
  {
    return DepositSIPA(
      sipaFactory.deploySIPA(
        address(depositSIPAImplementation),
        _table,
        keccak256(_depositIntent()),
        _recoveryCommitment("recovery"),
        _rollupVersion,
        _resweepable
      )
    );
  }
}
