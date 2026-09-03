// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Aztec Labs.
pragma solidity >=0.8.27;

import {IFeeJuicePortal} from "@aztec/core/interfaces/IFeeJuicePortal.sol";
import {IRollup} from "@aztec/core/interfaces/IRollup.sol";
import {IRegistry} from "@aztec/governance/interfaces/IRegistry.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {SafeERC20} from "@oz/token/ERC20/utils/SafeERC20.sol";
import {Commands} from "@uniswap/universal-router/contracts/libraries/Commands.sol";
import {IUniversalRouter} from "@uniswap/universal-router/contracts/interfaces/IUniversalRouter.sol";
import {ActionConstants} from "@uniswap/v4-periphery/src/libraries/ActionConstants.sol";
import {UniversalRouterLib} from "./UniversalRouterLib.sol";
import {IFPCFunder} from "../interfaces/IFPCFunder.sol";
import {AggregatorV3Interface} from "../interfaces/AggregatorV3Interface.sol";
import {EthUsdMinOutLib} from "@periphery/EthUsdMinOutLib.sol";
import {OxideConstants} from "@generated/OxideConstants.gen.sol";
import {Errors} from "@periphery/Errors.sol";

/// @notice Receives the Portal's FPC funding cuts, converts them into fee juice and deposits the fee juice into the
///         FPC that all the users share.
///         Mainnet route, DAI to AZTEC via: DAI -> USDC -> WETH as one multihop swap on Uniswap v3, eth unwrap,
///         and native ETH -> AZTEC
contract FPCFunderDAI is IFPCFunder {
  using SafeERC20 for IERC20;

  uint256 internal constant BPS_DENOMINATOR = 10_000;

  // Caller-bounty and minimum-balance config.
  uint256 internal constant MIN_FUNDABLE_BALANCE = 5e18;
  uint256 internal constant MIN_BOUNTY_BPS = 1;
  uint256 internal constant MAX_BOUNTY_BPS = 1000;
  uint256 internal constant BOUNTY_RAMP_DURATION = 24 hours;

  IUniversalRouter internal constant UNISWAP_UNIVERSAL_ROUTER =
    IUniversalRouter(0x66a9893cC07D91D95644AEDD05D03f95e1dBA8Af);

  // Tokens
  IERC20 internal constant DAI = IERC20(0x6B175474E89094C44Da98b954EedeAC495271d0F);
  IERC20 internal constant USDC = IERC20(0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48);
  address internal constant WETH = 0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2;

  // DAI/USDC pool
  uint24 internal constant DAI_USDC_POOL_FEE = 100;

  // USDC/WETH pool
  uint24 internal constant USDC_WETH_POOL_FEE = 500;

  // ETH/AZTEC pool
  uint24 internal constant AZTEC_ETH_POOL_FEE = 500;
  int24 internal constant AZTEC_ETH_POOL_TICK_SPACING = 10;
  address internal constant AZTEC_ETH_POOL_HOOKS = 0xd53006d1e3110fD319a79AEEc4c527a0d265E080;

  /// @notice Slippage the DAI -> ETH legs accept from the Chainlink ETH/USD price.
  uint256 internal constant ETH_MAX_SLIPPAGE_BPS = 200;

  IERC20 public immutable FEE_ASSET;
  IFeeJuicePortal public immutable FEE_JUICE_PORTAL;
  AggregatorV3Interface public immutable ETH_USD_FEED;

  /// @notice L2 recipient of every fee juice deposit.
  bytes32 public immutable L2_BENEFICIARY;

  /// @notice Timestamp of the last `swapAndDepositAsFeeJuice()`; anchors the bounty ramp.
  uint256 internal $lastFundedAt;

  constructor(IRegistry _registry, uint256 _rollupVersion, bytes32 _l2Beneficiary, AggregatorV3Interface _ethUsdFeed) {
    require(_l2Beneficiary != bytes32(0), Errors.FPCFunder__ZeroBeneficiary());
    require(address(_ethUsdFeed).code.length > 0, Errors.FPCFunder__FeedWithoutCode());
    IRollup rollup = IRollup(address(_registry.getRollup(_rollupVersion)));
    FEE_ASSET = rollup.getFeeAsset();
    FEE_JUICE_PORTAL = rollup.getFeeAssetPortal();
    L2_BENEFICIARY = _l2Beneficiary;
    ETH_USD_FEED = _ethUsdFeed;
    $lastFundedAt = block.timestamp;

    FEE_ASSET.forceApprove(address(FEE_JUICE_PORTAL), type(uint256).max);
  }

  /**
   * @notice Swap the balance into the fee asset and deposit it to Aztec for `L2_BENEFICIARY`. Permissionless.
   *         Pays the caller a bounty from the balance after the swap: a share that ramps from `MIN_BOUNTY_BPS`
   *         to `MAX_BOUNTY_BPS` over `BOUNTY_RAMP_DURATION` since the last `swapAndDepositAsFeeJuice()`.
   */
  function swapAndDepositAsFeeJuice() external override returns (bytes32 key, uint256 index) {
    (uint256 balance, uint256 bounty) = quoteBalanceAndBounty();
    require(balance >= MIN_FUNDABLE_BALANCE, Errors.FPCFunder__BalanceBelowMinimum(balance, MIN_FUNDABLE_BALANCE));

    $lastFundedAt = block.timestamp;
    _swapToFeeAsset(balance - bounty);

    uint256 amount = FEE_ASSET.balanceOf(address(this));
    require(amount > 0, Errors.FPCFunder__NothingToDeposit());
    (key, index) =
      FEE_JUICE_PORTAL.depositToAztecPublic(L2_BENEFICIARY, amount, OxideConstants.PORTAL_CONSTANT_SECRET_HASH);

    emit Funded(amount, bounty, key, index);
    DAI.safeTransfer(msg.sender, bounty);
  }

  /// @notice The route's input token; the bounty is paid in it.
  function inputToken() public pure override returns (IERC20) {
    return DAI;
  }

  /// @notice The balance and the caller bounty of a `swapAndDepositAsFeeJuice()` in this block. The bounty is
  ///         zero when the balance is below the fundable minimum.
  function quoteBalanceAndBounty() public view override returns (uint256 balance, uint256 bounty) {
    balance = DAI.balanceOf(address(this));
    if (balance < MIN_FUNDABLE_BALANCE) {
      return (balance, 0);
    }
    bounty = (balance * _bountyBps()) / BPS_DENOMINATOR;
  }

  /// @dev Linear ramp from `MIN_BOUNTY_BPS` to `MAX_BOUNTY_BPS` over `BOUNTY_RAMP_DURATION` since the last
  ///      `swapAndDepositAsFeeJuice()`.
  function _bountyBps() internal view returns (uint256) {
    uint256 elapsed = block.timestamp - $lastFundedAt;
    if (elapsed >= BOUNTY_RAMP_DURATION) {
      return MAX_BOUNTY_BPS;
    }
    return MIN_BOUNTY_BPS + ((MAX_BOUNTY_BPS - MIN_BOUNTY_BPS) * elapsed) / BOUNTY_RAMP_DURATION;
  }

  /// @notice Swaps `_amountIn` DAI into the AZTEC toekn along the pinned route.
  ///
  /// @dev We use a relatively relaxed fixed slippage setting on the DAI -> ETH route with min out calculated based on
  ///      a Chainlink ETH/USD price. The ETH->AZTEC leg is unprotected because there, given the swapped amounts,
  ///      attack is not profitable: at its 5 bps fee and its depth (a $24k front-run moves the price ~80 bps, Sep
  ///      2026) a sandwich only pays above ~$3,000 of input.
  function _swapToFeeAsset(uint256 _amountIn) private {
    // The v3 leg spends from the router's balance (the lib sets payerIsUser to false), so a plain transfer funds it.
    DAI.safeTransfer(address(UNISWAP_UNIVERSAL_ROUTER), _amountIn);
    uint256 ethMinOut = EthUsdMinOutLib.ethMinOut(ETH_USD_FEED, _amountIn, ETH_MAX_SLIPPAGE_BPS);

    bytes memory commands =
      abi.encodePacked(uint8(Commands.V3_SWAP_EXACT_IN), uint8(Commands.UNWRAP_WETH), uint8(Commands.V4_SWAP));
    bytes[] memory inputs = new bytes[](3);
    // The WETH out stays in the router; the unwrap then leaves its ETH there for the v4 settle.
    inputs[0] = UniversalRouterLib.v3SwapExactInInput(
      ActionConstants.ADDRESS_THIS,
      _amountIn,
      ethMinOut,
      abi.encodePacked(address(DAI), DAI_USDC_POOL_FEE, address(USDC), USDC_WETH_POOL_FEE, WETH)
    );
    inputs[1] = UniversalRouterLib.unwrapWethInput(ActionConstants.ADDRESS_THIS, ethMinOut);
    inputs[2] = UniversalRouterLib.v4SwapAllInput(
      address(0), address(FEE_ASSET), AZTEC_ETH_POOL_FEE, AZTEC_ETH_POOL_TICK_SPACING, AZTEC_ETH_POOL_HOOKS
    );

    UNISWAP_UNIVERSAL_ROUTER.execute(commands, inputs, block.timestamp);
  }
}
