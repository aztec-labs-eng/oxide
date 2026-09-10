// SPDX-License-Identifier: Apache-2.0
// Copyright 2025 Aztec Labs.
pragma solidity >=0.8.27;

import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {SafeERC20} from "@oz/token/ERC20/utils/SafeERC20.sol";
import {IDepositPool} from "./interfaces/IDepositPool.sol";
import {IOxidePortalDeposit} from "@core/interfaces/IOxidePortalDeposit.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {Errors} from "@periphery/Errors.sol";

contract DepositGateway is IDepositPool {
  using SafeERC20 for IERC20;

  address public immutable NAME_REGISTRY;
  IOxidePortalDeposit public immutable PORTAL;
  IERC20 public immutable UNDERLYING;
  uint256 public immutable ROLLUP_VERSION;

  constructor(IOxidePortal _portal, address _nameRegistry) {
    require(_nameRegistry != address(0), Errors.DepositGateway__MissingNameRegistry());
    PORTAL = IOxidePortalDeposit(address(_portal));
    UNDERLYING = _portal.UNDERLYING();
    ROLLUP_VERSION = _portal.ROLLUP_VERSION();
    NAME_REGISTRY = _nameRegistry;
    UNDERLYING.forceApprove(address(_portal), type(uint256).max);
  }

  function rollupVersion() external view returns (uint256) {
    return ROLLUP_VERSION;
  }

  function relayedDeposit(
    address _token,
    address _relayer,
    uint256 _amount,
    bytes32 _recipientCommitment,
    uint256 _fee
  ) external returns (bytes32 key, uint256 index, uint256 creditedAmount) {
    require(_token == address(UNDERLYING), Errors.DepositGateway__NoPortalForToken(_token));
    UNDERLYING.safeTransferFrom(msg.sender, address(this), _amount);
    require(_amount > _fee, Errors.DepositGateway__DepositBelowFee(_amount, _fee));
    (key, index, creditedAmount) = PORTAL.deposit(_recipientCommitment, _amount - _fee);
    if (_fee > 0) {
      UNDERLYING.safeTransfer(_relayer, _fee);
    }
  }
}
