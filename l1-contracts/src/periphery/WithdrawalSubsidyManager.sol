// SPDX-License-Identifier: Apache-2.0
// Copyright 2025 Aztec Labs.
pragma solidity >=0.8.27;

import {Ownable} from "@oz/access/Ownable.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@oz/token/ERC20/extensions/IERC20Metadata.sol";
import {Math} from "@oz/utils/math/Math.sol";
import {SafeERC20} from "@oz/token/ERC20/utils/SafeERC20.sol";
import {IWithdrawalSubsidyManager} from "./interfaces/IWithdrawalSubsidyManager.sol";
import {AggregatorV3Interface} from "./interfaces/AggregatorV3Interface.sol";
import {ITippedPortal} from "@core/interfaces/ITippedPortal.sol";
import {Errors} from "@periphery/Errors.sol";

/**
 * @title WithdrawalSubsidyManager
 * @notice Subsidy policy that targets a fixed token profit per operation on top of the batch's gas cost.
 *
 *         The subsidy is computed per operation and summed:
 *
 *           gasPrice   = min(tx.gasprice, min(block.basefee + $maxPriorityFeeWei, $gasPriceCeilingWei));
 *           tokenWeiPerEth = usdPerEth * 10**tokenDecimals / 10**feedDecimals;
 *           opGasCost  = (opGas + perItemGas + batchBaseGas / batchSize) * gasPrice * tokenWeiPerEth / 1e18;
 *           required   = $fixedProfit + opGasCost;
 *           subsidy    = Σ min(max(0, required - tip), $maxSubsidy);
 *
 *         Ops tipped below their selector's `minTipToken` are excluded from the quote entirely to avoid the
 *         subsidy manager being farmed; `minTipToken` is farm-safe while it is at least `fixedProfitToken`.
 *
 *         The gas model is the batch's measured gas (Pool + Portal + this manager, including calldata).
 *         Basefee is reimbursed in full; `$maxPriorityFeeWei` caps the submitter-controlled tip so an
 *         inflated tip can't drain the reserve, and `$gasPriceCeilingWei` is an absolute backstop against
 *         basefee spikes. The ETH→token rate is priced live from a Chainlink ETH/USD feed (the token is
 *         treated as USD-pegged).
 *
 *         Governance configures:
 *           per selector: fixedProfitToken, maxSubsidyToken, minTipToken
 *           global: gasPriceCeilingWei, maxPriorityFeeWei
 */
