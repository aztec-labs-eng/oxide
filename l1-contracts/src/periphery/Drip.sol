// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Errors} from "@periphery/Errors.sol";

/// @notice Holds registration fees and releases them to a single fixed recipient — the FPC beneficiary (the oxide
///         funder that swaps to fee juice and bridges to L2). The recipient, the token, and the release rate are
///         all immutable, set once at deploy and reviewed there, exactly as `OxidePortal` fixes its own
///         `FPC_FUNDER`. There is no setter, withdraw, or drain path: funds can only ever move to `RECIPIENT`.
///
///         To change the beneficiary on an FPC roll, deploy a new Drip for the new funder and a registry pointing at
///         it; the old Drip finishes vesting its balance into the old funder, so nothing is stranded.
///
/// @dev    `release()` is permissionless and sends a fraction of the current balance for the elapsed time since the
///         last release. Every call updates `lastReleaseAt`, so a second call in the same block releases nothing, and
///         calling more frequently only lowers throughput (the fraction compounds on a smaller balance). The released
///         amount is therefore never more than `RELEASE_BPS_PER_DAY` of the balance per day. Custody — not the exact
///         vesting curve — is the security property: `RECIPIENT` is the only address funds can reach.
contract Drip {
  using SafeERC20 for IERC20;

  uint256 public constant BPS_DENOMINATOR = 10_000;
  uint256 private constant SECONDS_PER_DAY = 86_400;

  IERC20 public immutable TOKEN;
  address public immutable RECIPIENT;
  /// @notice Fraction of the balance released per day, in basis points of `BPS_DENOMINATOR`.
  uint256 public immutable RELEASE_BPS_PER_DAY;

  /// @notice Timestamp of the last `release()`; anchors the elapsed-time accrual.
  uint256 public lastReleaseAt;

  event Released(address indexed recipient, uint256 amount);

  constructor(IERC20 _token, address _recipient, uint256 _releaseBpsPerDay) {
    require(address(_token) != address(0), Errors.Drip__ZeroToken());
    require(_recipient != address(0), Errors.Drip__ZeroRecipient());
    require(_releaseBpsPerDay > 0 && _releaseBpsPerDay <= BPS_DENOMINATOR, Errors.Drip__InvalidRate());
    TOKEN = _token;
    RECIPIENT = _recipient;
    RELEASE_BPS_PER_DAY = _releaseBpsPerDay;
    lastReleaseAt = block.timestamp;
  }

  /// @notice The amount `release()` would send right now: the per-day fraction applied over the elapsed time,
  ///         capped at the whole balance.
  function releasable() public view returns (uint256) {
    uint256 balance = TOKEN.balanceOf(address(this));
    uint256 elapsed = block.timestamp - lastReleaseAt;
    uint256 amount = (balance * RELEASE_BPS_PER_DAY * elapsed) / (BPS_DENOMINATOR * SECONDS_PER_DAY);
    return amount > balance ? balance : amount;
  }

  /// @notice Release the accrued fraction to `RECIPIENT`. Permissionless — the recipient is fixed, so anyone may
  ///         push the vesting forward.
  function release() external returns (uint256 amount) {
    amount = releasable();
    lastReleaseAt = block.timestamp;
    if (amount > 0) {
      TOKEN.safeTransfer(RECIPIENT, amount);
    }
    emit Released(RECIPIENT, amount);
  }
}
