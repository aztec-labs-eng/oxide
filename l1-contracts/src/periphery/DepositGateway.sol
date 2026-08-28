// SPDX-License-Identifier: Apache-2.0
// Copyright 2025 Aztec Labs.
pragma solidity >=0.8.27;

import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {SafeERC20} from "@oz/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuardTransient} from "@oz/utils/ReentrancyGuardTransient.sol";
import {IDepositSubsidyManager} from "./interfaces/IDepositSubsidyManager.sol";
import {IDepositFeeStore} from "./interfaces/IDepositFeeStore.sol";
import {IDepositGateway} from "./interfaces/IDepositGateway.sol";
import {IDepositPool} from "./interfaces/IDepositPool.sol";
import {IDepositSwapAdapter} from "./interfaces/IDepositSwapAdapter.sol";
import {IOxidePortalDeposit} from "@core/interfaces/IOxidePortalDeposit.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {Errors} from "@periphery/Errors.sol";

/// @notice Routes SIPA balances into one Portal.
/// @dev This contract owns deposit fees and optional deposit-subsidy settlement. Pool does not own either flow.
contract DepositGateway is IDepositGateway, ReentrancyGuardTransient {
  using SafeERC20 for IERC20;

  address public immutable PORTAL;
  address public immutable ACCOUNT_REGISTRY;
  IERC20 public immutable TOKEN;
  uint256 public immutable ROLLUP_VERSION;

  /// @notice A route is fixed at construction. The contract has no route setters.
  mapping(address sentToken => IDepositSwapAdapter adapter) public $adapterForToken;

  constructor(IOxidePortal _portal, address _accountRegistry, IDepositSwapAdapter[] memory _adapters) {
    require(address(_portal) != address(0), Errors.DepositGateway__InvalidPortal());
    require(_accountRegistry != address(0), Errors.DepositGateway__MissingAccountRegistry());

    PORTAL = address(_portal);
    ACCOUNT_REGISTRY = _accountRegistry;
    TOKEN = _portal.UNDERLYING();
    ROLLUP_VERSION = _portal.ROLLUP_VERSION();

    TOKEN.forceApprove(address(_portal), type(uint256).max);
    for (uint256 i = 0; i < _adapters.length; i++) {
      IDepositSwapAdapter adapter = _adapters[i];
      require(address(adapter).code.length > 0, Errors.DepositGateway__InvalidAdapter());
      IERC20 inputToken = adapter.INPUT_TOKEN();
      require(address(inputToken) != address(0), Errors.DepositGateway__InvalidAdapterToken());
      require(inputToken != TOKEN, Errors.DepositGateway__DirectTokenAdapter());
      require(adapter.OUTPUT_TOKEN() == TOKEN, Errors.DepositGateway__WrongAdapterOutput());
      require(
        address($adapterForToken[address(inputToken)]) == address(0), Errors.DepositGateway__DuplicateAdapterToken()
      );
      $adapterForToken[address(inputToken)] = adapter;
    }
  }

  /// @inheritdoc IDepositPool
  function rollupVersion() external view override returns (uint256) {
    return ROLLUP_VERSION;
  }

  /// @inheritdoc IDepositPool
  function relayedDeposit(
    address _sentToken,
    address _relayer,
    uint256 _amount,
    bytes32 _recipientCommitment,
    address _subsidyManager,
    address _depositFeeStore
  ) external override nonReentrant returns (bytes32 key, uint256 index, uint256 creditedAmount) {
    require(_subsidyManager != address(0), Errors.DepositGateway__MissingSubsidyManager());
    require(_depositFeeStore != address(0), Errors.DepositGateway__MissingDepositFeeStore());

    (IERC20 depositToken, uint256 depositAmount) = _pullDeposit(IERC20(_sentToken), _amount);
    uint256 fee = IDepositFeeStore(_depositFeeStore).depositFee(depositToken);
    require(depositAmount > fee, Errors.DepositGateway__DepositBelowFee(depositAmount, fee));

    (key, index, creditedAmount) = IOxidePortalDeposit(PORTAL).deposit(_recipientCommitment, depositAmount - fee);

    _rewardRelayer(_subsidyManager, IERC20(_sentToken), depositToken, fee, _relayer);
  }

  /// @dev Pull the portal token directly. Route every other supported token through its pinned adapter.
  function _pullDeposit(IERC20 _tokenIn, uint256 _amount)
    internal
    returns (IERC20 depositToken, uint256 depositAmount)
  {
    if (_tokenIn == TOKEN) {
      _tokenIn.safeTransferFrom(msg.sender, address(this), _amount);
      return (_tokenIn, _amount);
    }

    IDepositSwapAdapter adapter = $adapterForToken[address(_tokenIn)];
    require(address(adapter) != address(0), Errors.DepositGateway__UnsupportedToken(address(_tokenIn)));
    uint256 outputBefore = TOKEN.balanceOf(address(this));
    _tokenIn.safeTransferFrom(msg.sender, address(this), _amount);
    _tokenIn.forceApprove(address(adapter), _amount);
    adapter.swap(_amount);
    _tokenIn.forceApprove(address(adapter), 0);
    return (TOKEN, TOKEN.balanceOf(address(this)) - outputBefore);
  }

  function _rewardRelayer(
    address _subsidyManager,
    IERC20 _sentToken,
    IERC20 _depositToken,
    uint256 _fee,
    address _relayer
  ) internal {
    uint256 subsidy = IDepositSubsidyManager(_subsidyManager).depositSubsidy(PORTAL, _sentToken, _fee);
    if (_fee > 0) {
      _depositToken.safeTransfer(_relayer, _fee);
    }
    if (subsidy > 0) {
      IDepositSubsidyManager(_subsidyManager).release(_depositToken, subsidy, _relayer);
    }
  }
}
