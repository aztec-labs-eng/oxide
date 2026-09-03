// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {AccountMetadataRegistry} from "./AccountMetadataRegistry.sol";
import {SIPABase} from "./SIPABase.sol";
import {SIPAFactory} from "./SIPAFactory.sol";
import {IOxideAccountData} from "./interfaces/IOxideAccountData.sol";
import {IOxideAccountFactory} from "./interfaces/IOxideAccountFactory.sol";
import {INameRegistry, DomainAuth} from "./interfaces/INameRegistry.sol";
import {IRegistrationController, SignedTerms} from "./interfaces/IRegistrationController.sol";
import {ERC4337Utils} from "@openzeppelin/contracts/account/utils/draft-ERC4337Utils.sol";
import {PackedUserOperation} from "@openzeppelin/contracts/interfaces/draft-IERC4337.sol";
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
///         `msg.sender == registrationController`), deploys the owner's 4337 account and writes its messaging binding
///         through the EntryPoint. It moves no tokens: it returns a `Routing` and the SIPA base transfers the fee and
///         bridges the remainder. The domain owner (name-claim signer, terms signer, allowlist curator) is read from
///         the name registry, so the contracts share one operator.
contract RegistrationController is IRegistrationController, EIP712 {
  /// @notice EIP-712 type hash for operator-signed terms: a per-registration `(fee, minDeposit)` schedule bound to
  ///         `(nameHash, owner)` and — through this contract's EIP-712 domain — to this controller and chain;
  ///         single-use per `nonce`, live until `deadline`.
  bytes32 private constant SIGNED_TERMS_TYPEHASH = keccak256(
    "SignedTerms(bytes32 nameHash,address owner,uint256 fee,uint256 minDeposit,uint256 nonce,uint256 deadline)"
  );

  /// @notice The account KV slot the owner's messaging binding lives under. Version-free: the binding envelope carries
  ///         its own version, so the slot survives a format bump.
  bytes32 public constant XMTP_KV_KEY = keccak256("OBSIDION_XMTP_BINDING");

  /// @dev The gas the binding UserOp is rebuilt with. Fixed rather than transported: the op's gas fields are not
  ///      committed in the SIPA address, so a relayer could otherwise starve the call and fail an already-funded
  ///      registration. The call ceiling sizes the KV write, capping the binding at roughly 500 bytes. Nothing
  ///      reimburses a bundler here, so `preVerificationGas` is zero, and so are the gas fees — which makes the
  ///      required prefund zero, so the account funds nothing and no paymaster is involved.
  uint256 private constant BINDING_VERIFICATION_GAS = 150_000;
  uint256 private constant BINDING_CALL_GAS = 400_000;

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

  /// @dev `EntryPoint._compensate` calls the bundler beneficiary with empty calldata even when it collected nothing,
  ///      and the binding op names this contract. No path here spends ETH.
  receive() external payable {}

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
    // contract reads: `beneficiaryId` selects the fee's funder, `recipientCommitment` is the L2 remainder recipient.
    (bytes memory recordData, uint256 beneficiaryId, bytes32 recipientCommitment) =
      abi.decode(registrationData, (bytes, uint256, bytes32));

    routing = _register(recordData, balance, proofs);

    // The fee routes to the allowlisted beneficiary the committed intent selects, so a relayer cannot redirect it,
    // and the base bridges the remainder to the owner's L2 recipient the payer committed to.
    if (routing.fee > 0) {
      routing.feeRecipient = beneficiaries[beneficiaryId];
      require(
        routing.feeRecipient != address(0), Errors.RegistrationController__BeneficiaryNotAllowlisted(beneficiaryId)
      );
    }
    routing.remainderRecipient = recipientCommitment;
  }

  /// @dev Steps 3–7 of `register`, split out to keep `register`'s stack shallow.
  function _register(bytes memory recordData, uint256 balance, bytes calldata proofs)
    internal
    returns (SIPABase.Routing memory routing)
  {
    (bytes memory consentSig, DomainAuth memory domainAuth, SignedTerms memory terms, bytes memory bindingUserOpSig) =
      abi.decode(proofs, (bytes, DomainAuth, SignedTerms, bytes));
    // The identity slice of the registration intent, decoded here for consent verification, to bind the signed
    // terms to `(nameHash, owner)`, and for the name claim, record write and binding write in steps 5-7. The binding
    // rides the record rather than the proofs so consent covers it and the SIPA address commits to it.
    (address owner, bytes32 nameHash, AccountMetadataRegistry.UserRecord memory record, bytes memory binding) =
      abi.decode(recordData, (address, bytes32, AccountMetadataRegistry.UserRecord, bytes));

    // 3. consentSig binds the identity record, the domain name, the chain, and the metadata registry, and recovers to a
    // bootstrap key whose predicted account is the record's owner. The recovered key is reused to deploy that account
    // in step 6.
    address bootstrapKey = _recoverBootstrapKey(recordData, consentSig, owner);

    // 4. The payment schedule and the floor it sets; `register` resolves the fee's recipient from the routing.
    routing = _price(nameHash, owner, balance, terms);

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

    // 7. Write the messaging binding into the account. Last of the storage effects, and still ahead of the fund
    //    movement the SIPA base performs from the returned routing.
    _bindAccount(owner, binding, bindingUserOpSig);
  }

  /// @dev Stores the owner's messaging binding in its account's KV store. `setData` is restricted to the account's
  ///      EntryPoint, so the write rides a UserOp this contract reconstructs and submits as bundler; a freshly
  ///      deployed account validates it with a raw secp256k1 signature by its bootstrap key. Every field but the
  ///      signature is fixed here, so the relayer's only input is the signature the owner produced.
  ///
  ///      The stored value, not `handleOps`, decides whether the registration stands. `handleOps` does not bubble a
  ///      failed call phase (it only emits `UserOperationRevertReason`), and the broadcast payload is public while
  ///      `handleOps` is permissionless, so anyone may land this exact op first and burn nonce 0 — which would
  ///      otherwise fail the sweep of an already-funded registration. Under the try/catch a front-runner merely
  ///      writes the same binding and the postcondition still holds.
  ///
  ///      An empty binding is a registration that asks for none: nothing is written and the postcondition is
  ///      vacuous. It is committed in the SIPA address like any other value, so a relayer cannot induce it.
  function _bindAccount(address account, bytes memory binding, bytes memory opSignature) private {
    if (binding.length == 0) return;

    PackedUserOperation[] memory ops = new PackedUserOperation[](1);
    ops[0] = PackedUserOperation({
      sender: account,
      nonce: 0,
      initCode: "",
      callData: abi.encodeCall(IOxideAccountData.setData, (XMTP_KV_KEY, binding)),
      accountGasLimits: bytes32((BINDING_VERIFICATION_GAS << 128) | BINDING_CALL_GAS),
      preVerificationGas: 0,
      gasFees: bytes32(0),
      paymasterAndData: "",
      signature: opSignature
    });

    try ERC4337Utils.ENTRYPOINT_V08.handleOps(ops, payable(address(this))) {} catch {}

    require(
      keccak256(IOxideAccountData(account).getData(XMTP_KV_KEY)) == keccak256(binding),
      Errors.RegistrationController__BindingNotStored()
    );
  }

  /// @dev Recovers the bootstrap key from the owner's consent over `recordData` and requires the account it predicts
  ///      to be the record's `owner`. Returned so step 6 deploys that same account.
  function _recoverBootstrapKey(bytes memory recordData, bytes memory consentSig, address owner)
    internal
    view
    returns (address bootstrapKey)
  {
    bootstrapKey = ECDSA.recover(_consentDigest(recordData), consentSig);
    address ownerAccount = ACCOUNT_FACTORY.predictAccountAddress(bootstrapKey);
    require(ownerAccount == owner, Errors.RegistrationController__InvalidConsent(ownerAccount, owner));
  }

  /// @dev The fee the registration pays and the deposit floor it must clear. Valid signed terms replace the immutable
  ///      schedule with the signed `(fee, minDeposit)`; invalid present terms revert rather than fall back. The SIPA
  ///      base performs the transfer from the returned routing; this only sets the fee and checks the floor.
  function _price(bytes32 nameHash, address owner, uint256 balance, SignedTerms memory terms)
    internal
    returns (SIPABase.Routing memory routing)
  {
    uint256 floor;
    if (_consumeSignedTermsIfPresent(nameHash, owner, terms)) {
      routing.fee = terms.fee;
      floor = terms.minDeposit + terms.fee;
    } else {
      routing.fee = REGISTRATION_FEE;
      floor = REGISTRATION_MIN + routing.fee;
    }
    require(balance >= floor, Errors.RegistrationController__BalanceBelowFloor(balance, floor));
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
