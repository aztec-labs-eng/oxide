// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {SIPABase} from "./SIPABase.sol";
import {IAccountRegistry, DomainAuth, FeeWaiver} from "./interfaces/IAccountRegistry.sol";
import {IPoolRegistry} from "./interfaces/IPoolRegistry.sol";

/// @notice The registration intent: register the name committed in `intentData` (the `registrationData` record), then
///         route the fee to the beneficiary and the remainder to the owner's L2 recipient.
///
///         `intentData` is the full registration record and MUST hash to this SIPA's `intentHash` (checked in the
///         base), so the routing keys the payer funded cannot be swapped. `proofs` carries the authorizations the
///         registry verifies but that are not committed: `(consentSig, domainAuth, feeWaiver)`. The registry is read
///         from the SIPA's own deposit pool, so `register` only ever reaches the registry that pool trusts. The base
///         moves every token; `register` writes the record and deploys the account but never transfers.
contract RegistrationSIPA is SIPABase {
  function _execute(address token, bytes calldata intentData, bytes calldata proofs)
    internal
    override
    returns (Routing memory routing)
  {
    (bytes memory consentSig, DomainAuth memory domainAuth, FeeWaiver memory feeWaiver) =
      abi.decode(proofs, (bytes, DomainAuth, FeeWaiver));

    IAccountRegistry registry = IAccountRegistry(IPoolRegistry(address(_args().depositPool)).ACCOUNT_REGISTRY());
    (routing.feeRecipient, routing.fee, routing.remainderRecipient) =
      registry.register(token, intentData, consentSig, domainAuth, feeWaiver);
  }
}
