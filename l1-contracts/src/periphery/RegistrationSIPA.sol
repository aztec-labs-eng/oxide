// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {SIPABase} from "./SIPABase.sol";
import {IAccountRegistry} from "./interfaces/IAccountRegistry.sol";
import {IPoolRegistry} from "./interfaces/IPoolRegistry.sol";
import {IRegistrationTerms} from "./interfaces/IRegistrationTerms.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Errors} from "@periphery/Errors.sol";

contract RegistrationSIPA is SIPABase {
  function _execute(address token, bytes calldata intentData, bytes calldata proofs)
    internal
    override
    returns (Routing memory)
  {
    address registry = IPoolRegistry(address(_args().depositPool)).ACCOUNT_REGISTRY();
    address terms = IAccountRegistry(registry).registrationTerms();
    require(terms != address(0), Errors.RegistrationSIPA__TermsNotSet());
    return IRegistrationTerms(terms).register(token, IERC20(token).balanceOf(address(this)), intentData, proofs);
  }
}
