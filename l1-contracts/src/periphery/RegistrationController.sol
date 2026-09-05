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

/// @notice The registration payment policy: fee token, floor, fee amount, the beneficiary allowlist, and the
///         operator-signed terms override. Split out of `NameRegistry` so the registry is payment-agnostic and the
///         fee schedule is swappable without redeploying the registry or re-pinning names — the operator deploys a
///         new controller and blesses it via `NameRegistry.updateRegistrationController`.
///
///         `RegistrationController` authenticates its caller as a genuine registration SIPA (so registration stays
///         atomic with a real funded deposit and the operator's NameClaim is never consumed without payment),
///         verifies the owner's consent signature over the identity record and the settling address, checks the
///         committed payment against the policy, drives the `NameRegistry`'s `claimName` and the
///         `AccountMetadataRegistry`'s `setUserRecord` (both gated on `msg.sender == registrationController`),
///         notifies the `NamePortal` and deploys the owner's 4337 account. It moves no tokens and sets no routing:
///         the intent commits the exact fee and beneficiary, the SIPA base pays them, and this contract only
///         verifies them — so the registry swapping the controller after a payer funded can refuse that registration
///         but can neither re-price nor redirect it. The domain owner (name-claim signer, terms signer, allowlist
///         curator) is read from the name registry, so the contracts share one operator.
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
  /// @notice The 4337 account factory whose `predictAccountAddress` maps a bootstrap key to its owner account. This
  ///         is the existing, ClaimFPC-pinned factory injected at deploy — never a fresh one, which would move every
  ///         account address. Typed as the leaf `IOxideAccountFactory` so this contract does not pull the factory's
  ///         WebAuthn dependency into the coverage compile (see the interface).
  IOxideAccountFactory public immutable ACCOUNT_FACTORY;
  /// @notice Reports a new name to the L2 recipient the intent names. Rolled together with this contract.
  INamePortal public immutable NAME_PORTAL;
  /// @notice The only token a registration deposit may be paid in — the funder's input token (DAI on mainnet), so the
  ///         fee cannot strand in a funder that consumes a different token.
  IERC20 public immutable FEE_TOKEN;
  /// @notice The minimum that must bridge after the fee. Applies when no signed terms are presented; signed terms
  ///         carry their own `minDeposit`.
  uint256 public immutable REGISTRATION_MIN;
  /// @notice The whole fee a paid registration charges when no signed terms are presented: the sweeping SIPA's
  ///         `DEPOSIT_FEE` to the relayer and the remainder to the selected beneficiary. It must clear that
  ///         relayer cut or every registration under this schedule reverts, which the per-version deploy checks.
  uint256 public immutable REGISTRATION_FEE;

  /// @notice Operator-curated allowlist of fee beneficiaries (the FPC funders), keyed by an incrementing id so a
  ///         client can enumerate it. Each registration commits the beneficiary's address in its intent and
  ///         `register` checks it against `isBeneficiary`. Add-only: a registration commits to an address in its SIPA
  ///         address, so removing an entry would brick every registration bound to it.
  mapping(uint256 => address) public beneficiaries;
  /// @notice The id the next `addBeneficiary` assigns; also the count of beneficiaries added so far.
  uint256 public nextBeneficiaryId;
  /// @notice The allowlist by address: the check `register` performs on a committed beneficiary.
  mapping(address => bool) public isBeneficiary;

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
    // Seed the allowlist with the initial funder as beneficiary id 0; the zero-address guard is in `_addBeneficiary`.
    _addBeneficiary(initialBeneficiary);
  }

  /// @notice Add a fee beneficiary (an FPC funder) to the allowlist and return its id. Gated to the name registry's
  ///         domain owner and add-only: a registration commits to a beneficiary address, so an entry is never
  ///         removed. On an FPC roll the operator adds the new funder here and new registrations commit to it.
  function addBeneficiary(address beneficiary) external returns (uint256 beneficiaryId) {
    require(msg.sender == NAME_REGISTRY.domainOwner(), Errors.RegistrationController__NotDomainOwner());
    beneficiaryId = _addBeneficiary(beneficiary);
  }

  function _addBeneficiary(address beneficiary) internal returns (uint256 beneficiaryId) {
    require(beneficiary != address(0), Errors.RegistrationController__ZeroBeneficiary());
    beneficiaryId = nextBeneficiaryId++;
    beneficiaries[beneficiaryId] = beneficiary;
    isBeneficiary[beneficiary] = true;
    emit BeneficiaryAdded(beneficiaryId, beneficiary);
  }

  /// @inheritdoc IRegistrationController
  function register(address token, uint256 balance, bytes calldata registrationData, bytes calldata proofs)
    external
    override
  {
    // 1. The caller is a registration SIPA clone whose committed `intentHash` == keccak256(registrationData). Only a
    //    genuine funded SIPA registers, so a name is never claimed (and the NameClaim never consumed) without a
    //    deposit. Which SIPA is settled from is decided in step 3, where the consent names it.
    _requireRegistrationSIPA(msg.sender, registrationData);

    // 2. A registration can only be bought with the fee token, so a deposit in another portaled token cannot buy one.
    require(token == address(FEE_TOKEN), Errors.RegistrationController__FeeTokenMismatch(token, address(FEE_TOKEN)));

    // The committed intent splits into the identity record the registries store and the payment the SIPA base
    // performs: `fee` to `beneficiary`, the remainder to the L2 `recipientCommitment` the base reads for itself.
    // `namePortalRecipient` is the L2 address the name portal notifies (zero for none).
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

  /// @dev The decoded intent plus the swept balance, bundled so `_register` stays under the stack limit. `fee` and
  ///      `beneficiary` are the payment the SIPA base performs; this contract only verifies them. `relayerFee` is the
  ///      caller's own pinned `DEPOSIT_FEE` — read off the clone step 1 already authenticated, so it is the exact
  ///      figure the base will hand the pool and cannot drift from a copy held here.
  struct RegisterArgs {
    bytes recordData;
    uint256 fee;
    address beneficiary;
    bytes32 namePortalRecipient;
    uint256 balance;
    uint256 relayerFee;
  }

  /// @dev Steps 3–7 of `register`, split out to keep `register`'s stack shallow.
  function _register(RegisterArgs memory a, bytes calldata proofs) internal {
    (bytes memory consentSig, DomainAuth memory domainAuth, SignedTerms memory terms) =
      abi.decode(proofs, (bytes, DomainAuth, SignedTerms));
    // The identity slice of the registration intent, decoded here for consent verification, to bind the signed
    // terms to `(nameHash, owner)`, and for the name claim and record write in step 5.
    (address owner, bytes32 nameHash, AccountMetadataRegistry.UserRecord memory record) =
      abi.decode(a.recordData, (address, bytes32, AccountMetadataRegistry.UserRecord));

    // 3. consentSig binds the identity record, the chain, the metadata registry and the settling SIPA, and recovers
    // to a bootstrap key whose predicted account is the record's owner. Naming the SIPA is what makes step 1's
    // provenance check a binding: it authorizes one address to settle this registration, not any clone that happens
    // to carry the same commitment. The recovered key is reused to deploy the owner's account in step 7.
    address bootstrapKey = _verifyConsent(a.recordData, consentSig, owner, msg.sender);

    // 4. The committed payment is exactly what the schedule asks, from a balance that clears the floor.
    _checkPayment(nameHash, owner, a, terms);

    // 5. Persist the name and the record. The name registry consumes the NameClaim (binding nameHash to owner under
    //    the domain owner's signature); the metadata registry writes the record. Both authenticate this call by
    //    `msg.sender == registrationController`.
    NAME_REGISTRY.claimName(nameHash, owner, domainAuth);
    AccountMetadataRegistry(NAME_REGISTRY.accountMetadataRegistry()).setUserRecord(owner, record);

    // 6. Report the claimed name to the L2 recipient the intent names, on the rollup version the record points at.
    if (a.namePortalRecipient != bytes32(0)) {
      NAME_PORTAL.notify(owner, a.namePortalRecipient, record.rollupVersion);
    }

    // 7. Deploy the owner's 4337 account if it has none yet. The factory is idempotent, but the code check skips
    //    the external call for an already-deployed account.
    if (owner.code.length == 0) {
      ACCOUNT_FACTORY.deploy(bootstrapKey);
    }
  }

  /// @dev Step 3 of `register`: `consentSig` recovers to the bootstrap key whose predicted account is `owner`, over a
  ///      digest that names `sipa` as the address allowed to settle.
  function _verifyConsent(bytes memory recordData, bytes memory consentSig, address owner, address sipa)
    internal
    view
    returns (address bootstrapKey)
  {
    bootstrapKey = ECDSA.recover(_consentDigest(recordData, sipa), consentSig);
    address ownerAccount = ACCOUNT_FACTORY.predictAccountAddress(bootstrapKey);
    require(ownerAccount == owner, Errors.RegistrationController__InvalidConsent(ownerAccount, owner));
  }

  /// @dev Step 4 of `register`. The committed `fee` must equal the fee the schedule asks — the signed terms' fee
  ///      when terms are present, `REGISTRATION_FEE` otherwise (present-but-invalid terms revert rather than fall
  ///      back) — the balance must clear that schedule's floor, and a nonzero fee must go to an allowlisted
  ///      beneficiary. The SIPA base pays the committed values; this only verifies them, so it can refuse a
  ///      registration but never re-price one.
  ///
  ///      The fee is one fee: the relayer's cut comes out of it and the beneficiary takes the rest, so a schedule
  ///      below the relayer's cut asks the sweep to pay out more than it charges. Both schedules are held to that
  ///      floor, which is where the operator's authority stops — it may waive its own share down to nothing, never
  ///      the relayer's cost. A fully waived grant is `fee == relayerFee`, not `fee == 0`.
  ///
  ///      That is also what makes the floor exact. `balance >= minDeposit + fee` is `balance - fee >= minDeposit`,
  ///      and `balance - fee` is precisely what bridges once the relayer is paid out of the fee rather than on top
  ///      of it, so the amount tested here is the amount that arrives.
  ///
  ///      This bounds the payment, not who receives it: it pins the fee amount but takes any allowlisted
  ///      beneficiary, and it never reads `recipientCommitment` at all. Those are held by the consent instead, which
  ///      names the settling address and so reaches every word of the committed intent — see `_consentDigest`.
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

  /// @dev The consent digest: `keccak256(recordData, chainId, accountMetadataRegistry, sipa)`. Binding the chain and
  ///      the metadata registry stops a consent signature from being replayed against another chain or registry,
  ///      while binding to the registry rather than this contract keeps consents valid across a controller roll.
  ///
  ///      `sipa` is the address the payer was told to fund, and it is the word that makes a registration settle from
  ///      that address alone. Everything else about a registration is public — the payload is broadcast to relayers
  ///      before the deposit lands — and `SIPAFactory.deploySIPA` is permissionless, so the intent hash names an
  ///      unbounded family of addresses rather than one: `recoveryAddress` and `resweepable` move a clone's address
  ///      without moving its commitment. The address is signed rather than the args behind it, so a substituted
  ///      implementation is refused on the same footing.
  ///
  ///      It also covers the routing words beside the record, which `consentSig` does not sign directly. The address
  ///      commits to the clone's `intentHash`, `register` requires that hash to equal `keccak256(registrationData)`,
  ///      and the sweep requires it of the revealed `intentData` — so re-encoding any of them lands at an address the
  ///      owner never signed for.
  ///
  ///      No nonce and no deadline: the address is the scarce input. A consent is usable at one SIPA, that SIPA
  ///      settles one registration, and a deadline would strand a deposit funded before a rollup version rolls —
  ///      the case the blessed set is add-only for.
  function _consentDigest(bytes memory recordData, address sipa) internal view returns (bytes32) {
    return keccak256(abi.encode(recordData, block.chainid, NAME_REGISTRY.accountMetadataRegistry(), sipa));
  }

  /// @dev Rejects any caller that is not a registration SIPA clone the factory deployed and blesses, then binds
  ///      `registrationData` to that clone by matching its committed `intentHash`. The implementation is read out of
  ///      the caller's own runtime code and checked against the factory's registration set, then the caller's address
  ///      is re-derived against it: a clone of any other intent, or of an unblessed implementation, or a
  ///      byte-identical clone from another deployer, all land somewhere else. The set is the deposit set's sibling,
  ///      so only a registration SIPA registers.
  ///
  ///      This is provenance, not identity. `deploySIPA` is permissionless and two of the four clone args do not
  ///      enter the intent hash, so one commitment has an unbounded family of clones and every one of them passes
  ///      here. The consent digest names the one the payer funded; see `_consentDigest`.
  ///
  ///      Any blessed registration implementation is accepted, not only the current version's. A registration SIPA
  ///      funded before a rollup version rolls has to stay able to settle afterwards — refusing the older
  ///      implementation would strand the deposit and leave the name unclaimed with the operator's NameClaim already
  ///      issued. The implementation still fixes which pool and fee store the deposit reaches, so an older one is
  ///      older plumbing, never weaker plumbing.
  function _requireRegistrationSIPA(address caller, bytes calldata registrationData) internal view {
    require(
      SIPAFactory(SIPA_FACTORY).sipaIntentOf(caller) == SIPABase.Intent.Registration,
      Errors.RegistrationController__CallerNotSIPA(caller)
    );

    SIPABase.Args memory args = abi.decode(Clones.fetchCloneArgs(caller), (SIPABase.Args));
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
    if (ECDSA.recover(_hashTypedDataV4(structHash), terms.signature) != NAME_REGISTRY.domainOwner()) {
      revert Errors.RegistrationController__InvalidTermsSignature();
    }

    usedTermsNonces[terms.nonce] = true;
    emit TermsApplied(owner, nameHash, terms.fee, terms.minDeposit, terms.nonce, terms.deadline);
    return true;
  }
}
