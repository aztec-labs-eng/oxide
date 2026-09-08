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
import {UniversalRouterLib} from "@periphery/fpc_funder/UniversalRouterLib.sol";
import {IFPCFunder} from "@periphery/interfaces/IFPCFunder.sol";
import {OxideConstants} from "@generated/OxideConstants.gen.sol";
import {Errors} from "@periphery/Errors.sol";

/// @notice Test-environment FPC funder: one Uniswap v4 pool from the portal underlying to the fee asset, through
///         the UniversalRouter. The pool is per environment — each environment has its own token. Deployed by
///         `DeployOxide` on every chain except mainnet, which gets `FPCFunderDAI`.
contract FPCFunderTestnet is IFPCFunder {
  using SafeERC20 for IERC20;

  uint256 internal constant BPS_DENOMINATOR = 10_000;

  // Funding limit and caller bounty configuration.
  uint256 internal constant MIN_FUNDABLE_BALANCE = 5e18;
  uint256 internal constant MAX_FUNDABLE_BALANCE = 500e18;
  uint256 internal constant MIN_BOUNTY_BPS = 1;
  uint256 internal constant MAX_BOUNTY_BPS = 1000;
  uint256 internal constant BOUNTY_RAMP_DURATION = 24 hours;

  // Sepolia UniversalRouter — every test environment runs on Sepolia.
  IUniversalRouter internal constant UNISWAP_UNIVERSAL_ROUTER =
    IUniversalRouter(0x3A9D48AB9751398BbFa63ad67599Bb04e4BdF98b);

  // Key fields of the underlying / fee-asset v4 pool; every environment's pool is created with this same key.
  uint24 internal constant POOL_FEE = 2500;
  int24 internal constant POOL_TICK_SPACING = 25;
  address internal constant POOL_HOOKS = address(0);

  IERC20 public immutable TESTNET_TOKEN;

  IERC20 public immutable FEE_ASSET;
  IFeeJuicePortal public immutable FEE_JUICE_PORTAL;

  /// @notice L2 recipient of every fee juice deposit.
  bytes32 public immutable L2_BENEFICIARY;

  /// @notice Timestamp of the last `swapAndDepositAsFeeJuice()`; anchors the bounty ramp.
  uint256 internal $lastFundedAt;

  /// @notice L1 block of the last successful funding call.
  uint256 internal $lastFundedBlock;

  constructor(IRegistry _registry, uint256 _rollupVersion, bytes32 _l2Beneficiary, IERC20 _testnetToken) {
    require(_l2Beneficiary != bytes32(0), Errors.FPCFunder__ZeroBeneficiary());
    IRollup rollup = IRollup(address(_registry.getRollup(_rollupVersion)));
    FEE_ASSET = rollup.getFeeAsset();
    FEE_JUICE_PORTAL = rollup.getFeeAssetPortal();
    L2_BENEFICIARY = _l2Beneficiary;
    TESTNET_TOKEN = _testnetToken;
    $lastFundedAt = block.timestamp;
    $lastFundedBlock = block.number;

    FEE_ASSET.forceApprove(address(FEE_JUICE_PORTAL), type(uint256).max);
  }

  /// @notice Swap the capped input amount, less the bounty, and deposit the fee asset for `L2_BENEFICIARY`.
  ///         Anyone can call this function. Only one successful call is allowed per L1 block.
  ///         The bounty is a share of the capped amount. It increases from `MIN_BOUNTY_BPS` to `MAX_BOUNTY_BPS`
  ///         over `BOUNTY_RAMP_DURATION` since the last successful call.
  function swapAndDepositAsFeeJuice() external override returns (bytes32 key, uint256 index) {
    require(block.number != $lastFundedBlock, Errors.FPCFunder__AlreadyFundedThisBlock());
    (uint256 balance, uint256 bounty) = quoteBalanceAndBounty();
    require(balance >= MIN_FUNDABLE_BALANCE, Errors.FPCFunder__BalanceBelowMinimum(balance, MIN_FUNDABLE_BALANCE));

    $lastFundedBlock = block.number;
    $lastFundedAt = block.timestamp;
    _swapToFeeAsset(balance - bounty);

    uint256 amount = FEE_ASSET.balanceOf(address(this));
    require(amount > 0, Errors.FPCFunder__NothingToDeposit());
    (key, index) =
      FEE_JUICE_PORTAL.depositToAztecPublic(L2_BENEFICIARY, amount, OxideConstants.PORTAL_CONSTANT_SECRET_HASH);

    emit Funded(amount, bounty, key, index);
    TESTNET_TOKEN.safeTransfer(msg.sender, bounty);
  }

  /// @notice The route's input token; the bounty is paid in it.
  function inputToken() public view override returns (IERC20) {
    return TESTNET_TOKEN;
  }

  /// @notice The swappable input balance and caller bounty for this block.
  function quoteBalanceAndBounty() public view override returns (uint256 balance, uint256 bounty) {
    if (block.number == $lastFundedBlock) {
      balance = 0;
    } else {
      balance = TESTNET_TOKEN.balanceOf(address(this));
      if (balance > MAX_FUNDABLE_BALANCE) {
        balance = MAX_FUNDABLE_BALANCE;
      }
    }

    if (balance < MIN_FUNDABLE_BALANCE) {
      bounty = 0;
    } else {
      bounty = (balance * _bountyBps()) / BPS_DENOMINATOR;
    }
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

  /// @dev Swaps `_amountIn` of the underlying along the pinned single-pool route into `FEE_ASSET`.
  function _swapToFeeAsset(uint256 _amountIn) private {
    TESTNET_TOKEN.safeTransfer(address(UNISWAP_UNIVERSAL_ROUTER), _amountIn);
    bytes[] memory inputs = new bytes[](1);
    inputs[0] = UniversalRouterLib.v4SwapAllInput(
      address(TESTNET_TOKEN),
      address(FEE_ASSET),
      /* amountOutMinimum */
      0,
      POOL_FEE,
      POOL_TICK_SPACING,
      POOL_HOOKS
    );
    UNISWAP_UNIVERSAL_ROUTER.execute(abi.encodePacked(uint8(Commands.V4_SWAP)), inputs, block.timestamp);
  }
}
