// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {AccountMetadataRegistry} from "./AccountMetadataRegistry.sol";
import {SIPABase} from "./SIPABase.sol";
import {SIPAFactory} from "./SIPAFactory.sol";
import {IOxideAccountFactory} from "./interfaces/IOxideAccountFactory.sol";
import {INameRegistry, DomainAuth} from "./interfaces/INameRegistry.sol";
import {INamePortal} from "./interfaces/INamePortal.sol";
import {IRegistrationController, SignedTerms, R1Install, BackupR1Key} from "./interfaces/IRegistrationController.sol";
import {IAccountMetadataController} from "./interfaces/IAccountMetadataController.sol";
import {OxideAccount} from "./OxideAccount.sol";
import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {ERC4337Utils} from "@openzeppelin/contracts/account/utils/draft-ERC4337Utils.sol";
import {IEntryPoint, PackedUserOperation} from "@openzeppelin/contracts/interfaces/draft-IERC4337.sol";
import {ERC7821} from "@openzeppelin/contracts/account/extensions/draft-ERC7821.sol";
import {Execution} from "@openzeppelin/contracts/interfaces/draft-IERC7579.sol";
import {
  ERC7579Utils,
  Mode,
  ModeSelector,
  ModePayload
} from "@openzeppelin/contracts/account/utils/draft-ERC7579Utils.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC1271} from "@openzeppelin/contracts/interfaces/IERC1271.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Errors} from "@periphery/Errors.sol";
import {Intents} from "@periphery/Intent.sol";

