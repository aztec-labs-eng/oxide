// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {CallExecutor} from "@periphery/experiments/ai_call/CallExecutor.sol";
import {CallExecutorHelpers} from "@test/periphery/experiments/ai_call/CallExecutorTestBase.sol";
import {
  AiCallCuratorVault,
  AiCallLendingMarket,
  AiCallToken
} from "@test/periphery/experiments/ai_call/mocks/AiCallMocks.sol";
import {Test} from "forge-std/Test.sol";

contract AiCallCuratorVaultTest is Test {
  uint256 internal constant APY_BPS = 800;
  uint256 internal constant RESERVE = 1_000_000e18;
  address internal constant ALICE = address(0xA11CE);

  AiCallToken internal dai;
  AiCallLendingMarket internal market;
  AiCallCuratorVault internal vault;

  function setUp() public {
    dai = new AiCallToken();
    market = new AiCallLendingMarket(IERC20(address(dai)), APY_BPS);
    vault = new AiCallCuratorVault(IERC20(address(dai)), market, "Morpho DAI High Yield", "mDAI-hy");
    dai.mint(address(market), RESERVE);
    dai.mint(ALICE, 1000e18);
    vm.prank(ALICE);
    dai.approve(address(vault), type(uint256).max);
  }

  function test_WhenAUserDeposits_ThenTheVaultSuppliesTheMarketAndMintsShares() external {
    vm.prank(ALICE);
    uint256 shares = vault.deposit(1000e18, ALICE);

    assertEq(shares, 1000e18, "the first deposit mints one share per asset");
    assertEq(vault.balanceOf(ALICE), shares, "the receiver gets the shares");
    assertEq(dai.balanceOf(address(vault)), 0, "the vault keeps no idle asset");
    assertEq(market.supplyAssetsOf(address(vault)), 1000e18, "the vault supplies the market");
    assertEq(vault.totalAssets(), 1000e18, "the vault holds the deposit");
    assertEq(vault.apyBps(), APY_BPS, "the vault reports the market rate");
  }

  function test_WhenTimePasses_ThenTheSharesAccrueTheMarketRate() external {
    vm.prank(ALICE);
    uint256 shares = vault.deposit(1000e18, ALICE);
    vm.warp(block.timestamp + 365 days);

    assertEq(vault.convertToAssets(shares), 1080e18 - 1, "a year at 8% adds 80 DAI");
  }

  function test_WhenTheOwnerAddsInterest_ThenTheSharesAreWorthMore() external {
    vm.prank(ALICE);
    uint256 shares = vault.deposit(1000e18, ALICE);
    market.setApy(0);
    market.addInterest(50e18);

    assertEq(vault.convertToAssets(shares), 1050e18 - 1, "the interest goes to the suppliers");
  }

  function test_WhenTheUserRedeemsAfterTheYieldAccrues_ThenTheUserGetsMoreThanTheDeposit() external {
    vm.prank(ALICE);
    uint256 shares = vault.deposit(1000e18, ALICE);
    vm.warp(block.timestamp + 30 days);
    vm.prank(ALICE);
    uint256 assets = vault.redeem(shares, ALICE, ALICE);

    assertGt(assets, 1000e18, "the redeem pays the interest");
    assertEq(dai.balanceOf(ALICE), assets, "the user gets the assets");
    assertEq(vault.totalSupply(), 0, "no shares remain");
  }

  function test_WhenSomeoneElseChangesTheRate_ThenItReverts() external {
    vm.prank(ALICE);
    vm.expectRevert(AiCallLendingMarket.AiCallLendingMarket__NotOwner.selector);
    market.setApy(1);
  }

  function test_WhenTheMarketHasNoSuppliers_ThenAddInterestReverts() external {
    vm.expectRevert(AiCallLendingMarket.AiCallLendingMarket__NoSuppliers.selector);
    market.addInterest(1e18);
  }

  function test_WhenTheInterestExceedsTheReserve_ThenAddInterestReverts() external {
    vm.prank(ALICE);
    vault.deposit(1000e18, ALICE);

    vm.expectRevert(AiCallLendingMarket.AiCallLendingMarket__InsufficientReserve.selector);
    market.addInterest(RESERVE + 1);
  }
}

contract CallExecutorCuratorVaultTest is CallExecutorHelpers {
  uint256 internal constant AMOUNT = 1000e18;
  uint256 internal constant SPEND = AMOUNT - RELAYER_TIP;

  CallExecutor internal executor;
  AiCallLendingMarket internal market;
  AiCallCuratorVault internal vault;

  function setUp() public override {
    super.setUp();
    _initialize();
    _registerSigner();
    executor = new CallExecutor(IOxidePortal(address(portal)));
    market = new AiCallLendingMarket(IERC20(address(underlying)), 450);
    vault = new AiCallCuratorVault(IERC20(address(underlying)), market, "Morpho DAI Prime", "mDAI-prime");
    underlying.mint(address(market), 10 * AMOUNT);
    underlying.mint(address(portal), 100 * AMOUNT);
  }

  function _depositThroughExecutor(uint256 _minShares) internal {
    bytes memory callData = abi.encodeCall(vault.deposit, (SPEND, L1_RECIPIENT));
    CallExecutor.UserPayload memory p =
      _payload(address(vault), callData, SPEND, _oneCheck(address(vault), L1_RECIPIENT, _minShares));
    vm.prank(RELAYER);
    portal.withdraw(_callWithdrawArgs(portal, address(executor), AMOUNT, abi.encode(p)));
  }

  function test_WhenTheVaultMintsTheShares_ThenTheDepositSettles() external {
    _depositThroughExecutor(SPEND);

    assertEq(vault.balanceOf(L1_RECIPIENT), SPEND, "the recipient gets the shares");
    assertEq(market.supplyAssetsOf(address(vault)), SPEND, "the vault supplies the market");
    assertEq(underlying.balanceOf(RELAYER), RELAYER_TIP, "the relayer gets the tip");
    assertEq(underlying.balanceOf(address(executor)), 0, "the executor holds no asset");
    assertEq(vault.balanceOf(address(executor)), 0, "the executor holds no shares");
    assertEq(underlying.allowance(address(executor), address(vault)), 0, "the vault keeps no allowance");
  }

  function test_WhenTheVaultMintsFewerSharesThanTheMinimum_ThenTheFundsFallBack() external {
    uint256 inboxBefore = inbox.callCount();
    _depositThroughExecutor(SPEND + 1);

    assertEq(vault.balanceOf(L1_RECIPIENT), 0, "the deposit is undone");
    assertEq(market.supplyAssetsOf(address(vault)), 0, "the market supply is undone");
    assertEq(inbox.callCount(), inboxBefore + 1, "the funds fall back into the portal");
  }
}
