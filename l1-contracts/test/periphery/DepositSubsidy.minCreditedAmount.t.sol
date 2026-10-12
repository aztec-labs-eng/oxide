// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {DepositSubsidy} from "@periphery/DepositSubsidy.sol";
import {SIPABase} from "@periphery/SIPABase.sol";
import {AggregatorV3Interface} from "@periphery/interfaces/AggregatorV3Interface.sol";
import {ISIPA} from "@periphery/interfaces/ISIPA.sol";

import {MockV3Aggregator} from "@test/mocks/MockV3Aggregator.sol";
import {SweepGasFixture} from "@test/periphery/SweepGasFixture.sol";
import {DEPOSIT_SWEEP_TIP} from "@test/helpers/ForwardingTableFixture.sol";

contract DepositSubsidyMinCreditedAmountTest is SweepGasFixture {
  uint256 internal constant DEPOSIT = 100 ether;

  DepositSubsidy internal sm;

  function setUp() public virtual override {
    super.setUp();
    MockV3Aggregator feed = new MockV3Aggregator(8, PRICED_FEED_ANSWER);
    sm = new DepositSubsidy(OWNER, address(portal), AggregatorV3Interface(address(feed)), sipaFactory);
    underlying.mint(address(sm), 1_000_000 ether);
    vm.fee(PRICED_BASEFEE);
    vm.txGasPrice(PRICED_BASEFEE);
    _setMinCreditedAmount(0);
  }

  function test_GivenACreditBelowTheMinimum_WhenSweepForSubsidy_ThenTheSweepLandsWithoutASubsidy() external {
    bytes memory cd = _sweepCd(_fundedSIPA("below"), _depositIntent("below"));
    uint256 credited = _creditedBy(cd);
    _setMinCreditedAmount(credited + 1);

    _assertLandsUnpaid(cd, credited);
  }

  function test_GivenACreditAtTheMinimum_WhenSweepForSubsidy_ThenItIsPaidAsWithoutAMinimum() external {
    bytes memory cd = _sweepCd(_fundedSIPA("at"), _depositIntent("at"));
    _assertPaidAsWithoutAMinimum(cd, 0);
  }

  function test_GivenACreditAboveTheMinimum_WhenSweepForSubsidy_ThenItIsPaidAsWithoutAMinimum() external {
    bytes memory cd = _sweepCd(_fundedSIPA("above"), _depositIntent("above"));
    _assertPaidAsWithoutAMinimum(cd, 1);
  }

  function test_GivenACreditBelowTheMinimum_WhenDeployAndSweep_ThenTheSweepLandsWithoutASubsidy() external {
    bytes memory cd = _deployCd(_fundedPrediction("deployBelow"));
    uint256 credited = _creditedBy(cd);
    _setMinCreditedAmount(credited + 1);

    _assertLandsUnpaid(cd, credited);
  }

  function test_GivenACreditAtTheMinimum_WhenDeployAndSweep_ThenItIsPaidAsWithoutAMinimum() external {
    _assertPaidAsWithoutAMinimum(_deployCd(_fundedPrediction("deployAt")), 0);
  }

  function test_GivenACreditAboveTheMinimum_WhenDeployAndSweep_ThenItIsPaidAsWithoutAMinimum() external {
    _assertPaidAsWithoutAMinimum(_deployCd(_fundedPrediction("deployAbove")), 1);
  }

  function test_GivenADeposit_ThenTheMeasuredCreditIsWhatThePortalCredits() external {
    bytes memory cd = _sweepCd(_fundedSIPA("credit"), _depositIntent("credit"));
    assertEq(_creditedBy(cd), DEPOSIT - DEPOSIT_SWEEP_TIP, "the portal delta is the credit");
  }

  function _assertPaidAsWithoutAMinimum(bytes memory _cd, uint256 _margin) internal {
    uint256 credited = _creditedBy(_cd);
    uint256 snapshot = vm.snapshotState();
    _setMinCreditedAmount(0);
    uint256 unbounded = _submit(_cd);
    vm.revertToState(snapshot);

    _setMinCreditedAmount(credited - _margin);
    uint256 subsidy = _submit(_cd);

    assertGt(subsidy, 0, "a credit that meets the minimum must be paid");
    assertEq(subsidy, unbounded, "a credit that meets the minimum must be paid as if there were no minimum");
  }

  function _assertLandsUnpaid(bytes memory _cd, uint256 _credited) internal {
    uint256 portalBefore = underlying.balanceOf(address(portal));
    uint256 relayerBefore = underlying.balanceOf(relayer);
    uint256 budgetBefore = underlying.balanceOf(address(sm));

    uint256 subsidy = _submit(_cd);

    assertEq(subsidy, 0, "a credit under the minimum must not be subsidized");
    assertEq(underlying.balanceOf(address(portal)) - portalBefore, _credited, "the deposit still bridged");
    assertEq(underlying.balanceOf(relayer) - relayerBefore, DEPOSIT_SWEEP_TIP, "the relayer keeps the fee");
    assertEq(underlying.balanceOf(address(sm)), budgetBefore, "the budget is untouched");
  }

  function _creditedBy(bytes memory _cd) internal returns (uint256 credited) {
    uint256 snapshot = vm.snapshotState();
    uint256 before = underlying.balanceOf(address(portal));
    _submit(_cd);
    credited = underlying.balanceOf(address(portal)) - before;
    vm.revertToState(snapshot);
  }

  function _setMinCreditedAmount(uint256 _minCreditedAmount) internal {
    vm.prank(OWNER);
    sm.setDepositConfig(PRICED_MIN_PROFIT, type(uint128).max, PRICED_MIN_PROFIT, uint128(_minCreditedAmount), 0);
  }

  function _submit(bytes memory _callData) internal returns (uint256 quote) {
    vm.prank(relayer);
    (bool ok, bytes memory ret) = address(sm).call(_callData);
    require(ok, "sweep reverted");
    quote = abi.decode(ret, (uint256));
  }

  function _depositIntent(bytes32 _salt) internal pure returns (bytes memory) {
    return abi.encode(_field(_salt));
  }

  function _fundedSIPA(bytes32 _salt) internal returns (address sipa) {
    sipa = sipaFactory.deploySIPA(
      address(depositSIPAImplementation),
      keccak256(_depositIntent(_salt)),
      _recoveryCommitment("recovery"),
      ROLLUP_VERSION,
      true,
      forwardingTable
    );
    underlying.mint(sipa, DEPOSIT);
  }

  function _fundedPrediction(bytes32 _salt) internal returns (bytes memory intent) {
    intent = _depositIntent(_salt);
    address sipa = sipaFactory.predictSIPA(
      address(depositSIPAImplementation),
      keccak256(intent),
      _recoveryCommitment("recovery"),
      ROLLUP_VERSION,
      true,
      forwardingTable
    );
    underlying.mint(sipa, DEPOSIT);
  }

  function _sweepCd(address _sipa, bytes memory _intentData) internal view returns (bytes memory) {
    return abi.encodeCall(DepositSubsidy.sweepForSubsidy, (ISIPA(_sipa), address(underlying), relayer, _intentData, ""));
  }

  function _deployCd(bytes memory _intentData) internal view returns (bytes memory) {
    return abi.encodeCall(
      DepositSubsidy.deployAndSweepForSubsidy,
      (
        forwardingTable,
        SIPABase.Intent.Deposit,
        _recoveryCommitment("recovery"),
        true,
        address(underlying),
        relayer,
        _intentData,
        ""
      )
    );
  }
}
