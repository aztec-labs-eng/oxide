// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {AccountMetadataRegistry} from "./AccountMetadataRegistry.sol";
import {SIPABase} from "./SIPABase.sol";
import {SIPAFactory} from "./SIPAFactory.sol";
import {IOxideAccountFactory} from "./interfaces/IOxideAccountFactory.sol";
import {INameRegistry, DomainAuth} from "./interfaces/INameRegistry.sol";
import {IRegistrationController, SignedTerms} from "./interfaces/IRegistrationController.sol";
import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {Errors} from "@periphery/Errors.sol";

/// @notice The registration payment policy: fee token, floor, fee amount, the beneficiary allowlist, and the
///         operator-signed terms override. Split out of `NameRegistry` so the registry is payment-agnostic and the
///         fee schedule is swappable without redeploying the registry or re-pinning names — the operator deploys a
///         new controller and blesses it via `NameRegistry.updateRegistrationController`.
///
///         `RegistrationController` authenticates its caller as a genuine registration SIPA (so registration stays
///         atomic with a real funded deposit and the operator's NameClaim is never consumed without payment),
///         verifies the owner's consent signature over the identity record, enforces the policy, drives the
///         `NameRegistry`'s `claimName` and the `AccountMetadataRegistry`'s `setUserRecord` (both gated on
///         `msg.sender == registrationController`), and deploys the owner's 4337 account. It moves no tokens: it
/// returns a `Routing` and the SIPA base transfers the fee and bridges the remainder. The domain owner (name-claim
/// signer, terms signer, allowlist curator)
///         is read from the name registry, so the contracts share one operator.
contract RegistrationController is IRegistrationController, EIP712 {
  /// @notice EIP-712 type hash for operator-signed terms: a per-registration `(fee, minDeposit)` schedule bound to
  ///         `(nameHash, owner)` and — through this contract's EIP-712 domain — to this controller and chain;
  ///         single-use per `nonce`, live until `deadline`.
  bytes32 private constant SIGNED_TERMS_TYPEHASH = keccak256(
    "SignedTerms(bytes32 nameHash,address owner,uint256 fee,uint256 minDeposit,uint256 nonce,uint256 deadline)"
  );

  /// @notice The name registry this controller registers against and shares a domain owner with.
  INameRegistry public immutable NAME_REGISTRY;
  /// @notice The permanent CREATE2 deployer every SIPA address commits to; `register` re-derives its caller's clone
  ///         address against it. Exposed through `IRegistrationController` so `RegistrationRouter` deploys its clone
  ///         through the exact factory this contract authenticates against.
  address public immutable override SIPA_FACTORY;
  /// @notice The registration-intent logic contract (a factory deployment constant); only a clone of it passes
  ///         `register`'s caller authentication.
  address public immutable override REGISTRATION_SIPA_IMPLEMENTATION;
  /// @notice The 4337 account factory whose `predictAccountAddress` maps a bootstrap key to its owner account. This
  ///         is the existing, ClaimFPC-pinned factory injected at deploy — never a fresh one, which would move every
  ///         account address. Typed as the leaf `IOxideAccountFactory` so this contract does not pull the factory's
  ///         WebAuthn dependency into the coverage compile (see the interface).
  IOxideAccountFactory public immutable ACCOUNT_FACTORY;
  /// @notice The only token a registration deposit may be paid in — the funder's input token (DAI on mainnet), so the
  ///         fee cannot strand in a funder that consumes a different token.
  IERC20 public immutable FEE_TOKEN;
  /// @notice The minimum balance that must remain after the fee to fund the bridge; sized above the pool's deposit fee
  ///         so the registration fee never eats what `relayedDeposit` must bridge. Applies when the intent commits to
  ///         no terms; committed signed terms carry their own `minDeposit`.
  uint256 public immutable REGISTRATION_MIN;
  /// @notice The fee a paid registration sends to the selected beneficiary when the intent commits to no terms.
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
    INameRegistry nameRegistry,
    SIPAFactory sipaFactory,
    IOxideAccountFactory accountFactory,
    IERC20 feeToken,
    uint256 registrationMin,
    uint256 registrationFee,
    address initialBeneficiary
  ) EIP712("Oxide RegistrationController", "1") {
    require(address(nameRegistry) != address(0), Errors.RegistrationController__ZeroNameRegistry());
    require(address(sipaFactory) != address(0), Errors.RegistrationController__ZeroSIPAFactory());
    require(address(accountFactory) != address(0), Errors.RegistrationController__ZeroAccountFactory());
    require(address(feeToken) != address(0), Errors.RegistrationController__ZeroFeeToken());
    NAME_REGISTRY = nameRegistry;
    SIPA_FACTORY = address(sipaFactory);
    REGISTRATION_SIPA_IMPLEMENTATION = sipaFactory.registrationSIPAImplementation();
    ACCOUNT_FACTORY = accountFactory;
    FEE_TOKEN = feeToken;
    REGISTRATION_MIN = registrationMin;
    REGISTRATION_FEE = registrationFee;
    // Seed the allowlist with the initial funder as beneficiary id 0; the zero-address guard is in `_addBeneficiary`.
    _addBeneficiary(initialBeneficiary);
  }

  /// @notice Add a fee beneficiary (an FPC funder) to the allowlist and return its id. Gated to the name registry's
  /// domain owner and add-only: a registration's signed record commits to a `beneficiaryId`, so an entry is never
  ///         removed. On an FPC roll the operator adds the new funder here and new registrations select it.
  function addBeneficiary(address beneficiary) external returns (uint256 beneficiaryId) {
    require(msg.sender == NAME_REGISTRY.domainOwner(), Errors.RegistrationController__NotDomainOwner());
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

    // The committed intent splits into the identity record the registries store and the payment routing only this
    // contract reads: `beneficiaryId` selects the fee's funder, `recipientCommitment` is the L2 remainder recipient,
    // `termsCommitment` pins the operator-signed terms the sweep must present (zero commits to the default
    // schedule).
    (bytes memory recordData, uint256 beneficiaryId, bytes32 recipientCommitment, bytes32 termsCommitment) =
      abi.decode(registrationData, (bytes, uint256, bytes32, bytes32));

    routing = _register(recordData, beneficiaryId, termsCommitment, balance, proofs);

    // The base bridges the remainder to the owner's L2 recipient the payer committed to in the intent.
    routing.remainderRecipient = recipientCommitment;
  }

  /// @dev Steps 3–6 of `register`, split out to keep `register`'s stack shallow.
  function _register(
    bytes memory recordData,
    uint256 beneficiaryId,
    bytes32 termsCommitment,
    uint256 balance,
    bytes calldata proofs
  ) internal returns (SIPABase.Routing memory routing) {
    (bytes memory consentSig, DomainAuth memory domainAuth, SignedTerms memory terms) =
      abi.decode(proofs, (bytes, DomainAuth, SignedTerms));
    // The identity slice of the registration intent, decoded here for consent verification, to bind the signed
    // terms to `(nameHash, owner)`, and for the name claim and record write in step 5.
    (address owner, bytes32 nameHash, AccountMetadataRegistry.UserRecord memory record) =
      abi.decode(recordData, (address, bytes32, AccountMetadataRegistry.UserRecord));

    // 3. consentSig binds the identity record, the domain name, the chain, and the metadata registry, and recovers to a
    // bootstrap key whose predicted account is the record's owner. The recovered key is reused to deploy that account
    // in step 6.
    address bootstrapKey = ECDSA.recover(_consentDigest(recordData), consentSig);
    address ownerAccount = ACCOUNT_FACTORY.predictAccountAddress(bootstrapKey);
    require(ownerAccount == owner, Errors.RegistrationController__InvalidConsent(ownerAccount, owner));

    // 4. The intent's `termsCommitment` selects the schedule, so the payer's funded address — not the sweeper —
    //    decides whether operator-signed terms apply. The fee routes to the allowlisted beneficiary the committed
    //    intent selects, so a relayer cannot redirect it. The SIPA base performs the transfer from the returned
    //    routing; this only checks the floor and resolves the recipient.
    routing.fee = _applySchedule(nameHash, owner, termsCommitment, balance, terms);
    if (routing.fee > 0) {
      routing.feeRecipient = beneficiaries[beneficiaryId];
      require(
        routing.feeRecipient != address(0), Errors.RegistrationController__BeneficiaryNotAllowlisted(beneficiaryId)
      );
    }

    // 5. Persist the name and the record. The name registry consumes the NameClaim (binding nameHash to owner under
    //    the domain owner's signature); the metadata registry writes the record. Both authenticate this call by
    //    `msg.sender == registrationController`.
    NAME_REGISTRY.claimName(nameHash, owner, domainAuth);
    AccountMetadataRegistry(NAME_REGISTRY.accountMetadataRegistry()).setUserRecord(owner, record);

    // 6. Deploy the owner's 4337 account if it has none yet, so it is live for its XMTP binding and later ops. The
    //    factory is idempotent, but the code check skips the external call for an already-deployed account.
    if (owner.code.length == 0) {
      ACCOUNT_FACTORY.deploy(bootstrapKey);
    }
  }

  /// @dev The consent digest: `keccak256(recordData, chainId, accountMetadataRegistry)`. Binding the chain and the
  ///      metadata registry stops a consent signature from being replayed against another chain or registry, while
  ///      binding to the registry rather than this contract keeps consents valid across a controller roll.
  function _consentDigest(bytes memory recordData) internal view returns (bytes32) {
    return keccak256(abi.encode(recordData, block.chainid, NAME_REGISTRY.accountMetadataRegistry()));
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

  /// @dev Resolves the fee schedule the intent committed to and enforces its floor on `balance`: a zero
  ///      `termsCommitment` selects the default schedule and rejects any presented terms, a nonzero one requires
  ///      exactly the committed operator-signed terms.
  function _applySchedule(
    bytes32 nameHash,
    address owner,
    bytes32 termsCommitment,
    uint256 balance,
    SignedTerms memory terms
  ) internal returns (uint256 fee) {
    uint256 floor;
    if (termsCommitment == bytes32(0)) {
      require(terms.signature.length == 0, Errors.RegistrationController__UnexpectedTerms());
      (fee, floor) = (REGISTRATION_FEE, REGISTRATION_MIN + REGISTRATION_FEE);
    } else {
      bytes32 termsHash = keccak256(
        abi.encode(SIGNED_TERMS_TYPEHASH, nameHash, owner, terms.fee, terms.minDeposit, terms.nonce, terms.deadline)
      );
      require(
        termsHash == termsCommitment, Errors.RegistrationController__TermsCommitmentMismatch(termsHash, termsCommitment)
      );
      _consumeSignedTerms(nameHash, owner, termsHash, terms);
      (fee, floor) = (terms.fee, terms.minDeposit + terms.fee);
    }
    require(balance >= floor, Errors.RegistrationController__BalanceBelowFloor(balance, floor));
  }

  /// @dev Verifies and consumes operator-signed terms over `(nameHash, owner, fee, minDeposit)`. Invalid terms
  ///      (expired, spent nonce, bad signer) revert — they never fall back to the default schedule. `termsHash` is
  ///      the terms' EIP-712 struct hash `_applySchedule` already matched against the intent's commitment.
  function _consumeSignedTerms(bytes32 nameHash, address owner, bytes32 termsHash, SignedTerms memory terms) internal {
    if (block.timestamp > terms.deadline) revert Errors.RegistrationController__TermsExpired();
    if (usedTermsNonces[terms.nonce]) revert Errors.RegistrationController__TermsNonceAlreadyUsed();

    if (ECDSA.recover(_hashTypedDataV4(termsHash), terms.signature) != NAME_REGISTRY.domainOwner()) {
      revert Errors.RegistrationController__InvalidTermsSignature();
    }

    usedTermsNonces[terms.nonce] = true;
    emit TermsApplied(owner, nameHash, terms.fee, terms.minDeposit, terms.nonce, terms.deadline);
  }
}
