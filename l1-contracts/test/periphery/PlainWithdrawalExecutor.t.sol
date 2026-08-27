// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {ITippedPortal} from "@core/interfaces/ITippedPortal.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {PlainWithdrawalExecutor} from "@periphery/PlainWithdrawalExecutor.sol";
import {WithdrawalSubsidyManager} from "@periphery/WithdrawalSubsidyManager.sol";
import {AggregatorV3Interface} from "@periphery/interfaces/AggregatorV3Interface.sol";
import {IWithdrawalSubsidyManager} from "@periphery/interfaces/IWithdrawalSubsidyManager.sol";
import {Errors as PeripheryErrors} from "@periphery/Errors.sol";
import {Errors as CoreErrors} from "@core/lib/Errors.sol";
import {OxidePortalBase} from "@test/core/OxidePortalBase.t.sol";
import {MockV3Aggregator} from "@test/mocks/MockV3Aggregator.sol";

contract PlainWithdrawalExecutorTest is OxidePortalBase {
  address internal constant PROCESSOR = address(0xC0FFEE);
  address internal constant RECIPIENT_A = address(0xA1);
  address internal constant RECIPIENT_B = address(0xB2);

  PlainWithdrawalExecutor internal executor;
  WithdrawalSubsidyManager internal subsidyManager;

  function setUp() public override {
    super.setUp();
    executor = new PlainWithdrawalExecutor();
    MockV3Aggregator priceFeed = new MockV3Aggregator(8, 3000e8);
    subsidyManager = new WithdrawalSubsidyManager(
      OWNER, address(portal), address(executor), AggregatorV3Interface(address(priceFeed))
    );
  }

  function test_GivenValidWithdrawal_WhenExecute_ThenTipIsPaid()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-executor-ok")
  {
    bytes memory processData = _buildWithdrawal(RECIPIENT_A, 200 ether, 10 ether, 3 ether, bytes32(uint256(0xA1A)), 1);
    underlying.mint(address(portal), 200 ether);

    vm.prank(PROCESSOR);
    uint256 payout = executor.execute(ITippedPortal(address(portal)), processData, subsidyManager, 0);

    assertEq(payout, 10 ether);
    assertEq(underlying.balanceOf(PROCESSOR), payout);
    assertEq(underlying.balanceOf(RECIPIENT_A), 187 ether);
    assertEq(underlying.balanceOf(address(portal)), 3 ether);
  }

  function test_GivenFundedSubsidy_WhenExecute_ThenTipAndSubsidyArePaid()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-executor-subsidy")
  {
    vm.prank(OWNER);
    subsidyManager.setPricing(
      WithdrawalSubsidyManager.Pricing({
        withdrawalSubsidyStartPriceWei: 0,
        refundSubsidyStartPriceWei: type(uint256).max,
        maxSubsidyPerWithdrawal: 100 ether,
        maxSubsidyPerRefund: 0,
        subsidyPerProverClaim: 0
      })
    );
    underlying.mint(address(subsidyManager), 1000 ether);
    bytes memory processData = _buildWithdrawal(RECIPIENT_A, 200 ether, 10 ether, 3 ether, bytes32(uint256(0xA1A)), 1);
    underlying.mint(address(portal), 200 ether);
    uint256 managerBefore = underlying.balanceOf(address(subsidyManager));
    vm.fee(1 gwei);
    vm.txGasPrice(1 gwei);

    vm.prank(PROCESSOR);
    uint256 payout = executor.execute(ITippedPortal(address(portal)), processData, subsidyManager, 10 ether + 1);

    assertGt(payout, 10 ether);
    assertEq(underlying.balanceOf(PROCESSOR), payout);
    assertEq(managerBefore - underlying.balanceOf(address(subsidyManager)), payout - 10 ether);
  }

  function test_GivenTwoWithdrawals_WhenExecutedOneByOne_ThenEachSettles()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-executor-two")
  {
    bytes memory processDataA = _buildWithdrawal(RECIPIENT_A, 100 ether, 5 ether, 0, bytes32(uint256(0xA1A)), 1);
    bytes memory processDataB = _buildWithdrawal(RECIPIENT_B, 200 ether, 10 ether, 3 ether, bytes32(uint256(0xB1B)), 2);
    underlying.mint(address(portal), 300 ether);

    vm.startPrank(PROCESSOR);
    executor.execute(ITippedPortal(address(portal)), processDataA, subsidyManager, 5 ether);
    executor.execute(ITippedPortal(address(portal)), processDataB, subsidyManager, 10 ether);
    vm.stopPrank();

    assertEq(underlying.balanceOf(RECIPIENT_A), 95 ether);
    assertEq(underlying.balanceOf(RECIPIENT_B), 187 ether);
    assertEq(underlying.balanceOf(PROCESSOR), 15 ether);
    assertEq(underlying.balanceOf(address(portal)), 3 ether);
  }

  function test_GivenAlreadyClaimedWithdrawal_WhenExecute_ThenReverts()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-executor-replay")
  {
    bytes memory processDataA = _buildWithdrawal(RECIPIENT_A, 100 ether, 5 ether, 0, bytes32(uint256(0xA1A)), 1);
    bytes memory processDataB = _buildWithdrawal(RECIPIENT_B, 100 ether, 5 ether, 0, bytes32(uint256(0xA1A)), 2);
    underlying.mint(address(portal), 200 ether);

    vm.prank(PROCESSOR);
    executor.execute(ITippedPortal(address(portal)), processDataA, subsidyManager, 0);

    vm.expectRevert(CoreErrors.OxidePortal__WithdrawalAlreadyClaimed.selector);
    vm.prank(PROCESSOR);
    executor.execute(ITippedPortal(address(portal)), processDataB, subsidyManager, 0);
  }

  function test_GivenTipMismatch_WhenExecute_ThenReverts() external {
    IOxidePortal.WithdrawArgs memory args;
    bytes memory processData = abi.encodeCall(IOxidePortal.processWithdrawal, (args));
    vm.mockCall(address(portal), processData, abi.encode(5 ether));

    vm.expectRevert(PeripheryErrors.PlainWithdrawalExecutor__TipMismatch.selector);
    executor.execute(ITippedPortal(address(portal)), processData, subsidyManager, 0);
  }

  function test_GivenUnsupportedProcess_WhenExecute_ThenReverts() external {
    bytes4 processSelector = bytes4(0xDEADBEEF);
    bytes memory processData = abi.encodeWithSelector(processSelector);

    vm.expectRevert(
      abi.encodeWithSelector(PeripheryErrors.PlainWithdrawalExecutor__UnsupportedProcess.selector, processSelector)
    );
    executor.execute(ITippedPortal(address(portal)), processData, subsidyManager, 0);
  }

  function test_GivenWithdrawalEntrypoint_WhenExecute_ThenManagerReceivesWithdrawalOperation() external {
    MockWithdrawalSubsidyManager manager =
      new MockWithdrawalSubsidyManager(address(portal), address(executor), underlying, false);
    IOxidePortal.WithdrawArgs memory args;
    args.path = new bytes32[](3);
    bytes memory processData = abi.encodeCall(IOxidePortal.processWithdrawal, (args));
    vm.mockCall(address(portal), processData, abi.encode(0));

    executor.execute(ITippedPortal(address(portal)), processData, manager, 0);

    assertEq(uint256(manager.LAST_OPERATION()), uint256(IWithdrawalSubsidyManager.Operation.Withdrawal));
    assertEq(manager.LAST_PATH_LENGTH(), 3);
  }

  function test_GivenRefundEntrypoint_WhenExecute_ThenManagerReceivesRefundOperation() external {
    MockWithdrawalSubsidyManager manager =
      new MockWithdrawalSubsidyManager(address(portal), address(executor), underlying, false);
    IOxidePortal.RefundUnprocessedDepositArgs memory args;
    args.inboxSiblingPath = new bytes32[](4);
    bytes memory processData = abi.encodeCall(IOxidePortal.processRefundUnprocessedDeposit, (args));
    vm.mockCall(address(portal), processData, abi.encode(0));

    executor.execute(ITippedPortal(address(portal)), processData, manager, 0);

    assertEq(uint256(manager.LAST_OPERATION()), uint256(IWithdrawalSubsidyManager.Operation.Refund));
    assertEq(manager.LAST_PATH_LENGTH(), 4);
  }

  function test_GivenManagerForAnotherPortal_WhenExecute_ThenReverts() external {
    MockWithdrawalSubsidyManager wrongManager =
      new MockWithdrawalSubsidyManager(address(0xBAD), address(executor), underlying, false);
    bytes memory processData = abi.encodeWithSelector(IOxidePortal.processWithdrawal.selector);

    vm.expectRevert(PeripheryErrors.PlainWithdrawalExecutor__InvalidSubsidyManager.selector);
    executor.execute(ITippedPortal(address(portal)), processData, wrongManager, 0);
  }

  function test_GivenManagerForAnotherExecutor_WhenExecute_ThenReverts() external {
    MockWithdrawalSubsidyManager wrongManager =
      new MockWithdrawalSubsidyManager(address(portal), address(0xBAD), underlying, false);
    bytes memory processData = abi.encodeWithSelector(IOxidePortal.processWithdrawal.selector);

    vm.expectRevert(PeripheryErrors.PlainWithdrawalExecutor__InvalidSubsidyManager.selector);
    executor.execute(ITippedPortal(address(portal)), processData, wrongManager, 0);
  }

  function test_GivenManagerMisreportsSubsidy_WhenExecute_ThenRevertsAtomically()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-executor-false-subsidy")
  {
    MockWithdrawalSubsidyManager wrongManager =
      new MockWithdrawalSubsidyManager(address(portal), address(executor), underlying, true);
    bytes memory processData = _buildWithdrawal(RECIPIENT_A, 100 ether, 5 ether, 0, bytes32(uint256(0xA1A)), 1);
    underlying.mint(address(portal), 100 ether);

    vm.expectRevert(PeripheryErrors.PlainWithdrawalExecutor__SubsidyMismatch.selector);
    executor.execute(ITippedPortal(address(portal)), processData, wrongManager, 0);

    assertEq(underlying.balanceOf(RECIPIENT_A), 0);
    assertEq(underlying.balanceOf(address(portal)), 100 ether);
  }

  function test_GivenPayoutBelowMinimum_WhenExecute_ThenRevertsAtomically()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-executor-min")
  {
    bytes memory processData = _buildWithdrawal(RECIPIENT_A, 100 ether, 5 ether, 0, bytes32(uint256(0xA1A)), 1);
    underlying.mint(address(portal), 100 ether);

    vm.expectRevert(
      abi.encodeWithSelector(PeripheryErrors.PlainWithdrawalExecutor__InsufficientPayout.selector, 5 ether, 5 ether + 1)
    );
    vm.prank(PROCESSOR);
    executor.execute(ITippedPortal(address(portal)), processData, subsidyManager, 5 ether + 1);

    assertEq(underlying.balanceOf(RECIPIENT_A), 0);
    assertEq(underlying.balanceOf(address(portal)), 100 ether);
  }
}

contract MockWithdrawalSubsidyManager is IWithdrawalSubsidyManager {
  address public immutable override PORTAL;
  address public immutable override EXECUTOR;
  IERC20 public immutable override TOKEN;
  bool internal immutable REPORT_SUBSIDY;
  IWithdrawalSubsidyManager.Operation public LAST_OPERATION;
  uint256 public LAST_PATH_LENGTH;

  constructor(address _portal, address _executor, IERC20 _token, bool _reportSubsidy) {
    PORTAL = _portal;
    EXECUTOR = _executor;
    TOKEN = _token;
    REPORT_SUBSIDY = _reportSubsidy;
  }

  function withdrawalSubsidy(IWithdrawalSubsidyManager.Context calldata) external view returns (uint256) {
    return REPORT_SUBSIDY ? 1 : 0;
  }

  function claimWithdrawalSubsidy(IWithdrawalSubsidyManager.Context calldata _context)
    external
    returns (uint256 subsidy)
  {
    LAST_OPERATION = _context.operation;
    LAST_PATH_LENGTH = _context.pathLength;
    return REPORT_SUBSIDY ? 1 : 0;
  }

  function batchProverSubsidy(uint256) external pure returns (uint256) {
    return 0;
  }
}
