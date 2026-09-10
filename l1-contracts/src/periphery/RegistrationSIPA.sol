// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {SIPABase} from "./SIPABase.sol";
import {INameRegistry} from "./interfaces/INameRegistry.sol";
import {IRegistrationController} from "./interfaces/IRegistrationController.sol";
import {IDepositPool} from "./interfaces/IDepositPool.sol";
import {IPoolRegistry} from "./interfaces/IPoolRegistry.sol";
import {ThreePoolLib} from "./ThreePoolLib.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

uint256 constant REGISTRATION_SWEEP_FEE = 5e17;

contract RegistrationSIPA is SIPABase {
  constructor(IDepositPool pool, uint256 fee) SIPABase(pool, fee) {}

  function INTENT() external pure override returns (Intent) {
    return Intent.Registration;
  }

  function _execute(address token, bytes calldata intentData, bytes calldata proofs)
    internal
    override
    returns (Routing memory)
  {
    address settledToken = ThreePoolLib.swapToDai(token);
    (, uint256 fee, address beneficiary, bytes32 recipientCommitment,) =
      abi.decode(intentData, (bytes, uint256, address, bytes32, bytes32));
    address nameRegistry = IPoolRegistry(address(DEPOSIT_POOL)).NAME_REGISTRY();
    IRegistrationController controller = IRegistrationController(INameRegistry(nameRegistry).registrationController());
    controller.register(settledToken, IERC20(settledToken).balanceOf(address(this)), intentData, proofs);
    return Routing({token: settledToken, feeRecipient: beneficiary, fee: fee, remainderRecipient: recipientCommitment});
  }
}
