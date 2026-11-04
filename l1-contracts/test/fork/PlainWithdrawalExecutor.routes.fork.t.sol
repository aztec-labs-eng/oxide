// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {console2} from "forge-std/console2.sol";
import {stdError} from "forge-std/StdError.sol";
import {StdStorage, stdStorage} from "forge-std/StdStorage.sol";
import {OxidePortal} from "@core/OxidePortal.sol";
import {IExecutor} from "@core/interfaces/IExecutor.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {Errors} from "@periphery/Errors.sol";
import {PlainWithdrawalExecutor, LITE_PSM_USDC} from "@periphery/PlainWithdrawalExecutor.sol";
import {PlainWithdrawalSubsidy} from "@periphery/PlainWithdrawalSubsidy.sol";
import {DAI, USDC, USDT, THREE_POOL} from "@periphery/ThreePoolLib.sol";
import {AggregatorV3Interface} from "@periphery/interfaces/AggregatorV3Interface.sol";
import {OxidePortalBase} from "@test/core/OxidePortalBase.t.sol";
import {MainnetForkFixture} from "@test/fork/MainnetForkFixture.sol";
import {PlainWithdrawalExecutorHelpers} from "@test/periphery/PlainWithdrawalExecutorTestBase.sol";

contract PlainWithdrawalExecutorRoutesForkTest is MainnetForkFixture, PlainWithdrawalExecutorHelpers {
  using stdStorage for StdStorage;

  AggregatorV3Interface internal constant CHAINLINK_ETH_USD =
    AggregatorV3Interface(0x5f4eC3Df9cbd43714FE2740f5E3616155c5b8419);

  uint256 internal constant AMOUNT = 2500e18;
  uint256 internal constant FEE = 1e18;
  uint256 internal constant TIP = 5e18;
  uint256 internal constant SWAPPED = AMOUNT - FEE - TIP;
  uint256 internal constant DUST = 456_789_012_345;
  uint256 internal constant TO_18 = 1e12;
  uint256 internal constant HALTED = type(uint256).max;

  uint256 internal constant USDC_MIN_OUT = SWAPPED / TO_18;
  uint256 internal constant USDT_MIN_OUT = 2460e6;
  uint256 internal constant USDT_OUT_BAND_HIGH = 2520e6;
  uint256 internal constant USDT_MIN_OUT_TOO_HIGH = 2520e6;

  uint256 internal constant DAI_GAS_CEILING = 385_000;
  uint256 internal constant USDC_GAS_CEILING = 456_000;
  uint256 internal constant USDT_GAS_CEILING = 554_000;

  OxidePortal internal daiPortal;
  PlainWithdrawalExecutor internal executor;
  PlainWithdrawalSubsidy internal subsidy;

  address internal relayer = makeAddr("relayer");
  address internal recipient = makeAddr("recipient");
  address internal feeBeneficiary = makeAddr("feeBeneficiary");
  address internal recoveryRecipient = makeAddr("recoveryRecipient");

  function setUp() public override(OxidePortalBase) {
    _selectMainnetFork();
    super.setUp();
    _registerSigner();

    daiPortal = _buildPortal(address(DAI));
    executor = new PlainWithdrawalExecutor(address(daiPortal), FEE, feeBeneficiary, OWNER, CHAINLINK_ETH_USD);
    subsidy = executor.SUBSIDY();
    vm.prank(OWNER);
    subsidy.setFlowPricing(
      IExecutor.Flow.Withdrawal, PlainWithdrawalSubsidy.FlowPricing({startPriceWei: 0, maxSubsidy: 10e18})
    );
    deal(address(DAI), address(subsidy), 1000e18);
    deal(address(DAI), feeBeneficiary, 1);
    deal(address(DAI), relayer, 1);
    vm.txGasPrice(block.basefee + 1 gwei);
  }

  function test_GivenTheDaiPayload_WhenRelayed_ThenTheRecipientGetsTheDai() external {
    uint256 gasUsed = _relay(_daiPayload(recipient, TIP), AMOUNT);
    console2.log("fork: plain withdrawal executor, DAI payout, portal withdraw gas:", gasUsed);

    assertEq(DAI.balanceOf(recipient), SWAPPED);
    assertLe(gasUsed, DAI_GAS_CEILING);
    _assertFeeTipAndSubsidyPaid();
  }

  function test_GivenTheUsdcPayload_WhenRelayed_ThenTheRecipientGetsAtLeastTheMinOutInUsdc() external {
    uint256 gasUsed = _relay(_stablecoinPayload(recipient, TIP, address(USDC), USDC_MIN_OUT), AMOUNT);
    console2.log("fork: plain withdrawal executor, USDC payout, portal withdraw gas:", gasUsed);

    assertEq(USDC.balanceOf(recipient), USDC_MIN_OUT);
    assertEq(DAI.balanceOf(recipient), 0);
    assertLe(gasUsed, USDC_GAS_CEILING);
    _assertFeeTipAndSubsidyPaid();
  }

  function test_GivenTheUsdcPayloadWithDaiDust_WhenRelayed_ThenTheRecipientGetsTheUsdcAndTheRelayerTheDust() external {
    uint256 gasUsed = _relay(_stablecoinPayload(recipient, TIP, address(USDC), USDC_MIN_OUT), AMOUNT + DUST);
    console2.log("fork: plain withdrawal executor, USDC payout with DAI dust, portal withdraw gas:", gasUsed);

    assertEq(USDC.balanceOf(recipient), USDC_MIN_OUT);
    assertEq(DAI.balanceOf(recipient), 0);
    assertGt(DAI.balanceOf(relayer), 1 + TIP + DUST, "the relayer gets the tip, the dust and a subsidy");
    assertLe(gasUsed, USDC_GAS_CEILING);
    _assertFeeTipAndSubsidyPaid();
  }

  function test_GivenTheUsdtPayload_WhenRelayed_ThenTheRecipientGetsAtLeastTheMinOutInUsdt() external {
    uint256 gasUsed = _relay(_stablecoinPayload(recipient, TIP, address(USDT), USDT_MIN_OUT), AMOUNT);
    console2.log("fork: plain withdrawal executor, USDT payout, portal withdraw gas:", gasUsed);

    uint256 usdtOut = USDT.balanceOf(recipient);
    console2.log("fork: plain withdrawal executor, USDT out:", usdtOut);
    assertGe(usdtOut, USDT_MIN_OUT);
    assertLt(usdtOut, USDT_OUT_BAND_HIGH);
    assertEq(DAI.balanceOf(recipient), 0);
    assertLe(gasUsed, USDT_GAS_CEILING);
    _assertFeeTipAndSubsidyPaid();
  }

  function test_GivenAUsdcMinOutAboveThePsmOutput_WhenRelayed_ThenTheWithdrawalStaysPending() external {
    _assertRelayReverts(
      _withdrawalArgs(_stablecoinPayload(recipient, TIP, address(USDC), USDC_MIN_OUT + 1)),
      abi.encodeWithSelector(
        Errors.PlainWithdrawalExecutor__InsufficientOutput.selector, USDC_MIN_OUT, USDC_MIN_OUT + 1
      )
    );
  }

  function test_GivenAUsdtMinOutAboveThe3poolOutput_WhenRelayed_ThenItStaysPendingAndRecoverPaysTheDai() external {
    IOxidePortal.WithdrawArgs memory args =
      _withdrawalArgs(_stablecoinPayload(recipient, TIP, address(USDT), USDT_MIN_OUT_TOO_HIGH));
    _assertRelayReverts(args, bytes("Exchange resulted in fewer coins than expected"));

    _assertRecoverPaysTheDai(args);
  }

  function test_GivenThePsmIsHalted_WhenTheUsdcPayloadIsRelayed_ThenItStaysPendingAndRecoverPaysTheDai() external {
    stdstore.target(address(LITE_PSM_USDC)).sig(LITE_PSM_USDC.tout.selector).checked_write(HALTED);
    IOxidePortal.WithdrawArgs memory args = _withdrawalArgs(_stablecoinPayload(recipient, TIP, address(USDC), 0));
    _assertRelayReverts(args, stdError.arithmeticError);

    _assertRecoverPaysTheDai(args);
  }

  function _assertRecoverPaysTheDai(IOxidePortal.WithdrawArgs memory _args) internal {
    bytes memory signature =
      _recoverySignature(executor, _args.withdrawalId, recoveryRecipient, block.timestamp, RECOVERY_KEY);
    address account = _recoveryAccount();
    uint256 before = gasleft();
    executor.recover(_args, RECOVERY_SALT, account, signature, recoveryRecipient, block.timestamp);
    console2.log("fork: plain withdrawal executor, recover gas:", before - gasleft());

    assertTrue(daiPortal.$isWithdrawalSpent(_args.withdrawalId));
    assertEq(DAI.balanceOf(recoveryRecipient), AMOUNT - FEE);
    assertEq(DAI.balanceOf(relayer), 1);
    assertEq(USDC.balanceOf(recipient), 0);
    assertEq(USDT.balanceOf(recipient), 0);
    _assertNothingSticks();
  }

  function _assertFeeTipAndSubsidyPaid() internal view {
    assertEq(DAI.balanceOf(feeBeneficiary), 1 + FEE);
    assertGt(DAI.balanceOf(relayer), 1 + TIP, "the relayer gets the tip and a subsidy");
    assertEq(DAI.balanceOf(address(daiPortal)), 0);
    _assertNothingSticks();
  }

  function _assertNothingSticks() internal view {
    assertEq(DAI.balanceOf(address(executor)), 0, "no DAI sticks");
    assertEq(USDC.balanceOf(address(executor)), 0, "no USDC sticks");
    assertEq(USDT.balanceOf(address(executor)), 0, "no USDT sticks");
    assertEq(DAI.allowance(address(executor), address(LITE_PSM_USDC)), 0, "no PSM allowance sticks");
    assertEq(DAI.allowance(address(executor), address(THREE_POOL)), 0, "no 3pool allowance sticks");
  }

  function _withdrawalArgs(bytes memory _userPayload) internal returns (IOxidePortal.WithdrawArgs memory) {
    return _withdrawalArgsFor(_userPayload, AMOUNT);
  }

  function _withdrawalArgsFor(bytes memory _userPayload, uint256 _amount)
    internal
    returns (IOxidePortal.WithdrawArgs memory args)
  {
    args = _relayedArgs(daiPortal, executor, _amount, 0, _userPayload, relayer);
    deal(address(DAI), address(daiPortal), _amount);
  }

  function _relay(bytes memory _userPayload, uint256 _amount) internal returns (uint256 gasUsed) {
    IOxidePortal.WithdrawArgs memory args = _withdrawalArgsFor(_userPayload, _amount);
    vm.prank(relayer);
    uint256 before = gasleft();
    daiPortal.withdraw(args);
    gasUsed = before - gasleft();
    assertTrue(daiPortal.$isWithdrawalSpent(args.withdrawalId));
  }

  function _assertRelayReverts(IOxidePortal.WithdrawArgs memory _args, bytes memory _revertData) internal {
    vm.prank(relayer);
    vm.expectRevert(_revertData);
    daiPortal.withdraw(_args);

    assertFalse(daiPortal.$isWithdrawalSpent(_args.withdrawalId), "the withdrawal stays pending");
    assertEq(DAI.balanceOf(address(daiPortal)), AMOUNT, "the portal keeps the funds");
    assertEq(DAI.balanceOf(relayer), 1);
  }
}
