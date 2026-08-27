// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {SIPABase} from "./SIPABase.sol";
import {IAccountRegistry} from "./interfaces/IAccountRegistry.sol";
import {IRegistrationController} from "./interfaces/IRegistrationController.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/// @notice The registration intent: settle the name committed in `intentData` (the `registrationData` record) against
///         the registry's payment terms, then route the fee to the beneficiary and the remainder to the owner's L2
///         recipient.
///
///         `intentData` is the full registration record and MUST hash to this SIPA's `intentHash` (checked in the
///         base), so the routing keys the payer funded cannot be swapped. `proofs` carries the authorizations the
///         terms and registry verify but that are not committed: `(consentSig, DomainAuth, SignedTerms)`, forwarded
///         opaquely. The terms address is read from the registry this implementation pins, so `register` only ever
///         reaches the terms that registry blesses. The base moves every token; the terms contract writes the record
///         and returns the routing but never transfers.
contract RegistrationSIPA is SIPABase {
  /// @notice The registry whose blessed controller settles this intent. Baked into the implementation's code, so
  ///         every clone shares it; a registry migration ships a new implementation and factory, never a re-point.
  IAccountRegistry public immutable ACCOUNT_REGISTRY;

  constructor(IAccountRegistry _accountRegistry) {
    ACCOUNT_REGISTRY = _accountRegistry;
  }

  function _execute(address token, bytes calldata intentData, bytes calldata proofs)
    internal
    override
    returns (Routing memory)
  {
    IRegistrationController terms = IRegistrationController(ACCOUNT_REGISTRY.registrationController());
    return terms.register(token, IERC20(token).balanceOf(address(this)), intentData, proofs);
  }
}
