// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {SafeERC20} from "@oz/token/ERC20/utils/SafeERC20.sol";

contract MockDaiPortal {
  using SafeERC20 for IERC20;

  IERC20 public immutable UNDERLYING;
  uint256 public FPC_FUNDING_CUT = 1e17;

  bytes32 public lastRecipientCommitment;
  uint256 public lastAmount;
  uint256 public depositCount;
  uint256[] public amounts;

  constructor(IERC20 _underlying) {
    UNDERLYING = _underlying;
  }

  function deposit(bytes32 _recipientCommitment, uint256 _amount)
    external
    returns (bytes32 key, uint256 index, uint256 creditedAmount)
  {
    UNDERLYING.safeTransferFrom(msg.sender, address(this), _amount);
    lastRecipientCommitment = _recipientCommitment;
    lastAmount = _amount;
    depositCount++;
    amounts.push(_amount);
    return (bytes32(0), 0, _amount);
  }
}
