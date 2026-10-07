// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test} from "forge-std/Test.sol";
import {TestERC20} from "@aztec/mock/TestERC20.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {PlainWithdrawalExecutor} from "@periphery/PlainWithdrawalExecutor.sol";
import {IExecutor} from "@core/interfaces/IExecutor.sol";
import {PlainWithdrawalSubsidy} from "@periphery/PlainWithdrawalSubsidy.sol";
import {AggregatorV3Interface} from "@periphery/interfaces/AggregatorV3Interface.sol";
import {OperationExecutor} from "@periphery/OperationExecutor.sol";
import {Errors} from "@periphery/Errors.sol";
import {MockV3Aggregator} from "@test/mocks/MockV3Aggregator.sol";

contract PlainWithdrawalExecutorTest is Test {
  TestERC20 internal asset;
  AggregatorV3Interface internal priceFeed;
  PlainWithdrawalExecutor internal executor;
  PlainWithdrawalSubsidy internal subsidy;
  address internal constant PORTAL = address(0xA11CE);
  address internal constant OWNER = address(0x0B0B);
  address internal constant RECIPIENT = address(0xBEEF);
  address internal constant TIP_RECIPIENT = address(0xCAFE);
  address internal constant BENEFICIARY = address(0xFEE);

  IExecutor.Flow internal constant WITHDRAWAL = IExecutor.Flow.Withdrawal;

  function setUp() external {
    asset = new TestERC20("Test", "TST", address(this));
    _mockPortal(PORTAL, address(asset));
    priceFeed = AggregatorV3Interface(address(new MockV3Aggregator(8, 2500e8)));
    executor = new PlainWithdrawalExecutor(PORTAL, 0, address(0), OWNER, priceFeed);
    subsidy = executor.SUBSIDY();
  }

  function testExecutesCanonicalPayload() external {
    asset.mint(address(executor), 10 ether);
    vm.prank(PORTAL);
    executor.execute(WITHDRAWAL, 10 ether, abi.encode(RECIPIENT, 3 ether), abi.encodePacked(TIP_RECIPIENT));
    assertEq(asset.balanceOf(RECIPIENT), 7 ether);
    assertEq(asset.balanceOf(TIP_RECIPIENT), 3 ether);
  }

  function testPreservesDonation() external {
    asset.mint(address(executor), 12 ether);
    vm.prank(PORTAL);
    executor.execute(WITHDRAWAL, 10 ether, abi.encode(RECIPIENT, 0), abi.encodePacked(address(0)));
    assertEq(asset.balanceOf(address(executor)), 2 ether);
  }

  function testRejectsNonCanonicalUserPayload() external {
    vm.prank(PORTAL);
    vm.expectRevert(Errors.PlainWithdrawalExecutor__InvalidUserPayload.selector);
    executor.execute(WITHDRAWAL, 1 ether, hex"00", abi.encodePacked(address(0)));
  }

  function testRejectsDirtyAddressPadding() external {
    bytes memory userPayload = abi.encode(bytes32(uint256(uint160(RECIPIENT)) | (uint256(1) << 160)), uint256(0));
    vm.prank(PORTAL);
    vm.expectRevert(Errors.PlainWithdrawalExecutor__InvalidUserPayload.selector);
    executor.execute(WITHDRAWAL, 1 ether, userPayload, abi.encodePacked(address(0)));
  }

  function testRejectsRelayerPayloadThatNamesASubsidy() external {
    vm.prank(PORTAL);
    vm.expectRevert(Errors.PlainWithdrawalExecutor__InvalidRelayerPayload.selector);
    executor.execute(WITHDRAWAL, 1 ether, abi.encode(RECIPIENT, 0), abi.encodePacked(TIP_RECIPIENT, address(subsidy)));
  }

  function testRevertingWithdrawalSubsidyRollsBack() external {
    asset.mint(address(executor), 10 ether);
    vm.mockCallRevert(address(subsidy), abi.encodeWithSelector(PlainWithdrawalSubsidy.paySubsidy.selector), "");
    vm.prank(PORTAL);
    vm.expectRevert();
    executor.execute(WITHDRAWAL, 10 ether, abi.encode(RECIPIENT, 1 ether), abi.encodePacked(TIP_RECIPIENT));
    assertEq(asset.balanceOf(address(executor)), 10 ether);
    assertEq(asset.balanceOf(RECIPIENT), 0);
    assertEq(asset.balanceOf(TIP_RECIPIENT), 0);
  }

  function testRejectsTipWithoutRecipient() external {
    asset.mint(address(executor), 10 ether);
    vm.prank(PORTAL);
    vm.expectRevert(Errors.PlainWithdrawalExecutor__ZeroTipRecipient.selector);
    executor.execute(WITHDRAWAL, 10 ether, abi.encode(RECIPIENT, 1 ether), abi.encodePacked(address(0)));
  }

  function testClaimsNoSubsidyWithoutTipRecipient() external {
    asset.mint(address(executor), 10 ether);
    vm.expectCall(address(subsidy), abi.encodeWithSelector(PlainWithdrawalSubsidy.paySubsidy.selector), 0);
    vm.prank(PORTAL);
    executor.execute(WITHDRAWAL, 10 ether, abi.encode(RECIPIENT, 0), abi.encodePacked(address(0)));
    assertEq(asset.balanceOf(RECIPIENT), 10 ether);
  }

  function testForwardsTheCallingFlowToTheWithdrawalSubsidy() external {
    asset.mint(address(executor), 10 ether);
    vm.expectCall(
      address(subsidy),
      abi.encodeCall(PlainWithdrawalSubsidy.paySubsidy, (IExecutor.Flow.FrozenNotesRefund, TIP_RECIPIENT))
    );
    vm.prank(PORTAL);
    executor.execute(
      IExecutor.Flow.FrozenNotesRefund, 10 ether, abi.encode(RECIPIENT, 1 ether), abi.encodePacked(TIP_RECIPIENT)
    );
  }

  function testPaysNoWithdrawalSubsidyOutsideARelayThroughTheSubsidy() external {
    vm.prank(OWNER);
    subsidy.setFlowPricing(WITHDRAWAL, PlainWithdrawalSubsidy.FlowPricing({startPriceWei: 0, maxSubsidy: 100 ether}));
    asset.mint(address(subsidy), 100 ether);
    asset.mint(address(executor), 10 ether);
    vm.fee(10 gwei);
    vm.txGasPrice(10 gwei);
    assertGt(subsidy.quoteSubsidy(WITHDRAWAL, 100_000), 0, "the subsidy is configured");

    vm.prank(PORTAL);
    executor.execute(WITHDRAWAL, 10 ether, abi.encode(RECIPIENT, 1 ether), abi.encodePacked(TIP_RECIPIENT));

    assertEq(asset.balanceOf(RECIPIENT), 9 ether);
    assertEq(
      asset.balanceOf(TIP_RECIPIENT), 1 ether, "only the subsidy's meter pays, so the tip recipient gets the tip"
    );
    assertEq(asset.balanceOf(address(subsidy)), 100 ether);
  }

  function testPaysTheFeeBeforeTheTipAndTheRecipient() external {
    PlainWithdrawalExecutor charging = new PlainWithdrawalExecutor(PORTAL, 1 ether, BENEFICIARY, OWNER, priceFeed);
    asset.mint(address(charging), 10 ether);
    vm.prank(PORTAL);
    charging.execute(WITHDRAWAL, 10 ether, abi.encode(RECIPIENT, 3 ether), abi.encodePacked(TIP_RECIPIENT));
    assertEq(asset.balanceOf(BENEFICIARY), 1 ether);
    assertEq(asset.balanceOf(TIP_RECIPIENT), 3 ether);
    assertEq(asset.balanceOf(RECIPIENT), 6 ether);
  }

  function testBindsTheSubsidyToTheFee() external {
    PlainWithdrawalExecutor charging = new PlainWithdrawalExecutor(PORTAL, 1 ether, BENEFICIARY, OWNER, priceFeed);
    assertEq(charging.SUBSIDY().EXECUTOR_FEE(), 1 ether);
  }

  function testRejectsATipAboveTheAmountAfterTheFee() external {
    PlainWithdrawalExecutor charging = new PlainWithdrawalExecutor(PORTAL, 1 ether, BENEFICIARY, OWNER, priceFeed);
    asset.mint(address(charging), 10 ether);
    vm.prank(PORTAL);
    vm.expectRevert(Errors.PlainWithdrawalExecutor__RelayerTipExceedsAmount.selector);
    charging.execute(WITHDRAWAL, 10 ether, abi.encode(RECIPIENT, 9.5 ether), abi.encodePacked(TIP_RECIPIENT));
  }

  function testCreatesAWithdrawalSubsidyBoundToItself() external view {
    assertEq(subsidy.EXECUTOR(), address(executor));
    assertEq(subsidy.PORTAL(), PORTAL);
    assertEq(subsidy.EXECUTOR_FEE(), 0);
    assertEq(subsidy.OPERATION_EXECUTOR_CODEHASH(), keccak256(type(OperationExecutor).runtimeCode));
    assertEq(address(subsidy.TOKEN()), address(asset));
    assertEq(address(subsidy.PRICE_FEED()), address(priceFeed));
    assertEq(subsidy.owner(), OWNER);
    assertEq(address(subsidy), vm.computeCreateAddress(address(executor), 1));
  }

  function _mockPortal(address _portal, address _underlying) private {
    vm.etch(_portal, hex"00");
    vm.mockCall(_portal, abi.encodeWithSelector(IOxidePortal.UNDERLYING.selector), abi.encode(_underlying));
  }
}
