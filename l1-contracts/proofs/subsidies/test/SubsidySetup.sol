// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {USDC, USDT} from "@periphery/ThreePoolLib.sol";
import {
  DepositSubsidyHarness,
  PlainWithdrawalSubsidyHarness,
  PotToken,
  PortalStub,
  FeedStub,
  ExecutorStub
} from "../src/SubsidyHarnesses.sol";

contract DepositSubsidySetup is Test {
  address internal constant OWNER = address(0xA11CE);

  PotToken internal token;
  FeedStub internal feed;
  ExecutorStub internal executor;
  DepositSubsidyHarness internal subsidy;

  function setUp() public virtual {
    token = new PotToken();
    feed = new FeedStub();
    executor = new ExecutorStub();
    PortalStub portal = new PortalStub(IERC20(address(token)));
    subsidy = new DepositSubsidyHarness(OWNER, address(portal), address(executor), feed);
    token.set(address(subsidy), type(uint128).max, 1);
  }

  function _configure(uint128 _targetRelayerProfit, uint128 _maxSubsidy) internal {
    vm.prank(OWNER);
    subsidy.setDepositConfig(_targetRelayerProfit, _maxSubsidy, 0);
  }

  function _sweepToken(uint8 _choice) internal view returns (address) {
    if (_choice == 0) {
      return address(token);
    }
    if (_choice == 1) {
      return address(USDC);
    }
    if (_choice == 2) {
      return address(USDT);
    }
    return address(0xBAD);
  }
}

contract PlainWithdrawalSubsidySetup is Test {
  address internal constant OWNER = address(0xA11CE);
  address internal constant EXECUTOR = address(0xE0);
  address internal constant RELAYER = address(0xBEEF);

  PotToken internal token;
  FeedStub internal feed;
  PlainWithdrawalSubsidyHarness internal subsidy;

  function setUp() public virtual {
    token = new PotToken();
    feed = new FeedStub();
    subsidy = new PlainWithdrawalSubsidyHarness(OWNER, IERC20(address(token)), EXECUTOR, feed);
    token.set(address(subsidy), type(uint128).max, 0);
  }
}
