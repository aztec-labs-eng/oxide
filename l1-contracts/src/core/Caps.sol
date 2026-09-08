// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {OxideConstants} from "@generated/OxideConstants.gen.sol";
import {Math} from "@oz/utils/math/Math.sol";
import {Errors} from "@core/lib/Errors.sol";

/**
 * @title Caps
 * @notice Refilling allowance limiting how much value can move through the inheriting contract.
 * @dev The allowance refills at `RATE` per second and is clamped to `GLOBAL_LIMIT`. Storage holds only the last
 *      usage timestamp and the allowance left at that point; the refill since is computed on read.
 */
abstract contract Caps {
  /// @notice Allowance refilled per second.
  uint256 public immutable RATE;

  /// @notice Ceiling the refilled allowance is clamped to.
  uint256 public immutable GLOBAL_LIMIT;

  /// @notice Timestamp `$cachedAvailable` was written at.
  uint256 public $lastUpdatedTime;

  /// @notice Allowance left as of `$lastUpdatedTime`, excluding the refill accrued since.
  uint256 public $cachedAvailable;

  /// @param _rate Allowance refilled per second.
  /// @param _globalLimit Ceiling of the allowance, and its starting value.
  constructor(uint256 _rate, uint256 _globalLimit) {
    RATE = _rate;
    GLOBAL_LIMIT = _globalLimit;

    $lastUpdatedTime = block.timestamp;
    $cachedAvailable = _globalLimit;
  }

  /// @notice Allowance usable right now, including the refill accrued since the last usage.
  /// @return Amount available, capped at `GLOBAL_LIMIT`.
  function getCurrentAvailable() public view returns (uint256) {
    uint256 increase = (block.timestamp - $lastUpdatedTime) * RATE;
    return Math.min($cachedAvailable + increase, GLOBAL_LIMIT);
  }

  /// @dev Charges `_amount` against the allowance. Reverts if it exceeds the per-transaction cap
  ///      `OxideConstants.TX_AMOUNT_CAP` or the allowance available now.
  /// @param _amount Amount to charge.
  function _markUsage(uint256 _amount) internal {
    require(_amount <= OxideConstants.TX_AMOUNT_CAP, Errors.Caps__TxLimitSurpassed());
    uint256 available = getCurrentAvailable();
    require(_amount <= available, Errors.Caps__GlobalLimitSurpassed());

    $lastUpdatedTime = block.timestamp;
    $cachedAvailable = available - _amount;
  }
}
