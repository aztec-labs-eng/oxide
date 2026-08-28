// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test} from "forge-std/Test.sol";

import {TestERC20} from "@aztec/mock/TestERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";

import {OperationExecutor} from "@periphery/OperationExecutor.sol";
import {Errors} from "@periphery/Errors.sol";
import {MockOperation} from "../mocks/MockOperation.sol";

contract NoopOperation {
  function run() external {}
}

contract BalanceDecreasingToken is ERC20 {
  constructor() ERC20("Balance decreasing", "BDT") {}

  function mint(address _to, uint256 _amount) external {
    _mint(_to, _amount);
  }

  function seize(address _from, uint256 _amount) external {
    _transfer(_from, msg.sender, _amount);
  }
}

contract BalanceDecreasingOperation {
  BalanceDecreasingToken internal immutable TOKEN;
  address internal immutable EXECUTOR;
  uint256 internal immutable AMOUNT;

  constructor(BalanceDecreasingToken _token, address _executor, uint256 _amount) {
    TOKEN = _token;
    EXECUTOR = _executor;
    AMOUNT = _amount;
  }

  function run() external {
    TOKEN.seize(EXECUTOR, AMOUNT);
  }
}

contract ReenteringOperation {
  TestERC20 internal immutable TOKEN;
  OperationExecutor internal immutable EXECUTOR;
  uint256 internal immutable REWARD;
  bool public reentryRejected;

  constructor(TestERC20 _token, OperationExecutor _executor, uint256 _reward) {
    TOKEN = _token;
    EXECUTOR = _executor;
    REWARD = _reward;
  }

  function run() external {
    (bool ok, bytes memory data) = address(EXECUTOR)
      .call(
        abi.encodeCall(
          OperationExecutor.execute, (address(this), abi.encodeCall(this.noop, ()), IERC20(address(TOKEN)), 0)
        )
      );
    reentryRejected = !ok && bytes4(data) == ReentrancyGuardTransient.ReentrancyGuardReentrantCall.selector;
    TOKEN.transfer(msg.sender, REWARD);
  }

  function noop() external {}
}

contract TransferHookReenteringToken is ERC20 {
  OperationExecutor internal executor;
  address internal target;
  bytes internal data;
  bool public reentryRejected;

  constructor() ERC20("Reentering", "REENTER") {}

  function mint(address _to, uint256 _amount) external {
    _mint(_to, _amount);
  }

  function setReentry(OperationExecutor _executor, address _target, bytes calldata _data) external {
    executor = _executor;
    target = _target;
    data = _data;
  }

  function _update(address _from, address _to, uint256 _amount) internal override {
    if (_from == address(executor) && target != address(0)) {
      address reentryTarget = target;
      bytes memory reentryData = data;
      target = address(0);
      (bool ok, bytes memory result) = address(executor)
        .call(abi.encodeCall(OperationExecutor.execute, (reentryTarget, reentryData, IERC20(address(this)), 0)));
      reentryRejected = !ok && bytes4(result) == ReentrancyGuardTransient.ReentrancyGuardReentrantCall.selector;
    }
    super._update(_from, _to, _amount);
  }
}

