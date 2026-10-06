// SPDX-License-Identifier: Apache-2.0
// Copyright 2025 Aztec Labs.
pragma solidity >=0.8.27;

import {Ownable} from "@oz/access/Ownable.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@oz/token/ERC20/extensions/IERC20Metadata.sol";
import {Math} from "@oz/utils/math/Math.sol";
import {SafeERC20} from "@oz/token/ERC20/utils/SafeERC20.sol";
import {IOperationExecutor} from "./interfaces/IOperationExecutor.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {AggregatorV3Interface} from "./interfaces/AggregatorV3Interface.sol";
import {OxideConstants} from "@generated/OxideConstants.gen.sol";

abstract contract RelayerSubsidyMeter is Ownable {
  using SafeERC20 for IERC20;

  struct RelayerContext {
    bool relayerTransaction;
    bool executorStartedEmpty;
    uint256 executorHeadGas;
    uint256 calldataGas;
  }

  IERC20 public immutable TOKEN;
  uint8 public immutable TOKEN_DECIMALS;

  AggregatorV3Interface public immutable PRICE_FEED;
  uint256 internal constant MAX_PRICE_AGE = 1 hours;

  uint8 internal constant MAX_FEED_DECIMALS = 77;

  constructor(address _owner, address _portal, AggregatorV3Interface _priceFeed) Ownable(_owner) {
    _requireFeedWithCode(_priceFeed);
    IERC20 token = IOxidePortal(_portal).UNDERLYING();
    TOKEN = token;
    TOKEN_DECIMALS = IERC20Metadata(address(token)).decimals();
    PRICE_FEED = _priceFeed;
  }

  function _requireFeedWithCode(AggregatorV3Interface _priceFeed) internal view virtual;

  function defund() external onlyOwner {
    TOKEN.safeTransfer(owner(), TOKEN.balanceOf(address(this)));
  }

  function _relayerContext(IOperationExecutor _executor) internal view returns (RelayerContext memory context) {
    IOperationExecutor.ExecutionContext memory execution = _executor.executionContext();
    if (!execution.direct || address(execution.payoutToken) != address(TOKEN)) {
      return context;
    }
    context.relayerTransaction = true;
    context.executorStartedEmpty = execution.startedEmpty;
    context.executorHeadGas = execution.headGas;
    context.calldataGas = _calldataGas();
  }

  function _relayerHoldsNoToken() internal view returns (bool) {
    return TOKEN.balanceOf(tx.origin) == 0;
  }

  function _cappedGasPrice() internal view returns (uint256) {
    return Math.min(tx.gasprice, block.basefee + OxideConstants.MAX_PRIORITY_FEE_WEI);
  }

  function _calldataGas() internal pure returns (uint256) {
    uint256 size = msg.data.length;
    uint256 nonZero;
    assembly ("memory-safe") {
      let lowBits := 0x0101010101010101010101010101010101010101010101010101010101010101
      for { let offset := 0 } lt(offset, size) { offset := add(offset, 32) } {
        let word := calldataload(offset)
        word := or(word, shr(4, word))
        word := or(word, shr(2, word))
        word := or(word, shr(1, word))
        nonZero := add(nonZero, shr(248, mul(and(word, lowBits), lowBits)))
      }
    }
    return nonZero * 16 + (size - nonZero) * 4;
  }

  function _tokenWeiPerEth() internal view returns (uint256) {
    (, int256 usdPerEth,, uint256 updatedAt,) = PRICE_FEED.latestRoundData();
    uint8 feedDecimals = PRICE_FEED.decimals();
    if (
      usdPerEth < 0 || updatedAt > block.timestamp || block.timestamp - updatedAt > MAX_PRICE_AGE
        || feedDecimals > MAX_FEED_DECIMALS
    ) {
      return 0;
    }
    return Math.mulDiv(uint256(usdPerEth), 10 ** TOKEN_DECIMALS, 10 ** feedDecimals);
  }
}
