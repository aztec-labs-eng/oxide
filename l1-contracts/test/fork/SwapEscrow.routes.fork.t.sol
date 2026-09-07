// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IERC20 as OzIERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IUniversalRouter} from "@uniswap/universal-router/contracts/interfaces/IUniversalRouter.sol";

import {DAI, USDC, USDT} from "@periphery/Pool.sol";
import {AggregatorV3Interface} from "@periphery/interfaces/AggregatorV3Interface.sol";
import {ICurve3Pool} from "@periphery/interfaces/ICurve3Pool.sol";
import {SwapEscrow} from "@periphery/swap_on_withdraw_feature/SwapEscrow.sol";
import {SwapEscrowFactory} from "@periphery/swap_on_withdraw_feature/SwapEscrowFactory.sol";

import {MainnetForkFixture} from "@test/fork/MainnetForkFixture.sol";

/// @notice The three `SwapEscrow` routes through the real 3pool, UniversalRouter and USDC/WETH pool at the pinned
///         block: fund the predicted escrow, `deployAndExecute` as a relayer, near-spot output to the recipient, tip
///         in DAI.
contract SwapEscrowRoutesForkTest is MainnetForkFixture {
  // Canonical addresses as pinned in `FPCFunderDAI.sol` (DAI/USDC/USDT come from `Pool.sol`).
  address internal constant UNIVERSAL_ROUTER = 0x66a9893cC07D91D95644AEDD05D03f95e1dBA8Af;
  address internal constant WETH = 0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2;
  ICurve3Pool internal constant THREE_POOL = ICurve3Pool(0xbEbc44782C7dB0a1A60Cb6fe97d0b483032FF1C7);
  /// @dev Chainlink ETH/USD, as pinned in `DeploySwapOnWithdraw.s.sol`; its slots are in the offline allocs fixture.
  AggregatorV3Interface internal constant ETH_USD_FEED =
    AggregatorV3Interface(0x5f4eC3Df9cbd43714FE2740f5E3616155c5b8419);

  uint256 internal constant AMOUNT = 2500e18;
  uint256 internal constant TIP = 5e18;
  uint256 internal constant SWAPPED = AMOUNT - TIP;

  /// @dev ETH/USDC spot at `FORK_BLOCK` is ~1878.7 (see `FPCFunderDAI.fork.t.sol`), so 2495 DAI is ~1.328 ETH; the
  ///      band allows ~1.5% for fees and impact across the two hops.
  uint256 internal constant ETH_OUT_BAND_LOW = 1.308e18;
  uint256 internal constant ETH_OUT_BAND_HIGH = 1.348e18;

  SwapEscrowFactory internal factory;
  address internal relayer = makeAddr("relayer");
  address internal recipient = makeAddr("recipient");

  function setUp() public override {
    _selectMainnetFork();
    // No `super.setUp()`: the escrow swaps against the real Uniswap deployment, not the base's mock stack.
    factory = new SwapEscrowFactory(
      OzIERC20(address(DAI)),
      address(USDC),
      address(USDT),
      WETH,
      IUniversalRouter(UNIVERSAL_ROUTER),
      THREE_POOL,
      ETH_USD_FEED
    );
  }

  function test_GivenUsdcRoute_WhenDeployed_ThenNearParityUsdcToRecipient() external {
    address escrow = _fundAndDeploy(0);

    // Single 3pool hop (0.015%): within 0.5% of parity (USDC is 6 decimals).
    uint256 usdcOut = USDC.balanceOf(recipient);
    assertGt(usdcOut, 2482e6);
    assertLt(usdcOut, 2508e6);
    assertGe(usdcOut, _stableMinOut());
    _assertTipPaidAndNothingSticks(escrow);
  }

  function test_GivenUsdtRoute_WhenDeployed_ThenNearParityUsdtToRecipient() external {
    address escrow = _fundAndDeploy(1);

    // Single 3pool hop (0.015%): within 1% of parity (USDT is 6 decimals).
    uint256 usdtOut = USDT.balanceOf(recipient);
    assertGt(usdtOut, 2470e6);
    assertLt(usdtOut, 2520e6);
    assertGe(usdtOut, _stableMinOut());
    _assertTipPaidAndNothingSticks(escrow);
  }

  function test_GivenEthRoute_WhenDeployed_ThenSpotConsistentEthToRecipient() external {
    address escrow = _fundAndDeploy(2);

    assertGt(recipient.balance, ETH_OUT_BAND_LOW);
    assertLt(recipient.balance, ETH_OUT_BAND_HIGH);
    // The live feed at `FORK_BLOCK` answers ~1878.76 USD/ETH, so the 200 bps minOut is ~1.3014 ETH, below the band.
    assertGe(recipient.balance, _ethMinOut());
    _assertTipPaidAndNothingSticks(escrow);
  }

  function _fundAndDeploy(uint8 _route) internal returns (address escrow) {
    SwapEscrow.Args memory args = SwapEscrow.Args({
      route: _route,
      recipient: recipient,
      recoveryAddress: makeAddr("recovery"),
      relayerTip: TIP,
      nonce: keccak256("fork-nonce")
    });
    escrow = factory.predictEscrowAddress(args);
    deal(address(DAI), escrow, AMOUNT);

    vm.prank(relayer);
    factory.deployAndExecute(args);
  }

  /// @dev The escrow's stable minOut for `SWAPPED`, in 6-decimal units.
  function _stableMinOut() internal view returns (uint256) {
    SwapEscrow escrow = SwapEscrow(factory.IMPLEMENTATION());
    return (SWAPPED * (escrow.BPS_DENOMINATOR() - escrow.STABLE_MAX_SLIPPAGE_BPS())) / escrow.BPS_DENOMINATOR() / 1e12;
  }

  /// @dev The escrow's ETH minOut for `SWAPPED`, from the live feed read the escrow itself makes.
  function _ethMinOut() internal view returns (uint256) {
    SwapEscrow escrow = SwapEscrow(factory.IMPLEMENTATION());
    (, int256 answer,, uint256 updatedAt,) = ETH_USD_FEED.latestRoundData();
    assertGt(answer, 0);
    assertLe(block.timestamp - updatedAt, escrow.MAX_PRICE_AGE());
    return (SWAPPED * 10 ** ETH_USD_FEED.decimals() * (escrow.BPS_DENOMINATOR() - escrow.ETH_MAX_SLIPPAGE_BPS()))
      / (uint256(answer) * escrow.BPS_DENOMINATOR());
  }

  function _assertTipPaidAndNothingSticks(address _escrow) internal view {
    assertEq(DAI.balanceOf(relayer), TIP);
    assertEq(DAI.balanceOf(_escrow), 0);
    assertEq(USDC.balanceOf(_escrow), 0);
    assertEq(USDT.balanceOf(_escrow), 0);
    assertEq(DAI.balanceOf(UNIVERSAL_ROUTER), 0);
    assertEq(OzIERC20(WETH).balanceOf(UNIVERSAL_ROUTER), 0);
    assertEq(UNIVERSAL_ROUTER.balance, 0);
  }
}
