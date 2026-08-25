// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {AccountRegistry} from "./AccountRegistry.sol";
import {SIPABase} from "./SIPABase.sol";
import {DomainAuth, IAccountRegistry} from "./interfaces/IAccountRegistry.sol";
import {FeeWaiver, IRegistrationTerms} from "./interfaces/IRegistrationTerms.sol";
import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {Errors} from "@periphery/Errors.sol";

contract RegistrationTerms is IRegistrationTerms, EIP712 {
  bytes32 private constant FEE_WAIVER_TYPEHASH =
    keccak256("FeeWaiver(bytes32 nameHash,address owner,uint256 nonce,uint256 deadline)");

  IAccountRegistry public immutable REGISTRY;
  address public immutable REGISTRATION_SIPA_IMPLEMENTATION;
  IERC20 public immutable FEE_TOKEN;
  uint256 public immutable REGISTRATION_MIN;
  uint256 public immutable REGISTRATION_FEE;
  address public immutable BENEFICIARY;

  mapping(uint256 nonce => bool used) public usedWaiverNonces;

  event FeeWaived(address indexed owner, bytes32 indexed nameHash, uint256 nonce, uint256 deadline);

  constructor(
    IAccountRegistry registry,
    address registrationSIPAImplementation,
    IERC20 feeToken,
    uint256 registrationMin,
    uint256 registrationFee,
    address beneficiary
  ) EIP712("Oxide RegistrationTerms", "1") {
    require(address(registry) != address(0), Errors.RegistrationTerms__ZeroRegistry());
    require(registrationSIPAImplementation != address(0), Errors.RegistrationTerms__ZeroSIPAImplementation());
    require(address(feeToken) != address(0), Errors.RegistrationTerms__ZeroFeeToken());
    require(beneficiary != address(0), Errors.RegistrationTerms__ZeroBeneficiary());
    REGISTRY = registry;
    REGISTRATION_SIPA_IMPLEMENTATION = registrationSIPAImplementation;
    FEE_TOKEN = feeToken;
    REGISTRATION_MIN = registrationMin;
    REGISTRATION_FEE = registrationFee;
    BENEFICIARY = beneficiary;
  }

  function register(address token, uint256 balance, bytes calldata registrationData, bytes calldata proofs)
    external
    override
    returns (SIPABase.Routing memory routing)
  {
    _requireRegistrationSIPA(msg.sender, registrationData);

    AccountRegistry.RegistrationRecord memory r = abi.decode(registrationData, (AccountRegistry.RegistrationRecord));
    require(r.terms == address(this), Errors.RegistrationTerms__TermsMismatch(r.terms));
    require(token == address(FEE_TOKEN), Errors.RegistrationTerms__FeeTokenMismatch(token, address(FEE_TOKEN)));

    (bytes memory consentSig, DomainAuth memory domainAuth, FeeWaiver memory feeWaiver) =
      abi.decode(proofs, (bytes, DomainAuth, FeeWaiver));

    routing.fee = _consumeFeeWaiverIfPresent(r.nameHash, r.owner, feeWaiver) ? 0 : REGISTRATION_FEE;
    if (routing.fee > 0) {
      require(r.beneficiaryId == 0, Errors.RegistrationTerms__BeneficiaryNotAllowlisted(r.beneficiaryId));
      routing.feeRecipient = BENEFICIARY;
    }
    uint256 floor = REGISTRATION_MIN + routing.fee;
    require(balance >= floor, Errors.RegistrationTerms__BalanceBelowFloor(balance, floor));

    REGISTRY.writeRegistration(registrationData, consentSig, domainAuth);

    routing.remainderRecipient = r.recipientCommitment;
  }

  function _consumeFeeWaiverIfPresent(bytes32 nameHash, address owner, FeeWaiver memory waiver)
    internal
    returns (bool)
  {
    if (waiver.signature.length == 0) return false;
    require(block.timestamp <= waiver.deadline, Errors.RegistrationTerms__WaiverExpired());
    require(!usedWaiverNonces[waiver.nonce], Errors.RegistrationTerms__WaiverNonceAlreadyUsed());

    bytes32 structHash = keccak256(abi.encode(FEE_WAIVER_TYPEHASH, nameHash, owner, waiver.nonce, waiver.deadline));
    require(
      ECDSA.recover(_hashTypedDataV4(structHash), waiver.signature) == REGISTRY.domainOwner(),
      Errors.RegistrationTerms__InvalidWaiverSignature()
    );

    usedWaiverNonces[waiver.nonce] = true;
    emit FeeWaived(owner, nameHash, waiver.nonce, waiver.deadline);
    return true;
  }

  function _requireRegistrationSIPA(address caller, bytes calldata registrationData) internal view {
    uint256 codeLength = caller.code.length;
    require(codeLength >= 45 && codeLength <= 24_576, Errors.RegistrationTerms__CallerNotSIPA(caller));
    bytes memory cloneArgs = Clones.fetchCloneArgs(caller);
    require(
      caller
        == Clones.predictDeterministicAddressWithImmutableArgs(
          REGISTRATION_SIPA_IMPLEMENTATION, cloneArgs, bytes32(0), address(REGISTRY)
        ),
      Errors.RegistrationTerms__CallerNotSIPA(caller)
    );
    SIPABase.Args memory args = abi.decode(cloneArgs, (SIPABase.Args));
    require(args.intentHash == keccak256(registrationData), Errors.RegistrationTerms__RegistrationDataMismatch());
  }
}
