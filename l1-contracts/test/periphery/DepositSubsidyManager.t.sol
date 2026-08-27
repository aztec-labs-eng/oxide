// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Ownable} from "@oz/access/Ownable.sol";
import {Clones} from "@oz/proxy/Clones.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {IRollup} from "@aztec/core/interfaces/IRollup.sol";
import {TestERC20} from "@aztec/mock/TestERC20.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {DepositRouter} from "@periphery/DepositRouter.sol";
import {DepositSubsidyManager} from "@periphery/DepositSubsidyManager.sol";
import {Errors} from "@periphery/Errors.sol";
import {DepositSIPA} from "@periphery/DepositSIPA.sol";
import {IDepositRouter} from "@periphery/interfaces/IDepositRouter.sol";
import {AggregatorV3Interface} from "@periphery/interfaces/AggregatorV3Interface.sol";
import {OxideConstants} from "@generated/OxideConstants.gen.sol";
import {OxidePortalBase} from "@test/core/OxidePortalBase.t.sol";
import {MockV3Aggregator} from "@test/mocks/MockV3Aggregator.sol";

/// @notice Supplies a configurable token to DepositRouter constructor tests.
contract DepositSubsidyPortal {
  IERC20 public immutable UNDERLYING;

  constructor(IERC20 underlying) {
    UNDERLYING = underlying;
  }
}

/// @notice Supplies six-decimal accounting for subsidy scaling tests.
contract SixDecERC20 is TestERC20 {
  constructor(string memory name, string memory symbol, address owner) TestERC20(name, symbol, owner) {}

  function decimals() public pure override returns (uint8) {
    return 6;
  }
}