contract RegistrationController is IRegistrationController, IAccountMetadataController, EIP712 {
  bytes32 private constant SIGNED_TERMS_TYPEHASH = keccak256(
    "SignedTerms(bytes32 nameHash,address owner,uint256 fee,uint256 minDeposit,uint256 nonce,uint256 deadline)"
  );

  IEntryPoint public constant ENTRY_POINT = ERC4337Utils.ENTRYPOINT_V08;
  uint256 public constant R1_INSTALL_VERIFICATION_GAS = 155_000;
  uint256 public constant R1_INSTALL_CALL_GAS_BASE = 390_000;
  uint256 public constant R1_INSTALL_CALL_GAS_PER_WORD = 145_000;
  uint256 public constant R1_INSTALL_BATCH_CALL_GAS = 60_000;
  uint256 public constant MAX_BACKUP_KEYS = 1;

  uint256 private constant PROOFS_WITH_BACKUPS_HEAD = 6 * 32;

  INameRegistry public immutable NAME_REGISTRY;
  address public immutable override SIPA_FACTORY;
  IOxideAccountFactory public immutable ACCOUNT_FACTORY;
  INamePortal public immutable NAME_PORTAL;
  IERC20 public immutable FEE_TOKEN;
  uint256 public immutable REGISTRATION_MIN;
  uint256 public immutable REGISTRATION_FEE;

  mapping(uint256 => address) public beneficiaries;
  uint256 public nextBeneficiaryId;
  mapping(address => bool) public isBeneficiary;

  mapping(uint256 => bool) public usedTermsNonces;

  event BeneficiaryAdded(uint256 indexed beneficiaryId, address indexed beneficiary);
  event TermsApplied(
    address indexed owner, bytes32 indexed nameHash, uint256 fee, uint256 minDeposit, uint256 nonce, uint256 deadline
  );

  constructor(
    INameRegistry nameRegistry,
    SIPAFactory sipaFactory,
    IOxideAccountFactory accountFactory,
    INamePortal namePortal,
    IERC20 feeToken,
    uint256 registrationMin,
    uint256 registrationFee,
    address initialBeneficiary
  ) EIP712("Oxide RegistrationController", "1") {
    require(address(nameRegistry) != address(0), Errors.RegistrationController__ZeroNameRegistry());
    require(address(sipaFactory) != address(0), Errors.RegistrationController__ZeroSIPAFactory());
    require(address(accountFactory) != address(0), Errors.RegistrationController__ZeroAccountFactory());
    require(address(namePortal) != address(0), Errors.RegistrationController__ZeroNamePortal());
    require(address(feeToken) != address(0), Errors.RegistrationController__ZeroFeeToken());
    NAME_REGISTRY = nameRegistry;
    SIPA_FACTORY = address(sipaFactory);
    ACCOUNT_FACTORY = accountFactory;
    NAME_PORTAL = namePortal;
    FEE_TOKEN = feeToken;
    REGISTRATION_MIN = registrationMin;
    REGISTRATION_FEE = registrationFee;
    _addBeneficiary(initialBeneficiary);
  }

  function addBeneficiary(address beneficiary) external returns (uint256 beneficiaryId) {
    require(msg.sender == Ownable(address(NAME_REGISTRY)).owner(), Errors.RegistrationController__NotRegistryOwner());
    beneficiaryId = _addBeneficiary(beneficiary);
  }

  function metadataStateHash(address owner) public view virtual override returns (bytes32) {
    AccountMetadataRegistry registry = AccountMetadataRegistry(NAME_REGISTRY.accountMetadataRegistry());
    return registry.hasUserRecord(owner) ? keccak256(abi.encode(registry.getUserRecord(owner))) : bytes32(0);
  }

  function _addBeneficiary(address beneficiary) internal returns (uint256 beneficiaryId) {
    require(beneficiary != address(0), Errors.RegistrationController__ZeroBeneficiary());
    beneficiaryId = nextBeneficiaryId++;
    beneficiaries[beneficiaryId] = beneficiary;
    isBeneficiary[beneficiary] = true;
    emit BeneficiaryAdded(beneficiaryId, beneficiary);
  }

  function register(address token, uint256 balance, bytes calldata registrationData, bytes calldata proofs)
    external
    override
  {
    _requireRegistrationSIPA(msg.sender, registrationData);

    require(token == address(FEE_TOKEN), Errors.RegistrationController__FeeTokenMismatch(token, address(FEE_TOKEN)));

    (bytes memory recordData, uint256 fee, address beneficiary,, bytes32 namePortalRecipient) =
      abi.decode(registrationData, (bytes, uint256, address, bytes32, bytes32));
    (, uint256 relayerFee,) = SIPABase(msg.sender).route(token);

    _register(
      RegisterArgs({
        recordData: recordData,
        fee: fee,
        beneficiary: beneficiary,
        namePortalRecipient: namePortalRecipient,
        balance: balance,
        relayerFee: relayerFee
      }),
      proofs
    );
  }

  struct RegisterArgs {
    bytes recordData;
    uint256 fee;
    address beneficiary;
    bytes32 namePortalRecipient;
    uint256 balance;
    uint256 relayerFee;
  }

  struct Proofs {
    bytes consentSig;
    address bootstrap;
    DomainAuth domainAuth;
    SignedTerms terms;
    R1Install r1;
    BackupR1Key[] backups;
  }

  function _decodeProofs(bytes calldata proofs) internal pure returns (Proofs memory p) {
    if (proofs.length >= 32 && uint256(bytes32(proofs[:32])) == PROOFS_WITH_BACKUPS_HEAD) {
      (p.consentSig, p.bootstrap, p.domainAuth, p.terms, p.r1, p.backups) =
        abi.decode(proofs, (bytes, address, DomainAuth, SignedTerms, R1Install, BackupR1Key[]));
      require(
        p.backups.length <= MAX_BACKUP_KEYS,
        Errors.RegistrationController__TooManyBackupKeys(p.backups.length, MAX_BACKUP_KEYS)
      );
    } else {
      (p.consentSig, p.bootstrap, p.domainAuth, p.terms, p.r1) =
        abi.decode(proofs, (bytes, address, DomainAuth, SignedTerms, R1Install));
    }
  }

  function _register(RegisterArgs memory a, bytes calldata proofs) internal {
    Proofs memory p = _decodeProofs(proofs);
    (address owner, bytes32 nameHash, AccountMetadataRegistry.UserRecord memory record) =
      abi.decode(a.recordData, (address, bytes32, AccountMetadataRegistry.UserRecord));

    _verifyConsent(a.recordData, p.consentSig, p.bootstrap, owner, msg.sender);

    _checkPayment(nameHash, owner, a, p.terms);

    NAME_REGISTRY.claimName(nameHash, owner, p.domainAuth);
    AccountMetadataRegistry(NAME_REGISTRY.accountMetadataRegistry()).setUserRecord(owner, record);

    if (a.namePortalRecipient != bytes32(0)) {
      NAME_PORTAL.notify(owner, a.namePortalRecipient, record.rollupVersion);
    }

    _installR1Keys(owner, p.r1, p.backups);
  }

  function _installR1Keys(address owner, R1Install memory r1, BackupR1Key[] memory backups) internal {
    OxideAccount account = OxideAccount(payable(owner));
    if (account.authKeyCount() != 0) {
      return;
    }
    PackedUserOperation[] memory ops = new PackedUserOperation[](1);
    ops[0] = _r1InstallUserOp(owner, r1, backups);
    ENTRY_POINT.handleOps(ops, payable(owner));
    require(account.authKeyCount() == backups.length + 1, Errors.RegistrationController__R1KeyNotInstalled());
  }

  function _r1InstallUserOp(address owner, R1Install memory r1, BackupR1Key[] memory backups)
    internal
    view
    returns (PackedUserOperation memory op)
  {
    op.sender = owner;
    op.nonce = ENTRY_POINT.getNonce(owner, 0);
    op.signature = r1.signature;
    uint256 callGas = _r1InstallCallGas(r1.metadata.length);
    bytes memory signUpCall =
      abi.encodeCall(OxideAccount.addAuthKey, (OxideAccount.R1Key({qx: r1.qx, qy: r1.qy}), r1.metadata));
    if (backups.length == 0) {
      op.callData = signUpCall;
    } else {
      Execution[] memory batch = new Execution[](backups.length + 1);
      batch[0] = Execution(owner, 0, signUpCall);
      for (uint256 i = 0; i < backups.length; i++) {
        BackupR1Key memory b = backups[i];
        batch[i + 1] = Execution(
          owner, 0, abi.encodeCall(OxideAccount.addAuthKey, (OxideAccount.R1Key({qx: b.qx, qy: b.qy}), b.metadata))
        );
        callGas += _r1InstallCallGas(b.metadata.length);
      }
      callGas += R1_INSTALL_BATCH_CALL_GAS;
      Mode mode = ERC7579Utils.encodeMode(
        ERC7579Utils.CALLTYPE_BATCH,
        ERC7579Utils.EXECTYPE_DEFAULT,
        ModeSelector.wrap(0x00000000),
        ModePayload.wrap(0x00)
      );
      op.callData = abi.encodeCall(ERC7821.execute, (Mode.unwrap(mode), abi.encode(batch)));
    }
    op.accountGasLimits = bytes32((R1_INSTALL_VERIFICATION_GAS << 128) | callGas);
  }

  function _r1InstallCallGas(uint256 metadataLength) internal pure returns (uint256) {
    uint256 words = (metadataLength + 31) / 32;
    if (metadataLength >= 32) {
      words += 1;
    }
    return R1_INSTALL_CALL_GAS_BASE + R1_INSTALL_CALL_GAS_PER_WORD * words;
  }

  function _verifyConsent(
    bytes memory recordData,
    bytes memory consentSig,
    address bootstrap,
    address owner,
    address sipa
  ) internal {
    address account = ACCOUNT_FACTORY.deploy(bootstrap);
    require(account == owner, Errors.RegistrationController__AccountMismatch(account, owner));
    bytes4 result = IERC1271(owner).isValidSignature(_consentDigest(recordData, sipa), consentSig);
    require(result == IERC1271.isValidSignature.selector, Errors.RegistrationController__InvalidConsent(owner));
  }

  function _checkPayment(bytes32 nameHash, address owner, RegisterArgs memory a, SignedTerms memory terms) internal {
    uint256 expectedFee;
    uint256 minDeposit;
    if (_consumeSignedTermsIfPresent(nameHash, owner, terms)) {
      expectedFee = terms.fee;
      minDeposit = terms.minDeposit;
    } else {
      expectedFee = REGISTRATION_FEE;
      minDeposit = REGISTRATION_MIN;
    }
    require(expectedFee >= a.relayerFee, Errors.RegistrationController__FeeBelowRelayerFee(expectedFee, a.relayerFee));
    require(a.fee == expectedFee, Errors.RegistrationController__FeeMismatch(a.fee, expectedFee));
    uint256 floor = minDeposit + a.fee;
    require(a.balance >= floor, Errors.RegistrationController__BalanceBelowFloor(a.balance, floor));
    if (a.fee > 0) {
      require(isBeneficiary[a.beneficiary], Errors.RegistrationController__BeneficiaryNotAllowlisted(a.beneficiary));
    }
  }

  function _consentDigest(bytes memory recordData, address sipa) internal view returns (bytes32) {
    return keccak256(abi.encode(recordData, block.chainid, NAME_REGISTRY.accountMetadataRegistry(), sipa));
  }

  function _requireRegistrationSIPA(address caller, bytes calldata registrationData) internal view {
    require(
      SIPAFactory(SIPA_FACTORY).sipaIntentOf(caller) == Intents.REGISTRATION,
      Errors.RegistrationController__CallerNotSIPA(caller)
    );

    SIPABase.Args memory args = abi.decode(Clones.fetchCloneArgs(caller), (SIPABase.Args));
    require(args.intentHash == keccak256(registrationData), Errors.RegistrationController__RegistrationDataMismatch());
  }

  function _consumeSignedTermsIfPresent(bytes32 nameHash, address owner, SignedTerms memory terms)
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
