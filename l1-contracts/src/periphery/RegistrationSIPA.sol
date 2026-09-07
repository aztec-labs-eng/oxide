// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {SIPABase} from "./SIPABase.sol";
import {INameRegistry} from "./interfaces/INameRegistry.sol";
import {IRegistrationController} from "./interfaces/IRegistrationController.sol";
import {IDepositPool} from "./interfaces/IDepositPool.sol";
import {IPoolRegistry} from "./interfaces/IPoolRegistry.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

// The relayer's cut of the registration fee: what a registration sweep pays whoever drives it, out of the deposit.
//
// This is a user price scaled to cost, not cost recovery — `sweepForSubsidy` is what makes the relayer whole. A
// registration sweep writes two registries, deploys the owner's 4337 account and notifies the name portal, and
// measures 511,238 gas against a plain bridge's 216,948: 2.36x. Holding the deposit's 0.25 USD at that ratio gives
// roughly 0.59, and 0.5 sits just under it. At 3,000 USD/ETH the subsidy stops covering the sweep at about 8.09
// gwei, well clear of the 6 gwei operating target.
//
// Self-funding a registration to farm the fee still loses about 0.40 USD, so it stays unprofitable.
//
// It also has to clear `cfg.minFee`, or `quoteSubsidy` returns zero and the subsidy never engages at all.
//
// The registration fee the controller charges is larger than this: the remainder reaches the FPC funder. A deploy
// -time check reads `RegistrationController.REGISTRATION_FEE` back and refuses a deploy where it sits below this.
uint256 constant REGISTRATION_SWEEP_FEE = 5e17;

/// @notice The registration intent: register the name committed in `intentData` (the `registrationData` payload)
///         with the current controller, then charge exactly the fee the payload commits — the relayer's cut out of
///         it, the rest to exactly the beneficiary it commits — and bridge the remainder to the owner's L2 recipient.
///
///         `intentData` is the full registration payload — the identity record plus the payment: `fee`,
///         `beneficiary`, `recipientCommitment` and `namePortalRecipient` — and MUST hash to this SIPA's
///         `intentHash` (checked in the base), so nothing the payer funded can be swapped. `proofs` carries the
///         authorizations the controller and registry verify but that are not committed: `(consentSig, DomainAuth,
///         SignedTerms)`, forwarded opaquely. The controller address is read through this implementation's own pinned
///         deposit pool, so `register` only ever reaches the controller the registry that pool serves blesses — but
///         the routing the base applies is decoded from the committed payload, never taken from the controller. The
///         controller verifies the committed payment and writes the name and record; it can refuse the sweep, and it
///         cannot re-price or redirect it, so the registry swapping the controller after the payer funded cannot take
///         more than the fee they committed. The base moves every token; the controller never transfers.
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
    (, uint256 fee, address beneficiary, bytes32 recipientCommitment,) =
      abi.decode(intentData, (bytes, uint256, address, bytes32, bytes32));
    address nameRegistry = IPoolRegistry(address(DEPOSIT_POOL)).NAME_REGISTRY();
    IRegistrationController controller = IRegistrationController(INameRegistry(nameRegistry).registrationController());
    controller.register(token, IERC20(token).balanceOf(address(this)), intentData, proofs);
    return Routing({feeRecipient: beneficiary, fee: fee, remainderRecipient: recipientCommitment});
  }
}