contract DepositSubsidyManagerTest is OxidePortalBase {
  DepositSubsidyManager internal manager;
  MockV3Aggregator internal feed;

  address internal relayer = makeAddr("relayer");
  uint128 internal constant FEE = 25e16;
  int256 internal constant ETH_USD = 2500e8;
  uint256 internal constant GAS_LEG_UNIT_FEE = 4e8;
  uint256 internal constant SWEEP_GAS = uint256(OxideConstants.CHEAPEST_SIPA_SWEEP_GAS);
  uint256 internal constant GAS_LEG = SWEEP_GAS * 1e12;
  uint256 internal constant DEPOSIT_AMOUNT = 100 ether;

  function setUp() public override {
    super.setUp();
    _initialize();
    feed = new MockV3Aggregator(8, ETH_USD);
    manager = new DepositSubsidyManager(OWNER, depositRouter, AggregatorV3Interface(address(feed)));
  }

  function test_GivenConstructed_ThenRouterIdentityAndTokenArePinned() external view {
    assertEq(address(manager.DEPOSIT_ROUTER()), address(depositRouter));
    assertEq(manager.ACCOUNT_REGISTRY(), address(accountRegistry));
    assertEq(address(manager.TOKEN()), address(underlying));
    assertEq(address(manager.PRICE_FEED()), address(feed));
  }

  function test_GivenZeroOwner_WhenConstructed_ThenReverts() external {
    vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableInvalidOwner.selector, address(0)));
    new DepositSubsidyManager(address(0), depositRouter, AggregatorV3Interface(address(feed)));
  }

  function test_GivenCodelessFeed_WhenConstructed_ThenReverts() external {
    vm.expectRevert(Errors.DepositSubsidyManager__FeedWithoutCode.selector);
    new DepositSubsidyManager(OWNER, depositRouter, AggregatorV3Interface(makeAddr("feed")));
  }

  function test_GivenOwner_WhenSetDepositConfig_ThenStores() external {
    vm.prank(OWNER);
    manager.setDepositConfig(FEE, 5e18, FEE);

    (uint128 approximateMinProfit, uint128 max, uint128 minFee) = manager.$depositConfig();
    assertEq(approximateMinProfit, FEE);
    assertEq(max, 5e18);
    assertEq(minFee, FEE);
  }

  function test_GivenNonOwner_WhenSetDepositConfig_ThenReverts() external {
    vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, address(this)));
    manager.setDepositConfig(FEE, 5e18, FEE);
  }

  function test_GivenConfiguredBudget_WhenDepositSubsidyQueried_ThenExactAmount() external {
    vm.fee(GAS_LEG_UNIT_FEE);
    _configure(FEE, type(uint128).max, FEE);
    _fund(GAS_LEG + 10e18);

    assertEq(manager.depositSubsidy(IERC20(address(underlying))), GAS_LEG);
  }

  function test_GivenComputedSubsidyExceedsCap_WhenQueried_ThenCapReturned() external {
    vm.fee(GAS_LEG_UNIT_FEE);
    _configure(FEE, 5e16, FEE);
    _fund(GAS_LEG + 10e18);

    assertEq(manager.depositSubsidy(IERC20(address(underlying))), 5e16);
  }

  function test_GivenBudgetBelowQuote_WhenQueried_ThenBudgetReturned() external {
    vm.fee(GAS_LEG_UNIT_FEE);
    _configure(FEE, type(uint128).max, FEE);
    _fund(GAS_LEG - 1);

    assertEq(manager.depositSubsidy(IERC20(address(underlying))), GAS_LEG - 1);
  }

  function test_GivenFeeBelowFloor_WhenQueried_ThenZeroReturned() external {
    vm.fee(GAS_LEG_UNIT_FEE);
    _configure(FEE, type(uint128).max, FEE + 1);
    _fund(GAS_LEG + 10e18);

    assertEq(manager.depositSubsidy(IERC20(address(underlying))), 0);
  }

  function test_GivenUnsupportedSentToken_WhenQueried_ThenZeroReturned() external {
    vm.fee(GAS_LEG_UNIT_FEE);
    _configure(FEE, type(uint128).max, FEE);
    _fund(GAS_LEG + 10e18);
    TestERC20 other = new TestERC20("Other", "OTH", address(this));

    assertEq(manager.depositSubsidy(IERC20(address(other))), 0);
  }

  function test_GivenSwapRouteToken_WhenQueried_ThenItsGasModelIsUsed() external {
    vm.fee(GAS_LEG_UNIT_FEE);
    _configure(FEE, type(uint128).max, FEE);
    _fund(10e18);

    assertEq(manager.depositSubsidy(IERC20(0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48)), 395_000 * 1e12);
    assertEq(manager.depositSubsidy(IERC20(0xdAC17F958D2ee523a2206206994597C13D831ec7)), 394_000 * 1e12);
  }

  function test_GivenSixDecimalToken_WhenQueried_ThenAmountUsesTokenDecimals() external {
    SixDecERC20 token = new SixDecERC20("Six", "SIX", address(this));
    DepositSubsidyPortal targetPortal = new DepositSubsidyPortal(IERC20(address(token)));
    DepositRouter router =
      new DepositRouter(IRollup(address(rollup)), address(accountRegistry), IOxidePortal(address(targetPortal)), 1e5);
    manager = new DepositSubsidyManager(OWNER, router, AggregatorV3Interface(address(feed)));
    vm.fee(GAS_LEG_UNIT_FEE);
    _configure(1e5, type(uint128).max, 1e5);
    token.mint(address(manager), SWEEP_GAS + 10e6);

    assertEq(manager.depositSubsidy(IERC20(address(token))), SWEEP_GAS);
  }

  function test_GivenBadFeedAnswer_WhenQueried_ThenZeroReturned() external {
    vm.fee(GAS_LEG_UNIT_FEE);
    _configure(FEE, type(uint128).max, FEE);
    _fund(GAS_LEG + 10e18);

    feed.setAnswer(-1);
    assertEq(manager.depositSubsidy(IERC20(address(underlying))), 0);

    feed.setAnswer(ETH_USD);
    feed.setUpdatedAt(block.timestamp + 1);
    assertEq(manager.depositSubsidy(IERC20(address(underlying))), 0);

    vm.warp(10 hours);
    feed.setUpdatedAt(block.timestamp - 1 hours - 1);
    assertEq(manager.depositSubsidy(IERC20(address(underlying))), 0);
  }

  function test_GivenCanonicalSIPADeposit_WhenSwept_ThenSubsidyIsPaidDirectly() external {
    vm.fee(GAS_LEG_UNIT_FEE);
    _configure(FEE, type(uint128).max, FEE);
    _fund(GAS_LEG + 10e18);
    bytes32 commitment = keccak256("subsidized");
    DepositSIPA sipa = _sipa(depositRouter, commitment);
    underlying.mint(address(sipa), DEPOSIT_AMOUNT);

    sipa.sweep(address(underlying), relayer, address(manager), _intent(commitment), "");

    assertEq(underlying.balanceOf(relayer), FEE + GAS_LEG);
    assertEq(underlying.balanceOf(address(manager)), 10e18);
  }

  function test_GivenZeroManager_WhenSwept_ThenOnlyTheFeeIsPaid() external {
    vm.fee(GAS_LEG_UNIT_FEE);
    _configure(FEE, type(uint128).max, FEE);
    _fund(GAS_LEG + 10e18);
    bytes32 commitment = keccak256("fee-only");
    DepositSIPA sipa = _sipa(depositRouter, commitment);
    underlying.mint(address(sipa), DEPOSIT_AMOUNT);

    sipa.sweep(address(underlying), relayer, address(0), _intent(commitment), "");

    assertEq(underlying.balanceOf(relayer), FEE);
    assertEq(underlying.balanceOf(address(manager)), GAS_LEG + 10e18);
  }

  function test_GivenDepositFailure_WhenSwept_ThenNoSubsidyIsPaid() external {
    vm.fee(GAS_LEG_UNIT_FEE);
    _configure(FEE, type(uint128).max, FEE);
    _fund(GAS_LEG + 10e18);
    bytes32 commitment = keccak256("failed");
    DepositSIPA sipa = _sipa(depositRouter, commitment);
    underlying.mint(address(sipa), FEE);

    vm.expectRevert(abi.encodeWithSelector(Errors.DepositRouter__DepositBelowFee.selector, FEE, FEE));
    sipa.sweep(address(underlying), relayer, address(manager), _intent(commitment), "");

    assertEq(underlying.balanceOf(relayer), 0);
    assertEq(underlying.balanceOf(address(manager)), GAS_LEG + 10e18);
  }

  function test_GivenNonSIPACaller_WhenClaimed_ThenReverts() external {
    vm.expectRevert(abi.encodeWithSelector(Errors.DepositSubsidyManager__UnauthorizedSIPA.selector, address(this)));
    manager.claimDepositSubsidy(IERC20(address(underlying)), relayer);
  }

  function test_GivenCloneFromWrongDeployer_WhenClaimed_ThenReverts() external {
    bytes memory args = abi.encode(
      bytes32(uint256(1)), makeAddr("recovery"), ROLLUP_VERSION, IDepositRouter(address(depositRouter)), true
    );
    address impostor = Clones.cloneWithImmutableArgs(sipaFactory.depositSIPAImplementation(), args);

    vm.prank(impostor);
    vm.expectRevert(abi.encodeWithSelector(Errors.DepositSubsidyManager__UnauthorizedSIPA.selector, impostor));
    manager.claimDepositSubsidy(IERC20(address(underlying)), relayer);
  }

  function test_GivenCanonicalSIPAForOtherRouter_WhenClaimed_ThenReverts() external {
    DepositRouter otherRouter =
      new DepositRouter(IRollup(address(rollup)), address(accountRegistry), IOxidePortal(address(portal)), FEE);
    DepositSIPA sipa = _sipa(otherRouter, keccak256("other-router"));

    vm.prank(address(sipa));
    vm.expectRevert(abi.encodeWithSelector(Errors.DepositSubsidyManager__UnauthorizedSIPA.selector, address(sipa)));
    manager.claimDepositSubsidy(IERC20(address(underlying)), relayer);
  }

  function test_GivenOwner_WhenDefunded_ThenBudgetReturnsToOwner() external {
    _fund(1000);

    vm.prank(OWNER);
    manager.defund();

    assertEq(underlying.balanceOf(OWNER), 1000);
    assertEq(underlying.balanceOf(address(manager)), 0);
  }

  function _sipa(DepositRouter router, bytes32 commitment) internal returns (DepositSIPA) {
    return DepositSIPA(
      sipaFactory.deploySIPA(
        sipaFactory.depositSIPAImplementation(),
        keccak256(_intent(commitment)),
        makeAddr("recovery"),
        ROLLUP_VERSION,
        address(router),
        true
      )
    );
  }

  function _intent(bytes32 commitment) internal pure returns (bytes memory) {
    return abi.encode(commitment);
  }

  function _configure(uint128 approximateMinProfit, uint128 max, uint128 minFee) internal {
    vm.prank(OWNER);
    manager.setDepositConfig(approximateMinProfit, max, minFee);
  }

  function _fund(uint256 amount) internal {
    underlying.mint(address(manager), amount);
  }
}