contract WithdrawalSubsidyManager is IWithdrawalSubsidyManager, Ownable {
  using SafeERC20 for IERC20;

  /// @notice Selector-specific subsidy economics: the fixed token profit target, per-op subsidy cap, and the
  ///         tip floor below which an op gets no subsidy.
  struct OperationConfig {
    uint256 fixedProfitToken;
    uint256 maxSubsidyToken;
    uint256 minTipToken;
  }

  struct RailGasModel {
    uint256 batchBaseGas;
    uint256 perItemGas;
  }

  struct GasModel {
    RailGasModel processor;
    RailGasModel prover;
  }

  struct SelectorGasModel {
    bytes4 selector;
    uint256 baseGas;
  }

  struct SelectorConfig {
    bytes4 selector;
    OperationConfig config;
  }

  struct GasModels {
    GasModel gasModel;
    SelectorGasModel[] processor;
    SelectorGasModel[] prover;
  }

  struct Pricing {
    uint256 gasPriceCeilingWei;
    uint256 maxPriorityFeeWei;
    SelectorConfig[] processor;
    SelectorConfig[] prover;
  }

  struct PricingScalars {
    uint256 gasPriceCeilingWei;
    uint256 maxPriorityFeeWei;
    uint256 tokenWeiPerEth;
  }

  address public immutable PORTAL;
  address public immutable POOL;
  IERC20 public immutable TOKEN;
  uint8 public immutable TOKEN_DECIMALS;

  /// @notice Chainlink ETH/USD feed used to price the ETH gas cost in the (USD-pegged) token.
  AggregatorV3Interface public immutable PRICE_FEED;

  /// @notice Max age of a feed answer before it is rejected as stale. Should be >= the feed's heartbeat.
  uint256 internal constant MAX_PRICE_AGE = 1 hours;

  mapping(bytes4 selector => uint256 baseGas) public $processorOpGas;
  mapping(bytes4 selector => uint256 baseGas) public $proverOpGas;
  mapping(bytes4 selector => OperationConfig config) public $processorConfig;
  mapping(bytes4 selector => OperationConfig config) public $proverConfig;

  /// @dev Internal (not an auto-getter): the nested-struct return would overflow the ABI decoder's stack in
  ///      on-chain callers. `getGasModel` returns it as a single memory struct.
  GasModel internal $gasModel;

  function getGasModel() external view returns (GasModel memory) {
    return $gasModel;
  }

  /// @notice Absolute ceiling on `tx.gasprice` used to price gas — a backstop against basefee spikes.
  uint256 internal $gasPriceCeilingWei;
  /// @notice Ceiling on the priority fee (`tx.gasprice − block.basefee`) reimbursed when pricing gas. Basefee
  ///         is passed through in full, so this bounds only the submitter-controlled tip: an inflated tip
  ///         can't drain subsidy, while a legitimate basefee spike is still reimbursed (up to the ceiling).
  uint256 internal $maxPriorityFeeWei;

  function getPricing() external view returns (PricingScalars memory) {
    return PricingScalars($gasPriceCeilingWei, $maxPriorityFeeWei, _tokenWeiPerEth());
  }

  event PricingSet(Pricing pricing);

  constructor(address _owner, address _portal, AggregatorV3Interface _priceFeed) Ownable(_owner) {
    require(address(_priceFeed).code.length > 0, Errors.WithdrawalSubsidyManager__FeedWithoutCode());
    ITippedPortal portal = ITippedPortal(_portal);
    PORTAL = _portal;
    POOL = portal.POOL();
    IERC20 token = portal.UNDERLYING();
    TOKEN = token;
    TOKEN_DECIMALS = IERC20Metadata(address(token)).decimals();
    PRICE_FEED = _priceFeed;
  }

  /// @notice Set the measured gas model: the per-rail batch base + per-item and the per-selector operation gas
  ///         for both rails.
  function setGasModels(GasModels calldata _m) external onlyOwner {
    $gasModel = _m.gasModel;
    for (uint256 i = 0; i < _m.processor.length; i++) {
      $processorOpGas[_m.processor[i].selector] = _m.processor[i].baseGas;
    }
    for (uint256 i = 0; i < _m.prover.length; i++) {
      $proverOpGas[_m.prover[i].selector] = _m.prover[i].baseGas;
    }
  }

  /// @notice Set the pricing / economics: the gas-to-token conversion knobs and the per-selector fixed-profit
  ///         targets + subsidy caps for both rails.
  function setPricing(Pricing calldata _p) external onlyOwner {
    $gasPriceCeilingWei = _p.gasPriceCeilingWei;
    $maxPriorityFeeWei = _p.maxPriorityFeeWei;
    for (uint256 i = 0; i < _p.processor.length; i++) {
      $processorConfig[_p.processor[i].selector] = _p.processor[i].config;
    }
    for (uint256 i = 0; i < _p.prover.length; i++) {
      $proverConfig[_p.prover[i].selector] = _p.prover[i].config;
    }
    emit PricingSet(_p);
  }

  function withdrawalSubsidy(address, ITippedPortal.RewardContext calldata, uint256)
    external
    pure
    override
    returns (uint256)
  {
    return 0;
  }

  function proverSubsidy(address, ITippedPortal.RewardContext calldata, uint256)
    external
    pure
    override
    returns (uint256)
  {
    return 0;
  }

  function batchWithdrawalSubsidy(address _portal, ITippedPortal.RewardContext[] memory _contexts, bool, address)
    external
    view
    override
    returns (uint256)
  {
    return _quoteBatch(_portal, $gasModel.processor, $processorOpGas, $processorConfig, _contexts);
  }

  function batchProverSubsidy(address _portal, ITippedPortal.RewardContext[] memory _contexts, address)
    external
    view
    override
    returns (uint256)
  {
    return _quoteBatch(_portal, $gasModel.prover, $proverOpGas, $proverConfig, _contexts);
  }

  function release(IERC20 _token, uint256 _amount, address _to) external override {
    require(msg.sender == POOL, Errors.WithdrawalSubsidyManager__UnauthorizedPool());
    require(address(_token) == address(TOKEN), Errors.WithdrawalSubsidyManager__WrongToken());
    _token.safeTransfer(_to, _amount);
  }

  function _quoteBatch(
    address _portal,
    RailGasModel memory _rail,
    mapping(bytes4 => uint256) storage _opGas,
    mapping(bytes4 => OperationConfig) storage _configs,
    ITippedPortal.RewardContext[] memory _contexts
  ) internal view returns (uint256) {
    require(_portal == PORTAL, Errors.WithdrawalSubsidyManager__WrongPortal());
    if (_contexts.length == 0) {
      return 0;
    }

    uint256 baseShareGas = _rail.batchBaseGas / _contexts.length;
    uint256 gasPrice = Math.min(tx.gasprice, Math.min(block.basefee + $maxPriorityFeeWei, $gasPriceCeilingWei));
    uint256 tokenRate = _tokenWeiPerEth();

    uint256 quoted = 0;
    for (uint256 i = 0; i < _contexts.length; i++) {
      ITippedPortal.RewardContext memory ctx = _contexts[i];
      OperationConfig storage cfg = _configs[ctx.operationSelector];
      // Avoid farming; farm-safe while minTipToken >= fixedProfitToken.
      if (ctx.tip < cfg.minTipToken) {
        continue;
      }
      uint256 opGasUnits = _rail.perItemGas + _opGas[ctx.operationSelector] + baseShareGas;
      uint256 required = cfg.fixedProfitToken + Math.mulDiv(opGasUnits * gasPrice, tokenRate, 1e18);
      if (required > ctx.tip) {
        quoted += Math.min(required - ctx.tip, cfg.maxSubsidyToken);
      }
    }

    if (TOKEN.balanceOf(address(this)) < quoted) {
      return 0;
    }
    return quoted;
  }

  /// @notice Token base-units per 1 ETH, priced from the Chainlink ETH/USD feed (token treated as USD-pegged).
  function _tokenWeiPerEth() internal view returns (uint256) {
    (, int256 answer,, uint256 updatedAt,) = PRICE_FEED.latestRoundData();
    require(answer >= 0, Errors.WithdrawalSubsidyManager__NegativePrice());
    require(block.timestamp - updatedAt <= MAX_PRICE_AGE, Errors.WithdrawalSubsidyManager__StalePrice());
    return (uint256(answer) * 10 ** TOKEN_DECIMALS) / 10 ** PRICE_FEED.decimals();
  }

  function defund() external onlyOwner {
    TOKEN.safeTransfer(owner(), TOKEN.balanceOf(address(this)));
  }
}
