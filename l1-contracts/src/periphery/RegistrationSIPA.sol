// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {SIPABase} from "./SIPABase.sol";
import {INameRegistry} from "./interfaces/INameRegistry.sol";
import {IRegistrationController} from "./interfaces/IRegistrationController.sol";
import {IDepositPool} from "./interfaces/IDepositPool.sol";
import {IPoolRegistry} from "./interfaces/IPoolRegistry.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/// @dev Relayer's cut of a registration sweep, in fee-token units. It is one share of the registration fee, not an
///      extra charge: `RegistrationController.REGISTRATION_FEE` is the whole fee and must be at least this, and the
///      difference is what reaches the fee beneficiary.
uint256 constant REGISTRATION_SWEEP_FEE = 5e17;

/// @title RegistrationSIPA
/// @notice SIPA intent that claims a name as part of the deposit sweep. It registers the name committed in the
///         intent, pays the committed fee to the committed beneficiary, and bridges the remainder to the owner's L2
///         recipient.
/// @dev `intentData` is `abi.encode(recordData, fee, beneficiary, recipientCommitment, namePortalRecipient)` and must
///      hash to the clone's `intentHash`, which `SIPABase.sweep` checks. `proofs` carries the uncommitted
///      authorizations `abi.encode(consentSig, DomainAuth, SignedTerms)` and is forwarded to the controller opaquely.
contract RegistrationSIPA is SIPABase {
  /// @param pool Deposit pool every clone of this implementation settles into.
  /// @param fee Relayer cut each sweep pays out of the registration fee.
  constructor(IDepositPool pool, uint256 fee) SIPABase(pool, fee) {}

  /// @inheritdoc SIPABase
  function INTENT() external pure override returns (Intent) {
    return Intent.Registration;
  }

  /// @inheritdoc SIPABase
  /// @dev The controller is reached through this implementation's pinned deposit pool, so `register` only ever calls
  ///      the controller that pool's name registry blesses. The returned routing is decoded from `intentData` and
  ///      never taken from the controller: a swapped controller can refuse the sweep, but cannot re-price or redirect
  ///      it.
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
