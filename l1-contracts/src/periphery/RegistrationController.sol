// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {SIPABase} from "./SIPABase.sol";
import {IAccountRegistry, DomainAuth} from "./interfaces/IAccountRegistry.sol";
import {IRegistrationController, FeeWaiver} from "./interfaces/IRegistrationController.sol";
import {Errors} from "@periphery/Errors.sol";

/// @notice The registration payment-policy seam: the registry gates `writeRegistration` on this contract, so the fee
///         schedule is swappable without redeploying the registry or re-pinning names — the operator deploys a new
///         controller and blesses it via `registry.setRegistrationController`.
///
///         This controller is a stub that accepts every caller and charges nothing: it decodes the consent and the
///         NameClaim from `proofs`, drives the registry's `writeRegistration` (which still verifies both), and routes
///         the whole balance to the owner's committed L2 recipient. The payment policy — fee token, floor, fee,
///         beneficiary allowlist, operator-signed terms, and the funded-SIPA caller authentication — is the
///         implementing controller's, layered on top of this seam.
contract RegistrationController is IRegistrationController {
  /// @dev Mirrors `AccountRegistry.RegistrationRecord`'s static layout; only `recipientCommitment` (the L2 remainder
  ///      recipient) is read here. The registry decodes the same bytes for the record it writes.
  struct RegistrationRecord {
    bytes32 nameHash;
    address owner;
    K1Point publicKey;
    bytes32 l2Address;
    address resolver;
    uint256 rollupVersion;
    uint256 beneficiaryId;
    bytes32 recipientCommitment;
  }

  struct K1Point {
    uint256 x;
    uint256 y;
  }

  /// @notice The registry this controller registers against.
  IAccountRegistry public immutable REGISTRY;

  constructor(IAccountRegistry registry) {
    require(address(registry) != address(0), Errors.RegistrationController__ZeroRegistry());
    REGISTRY = registry;
  }

  /// @inheritdoc IRegistrationController
  function register(address, uint256, bytes calldata registrationData, bytes calldata proofs)
    external
    override
    returns (SIPABase.Routing memory routing)
  {
    // The proofs keep the sweep wire shape `(consentSig, DomainAuth, FeeWaiver)`; the stub ignores the waiver. The
    // registry verifies consent and consumes the NameClaim, so a name still cannot be forged — it is just free here.
    (bytes memory consentSig, DomainAuth memory domainAuth,) = abi.decode(proofs, (bytes, DomainAuth, FeeWaiver));
    RegistrationRecord memory r = abi.decode(registrationData, (RegistrationRecord));

    REGISTRY.writeRegistration(registrationData, consentSig, domainAuth);

    // No fee: the base bridges the whole balance to the owner's committed L2 recipient.
    routing.remainderRecipient = r.recipientCommitment;
  }
}
