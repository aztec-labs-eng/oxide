// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {SIPABase} from "./SIPABase.sol";
import {SIPAFactory} from "./SIPAFactory.sol";
import {IAccountRegistry, DomainAuth} from "./interfaces/IAccountRegistry.sol";
import {IRegistrationController, SignedTerms} from "./interfaces/IRegistrationController.sol";
import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {Errors} from "@periphery/Errors.sol";

/// @notice The registration payment policy: fee token, floor, fee amount, the beneficiary allowlist, and the
///         operator-signed terms override. Split out of `AccountRegistry` so the registry is payment-agnostic and the
///         fee schedule is swappable without redeploying the registry or re-pinning names — the operator deploys a
///         new controller and blesses it via `registry.setRegistrationController`.
///
///         `RegistrationController` authenticates its caller as a genuine registration SIPA (so registration stays
///         atomic with a real funded deposit and the operator's NameClaim is never consumed without payment),
///         enforces the policy, then drives the registry's `writeRegistration`, which the registry gates on
///         `msg.sender == registrationController`. It moves no tokens: it returns a `Routing` and the SIPA base
///         transfers the fee and bridges the remainder. The domain owner (name-claim signer, terms signer,
///         allowlist curator) is read from the registry, so the two contracts share one operator.
contract RegistrationController is IRegistrationController, EIP712 {
  /// @notice EIP-712 type hash for operator-signed terms: a per-registration `(fee, minDeposit)` schedule bound to
  ///         `(nameHash, owner)` and — through this contract's EIP-712 domain — to this terms contract and chain;
  ///         single-use per `nonce`, live until `deadline`.
  bytes32 private constant SIGNED_TERMS_TYPEHASH = keccak256(
    "SignedTerms(bytes32 nameHash,address owner,uint256 fee,uint256 minDeposit,uint256 nonce,uint256 deadline)"
  );

  struct K1Point {
    uint256 x;
    uint256 y;
  }

  /// @dev Mirrors `AccountRegistry.RegistrationRecord`'s static layout; only the fee-routing fields
  ///      (`nameHash`/`owner` bind the signed terms, `beneficiaryId` selects the funder, `recipientCommitment` is the
  ///      L2 remainder recipient) are read here. The registry decodes the same bytes for the record it writes.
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

  /// @notice The registry this terms contract registers against and shares a domain owner with.
  IAccountRegistry public immutable REGISTRY;
  /// @notice The permanent CREATE2 deployer every SIPA address commits to; `register` re-derives its caller's clone
  ///         address against it. Exposed through `IRegistrationController` so `RegistrationRouter` deploys its clone
  ///         through the exact factory this contract authenticates against.
  address public immutable override SIPA_FACTORY;
  /// @notice The registration-intent logic contract (a factory deployment constant); only a clone of it passes
  ///         `register`'s caller authentication.
  address public immutable override REGISTRATION_SIPA_IMPLEMENTATION;
  /// @notice The only token a registration deposit may be paid in — the funder's input token (DAI on mainnet), so the
  ///         fee cannot strand in a funder that consumes a different token.
  IERC20 public immutable FEE_TOKEN;
  /// @notice The minimum balance that must remain after the fee to fund the bridge; sized above the pool's deposit fee
  ///         so the registration fee never eats what `relayedDeposit` must bridge. Applies when no signed terms are
  ///         presented; signed terms carry their own `minDeposit`.
  uint256 public immutable REGISTRATION_MIN;
  /// @notice The fee a paid registration sends to the selected beneficiary when no signed terms are presented.
  uint256 public immutable REGISTRATION_FEE;

  /// @notice Operator-curated allowlist of fee beneficiaries (the FPC funders), keyed by an incrementing id. Each
  ///         registration selects one by the `beneficiaryId` in its signed record. Add-only: a registration commits to
  ///         an id in its SIPA address, so removing an entry would brick every registration bound to it.
  mapping(uint256 => address) public beneficiaries;
  /// @notice The id the next `addBeneficiary` assigns; also the count of beneficiaries added so far.
  uint256 public nextBeneficiaryId;
  /// @notice Signed-terms nonces already spent.
  mapping(uint256 => bool) public usedTermsNonces;

  event BeneficiaryAdded(uint256 indexed beneficiaryId, address indexed beneficiary);
  event TermsApplied(
    address indexed owner, bytes32 indexed nameHash, uint256 fee, uint256 minDeposit, uint256 nonce, uint256 deadline
  );

  constructor(
    IAccountRegistry registry,
    SIPAFactory sipaFactory,
    IERC20 feeToken,
    uint256 registrationMin,
    uint256 registrationFee,
    address initialBeneficiary
  ) EIP712("Oxide RegistrationController", "1") {
    require(address(registry) != address(0), Errors.RegistrationController__ZeroRegistry());
    require(address(sipaFactory) != address(0), Errors.RegistrationController__ZeroSIPAFactory());
    require(address(feeToken) != address(0), Errors.RegistrationController__ZeroFeeToken());
    REGISTRY = registry;
    SIPA_FACTORY = address(sipaFactory);
    REGISTRATION_SIPA_IMPLEMENTATION = sipaFactory.registrationSIPAImplementation();
    FEE_TOKEN = feeToken;
    REGISTRATION_MIN = registrationMin;
    REGISTRATION_FEE = registrationFee;
    // Seed the allowlist with the initial funder as beneficiary id 0; the zero-address guard is in `_addBeneficiary`.
    _addBeneficiary(initialBeneficiary);
  }

  /// @notice Add a fee beneficiary (an FPC funder) to the allowlist and return its id. Gated to the registry's domain
  ///         owner and add-only: a registration's signed record commits to a `beneficiaryId`, so an entry is never
  ///         removed. On an FPC roll the operator adds the new funder here and new registrations select it.
  function addBeneficiary(address beneficiary) external returns (uint256 beneficiaryId) {
    require(msg.sender == REGISTRY.domainOwner(), Errors.RegistrationController__NotDomainOwner());
    beneficiaryId = _addBeneficiary(beneficiary);
  }

  function _addBeneficiary(address beneficiary) internal returns (uint256 beneficiaryId) {
    require(beneficiary != address(0), Errors.RegistrationController__ZeroBeneficiary());
    beneficiaryId = nextBeneficiaryId++;
    beneficiaries[beneficiaryId] = beneficiary;
    emit BeneficiaryAdded(beneficiaryId, beneficiary);
  }

  /// @inheritdoc IRegistrationController
  function register(address token, uint256 balance, bytes calldata registrationData, bytes calldata proofs)
    external
    override
    returns (SIPABase.Routing memory routing)
  {
    // 1. The caller is a registration SIPA clone whose committed `intentHash` == keccak256(registrationData). Only a
    //    genuine funded SIPA registers, so a name is never claimed (and the NameClaim never consumed) without a
    //    deposit.
    _requireRegistrationSIPA(msg.sender, registrationData);

    // 2. A registration can only be bought with the fee token, so a deposit in another portaled token cannot buy one.
    require(token == address(FEE_TOKEN), Errors.RegistrationController__FeeTokenMismatch(token, address(FEE_TOKEN)));

    (bytes memory consentSig, DomainAuth memory domainAuth, SignedTerms memory terms) =
      abi.decode(proofs, (bytes, DomainAuth, SignedTerms));
    RegistrationRecord memory r = abi.decode(registrationData, (RegistrationRecord));

    // 3. Valid signed terms replace the immutable schedule with the signed `(fee, minDeposit)`; invalid present terms
    //    revert rather than fall back. The fee routes to the allowlisted beneficiary the signed record selects, so a
    //    relayer cannot redirect it. The SIPA base performs the transfer from the returned routing; this only checks
    //    the floor and resolves the recipient.
    uint256 floor;
    if (_consumeSignedTermsIfPresent(r.nameHash, r.owner, terms)) {
      routing.fee = terms.fee;
      floor = terms.minDeposit + terms.fee;
    } else {
      routing.fee = REGISTRATION_FEE;
      floor = REGISTRATION_MIN + routing.fee;
    }
    require(balance >= floor, Errors.RegistrationController__BalanceBelowFloor(balance, floor));
    if (routing.fee > 0) {
      routing.feeRecipient = beneficiaries[r.beneficiaryId];
      require(
        routing.feeRecipient != address(0), Errors.RegistrationController__BeneficiaryNotAllowlisted(r.beneficiaryId)
      );
    }

    // 4. Persist the name. The registry verifies consent, consumes the NameClaim, writes the record, and deploys the
    //    owner account. It authenticates this call by `msg.sender == registrationController`.
    REGISTRY.writeRegistration(registrationData, consentSig, domainAuth);

    // The base bridges the remainder to the owner's L2 recipient the payer committed to in the record.
    routing.remainderRecipient = r.recipientCommitment;
  }

  /// @dev Rejects any caller that is not a registration SIPA clone the factory deployed, then binds `registrationData`
  ///      to that clone by re-deriving its address from its own code and matching `intentHash`. Re-deriving against the
  ///      pinned `REGISTRATION_SIPA_IMPLEMENTATION` (with the pinned `SIPA_FACTORY` as the create2 deployer) rejects a
  ///      clone of any other intent: only a registration SIPA registers. A byte-identical clone from another deployer
  ///      lands at a different address, so the caller cannot fake it.
  function _requireRegistrationSIPA(address caller, bytes calldata registrationData) internal view {
    uint256 codeLength = caller.code.length;
    require(codeLength >= 45 && codeLength <= 24_576, Errors.RegistrationController__CallerNotSIPA(caller));
    bytes memory cloneArgs = Clones.fetchCloneArgs(caller);
    require(
      caller
        == Clones.predictDeterministicAddressWithImmutableArgs(
          REGISTRATION_SIPA_IMPLEMENTATION, cloneArgs, bytes32(0), SIPA_FACTORY
        ),
      Errors.RegistrationController__CallerNotSIPA(caller)
    );
    SIPABase.Args memory args = abi.decode(cloneArgs, (SIPABase.Args));
    require(args.intentHash == keccak256(registrationData), Errors.RegistrationController__RegistrationDataMismatch());
  }

  /// @dev Verifies and consumes operator-signed terms over `(nameHash, owner, fee, minDeposit)` if present; an empty
  ///      signature means none. Present-but-invalid terms (expired, spent nonce, bad signer) revert — they never fall
  ///      back to the immutable schedule. Returns whether signed terms apply.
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
    if (ECDSA.recover(_hashTypedDataV4(structHash), terms.signature) != REGISTRY.domainOwner()) {
      revert Errors.RegistrationController__InvalidTermsSignature();
    }

    usedTermsNonces[terms.nonce] = true;
    emit TermsApplied(owner, nameHash, terms.fee, terms.minDeposit, terms.nonce, terms.deadline);
    return true;
  }
}
