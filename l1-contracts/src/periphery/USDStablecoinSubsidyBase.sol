// SPDX-License-Identifier: Apache-2.0
// Copyright 2025 Aztec Labs.
pragma solidity >=0.8.27;

import {Ownable} from "@oz/access/Ownable.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@oz/token/ERC20/extensions/IERC20Metadata.sol";
import {Math} from "@oz/utils/math/Math.sol";
import {SafeERC20} from "@oz/token/ERC20/utils/SafeERC20.sol";
import {IOperationExecutor} from "./interfaces/IOperationExecutor.sol";
import {AggregatorV3Interface} from "./interfaces/AggregatorV3Interface.sol";
import {EthUsdMinOutLib} from "./EthUsdMinOutLib.sol";
import {Errors} from "./Errors.sol";
import {OxideConstants} from "@generated/OxideConstants.gen.sol";

// solhint-disable-next-line oxide/no-comments
/// @notice Shared base of the subsidies that pay relayer gas in a USD stablecoin, priced with a Chainlink ETH/USD feed.
abstract contract USDStablecoinSubsidyBase is Ownable {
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
  uint256 internal constant MAX_PRICE_AGE = EthUsdMinOutLib.MAX_PRICE_AGE;

  uint8 public constant FEED_DECIMALS = 8;

  event Defunded(IERC20 indexed token, address indexed to, uint256 amount);

  constructor(address _owner, IERC20 _token, AggregatorV3Interface _priceFeed) Ownable(_owner) {
    require(address(_priceFeed).code.length > 0, Errors.USDStablecoinSubsidyBase__FeedWithoutCode());
    // solhint-disable oxide/no-comments
    // The subsidy expects a Chainlink ETH/USD feed, which has 8 decimals.
    // solhint-enable oxide/no-comments
    uint8 feedDecimals = _priceFeed.decimals();
    require(feedDecimals == FEED_DECIMALS, Errors.USDStablecoinSubsidyBase__UnexpectedFeedDecimals(feedDecimals));
    TOKEN = _token;
    TOKEN_DECIMALS = IERC20Metadata(address(_token)).decimals();
    PRICE_FEED = _priceFeed;
  }

  function defund(IERC20 _token) external onlyOwner {
    address to = owner();
    uint256 amount = _token.balanceOf(address(this));
    _token.safeTransfer(to, amount);
    emit Defunded(_token, to, amount);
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

  // solhint-disable-next-line oxide/no-comments
  // We are willing to subsidize priority tip only up to a cap.
  function _cappedGasPrice() internal view returns (uint256) {
    return Math.min(tx.gasprice, block.basefee + OxideConstants.MAX_PRIORITY_FEE_WEI);
  }

  // solhint-disable-next-line oxide/no-comments
  // EIP-2028 gas of msg.data: 16 per non-zero byte, 4 per zero byte; counts 32 bytes per step.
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
    if (usdPerEth < 0 || updatedAt > block.timestamp || block.timestamp - updatedAt > MAX_PRICE_AGE) {
      return 0;
    }
    return Math.mulDiv(uint256(usdPerEth), 10 ** TOKEN_DECIMALS, 10 ** FEED_DECIMALS);
  }
}
