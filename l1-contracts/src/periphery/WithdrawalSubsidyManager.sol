// SPDX-License-Identifier: Apache-2.0
// Copyright 2025 Aztec Labs.
pragma solidity >=0.8.27;

import {Ownable} from "@oz/access/Ownable.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {Math} from "@oz/utils/math/Math.sol";
import {SafeERC20} from "@oz/token/ERC20/utils/SafeERC20.sol";
import {IWithdrawalSubsidyManager} from "./interfaces/IWithdrawalSubsidyManager.sol";
import {ITippedPortal} from "@core/interfaces/ITippedPortal.sol";
import {Errors} from "@periphery/Errors.sol";

/// @notice Pays a flat subsidy for each eligible prover claim.
contract WithdrawalSubsidyManager is IWithdrawalSubsidyManager, Ownable {
  using SafeERC20 for IERC20;

  struct Pricing {
    uint256 subsidyPerProverClaim;
  }

  address public immutable PORTAL;
  address public immutable DEPOSIT_ROUTER;
  IERC20 public immutable TOKEN;
  uint256 public $subsidyPerProverClaim;

  constructor(address _owner, address _portal, address _depositRouter) Ownable(_owner) {
    ITippedPortal portal = ITippedPortal(_portal);
    PORTAL = _portal;
    DEPOSIT_ROUTER = _depositRouter;
    TOKEN = portal.UNDERLYING();
  }

  function setPricing(Pricing calldata _p) external onlyOwner {
    $subsidyPerProverClaim = _p.subsidyPerProverClaim;
  }

  /// @notice Quote the subsidy for a batch of prover claims: a flat configured amount per claim.
  function batchProverSubsidy(uint256 _numClaims) external view override returns (uint256) {
    uint256 quoted = _numClaims * $subsidyPerProverClaim;
    return Math.min(TOKEN.balanceOf(address(this)), quoted);
  }

  function release(IERC20 _token, uint256 _amount, address _to) external override {
    require(msg.sender == DEPOSIT_ROUTER, Errors.WithdrawalSubsidyManager__UnauthorizedDepositRouter());
    require(address(_token) == address(TOKEN), Errors.WithdrawalSubsidyManager__WrongToken());
    _token.safeTransfer(_to, _amount);
  }

  function defund() external onlyOwner {
    TOKEN.safeTransfer(owner(), TOKEN.balanceOf(address(this)));
  }
}
