// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Ownable} from "@oz/access/Ownable.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {SafeERC20} from "@oz/token/ERC20/utils/SafeERC20.sol";
import {IProverSubsidyManager} from "@core/interfaces/IProverSubsidyManager.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {Errors} from "@periphery/Errors.sol";

/// @notice Pays a flat token subsidy for each valid Portal prover-tip claim.
contract ProverSubsidyManager is IProverSubsidyManager, Ownable {
  using SafeERC20 for IERC20;

  address public immutable PORTAL;
  IERC20 public immutable TOKEN;

  uint256 public $subsidyPerClaim;

  constructor(address _owner, address _portal) Ownable(_owner) {
    require(_portal != address(0), Errors.ProverSubsidyManager__WrongPortal());
    PORTAL = _portal;
    TOKEN = IOxidePortal(_portal).UNDERLYING();
  }

  function setSubsidyPerClaim(uint256 _subsidyPerClaim) external onlyOwner {
    $subsidyPerClaim = _subsidyPerClaim;
  }

  function proverSubsidy(uint256 _claimCount) external view override returns (uint256) {
    uint256 quoted = _claimCount * $subsidyPerClaim;
    uint256 balance = TOKEN.balanceOf(address(this));
    return quoted < balance ? quoted : balance;
  }

  function release(uint256 _amount, address _recipient) external override {
    require(msg.sender == PORTAL, Errors.ProverSubsidyManager__UnauthorizedPortal());
    TOKEN.safeTransfer(_recipient, _amount);
  }

  function defund() external onlyOwner {
    TOKEN.safeTransfer(owner(), TOKEN.balanceOf(address(this)));
  }
}
