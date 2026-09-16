// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {RegistrationController} from "./RegistrationController.sol";
import {SIPAFactory} from "./SIPAFactory.sol";
import {SIPABase} from "./SIPABase.sol";
import {DomainAuth} from "./interfaces/INameRegistry.sol";
import {SignedTerms, R1Install} from "./interfaces/IRegistrationController.sol";
import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {MessageHashUtils} from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";
import {Errors} from "@periphery/Errors.sol";

contract CompatibleRegistrationController is RegistrationController {
  RegistrationController public immutable LEGACY_CONTROLLER;
  address public immutable LEGACY_SIPA_FACTORY;

  constructor(RegistrationController legacy, SIPAFactory nextFactory)
    RegistrationController(
      legacy.NAME_REGISTRY(),
      nextFactory,
      legacy.ACCOUNT_FACTORY(),
      legacy.NAME_PORTAL(),
      legacy.FEE_TOKEN(),
      legacy.REGISTRATION_MIN(),
      legacy.REGISTRATION_FEE(),
      legacy.beneficiaries(0)
    )
  {
    require(address(legacy).code.length != 0 && address(nextFactory).code.length != 0);
    require(legacy.SIPA_FACTORY() != address(nextFactory));
    LEGACY_CONTROLLER = legacy;
    LEGACY_SIPA_FACTORY = legacy.SIPA_FACTORY();
  }

  function _legacyCaller(address caller) internal view returns (bool) {
    return SIPAFactory(LEGACY_SIPA_FACTORY).sipaIntentOf(caller) == SIPABase.Intent.Registration;
  }

  function _requireRegistrationSIPA(address caller, bytes calldata registrationData) internal view override {
    if (!_legacyCaller(caller)) {
      super._requireRegistrationSIPA(caller, registrationData);
      return;
    }
    SIPABase.Args memory args = abi.decode(Clones.fetchCloneArgs(caller), (SIPABase.Args));
    require(args.intentHash == keccak256(registrationData), Errors.RegistrationController__RegistrationDataMismatch());
  }

  function _decodeProofs(bytes calldata proofs)
    internal
    view
    override
    returns (
      bytes memory consent,
      address bootstrap,
      DomainAuth memory domainAuth,
      SignedTerms memory terms,
      R1Install memory r1
    )
  {
    if (!_legacyCaller(msg.sender)) return super._decodeProofs(proofs);
    (consent, domainAuth, terms, r1) = abi.decode(proofs, (bytes, DomainAuth, SignedTerms, R1Install));
  }

  function _verifyConsent(
    bytes memory recordData,
    bytes memory consentSig,
    address bootstrap,
    address owner,
    address sipa
  ) internal override {
    if (!_legacyCaller(sipa)) {
      super._verifyConsent(recordData, consentSig, bootstrap, owner, sipa);
      return;
    }
    address legacyBootstrap = ECDSA.recover(_consentDigest(recordData, sipa), consentSig);
    address account = ACCOUNT_FACTORY.deploy(legacyBootstrap);
    require(account == owner, Errors.RegistrationController__AccountMismatch(account, owner));
  }

  function _allowedBeneficiary(address beneficiary) internal view override returns (bool) {
    return
      _legacyCaller(msg.sender) ? LEGACY_CONTROLLER.isBeneficiary(beneficiary) : super._allowedBeneficiary(beneficiary);
  }

  function _consumeSignedTermsIfPresent(bytes32 nameHash, address owner, SignedTerms memory terms)
    internal
    override
    returns (bool)
  {
    if (!_legacyCaller(msg.sender)) return super._consumeSignedTermsIfPresent(nameHash, owner, terms);
    if (terms.signature.length == 0) return false;
    if (block.timestamp > terms.deadline) revert Errors.RegistrationController__TermsExpired();
    if (usedTermsNonces[terms.nonce] || LEGACY_CONTROLLER.usedTermsNonces(terms.nonce)) {
      revert Errors.RegistrationController__TermsNonceAlreadyUsed();
    }
    bytes32 separator = keccak256(
      abi.encode(
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
        keccak256("Oxide RegistrationController"),
        keccak256("1"),
        block.chainid,
        address(LEGACY_CONTROLLER)
      )
    );
    bytes32 structHash = keccak256(
      abi.encode(SIGNED_TERMS_TYPEHASH, nameHash, owner, terms.fee, terms.minDeposit, terms.nonce, terms.deadline)
    );
    if (
      ECDSA.recover(MessageHashUtils.toTypedDataHash(separator, structHash), terms.signature)
        != NAME_REGISTRY.domainOwner()
    ) {
      revert Errors.RegistrationController__InvalidTermsSignature();
    }
    usedTermsNonces[terms.nonce] = true;
    emit TermsApplied(owner, nameHash, terms.fee, terms.minDeposit, terms.nonce, terms.deadline);
    return true;
  }
}