contract OperationExecutorTest is Test {
  uint256 internal constant REWARD = 1000;
  address internal constant RELAYER = address(0xbeef);

  TestERC20 internal token;
  OperationExecutor internal executor;
  MockOperation internal operation;
  NoopOperation internal noop;

  function setUp() public {
    token = new TestERC20("Test", "TST", address(this));
    executor = new OperationExecutor();
    operation = new MockOperation(IERC20(address(token)), REWARD);
    noop = new NoopOperation();
    token.mint(address(operation), REWARD);
  }

  function _executeCall(uint256 minPayout) internal returns (uint256) {
    return
      executor.execute(address(operation), abi.encodeCall(MockOperation.run, ()), IERC20(address(token)), minPayout);
  }

  function test_executePaysBalanceDeltaToCaller() public {
    vm.prank(RELAYER);
    uint256 payout = _executeCall(REWARD);

    assertEq(payout, REWARD);
    assertEq(token.balanceOf(RELAYER), REWARD);
    assertEq(token.balanceOf(address(executor)), 0);
    assertTrue(operation.executed());
  }

  function test_executePreservesPreexistingBalance() public {
    token.mint(address(executor), 5);

    vm.prank(RELAYER);
    uint256 payout = _executeCall(REWARD);

    assertEq(payout, REWARD);
    assertEq(token.balanceOf(RELAYER), REWARD);
    assertEq(token.balanceOf(address(executor)), 5);
  }

  function test_executeDonationDoesNotMeetMinimumPayout() public {
    token.mint(address(executor), 5);

    vm.expectRevert(abi.encodeWithSelector(Errors.OperationExecutor__InsufficientPayout.selector, 0, 1));
    vm.prank(RELAYER);
    executor.execute(address(noop), abi.encodeCall(NoopOperation.run, ()), IERC20(address(token)), 1);

    assertEq(token.balanceOf(address(executor)), 5);
  }

  function test_executeAllowsZeroPayoutWhenMinimumIsZero() public {
    vm.prank(RELAYER);
    uint256 payout = executor.execute(address(noop), abi.encodeCall(NoopOperation.run, ()), IERC20(address(token)), 0);

    assertEq(payout, 0);
    assertEq(token.balanceOf(RELAYER), 0);
  }

  function test_executeSaturatesWhenTargetDecreasesBalance() public {
    BalanceDecreasingToken decreasingToken = new BalanceDecreasingToken();
    decreasingToken.mint(address(executor), REWARD);
    BalanceDecreasingOperation decreasingOperation =
      new BalanceDecreasingOperation(decreasingToken, address(executor), REWARD);

    vm.prank(RELAYER);
    uint256 payout = executor.execute(
      address(decreasingOperation),
      abi.encodeCall(BalanceDecreasingOperation.run, ()),
      IERC20(address(decreasingToken)),
      0
    );

    assertEq(payout, 0);
    assertEq(decreasingToken.balanceOf(RELAYER), 0);
    assertEq(decreasingToken.balanceOf(address(decreasingOperation)), REWARD);
  }

  function test_executeRevertsOnPayoutBelowMinimum() public {
    vm.expectRevert(abi.encodeWithSelector(Errors.OperationExecutor__InsufficientPayout.selector, REWARD, REWARD + 1));
    vm.prank(RELAYER);
    _executeCall(REWARD + 1);
  }

  function test_executeRevertsWhenOperationReverts() public {
    vm.prank(RELAYER);
    _executeCall(REWARD);

    // Second execution loses the race: the target's revert bubbles up.
    vm.expectRevert("already executed");
    vm.prank(RELAYER);
    _executeCall(0);
  }

  function test_executeRejectsNestedTargetExecution() public {
    ReenteringOperation reentering = new ReenteringOperation(token, executor, REWARD);
    token.mint(address(reentering), REWARD);

    vm.prank(RELAYER);
    uint256 payout = executor.execute(
      address(reentering), abi.encodeCall(ReenteringOperation.run, ()), IERC20(address(token)), REWARD
    );

    assertTrue(reentering.reentryRejected());
    assertEq(payout, REWARD);
    assertEq(token.balanceOf(RELAYER), REWARD);
  }

  function test_executeRejectsTransferHookReentry() public {
    TransferHookReenteringToken reenteringToken = new TransferHookReenteringToken();
    MockOperation hookOperation = new MockOperation(IERC20(address(reenteringToken)), REWARD);
    reenteringToken.mint(address(hookOperation), REWARD);
    reenteringToken.setReentry(executor, address(noop), abi.encodeCall(NoopOperation.run, ()));

    vm.prank(RELAYER);
    uint256 payout = executor.execute(
      address(hookOperation), abi.encodeCall(MockOperation.run, ()), IERC20(address(reenteringToken)), REWARD
    );

    assertTrue(reenteringToken.reentryRejected());
    assertEq(payout, REWARD);
    assertEq(reenteringToken.balanceOf(RELAYER), REWARD);
  }
}
