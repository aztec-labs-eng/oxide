// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {SIPABase} from "./SIPABase.sol";
import {INameRegistry} from "./interfaces/INameRegistry.sol";
import {IRegistrationController} from "./interfaces/IRegistrationController.sol";
import {IDepositPool} from "./interfaces/IDepositPool.sol";
import {IPoolRegistry} from "./interfaces/IPoolRegistry.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/// @notice The registration intent: settle the name committed in `intentData` (the `registrationData` payload)
///         against the registry's payment terms, then route the fee to the beneficiary and the remainder to the
///         owner's L2 recipient.
///
///         `intentData` is the full registration payload — the identity record plus the payment routing — and MUST
///         hash to this SIPA's `intentHash` (checked in the base), so the routing keys the payer funded cannot be
///         swapped. `proofs` carries the authorizations the controller and registry verify but that are not
///         committed: `(consentSig, DomainAuth, SignedTerms)`, forwarded opaquely. The controller address is read
///         through this implementation's own pinned deposit pool, so `register` only ever reaches the controller the
///         registry that pool serves blesses. The base moves every token; the controller writes the record and
///         returns the routing but never transfers.
contract RegistrationSIPA is SIPABase {
  constructor(IDepositPool pool, address feeStore) SIPABase(pool, feeStore) {}

  function INTENT() external pure override returns (Intent) {
    return Intent.Registration;
  }

  function _execute(address token, bytes calldata intentData, bytes calldata proofs)
    internal
    override
    returns (Routing memory)
  {
    address nameRegistry = IPoolRegistry(address(DEPOSIT_POOL)).NAME_REGISTRY();
    IRegistrationController controller = IRegistrationController(INameRegistry(nameRegistry).registrationController());
    return controller.register(token, IERC20(token).balanceOf(address(this)), intentData, proofs);
  }
}
