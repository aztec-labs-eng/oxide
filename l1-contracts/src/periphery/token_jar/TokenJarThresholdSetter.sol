// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IRollup} from "@aztec/core/interfaces/IRollup.sol";
import {IValidatorSelection} from "@aztec/core/interfaces/IValidatorSelection.sol";
import {CheckpointLog} from "@aztec/core/libraries/compressed-data/CheckpointLog.sol";
import {ETH_PER_FEE_ASSET_PRECISION} from "@aztec/core/libraries/compressed-data/fees/FeeConfig.sol";
import {IRegistry} from "@aztec/governance/interfaces/IRegistry.sol";
import {Timestamp} from "@aztec/shared/libraries/TimeMath.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Math} from "@oz/utils/math/Math.sol";
import {AggregatorV3Interface} from "@periphery/interfaces/AggregatorV3Interface.sol";
import {IExchangeReleaser} from "@periphery/interfaces/IExchangeReleaser.sol";
import {ChainlinkLib} from "@periphery/ChainlinkLib.sol";
import {Errors} from "@periphery/Errors.sol";

// solhint-disable-next-line oxide/no-comments
/**
 * @notice Sets the threshold of a token jar.
 * The jar holds protocol fees in many tokens.
 * Anyone who pays the threshold in AZTEC to the recipient can take the jar's full balance of the tokens they select.
 * This contract quotes the AZTEC amount that is worth `TARGET_USD`, and anyone can call `update` to write it.
 * A threshold that is too low sells the fees below their value.
 * Thus, the quote is `CLOSED` when the contract does not have a recent price that it can trust.
 */
contract TokenJarThresholdSetter {
  // solhint-disable oxide/no-comments
  /// @dev No one can pay this threshold, so the jar is closed.
  uint256 internal constant CLOSED = type(uint256).max;
  uint256 internal constant NO_PRICE = ChainlinkLib.NO_PRICE;

  uint256 internal constant MAX_CHECKPOINT_AGE = 15 minutes;
  uint256 internal constant ETH_USD_HEARTBEAT = 1 hours;

  /// @dev Each write cancels the releases that are pending, so the contract does not write a smaller change.
  uint256 internal constant MIN_THRESHOLD_CHANGE_BPS = 200;
  uint256 internal constant BPS_DENOMINATOR = 10_000;

  IRegistry public immutable REGISTRY;
  IRollup public immutable ROLLUP;
  AggregatorV3Interface public immutable ETH_USD_FEED;
  IERC20 public immutable AZTEC;
  address public immutable RECIPIENT;
  /// @notice The value of the threshold, in USD with 18 decimals.
  uint256 public immutable TARGET_USD;
  // solhint-enable oxide/no-comments
  uint256 internal immutable ETH_PRICE_IN_USD_PRECISION;

  constructor(
    IRegistry _registry,
    uint256 _rollupVersion,
    AggregatorV3Interface _ethUsdFeed,
    address _recipient,
    uint256 _targetUsd
  ) {
    require(address(_ethUsdFeed).code.length > 0, Errors.TokenJarThresholdSetter__FeedWithoutCode());
    require(_recipient != address(0), Errors.TokenJarThresholdSetter__ZeroRecipient());
    require(_targetUsd > 0, Errors.TokenJarThresholdSetter__ZeroTargetUsd());
    REGISTRY = _registry;
    ROLLUP = IRollup(address(_registry.getRollup(_rollupVersion)));
    ETH_USD_FEED = _ethUsdFeed;
    ETH_PRICE_IN_USD_PRECISION = 10 ** _ethUsdFeed.decimals();
    AZTEC = IERC20(address(ROLLUP.getFeeAsset()));
    RECIPIENT = _recipient;
    TARGET_USD = _targetUsd;
  }

  // solhint-disable-next-line oxide/no-comments
  /// @notice True if the quote opens or closes the jar, or moves the threshold by `MIN_THRESHOLD_CHANGE_BPS` or more.
  function canUpdate(IExchangeReleaser _releaser) external view returns (bool) {
    return _canUpdate(_releaser.threshold(), quote());
  }

  // solhint-disable oxide/no-comments
  /// @notice Returns the AZTEC amount worth `TARGET_USD`, or `CLOSED` if:
  /// - The pinned rollup is not canonical.
  /// - A price is old or invalid.
  // solhint-enable oxide/no-comments
  function quote() public view returns (uint256 threshold) {
    if (address(REGISTRY.getCanonicalRollup()) != address(ROLLUP)) {
      return CLOSED;
    }

    uint256 aztecPriceInEth = _aztecPriceInEth();
    if (aztecPriceInEth == NO_PRICE) {
      return CLOSED;
    }
    uint256 ethPriceInUsd = ChainlinkLib.freshPrice(ETH_USD_FEED, ETH_USD_HEARTBEAT);
    if (ethPriceInUsd == NO_PRICE) {
      return CLOSED;
    }
    threshold = Math.mulDiv(
      TARGET_USD,
      ETH_PER_FEE_ASSET_PRECISION * ETH_PRICE_IN_USD_PRECISION,
      aztecPriceInEth * ethPriceInUsd,
      Math.Rounding.Ceil
    );
  }

  // solhint-disable-next-line oxide/no-comments
  /// @notice Updates the given releaser with the current quote. It overwrites any other resource or recipient.
  function update(IExchangeReleaser _releaser) external {
    uint256 current = _releaser.threshold();
    uint256 next = quote();
    require(_canUpdate(current, next), Errors.TokenJarThresholdSetter__ChangeTooSmall(current, next));
    _releaser.setConfig({
      _resource: address(AZTEC),
      _resourceRecipient: RECIPIENT,
      _threshold: next,
      _maxReleaseLength: _releaser.maxReleaseLength()
    });
  }

  // solhint-disable-next-line oxide/no-comments
  /// @return True if the threshold should change from `_current` to `_next`.
  function _canUpdate(uint256 _current, uint256 _next) internal pure returns (bool) {
    if (_current == _next) {
      return false;
    }
    if (_current == CLOSED || _next == CLOSED) {
      return true;
    }
    uint256 change = _current > _next ? _current - _next : _next - _current;
    return change >= Math.mulDiv(_current, MIN_THRESHOLD_CHANGE_BPS, BPS_DENOMINATOR, Math.Rounding.Ceil);
  }

  function _aztecPriceInEth() internal view returns (uint256 aztecPriceInEth) {
    CheckpointLog memory latest = ROLLUP.getCheckpoint(ROLLUP.getPendingCheckpointNumber());
    if (block.timestamp > _proposedAt(latest) + MAX_CHECKPOINT_AGE) {
      return NO_PRICE;
    }
    aztecPriceInEth = latest.feeHeader.ethPerFeeAsset;
  }

  function _proposedAt(CheckpointLog memory _checkpoint) internal view returns (uint256 proposedAt) {
    proposedAt = Timestamp.unwrap(IValidatorSelection(address(ROLLUP)).getTimestampForSlot(_checkpoint.slotNumber));
  }
}
