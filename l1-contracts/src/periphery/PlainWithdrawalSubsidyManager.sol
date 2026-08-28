// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Ownable} from "@oz/access/Ownable.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@oz/token/ERC20/extensions/IERC20Metadata.sol";
import {SafeERC20} from "@oz/token/ERC20/utils/SafeERC20.sol";
import {Math} from "@oz/utils/math/Math.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {PlainWithdrawalExecutor} from "@periphery/PlainWithdrawalExecutor.sol";
import {AggregatorV3Interface} from "@periphery/interfaces/AggregatorV3Interface.sol";
import {IPlainWithdrawalSubsidyManager} from "@periphery/interfaces/IPlainWithdrawalSubsidyManager.sol";
import {Errors} from "@periphery/Errors.sol";

/// @notice Pays a capped base-fee subsidy for the canonical plain withdrawal executor.
/// @dev The gas model prices less than the cheapest valid warm outer withdrawal transaction. This keeps a self-relay
///      subsidy below the farmer's gas cost. It does not promise relayer profit.
contract PlainWithdrawalSubsidyManager is IPlainWithdrawalSubsidyManager, Ownable {
  using SafeERC20 for IERC20;

  struct Config {
    /// @notice Maximum subsidy in underlying token base units. Zero disables the manager.
    uint128 maxSubsidy;
  }

  address public immutable PORTAL;
  address public immutable EXECUTOR;
  IERC20 public immutable TOKEN;
  uint8 public immutable TOKEN_DECIMALS;
  AggregatorV3Interface public immutable PRICE_FEED;

  /// @notice Maximum accepted age for the ETH/USD answer.
  uint256 internal constant MAX_PRICE_AGE = 1 hours;

  /// @notice Gas below the cheapest valid repeated warm plain-withdrawal outer transaction.
  uint256 public constant MODELED_PLAIN_WITHDRAWAL_GAS = 60_000;

  Config public $plainWithdrawalConfig;

  constructor(address _owner, IOxidePortal _portal, PlainWithdrawalExecutor _executor, AggregatorV3Interface _priceFeed)
    Ownable(_owner)
  {
    require(address(_portal).code.length > 0, Errors.PlainWithdrawalSubsidyManager__InvalidPortal());
    require(address(_executor).code.length > 0, Errors.PlainWithdrawalSubsidyManager__InvalidExecutor());
    require(address(_priceFeed).code.length > 0, Errors.PlainWithdrawalSubsidyManager__FeedWithoutCode());

    IERC20 token = _portal.UNDERLYING();
    require(_executor.PORTAL() == address(_portal), Errors.PlainWithdrawalSubsidyManager__WrongPortal());
    require(_executor.ASSET() == token, Errors.PlainWithdrawalSubsidyManager__WrongToken());

    PORTAL = address(_portal);
    EXECUTOR = address(_executor);
    TOKEN = token;
    TOKEN_DECIMALS = IERC20Metadata(address(token)).decimals();
    PRICE_FEED = _priceFeed;
  }

  /// @notice Sets the cap for one successful plain withdrawal subsidy.
  function setPlainWithdrawalConfig(uint128 _maxSubsidy) external onlyOwner {
    $plainWithdrawalConfig = Config({maxSubsidy: _maxSubsidy});
  }

  /// @notice Returns the current base-fee subsidy quote.
  function plainWithdrawalSubsidy() public view returns (uint256) {
    uint256 maxSubsidy = $plainWithdrawalConfig.maxSubsidy;
    uint256 balance = TOKEN.balanceOf(address(this));
    if (maxSubsidy == 0 || balance == 0) {
      return 0;
    }

    (, int256 usdPerEth,, uint256 updatedAt,) = PRICE_FEED.latestRoundData();
    if (usdPerEth <= 0 || updatedAt > block.timestamp || block.timestamp - updatedAt > MAX_PRICE_AGE) {
      return 0;
    }

    uint256 tokenUnitsPerEth = Math.mulDiv(uint256(usdPerEth), 10 ** TOKEN_DECIMALS, 10 ** PRICE_FEED.decimals());
    uint256 gasCost = Math.mulDiv(MODELED_PLAIN_WITHDRAWAL_GAS * block.basefee, tokenUnitsPerEth, 1 ether);
    return Math.min(gasCost, Math.min(maxSubsidy, balance));
  }

  /// @inheritdoc IPlainWithdrawalSubsidyManager
  function claimPlainWithdrawalSubsidy(address _tipRecipient) external override returns (uint256 subsidy) {
    require(msg.sender == EXECUTOR, Errors.PlainWithdrawalSubsidyManager__UnauthorizedExecutor());
    require(_tipRecipient != address(0), Errors.PlainWithdrawalSubsidyManager__ZeroTipRecipient());

    subsidy = plainWithdrawalSubsidy();
    if (subsidy > 0) {
      TOKEN.safeTransfer(_tipRecipient, subsidy);
    }
  }

  /// @notice Transfers the full manager balance to its owner.
  function defund() external onlyOwner {
    TOKEN.safeTransfer(owner(), TOKEN.balanceOf(address(this)));
  }
}
