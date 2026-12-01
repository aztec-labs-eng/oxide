// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {MessageRootLib} from "@core/lib/MessageRootLib.sol";

interface IVerifiedOxidePortal is IOxidePortal {
  function presentAuthorization(
    bytes32 _recipientCommitment,
    uint256 _maxAmount,
    uint256 _deadline,
    MessageRootLib.Witness calldata _witness
  ) external;

  function DEPOSIT_AUTH() external view returns (bytes32);

  function MAX_PARTS() external view returns (uint256);
}
