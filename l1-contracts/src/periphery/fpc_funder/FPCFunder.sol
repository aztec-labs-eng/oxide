// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Aztec Labs.
pragma solidity >=0.8.27;

import {IFeeJuicePortal} from "@aztec/core/interfaces/IFeeJuicePortal.sol";
import {IRollup} from "@aztec/core/interfaces/IRollup.sol";
import {IRegistry} from "@aztec/governance/interfaces/IRegistry.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {SafeERC20} from "@oz/token/ERC20/utils/SafeERC20.sol";
import {IFPCFunder} from "../interfaces/IFPCFunder.sol";
import {OxideConstants} from "@generated/OxideConstants.gen.sol";
import {Errors} from "@periphery/Errors.sol";

/**
 * @notice Receives the Portal's FPC funding cuts and converts it into fee juice for a fixed L2 beneficiary.
 */
abstract contract FPCFunder is IFPCFunder {
  using SafeERC20 for IERC20;

  uint256 internal constant BPS_DENOMINATOR = 10_000;

  // Caller-bounty and minimum-balance config.
  uint256 internal constant MIN_FUNDABLE_BALANCE = 100e18;
  uint256 internal constant MIN_BOUNTY_BPS = 50;
  uint256 internal constant MAX_BOUNTY_BPS = 500;
  uint256 internal constant BOUNTY_RAMP_DURATION = 4 hours;

  IERC20 public immutable FEE_ASSET;
  IFeeJuicePortal public immutable FEE_JUICE_PORTAL;

  /// @notice L2 recipient of every fee juice deposit.
  bytes32 public immutable L2_BENEFICIARY;

  /// @notice Timestamp of the last `swapAndDepositAsFeeJuice()`; anchors the bounty ramp.
  uint256 internal $lastFundedAt;

  constructor(IRegistry _registry, uint256 _rollupVersion, bytes32 _l2Beneficiary) {
    require(_l2Beneficiary != bytes32(0), Errors.FPCFunder__ZeroBeneficiary());
    IRollup rollup = IRollup(address(_registry.getRollup(_rollupVersion)));
    FEE_ASSET = rollup.getFeeAsset();
    FEE_JUICE_PORTAL = rollup.getFeeAssetPortal();
    L2_BENEFICIARY = _l2Beneficiary;
    $lastFundedAt = block.timestamp;

    FEE_ASSET.forceApprove(address(FEE_JUICE_PORTAL), type(uint256).max);
  }

  /**
   * @notice Swap the balance into the fee asset and deposit it to Aztec for `L2_BENEFICIARY`. Permissionless.
   *         Pays the caller a bounty from the balance before the swap: a share that ramps from `MIN_BOUNTY_BPS`
   *         to `MAX_BOUNTY_BPS` over `BOUNTY_RAMP_DURATION` since the last `swapAndDepositAsFeeJuice()`.
   */
  function swapAndDepositAsFeeJuice() external override returns (bytes32 key, uint256 index) {
    (uint256 balance, uint256 bounty) = quoteBounty();
    require(balance >= MIN_FUNDABLE_BALANCE, Errors.FPCFunder__BalanceBelowMinimum(balance, MIN_FUNDABLE_BALANCE));

    $lastFundedAt = block.timestamp;
    _token().safeTransfer(msg.sender, bounty);
    _swapToFeeAsset(balance - bounty);

    uint256 amount = FEE_ASSET.balanceOf(address(this));
    require(amount > 0, Errors.FPCFunder__NothingToDeposit());
    (key, index) =
      FEE_JUICE_PORTAL.depositToAztecPublic(L2_BENEFICIARY, amount, OxideConstants.PORTAL_CONSTANT_SECRET_HASH);

    emit Funded(amount, bounty, key, index);
  }

  /// @notice The route's input token; the bounty is paid in it.
  function inputToken() public view override returns (IERC20) {
    return _token();
  }

  /// @notice The balance and the caller bounty of a `swapAndDepositAsFeeJuice()` in this block. The bounty is
  ///         zero when the balance is below the fundable minimum.
  function quoteBounty() public view override returns (uint256 balance, uint256 bounty) {
    balance = _token().balanceOf(address(this));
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

  /// @dev The route's input token.
  function _token() internal view virtual returns (IERC20);

  /// @dev Swaps `_amountIn` of the route's input token along the deployment's fixed route into `FEE_ASSET`.
  function _swapToFeeAsset(uint256 _amountIn) internal virtual;
}
