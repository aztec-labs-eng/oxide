// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {AccountMetadataRegistry} from "./AccountMetadataRegistry.sol";
import {SIPABase} from "./SIPABase.sol";
import {SIPAFactory} from "./SIPAFactory.sol";
import {IOxideAccountFactory} from "./interfaces/IOxideAccountFactory.sol";
import {INameRegistry, DomainAuth} from "./interfaces/INameRegistry.sol";
import {INamePortal} from "./interfaces/INamePortal.sol";
import {IRegistrationController, SignedTerms} from "./interfaces/IRegistrationController.sol";
import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {Errors} from "@periphery/Errors.sol";

/// @title RegistrationController
/// @notice The payment policy for buying a name: the fee token, the fee, the deposit floor, the allowlist of fee
///         beneficiaries, and the operator-signed override of that schedule. It is separate from `NameRegistry` so
///         the registry stays payment-agnostic and the schedule can be changed by blessing a new controller instead
///         of redeploying the registry.
/// @dev Verifies a registration sweep and writes it through. It authenticates the caller as a registration SIPA,
///      checks the owner's consent over the identity record and the settling address, checks the committed payment
///      against the schedule, then drives `NameRegistry.claimName`, `AccountMetadataRegistry.setUserRecord`, the
///      name portal notification and the owner's 4337 account deployment.
///
///      It moves no tokens and chooses no routing: the SIPA base pays exactly what the intent committed, and this
///      contract only verifies it. A controller blessed after a payer has funded can therefore refuse a
///      registration, but can neither re-price nor redirect one. The domain owner that signs name claims and terms
///      and curates the allowlist is read off the name registry, so both contracts answer to one operator.
contract RegistrationController is IRegistrationController, EIP712 {
  /// @dev EIP-712 type hash for `SignedTerms`. The struct binds a `(fee, minDeposit)` schedule to `(nameHash,
  ///      owner)`, and the EIP-712 domain binds it to this controller and chain.
  bytes32 private constant SIGNED_TERMS_TYPEHASH = keccak256(
    "SignedTerms(bytes32 nameHash,address owner,uint256 fee,uint256 minDeposit,uint256 nonce,uint256 deadline)"
  );

  /// @notice The name registry this controller registers into and shares a domain owner with.
  INameRegistry public immutable NAME_REGISTRY;

  /// @inheritdoc IRegistrationController
  address public immutable override SIPA_FACTORY;

  /// @notice The 4337 account factory mapping a bootstrap key to its owner account. Injected at deployment so
  ///         registrations keep predicting the account addresses the existing factory already produces.
  IOxideAccountFactory public immutable ACCOUNT_FACTORY;

  /// @notice Portal that reports a newly claimed name to the L2 recipient the intent names.
  INamePortal public immutable NAME_PORTAL;

  /// @notice The only token a registration deposit may be paid in.
  IERC20 public immutable FEE_TOKEN;

  /// @notice Minimum that must bridge after the fee when no signed terms are presented. Signed terms carry their own
  ///         `minDeposit`.
  uint256 public immutable REGISTRATION_MIN;

  /// @notice The whole fee a registration is charged when no signed terms are presented: the sweeping SIPA's
  ///         `DEPOSIT_FEE` goes to the relayer and the remainder to the committed beneficiary.
  /// @dev Must be at least the sweeping SIPA's `DEPOSIT_FEE` or every registration under this schedule reverts; the
  ///      per-version deploy checks it.
  uint256 public immutable REGISTRATION_FEE;

  /// @notice Allowlisted fee beneficiaries by id, so a client can enumerate them.
  mapping(uint256 => address) public beneficiaries;

  /// @notice The id `addBeneficiary` assigns next, and the number of beneficiaries added so far.
  uint256 public nextBeneficiaryId;

  /// @notice The allowlist by address. A registration's committed beneficiary is checked against this.
  mapping(address => bool) public isBeneficiary;

  /// @notice Signed-terms nonces already spent.
  mapping(uint256 => bool) public usedTermsNonces;

  /// @notice Emitted when a fee beneficiary is allowlisted.
  /// @param beneficiaryId Id assigned to the beneficiary.
  /// @param beneficiary The allowlisted address.
  event BeneficiaryAdded(uint256 indexed beneficiaryId, address indexed beneficiary);

  /// @notice Emitted when a registration consumes an operator-signed fee schedule.
  /// @param owner Account the terms were signed for.
  /// @param nameHash Name the terms were signed for.
  /// @param fee Fee the terms charge.
  /// @param minDeposit Deposit floor the terms require.
  /// @param nonce Nonce the terms spend.
  /// @param deadline Last timestamp at which the terms were valid.
  event TermsApplied(
    address indexed owner, bytes32 indexed nameHash, uint256 fee, uint256 minDeposit, uint256 nonce, uint256 deadline
  );

  /// @param nameRegistry Registry this controller registers into and reads the domain owner from.
  /// @param sipaFactory CREATE2 deployer every accepted SIPA must derive from.
  /// @param accountFactory 4337 account factory for the owner's account.
  /// @param namePortal Portal notified of a claimed name.
  /// @param feeToken The only token a registration may be paid in.
  /// @param registrationMin Deposit floor of the immutable schedule.
  /// @param registrationFee Fee of the immutable schedule.
  /// @param initialBeneficiary First allowlisted beneficiary, assigned id 0.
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

  /// @notice Allowlist a fee beneficiary.
  /// @param beneficiary Address registrations may direct the beneficiary share of the fee to.
  /// @return beneficiaryId Id assigned to it.
  /// @dev Domain-owner only, and add-only: a funded registration has already committed to a beneficiary address, so
  ///      removing an entry would strand it.
  function addBeneficiary(address beneficiary) external returns (uint256 beneficiaryId) {
    require(msg.sender == NAME_REGISTRY.domainOwner(), Errors.RegistrationController__NotDomainOwner());
    beneficiaryId = _addBeneficiary(beneficiary);
  }

  /// @dev Assigns the next id and records the beneficiary both ways round. Reverts on the zero address.
  function _addBeneficiary(address beneficiary) internal returns (uint256 beneficiaryId) {
    require(beneficiary != address(0), Errors.RegistrationController__ZeroBeneficiary());
    beneficiaryId = nextBeneficiaryId++;
    beneficiaries[beneficiaryId] = beneficiary;
    isBeneficiary[beneficiary] = true;
    emit BeneficiaryAdded(beneficiaryId, beneficiary);
  }

  /// @inheritdoc IRegistrationController
  /// @param token Token the sweeping SIPA holds; must be `FEE_TOKEN`.
  /// @param balance Fee-token balance the SIPA is sweeping.
  /// @param registrationData The intent payload the caller SIPA committed to.
  /// @param proofs The uncommitted authorizations: the owner's consent, the NameClaim, and any signed terms.
  /// @dev Reverts unless the caller is a registration SIPA of a blessed implementation whose committed `intentHash`
  ///      equals `keccak256(registrationData)`, so a name is never claimed, and the operator's NameClaim never
  ///      consumed, without a funded deposit. Reverts unless `token` is `FEE_TOKEN`.
  ///
  ///      `registrationData` decodes as `(recordData, fee, beneficiary, recipientCommitment, namePortalRecipient)`;
  ///      `proofs` as `(consentSig, DomainAuth, SignedTerms)`. `recipientCommitment` is read by the SIPA base, not
  ///      here. `relayerFee` is read off the caller the check above authenticated, so it is the figure the base will
  ///      actually pay.
  function register(address token, uint256 balance, bytes calldata registrationData, bytes calldata proofs)
    external
    override
  {
    _requireRegistrationSIPA(msg.sender, registrationData);

    require(token == address(FEE_TOKEN), Errors.RegistrationController__FeeTokenMismatch(token, address(FEE_TOKEN)));

    (bytes memory recordData, uint256 fee, address beneficiary,, bytes32 namePortalRecipient) =
      abi.decode(registrationData, (bytes, uint256, address, bytes32, bytes32));

    _register(
      RegisterArgs({
        recordData: recordData,
        fee: fee,
        beneficiary: beneficiary,
        namePortalRecipient: namePortalRecipient,
        balance: balance,
        relayerFee: SIPABase(msg.sender).depositFee()
      }),
      proofs
    );
  }

  /// @dev The decoded intent plus the swept balance, bundled to keep `_register` under the stack limit.
  /// @param recordData Identity slice of the intent: `(owner, nameHash, UserRecord)`.
  /// @param fee Whole fee the intent commits to paying.
  /// @param beneficiary Address the beneficiary share of the fee goes to.
  /// @param namePortalRecipient L2 recipient to notify of the claimed name; zero for none.
  /// @param balance Fee-token balance the SIPA is sweeping.
  /// @param relayerFee The caller SIPA's own `DEPOSIT_FEE`.
  struct RegisterArgs {
    bytes recordData;
    uint256 fee;
    address beneficiary;
    bytes32 namePortalRecipient;
    uint256 balance;
    uint256 relayerFee;
  }

  /// @dev Verifies consent and payment, then persists the registration: the name registry consumes the NameClaim and
  ///      the metadata registry writes the record (both gated on `msg.sender == registrationController`), the name
  ///      portal is notified when the intent names an L2 recipient, and the owner's 4337 account is deployed if it
  ///      has no code yet.
  function _register(RegisterArgs memory a, bytes calldata proofs) internal {
    (bytes memory consentSig, DomainAuth memory domainAuth, SignedTerms memory terms) =
      abi.decode(proofs, (bytes, DomainAuth, SignedTerms));
    (address owner, bytes32 nameHash, AccountMetadataRegistry.UserRecord memory record) =
      abi.decode(a.recordData, (address, bytes32, AccountMetadataRegistry.UserRecord));

    address bootstrapKey = _verifyConsent(a.recordData, consentSig, owner, msg.sender);

    _checkPayment(nameHash, owner, a, terms);

    NAME_REGISTRY.claimName(nameHash, owner, domainAuth);
    AccountMetadataRegistry(NAME_REGISTRY.accountMetadataRegistry()).setUserRecord(owner, record);

    if (a.namePortalRecipient != bytes32(0)) {
      NAME_PORTAL.notify(owner, a.namePortalRecipient, record.rollupVersion);
    }

    if (owner.code.length == 0) {
      ACCOUNT_FACTORY.deploy(bootstrapKey);
    }
  }

  /// @dev Reverts unless `consentSig` recovers, over the consent digest naming `sipa`, to a bootstrap key whose
  ///      predicted account is `owner`. A consent signed for one settling address therefore authorizes no other, and
  ///      the recovered key is reused to deploy the owner's account.
  /// @return bootstrapKey The key the signature recovered to.
  function _verifyConsent(bytes memory recordData, bytes memory consentSig, address owner, address sipa)
    internal
    view
    returns (address bootstrapKey)
  {
    bootstrapKey = ECDSA.recover(_consentDigest(recordData, sipa), consentSig);
    address ownerAccount = ACCOUNT_FACTORY.predictAccountAddress(bootstrapKey);
    require(ownerAccount == owner, Errors.RegistrationController__InvalidConsent(ownerAccount, owner));
  }

  /// @dev Holds the committed payment to the schedule in force: valid signed terms if presented, the immutable
  ///      schedule otherwise. Present-but-invalid terms revert rather than falling back.
  ///
  ///      Four rules, all reverts: the schedule's fee must cover the relayer's cut, so a fully waived registration is
  ///      `fee == relayerFee` and never `fee == 0`; the committed fee must equal the schedule's fee exactly; the
  ///      balance must reach `minDeposit + fee`, which is what makes `minDeposit` the amount that actually bridges;
  ///      and a non-zero fee must name an allowlisted beneficiary.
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

  /// @dev The digest a registration consent is signed over: `keccak256(recordData, chainId, accountMetadataRegistry,
  ///      sipa)`. The chain and the metadata registry scope the signature; keying on the registry rather than on this
  ///      contract keeps consents valid across a controller change.
  ///
  ///      `sipa` is the address the payer was told to fund, and signing it is what limits a registration to settling
  ///      from that one address: a SIPA address commits to the clone's `intentHash`, which `register` requires to
  ///      equal `keccak256(registrationData)`, so re-encoding any word of the intent lands at an address the consent
  ///      does not name. There is no nonce and no deadline; the address itself is the single-use input.
  function _consentDigest(bytes memory recordData, address sipa) internal view returns (bytes32) {
    return keccak256(abi.encode(recordData, block.chainid, NAME_REGISTRY.accountMetadataRegistry(), sipa));
  }

  /// @dev Reverts unless `caller` is a registration SIPA this factory deployed from a blessed implementation, and its
  ///      committed `intentHash` equals `keccak256(registrationData)`. The implementation is read out of the caller's
  ///      own code and the caller's address re-derived against it, so a clone of another intent, of an unblessed
  ///      implementation, or from another deployer lands elsewhere and is refused.
  ///
  ///      Any blessed registration implementation passes, not only the current version's: a SIPA funded before a
  ///      rollup version rolls must still settle afterwards, or its deposit strands with the NameClaim already
  ///      issued. This establishes provenance, not identity — one intent hash has many valid clones, and the consent
  ///      digest is what picks the funded one.
  function _requireRegistrationSIPA(address caller, bytes calldata registrationData) internal view {
    require(
      SIPAFactory(SIPA_FACTORY).sipaIntentOf(caller) == SIPABase.Intent.Registration,
      Errors.RegistrationController__CallerNotSIPA(caller)
    );

    SIPABase.Args memory args = abi.decode(Clones.fetchCloneArgs(caller), (SIPABase.Args));
    require(args.intentHash == keccak256(registrationData), Errors.RegistrationController__RegistrationDataMismatch());
  }

  /// @dev Verifies and spends operator-signed terms over `(nameHash, owner, fee, minDeposit)`. An empty signature
  ///      means no terms were presented. Terms that are presented but expired, replayed, or signed by anyone other
  ///      than the domain owner revert; they never fall back to the immutable schedule.
  /// @return Whether signed terms apply.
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
