// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;
import {Ownable} from "@oz/access/Ownable.sol";

import {StablecoinWithdrawalSubsidy} from "@periphery/StablecoinWithdrawalSubsidy.sol";
import {AggregatorV3Interface} from "@periphery/interfaces/AggregatorV3Interface.sol";

import {OxidePortalBase} from "@test/core/OxidePortalBase.t.sol";
import {MockV3Aggregator} from "@test/mocks/MockV3Aggregator.sol";
import {Errors} from "@periphery/Errors.sol";

contract StablecoinWithdrawalSubsidyAdminTest is OxidePortalBase {
  StablecoinWithdrawalSubsidy internal fm;
  MockV3Aggregator internal priceFeed;

  address internal constant EXECUTOR = address(0xE5EC);

  function setUp() public virtual override {
    super.setUp();
    priceFeed = new MockV3Aggregator(8, 3000e8);
    fm = new StablecoinWithdrawalSubsidy(
      OWNER,
      underlying,
      address(portal),
      EXECUTOR,
      _operationExecutorCodeHash(),
      AggregatorV3Interface(address(priceFeed))
    );
    underlying.mint(address(fm), 1_000_000 ether);
  }

  function test_GivenZeroOwner_WhenConstructed_ThenReverts() external {
    vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableInvalidOwner.selector, address(0)));
    new StablecoinWithdrawalSubsidy(
      address(0),
      underlying,
      address(portal),
      EXECUTOR,
      _operationExecutorCodeHash(),
      AggregatorV3Interface(address(priceFeed))
    );
  }

  function test_GivenFeedWithoutCode_WhenConstructed_ThenReverts() external {
    vm.expectRevert(Errors.StablecoinWithdrawalSubsidy__FeedWithoutCode.selector);
    new StablecoinWithdrawalSubsidy(
      OWNER, underlying, address(portal), EXECUTOR, _operationExecutorCodeHash(), AggregatorV3Interface(address(0xFEED))
    );
  }

  function test_GivenFeedWithout8Decimals_WhenConstructed_ThenReverts() external {
    MockV3Aggregator feed18 = new MockV3Aggregator(18, 3000e18);
    vm.expectRevert(abi.encodeWithSelector(Errors.StablecoinWithdrawalSubsidy__UnexpectedFeedDecimals.selector, 18));
    new StablecoinWithdrawalSubsidy(
      OWNER, underlying, address(portal), EXECUTOR, _operationExecutorCodeHash(), AggregatorV3Interface(address(feed18))
    );
  }

  function test_GivenZeroExecutor_WhenConstructed_ThenReverts() external {
    vm.expectRevert(Errors.StablecoinWithdrawalSubsidy__ZeroExecutor.selector);
    new StablecoinWithdrawalSubsidy(
      OWNER,
      underlying,
      address(portal),
      address(0),
      _operationExecutorCodeHash(),
      AggregatorV3Interface(address(priceFeed))
    );
  }

  function test_GivenNonOwner_WhenSetPricing_ThenReverts() external {
    StablecoinWithdrawalSubsidy.Pricing memory p;
    vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, address(this)));
    fm.setPricing(p);
  }

  function test_GivenOwner_WhenSetPricing_ThenRoundTrips() external {
    vm.prank(OWNER);
    fm.setPricing(StablecoinWithdrawalSubsidy.Pricing({startPriceWei: 2 gwei, maxSubsidy: 60 ether}));

    (uint256 startPriceWei, uint256 maxSubsidy) = fm.$pricing();
    assertEq(startPriceWei, 2 gwei);
    assertEq(maxSubsidy, 60 ether);
  }

  function test_GivenNonOwner_WhenDefund_ThenReverts() external {
    vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, address(this)));
    fm.defund();
  }

  function test_GivenOwner_WhenDefund_ThenSweepsFullBalanceToOwner() external {
    uint256 reserve = underlying.balanceOf(address(fm));
    assertGt(reserve, 0, "the withdrawal subsidy should start funded");
    uint256 ownerBefore = underlying.balanceOf(OWNER);

    vm.prank(OWNER);
    fm.defund();

    assertEq(underlying.balanceOf(address(fm)), 0, "reserve drained");
    assertEq(underlying.balanceOf(OWNER), ownerBefore + reserve, "reserve moved to owner");
  }

  function test_GivenEmptyReserve_WhenDefund_ThenNoop() external {
    vm.prank(OWNER);
    fm.defund();
    uint256 ownerBefore = underlying.balanceOf(OWNER);

    vm.prank(OWNER);
    fm.defund();

    assertEq(underlying.balanceOf(address(fm)), 0);
    assertEq(underlying.balanceOf(OWNER), ownerBefore);
  }

  function _operationExecutorCodeHash() internal view returns (bytes32) {
    return address(operationExecutor).codehash;
  }
}
