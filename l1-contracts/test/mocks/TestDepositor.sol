// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {SafeERC20} from "@oz/token/ERC20/utils/SafeERC20.sol";
import {IVerifiedOxidePortal} from "@core/interfaces/IVerifiedOxidePortal.sol";
import {MessageRootLib} from "@core/lib/MessageRootLib.sol";

contract TestDepositor {
  using SafeERC20 for IERC20;

  function presentAndDeposit(
    IVerifiedOxidePortal _portal,
    IERC20 _token,
    bytes32 _recipientCommitment,
    uint256 _maxAmount,
    uint256 _deadline,
    MessageRootLib.Witness calldata _witness,
    uint256 _amount
  ) external returns (bytes32 key, uint256 index, uint256 creditedAmount) {
    _token.forceApprove(address(_portal), _amount);
    _portal.presentAuthorization(_recipientCommitment, _maxAmount, _deadline, _witness);
    return _portal.deposit(_recipientCommitment, _amount);
  }
}
