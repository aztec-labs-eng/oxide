// SPDX-License-Identifier: Apache-2.0
// Copyright 2025 Aztec Labs.
pragma solidity >=0.8.27;

import {Ownable} from "@oz/access/Ownable.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@oz/token/ERC20/extensions/IERC20Metadata.sol";
import {Math} from "@oz/utils/math/Math.sol";
import {SafeERC20} from "@oz/token/ERC20/utils/SafeERC20.sol";
import {ISubsidyManager} from "./interfaces/ISubsidyManager.sol";
import {AggregatorV3Interface} from "./interfaces/AggregatorV3Interface.sol";
import {ITippedPortal} from "@core/interfaces/ITippedPortal.sol";
import {Errors} from "@periphery/Errors.sol";

/**
 * @title OxideExitFixedProfitSubsidyManager
 * @notice Subsidy policy that targets a fixed token profit per operation on top of the batch's gas cost.
 *
 *         The subsidy is computed as:
 *
 *           gasPrice     = min(tx.gasprice, min(block.basefee + $maxPriorityFeeWei, $gasPriceCeilingWei));
 *           tokenWeiPerEth = usdPerEth * 10**tokenDecimals / 10**feedDecimals;
 *           gasCostToken = totalGas * gasPrice * tokenWeiPerEth / 1e18;
 *           required     = $fixedProfit + gasCostToken;
 *           uncapped     = required > tip ? required - tip : 0;
 *           subsidy      = min(uncapped, $maxSubsidy);
 *
 *         `totalGas` is the whole batch's measured gas (Pool + Portal + this manager, including calldata).
 *         Basefee is reimbursed in full; `$maxPriorityFeeWei` caps the submitter-controlled tip so an
 *         inflated tip can't drain the reserve, and `$gasPriceCeilingWei` is an absolute backstop against
 *         basefee spikes. The ETH→token rate is priced live from a Chainlink ETH/USD feed (the token is
 *         treated as USD-pegged).
 *
 *         Governance configures:
 *           per rail: fixedProfitToken, maxSubsidyToken
 *           global: gasPriceCeilingWei, maxPriorityFeeWei
 */
contract OxideExitFixedProfitSubsidyManager is ISubsidyManager, Ownable {
  using SafeERC20 for IERC20;

  /// @notice Selector-specific subsidy economics: the fixed token profit target and per-op subsidy cap.
  struct OperationConfig {
    uint256 fixedProfitToken;
    uint256 maxSubsidyToken;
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
    require(address(_priceFeed).code.length > 0, Errors.OxideExitFixedProfitSubsidyManager__FeedWithoutCode());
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

  function depositSubsidy(address, IERC20, uint256) external pure override returns (uint256) {
    return 0;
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

  function batchProverSubsidy(
    address _portal,
    ITippedPortal.RewardContext[] memory _contexts,
    bool _allowingSkip,
    address
  ) external view override returns (uint256) {
    // Only the strict `processProverClaims` entrypoint is subsidized; requests using the best-effort
    // `AllowingSkip` path are rejected. The best-effort path is mainly used by provers who did not 
    // complete the first-prover-registration flow, which is encouraged.
    require(!_allowingSkip, Errors.OxideExitFixedProfitSubsidyManager__ProverAllowingSkipUnsupported());
    return _quoteBatch(_portal, $gasModel.prover, $proverOpGas, $proverConfig, _contexts);
  }

  function release(IERC20 _token, uint256 _amount, address _to) external override {
    require(msg.sender == POOL, Errors.OxideExitFixedProfitSubsidyManager__UnauthorizedPool());
    require(address(_token) == address(TOKEN), Errors.OxideExitFixedProfitSubsidyManager__WrongToken());
    _token.safeTransfer(_to, _amount);
  }

  function _quoteBatch(
    address _portal,
    RailGasModel memory _rail,
    mapping(bytes4 => uint256) storage _opGas,
    mapping(bytes4 => OperationConfig) storage _configs,
    ITippedPortal.RewardContext[] memory _contexts
  ) internal view returns (uint256) {
    require(_portal == PORTAL, Errors.OxideExitFixedProfitSubsidyManager__WrongPortal());

    uint256 totalGas = _rail.batchBaseGas;
    uint256 totalTip = 0;
    uint256 summedProfit = 0;
    uint256 summedMaxSubsidy = 0;
    for (uint256 i = 0; i < _contexts.length; i++) {
      ITippedPortal.RewardContext memory ctx = _contexts[i];
      OperationConfig storage cfg = _configs[ctx.operationSelector];
      totalGas += _rail.perItemGas + _opGas[ctx.operationSelector];
      totalTip += ctx.tip;
      summedProfit += cfg.fixedProfitToken;
      summedMaxSubsidy += cfg.maxSubsidyToken;
    }

    uint256 gasCostToken = _priceGas(totalGas);
    uint256 required = summedProfit + gasCostToken;
    uint256 quoted = required > totalTip ? Math.min(required - totalTip, summedMaxSubsidy) : 0;
    if (TOKEN.balanceOf(address(this)) < quoted) {
      return 0;
    }
    return quoted;
  }

  function _priceGas(uint256 _gasUnits) internal view returns (uint256) {
    uint256 gasPrice = Math.min(tx.gasprice, Math.min(block.basefee + $maxPriorityFeeWei, $gasPriceCeilingWei));
    return Math.mulDiv(_gasUnits * gasPrice, _tokenWeiPerEth(), 1e18);
  }

  /// @notice Token base-units per 1 ETH, priced from the Chainlink ETH/USD feed (token treated as USD-pegged).
  function _tokenWeiPerEth() internal view returns (uint256) {
    (, int256 usdPerEth,,,) = PRICE_FEED.latestRoundData();
    return (uint256(usdPerEth) * 10 ** TOKEN_DECIMALS) / 10 ** PRICE_FEED.decimals();
  }

  function defund() external onlyOwner {
    TOKEN.safeTransfer(owner(), TOKEN.balanceOf(address(this)));
  }
}
