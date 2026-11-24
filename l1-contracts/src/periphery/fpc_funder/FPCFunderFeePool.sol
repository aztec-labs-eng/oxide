// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Aztec Labs.
pragma solidity >=0.8.27;

import {IFeeJuicePortal} from "@aztec/core/interfaces/IFeeJuicePortal.sol";
import {IRollup} from "@aztec/core/interfaces/IRollup.sol";
import {IRegistry} from "@aztec/governance/interfaces/IRegistry.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {SafeERC20} from "@oz/token/ERC20/utils/SafeERC20.sol";
import {IFeePool} from "@periphery/interfaces/IFeePool.sol";
import {OxideConstants} from "@generated/OxideConstants.gen.sol";
import {Errors} from "@periphery/Errors.sol";

// solhint-disable-next-line oxide/no-comments
/// @notice Bridges the fee asset of a FeePool to the FPC as fee juice.
contract FPCFunderFeePool {
  using SafeERC20 for IERC20;

  event Funded(uint256 feeAssetAmount, bytes32 key, uint256 index);

  IRegistry public immutable REGISTRY;
  IRollup public immutable ROLLUP;
  IFeePool public immutable FEE_POOL;
  IERC20 public immutable FEE_ASSET;
  IFeeJuicePortal public immutable FEE_JUICE_PORTAL;

  bytes32 public immutable L2_BENEFICIARY;

  uint256 public immutable MIN_FUNDABLE_BALANCE;

  constructor(
    IRegistry _registry,
    uint256 _rollupVersion,
    bytes32 _l2Beneficiary,
    IFeePool _feePool,
    uint256 _minFundableBalance
  ) {
    require(_l2Beneficiary != bytes32(0), Errors.FPCFunder__ZeroBeneficiary());
    require(_minFundableBalance > 0, Errors.FPCFunder__ZeroMinimumBalance());
    REGISTRY = _registry;
    ROLLUP = IRollup(address(_registry.getRollup(_rollupVersion)));
    FEE_ASSET = ROLLUP.getFeeAsset();
    address poolToken = address(_feePool.TOKEN());
    require(poolToken == address(FEE_ASSET), Errors.FPCFunder__FeePoolTokenNotFeeAsset(poolToken, address(FEE_ASSET)));
    FEE_POOL = _feePool;
    FEE_JUICE_PORTAL = ROLLUP.getFeeAssetPortal();
    L2_BENEFICIARY = _l2Beneficiary;
    MIN_FUNDABLE_BALANCE = _minFundableBalance;

    FEE_ASSET.forceApprove(address(FEE_JUICE_PORTAL), type(uint256).max);
  }

  // solhint-disable-next-line oxide/no-comments
  /// @notice The amount that a call bridges now, or 0 when the rollup is not canonical.
  function fundableBalance() external view returns (uint256 balance) {
    if (_isCanonical()) {
      balance = FEE_POOL.available(address(this));
      if (balance < MIN_FUNDABLE_BALANCE) {
        balance = 0;
      }
    }
  }

  function depositAsFeeJuice() external returns (bytes32 key, uint256 index) {
    require(_isCanonical(), Errors.FPCFunder__RollupNotCanonical());
    // solhint-disable-next-line oxide/no-comments
    // Pulls all that is available for this contract
    uint256 amount = FEE_POOL.pull(type(uint256).max);
    require(amount >= MIN_FUNDABLE_BALANCE, Errors.FPCFunder__BalanceBelowMinimum(amount, MIN_FUNDABLE_BALANCE));

    (key, index) =
      FEE_JUICE_PORTAL.depositToAztecPublic(L2_BENEFICIARY, amount, OxideConstants.PORTAL_CONSTANT_SECRET_HASH);

    emit Funded(amount, key, index);
  }

  // solhint-disable-next-line oxide/no-comments
  /// @notice Leaves the pool once the rollup is not canonical.
  function renounce() external {
    require(!_isCanonical(), Errors.FPCFunder__RollupStillCanonical());
    uint256 leftover = FEE_ASSET.balanceOf(address(this));
    if (leftover > 0) {
      // solhint-disable-next-line oxide/no-comments
      // Nothing should send the fee asset here. But, just to be safe, return potential tokens to the pool.
      FEE_ASSET.safeTransfer(address(FEE_POOL), leftover);
    }
    FEE_POOL.renounce();
  }

  function _isCanonical() internal view returns (bool canonical) {
    canonical = address(REGISTRY.getCanonicalRollup()) == address(ROLLUP);
  }
}
