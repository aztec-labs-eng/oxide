// SPDX-License-Identifier: Apache-2.0
// Copyright 2025 Aztec Labs.
pragma solidity >=0.8.27;

import {Ownable} from "@oz/access/Ownable.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@oz/token/ERC20/extensions/IERC20Metadata.sol";
import {Math} from "@oz/utils/math/Math.sol";
import {SafeERC20} from "@oz/token/ERC20/utils/SafeERC20.sol";
import {IWithdrawalSubsidy} from "./interfaces/IWithdrawalSubsidy.sol";
import {IProverSubsidyManager} from "@core/interfaces/IProverSubsidyManager.sol";
import {AggregatorV3Interface} from "./interfaces/AggregatorV3Interface.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {IWithdrawalExecutor} from "@core/interfaces/IWithdrawalExecutor.sol";
import {Errors} from "@periphery/Errors.sol";

contract WithdrawalSubsidyManager is IProverSubsidyManager, IWithdrawalSubsidy, Ownable {
  using SafeERC20 for IERC20;

  struct FlowPricing {
    uint256 startPriceWei;
    uint256 modeledGas;
    uint256 maxSubsidy;
  }

  address public immutable PORTAL;
  IERC20 public immutable TOKEN;
  uint8 public immutable TOKEN_DECIMALS;

  AggregatorV3Interface public immutable PRICE_FEED;
  uint256 internal constant MAX_PRICE_AGE = 1 hours;

  uint8 internal constant MAX_FEED_DECIMALS = 77;

  uint256 public constant MAX_PRIORITY_FEE_WEI = 0.1 gwei;

  uint256 public constant TX_OVERHEAD_GAS = 58_000;

  mapping(IWithdrawalExecutor.Flow flow => FlowPricing pricing) public $flowPricing;

  mapping(address executor => bool allowed) public $allowedExecutors;

  uint256 public $subsidyPerProverClaim;

  constructor(address _owner, address _portal, AggregatorV3Interface _priceFeed) Ownable(_owner) {
    require(address(_priceFeed).code.length > 0, Errors.WithdrawalSubsidyManager__FeedWithoutCode());
    IOxidePortal portal = IOxidePortal(_portal);
    PORTAL = _portal;
    IERC20 token = portal.UNDERLYING();
    TOKEN = token;
    TOKEN_DECIMALS = IERC20Metadata(address(token)).decimals();
    PRICE_FEED = _priceFeed;
  }

  function setFlowPricing(IWithdrawalExecutor.Flow _flow, FlowPricing calldata _pricing) external onlyOwner {
    $flowPricing[_flow] = _pricing;
  }

  function setProverClaimSubsidy(uint256 _subsidyPerProverClaim) external onlyOwner {
    $subsidyPerProverClaim = _subsidyPerProverClaim;
  }

  function setExecutorAllowed(address _executor, bool _allowed) external onlyOwner {
    $allowedExecutors[_executor] = _allowed;
  }

  function paySubsidy(IWithdrawalExecutor.Flow _flow, address _tipRecipient)
    external
    override(IWithdrawalSubsidy)
    returns (uint256 subsidy)
  {
    require($allowedExecutors[msg.sender], Errors.WithdrawalSubsidyManager__UnauthorizedExecutor());
    require(_tipRecipient != address(0), Errors.WithdrawalSubsidyManager__ZeroTipRecipient());

    subsidy = quoteSubsidy(_flow);
    if (subsidy > 0) {
      TOKEN.safeTransfer(_tipRecipient, subsidy);
    }
  }

  function quoteSubsidy(IWithdrawalExecutor.Flow _flow) public view returns (uint256) {
    FlowPricing memory pricing = $flowPricing[_flow];
    uint256 gasPrice = Math.min(tx.gasprice, block.basefee + MAX_PRIORITY_FEE_WEI);
    if (gasPrice <= pricing.startPriceWei) {
      return 0;
    }

    uint256 totalGas = pricing.modeledGas + TX_OVERHEAD_GAS;
    uint256 quoted = Math.mulDiv(totalGas * (gasPrice - pricing.startPriceWei), _tokenWeiPerEth(), 1e18);
    quoted = Math.min(quoted, pricing.maxSubsidy);
    return Math.min(TOKEN.balanceOf(address(this)), quoted);
  }

  function batchProverSubsidy(uint256 _numClaims) external view override returns (uint256) {
    uint256 quoted = _numClaims * $subsidyPerProverClaim;
    return Math.min(TOKEN.balanceOf(address(this)), quoted);
  }

  function release(IERC20 _token, uint256 _amount, address _to) external override {
    require(msg.sender == PORTAL, Errors.WithdrawalSubsidyManager__UnauthorizedPortal());
    require(address(_token) == address(TOKEN), Errors.WithdrawalSubsidyManager__WrongToken());
    _token.safeTransfer(_to, _amount);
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

  function defund() external onlyOwner {
    TOKEN.safeTransfer(owner(), TOKEN.balanceOf(address(this)));
  }
}
