// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {AccountMetadataRegistry} from "./AccountMetadataRegistry.sol";
import {ISIPA} from "./interfaces/ISIPA.sol";
import {ISIPAFactory} from "./interfaces/ISIPAFactory.sol";
import {INameRegistry, DomainAuth} from "./interfaces/INameRegistry.sol";
import {IRegistrationController, Registration, SignedTerms} from "./interfaces/IRegistrationController.sol";
import {IAccountMetadataController} from "./interfaces/IAccountMetadataController.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Errors} from "@periphery/Errors.sol";

contract RegistrationController is IRegistrationController, IAccountMetadataController, EIP712 {
  bytes32 private constant SIGNED_TERMS_TYPEHASH = keccak256(
    "SignedTerms(bytes32 nameHash,address owner,uint256 fee,uint256 minDeposit,uint256 nonce,uint256 deadline)"
  );

  INameRegistry public immutable NAME_REGISTRY;
  IERC20 public immutable FEE_TOKEN;
  uint256 public immutable REGISTRATION_MIN;
  uint256 public immutable REGISTRATION_FEE;

  mapping(uint256 => bool) public usedTermsNonces;

  mapping(address sipaFactory => bool allowed) public isRegistrationFactory;

  event RegistrationFactorySet(address indexed sipaFactory, bool allowed);
  event TermsApplied(
    address indexed owner, bytes32 indexed nameHash, uint256 fee, uint256 minDeposit, uint256 nonce, uint256 deadline
  );

  constructor(INameRegistry nameRegistry, IERC20 feeToken, uint256 registrationMin, uint256 registrationFee)
    EIP712("Oxide RegistrationController", "1")
  {
    require(address(nameRegistry) != address(0), Errors.RegistrationController__ZeroNameRegistry());
    require(address(feeToken) != address(0), Errors.RegistrationController__ZeroFeeToken());
    NAME_REGISTRY = nameRegistry;
    FEE_TOKEN = feeToken;
    REGISTRATION_MIN = registrationMin;
    REGISTRATION_FEE = registrationFee;
  }

  modifier onlyRegistryOwner() {
    require(msg.sender == Ownable(address(NAME_REGISTRY)).owner(), Errors.RegistrationController__NotRegistryOwner());
    _;
  }

  function setRegistrationFactory(address sipaFactory, bool allowed) external onlyRegistryOwner {
    isRegistrationFactory[sipaFactory] = allowed;
    emit RegistrationFactorySet(sipaFactory, allowed);
  }

  function metadataStateHash(address owner) public view virtual override returns (bytes32) {
    AccountMetadataRegistry registry = AccountMetadataRegistry(NAME_REGISTRY.accountMetadataRegistry());
    return registry.hasUserRecord(owner) ? keccak256(abi.encode(registry.getUserRecord(owner))) : bytes32(0);
  }

  function register(Registration calldata registration, DomainAuth calldata domainAuth, SignedTerms calldata terms)
    external
    override
  {
    _requireRegistrationSIPA(msg.sender);
    require(
      registration.token == address(FEE_TOKEN),
      Errors.RegistrationController__FeeTokenMismatch(registration.token, address(FEE_TOKEN))
    );
    _checkPayment(registration, terms);

    NAME_REGISTRY.claimName(registration.nameHash, registration.owner, domainAuth);
    AccountMetadataRegistry(NAME_REGISTRY.accountMetadataRegistry())
      .setUserRecord(registration.owner, registration.record);
  }

  function _checkPayment(Registration calldata registration, SignedTerms calldata terms) internal {
    uint256 expectedFee;
    uint256 minDeposit;
    if (_consumeSignedTermsIfPresent(registration.nameHash, registration.owner, terms)) {
      expectedFee = terms.fee;
      minDeposit = terms.minDeposit;
    } else {
      expectedFee = REGISTRATION_FEE;
      minDeposit = REGISTRATION_MIN;
    }
    require(
      expectedFee >= registration.sweepTip,
      Errors.RegistrationController__FeeBelowSweepTip(expectedFee, registration.sweepTip)
    );
    require(registration.fee == expectedFee, Errors.RegistrationController__FeeMismatch(registration.fee, expectedFee));
    uint256 floor = minDeposit + registration.fee;
    require(
      registration.balanceAfterBeneficiaryFee >= floor,
      Errors.RegistrationController__BalanceBelowFloor(registration.balanceAfterBeneficiaryFee, floor)
    );
  }

  function _requireRegistrationSIPA(address caller) internal view {
    address sipaFactory = ISIPA(caller).SIPA_FACTORY();
    require(
      isRegistrationFactory[sipaFactory] && ISIPAFactory(sipaFactory).isSIPA(caller),
      Errors.RegistrationController__CallerNotSIPA(caller)
    );
  }

  function _consumeSignedTermsIfPresent(bytes32 nameHash, address owner, SignedTerms calldata terms)
    internal
    returns (bool)
  {
    if (terms.signature.length == 0) return false;
    if (block.timestamp > terms.deadline) revert Errors.RegistrationController__TermsExpired();
    if (usedTermsNonces[terms.nonce]) revert Errors.RegistrationController__TermsNonceAlreadyUsed();

    bytes32 structHash = keccak256(
      abi.encode(SIGNED_TERMS_TYPEHASH, nameHash, owner, terms.fee, terms.minDeposit, terms.nonce, terms.deadline)
    );
    if (ECDSA.recover(_hashTypedDataV4(structHash), terms.signature) != NAME_REGISTRY.domainOwner()) {
      revert Errors.RegistrationController__InvalidTermsSignature();
    }

    usedTermsNonces[terms.nonce] = true;
    emit TermsApplied(owner, nameHash, terms.fee, terms.minDeposit, terms.nonce, terms.deadline);
    return true;
  }
}
