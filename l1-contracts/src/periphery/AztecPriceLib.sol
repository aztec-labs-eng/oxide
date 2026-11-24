// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IRollup} from "@aztec/core/interfaces/IRollup.sol";
import {IValidatorSelection} from "@aztec/core/interfaces/IValidatorSelection.sol";
import {CheckpointLog} from "@aztec/core/libraries/compressed-data/CheckpointLog.sol";
import {ETH_PER_FEE_ASSET_PRECISION} from "@aztec/core/libraries/compressed-data/fees/FeeConfig.sol";
import {Timestamp} from "@aztec/shared/libraries/TimeMath.sol";
import {Math} from "@oz/utils/math/Math.sol";
import {AggregatorV3Interface} from "@periphery/interfaces/AggregatorV3Interface.sol";
import {ChainlinkLib} from "@periphery/ChainlinkLib.sol";

library AztecPriceLib {
  struct Config {
    IRollup rollup;
    uint256 maxCheckpointAge;
    AggregatorV3Interface ethUsdFeed;
    uint256 ethUsdHeartbeat;
    uint256 ethPriceInUsdPrecision;
  }

  uint256 internal constant NO_PRICE = ChainlinkLib.NO_PRICE;

  function usdToAztec(Config memory _config, uint256 _usd, Math.Rounding _rounding)
    internal
    view
    returns (uint256 aztec)
  {
    uint256 aztecPriceInUsd = _aztecPriceInUsd(_config);
    if (aztecPriceInUsd == NO_PRICE) {
      return NO_PRICE;
    }
    aztec = Math.mulDiv(_usd, ETH_PER_FEE_ASSET_PRECISION * _config.ethPriceInUsdPrecision, aztecPriceInUsd, _rounding);
  }

  function aztecToUsd(Config memory _config, uint256 _aztec, Math.Rounding _rounding)
    internal
    view
    returns (uint256 usd)
  {
    uint256 aztecPriceInUsd = _aztecPriceInUsd(_config);
    if (aztecPriceInUsd == NO_PRICE) {
      return NO_PRICE;
    }
    usd = Math.mulDiv(_aztec, aztecPriceInUsd, ETH_PER_FEE_ASSET_PRECISION * _config.ethPriceInUsdPrecision, _rounding);
  }

  function freshAztecPriceInEth(IRollup _rollup, uint256 _maxCheckpointAge)
    internal
    view
    returns (uint256 aztecPriceInEth)
  {
    CheckpointLog memory latest = _rollup.getCheckpoint(_rollup.getPendingCheckpointNumber());
    if (block.timestamp > _proposedAt(_rollup, latest) + _maxCheckpointAge) {
      return NO_PRICE;
    }
    aztecPriceInEth = latest.feeHeader.ethPerFeeAsset;
    if (aztecPriceInEth == 0) {
      return NO_PRICE;
    }
  }

  // solhint-disable-next-line oxide/no-comments
  /// @dev The USD price of one AZTEC, with 12 decimals plus the decimals of the ETH/USD feed, or `NO_PRICE`.
  function _aztecPriceInUsd(Config memory _config) private view returns (uint256 aztecPriceInUsd) {
    uint256 aztecPriceInEth = freshAztecPriceInEth(_config.rollup, _config.maxCheckpointAge);
    if (aztecPriceInEth == NO_PRICE) {
      return NO_PRICE;
    }
    uint256 ethPriceInUsd = ChainlinkLib.freshPrice(_config.ethUsdFeed, _config.ethUsdHeartbeat);
    if (ethPriceInUsd == NO_PRICE) {
      return NO_PRICE;
    }
    aztecPriceInUsd = aztecPriceInEth * ethPriceInUsd;
  }

  function _proposedAt(IRollup _rollup, CheckpointLog memory _checkpoint) private view returns (uint256 proposedAt) {
    proposedAt = Timestamp.unwrap(IValidatorSelection(address(_rollup)).getTimestampForSlot(_checkpoint.slotNumber));
  }
}
