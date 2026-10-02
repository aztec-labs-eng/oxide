// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {SIPABase} from "./SIPABase.sol";
import {INameRegistry} from "./interfaces/INameRegistry.sol";
import {IRegistrationController} from "./interfaces/IRegistrationController.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {ICurve3Pool} from "./interfaces/ICurve3Pool.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Errors} from "@periphery/Errors.sol";

uint256 constant REGISTRATION_SWEEP_FEE = 5e17;

contract RegistrationSIPA is SIPABase {
  INameRegistry public immutable NAME_REGISTRY;

  constructor(IOxidePortal portal_, INameRegistry nameRegistry, uint256 fee, ICurve3Pool threePool_)
    SIPABase(portal_, fee, threePool_)
  {
    require(address(nameRegistry) != address(0), Errors.RegistrationSIPA__ZeroNameRegistry());
    NAME_REGISTRY = nameRegistry;
  }

  function INTENT() external pure override returns (Intent) {
    return Intent.Registration;
  }

  function _execute(address token, bytes calldata intentData, bytes calldata proofs)
    internal
    override
    returns (Routing memory)
  {
    address settledToken = _swapToDai(token);
    (, uint256 fee, address beneficiary, bytes32 recipientCommitment,) =
      abi.decode(intentData, (bytes, uint256, address, bytes32, bytes32));
    IRegistrationController controller = IRegistrationController(NAME_REGISTRY.registrationController());
    controller.register(settledToken, IERC20(settledToken).balanceOf(address(this)), intentData, proofs);
    return Routing({token: settledToken, feeRecipient: beneficiary, fee: fee, remainderRecipient: recipientCommitment});
  }
}
