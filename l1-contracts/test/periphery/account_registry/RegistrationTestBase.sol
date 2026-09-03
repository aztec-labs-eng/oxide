// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {OxidePortalBase} from "@test/core/OxidePortalBase.t.sol";
import {AccountRegistry} from "@periphery/AccountRegistry.sol";
import {DomainAuth} from "@periphery/interfaces/IAccountRegistry.sol";
import {SignedTerms} from "@periphery/interfaces/IRegistrationController.sol";
import {SIPABase} from "@periphery/SIPABase.sol";
import {DepositFeeStore} from "@periphery/DepositFeeStore.sol";
import {OxideAccountFactory} from "@periphery/OxideAccountFactory.sol";
import {IOxideAccountFactory} from "@periphery/interfaces/IOxideAccountFactory.sol";

/// @notice Shared fixture for the registration-by-deposit flow. Reuses `OxidePortalBase`'s real Pool + Portal +
///         AccountRegistry so a registration sweep exercises the full deposit rail, and moves domain ownership to a
///         key the tests control so claims and signed terms can be signed. Every helper builds a coherent
///         registration: an owner account derived from a bootstrap key, the full record committed by the SIPA address,
///         a consent signature by that bootstrap key, and a domain-owner claim.
abstract contract RegistrationTestBase is OxidePortalBase {
  // secp256k1 generator — a valid public key the registry accepts as the record's routing key.
  uint256 internal constant G_X = 0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798;
  uint256 internal constant G_Y = 0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8;

  bytes32 internal constant EIP712_DOMAIN_TYPEHASH =
    keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
  bytes32 internal constant NAME_CLAIM_TYPEHASH =
    keccak256("NameClaim(bytes32 nameHash,address userAddress,uint256 nonce,uint256 deadline)");
  bytes32 internal constant SIGNED_TERMS_TYPEHASH = keccak256(
    "SignedTerms(bytes32 nameHash,address owner,uint256 fee,uint256 minDeposit,uint256 nonce,uint256 deadline)"
  );

  bytes32 internal constant NAME_HASH = keccak256("namehash(alice.oxide.eth)");
  bytes32 internal constant L2_ADDRESS = bytes32(uint256(0xA11CE12));
  // The owner's L2 recipient the deposit remainder bridges to; committed to the record, distinct from the persistent
  // account `L2_ADDRESS`.
  bytes32 internal constant RECIPIENT_COMMITMENT = keccak256("recipientCommitment");
  // The registry's initial allowlisted funder (seeded as `FEE_BENEFICIARY` in `OxidePortalBase`) is id 0.
  uint256 internal constant DEFAULT_BENEFICIARY_ID = 0;

  DepositFeeStore internal feeStore;
  address internal relayer = makeAddr("relayer");
  address internal resolverOperatorAddr = makeAddr("resolverOperator");

  address internal regDomainOwner;
  uint256 internal regDomainOwnerKey;

  // Bootstrap key of the default registrant; `defaultOwner` is its 4337 account.
  address internal bootstrap;
  uint256 internal bootstrapKey;
  address internal defaultOwner;

  uint256 internal nextNonce = 1;

  function setUp() public virtual override {
    super.setUp();
    _initialize();
    feeStore = new DepositFeeStore();

    (regDomainOwner, regDomainOwnerKey) = makeAddrAndKey("regDomainOwner");
    vm.prank(OWNER);
    accountRegistry.updateDomainOwner(regDomainOwner);

    (bootstrap, bootstrapKey) = makeAddrAndKey("bootstrap");
    defaultOwner = accountFactory.predictAccountAddress(bootstrap);
  }

  /// @dev The registration suites drive `register`, which deploys the owner account, so they need a real factory.
  function _deployAccountFactory() internal override returns (IOxideAccountFactory) {
    return new OxideAccountFactory();
  }

  // ── record + signatures ──

  function _ownerOf(uint256 _bootstrapKey) internal view returns (address) {
    return accountFactory.predictAccountAddress(vm.addr(_bootstrapKey));
  }

  /// @dev The identity record the registry stores — `abi.encode(owner, User)`, the slice of the intent the owner's
  ///      consent signature covers. The record's `resolver` is left zero: the registry stamps the latest module.
  function _recordData(bytes32 nameHash, address owner) internal view returns (bytes memory) {
    return abi.encode(
      owner,
      AccountRegistry.User({
        nameHash: nameHash,
        l2Address: L2_ADDRESS,
        rollupVersion: ROLLUP_VERSION,
        publicKey: AccountRegistry.K1Point(G_X, G_Y),
        resolverOperator: resolverOperatorAddr,
        resolver: address(0)
      })
    );
  }

  /// @dev The full registration intent the SIPA commits to: the identity record plus the payment routing only the
  ///      controller reads. Commits to the default schedule (zero terms commitment).
  function _registrationData(bytes32 nameHash, address owner) internal view returns (bytes memory) {
    return _encodeIntent(_recordData(nameHash, owner), DEFAULT_BENEFICIARY_ID, bytes32(0));
  }

  /// @dev A registration intent committing to the given operator-signed terms.
  function _registrationDataWithTerms(bytes32 nameHash, address owner, SignedTerms memory terms)
    internal
    view
    returns (bytes memory)
  {
    return _encodeIntent(_recordData(nameHash, owner), DEFAULT_BENEFICIARY_ID, _termsCommitment(nameHash, owner, terms));
  }

  function _encodeIntent(bytes memory recordData, uint256 beneficiaryId, bytes32 termsCommitment)
    internal
    pure
    returns (bytes memory)
  {
    return abi.encode(recordData, beneficiaryId, RECIPIENT_COMMITMENT, termsCommitment);
  }

  /// @dev Mirrors the commitment `RegistrationController._applySchedule` matches: the intent's commitment to
  ///      operator-signed terms is the terms' EIP-712 struct hash.
  function _termsCommitment(bytes32 nameHash, address owner, SignedTerms memory terms) internal pure returns (bytes32) {
    return keccak256(
      abi.encode(SIGNED_TERMS_TYPEHASH, nameHash, owner, terms.fee, terms.minDeposit, terms.nonce, terms.deadline)
    );
  }

  function _registrationDataFull(
    bytes32 nameHash,
    address owner,
    AccountRegistry.K1Point memory publicKey,
    bytes32 l2Address,
    address resolverOperator,
    uint256 rollupVersion,
    uint256 beneficiaryId
  ) internal pure returns (bytes memory) {
    return _registrationDataFullWithTerms(
      nameHash, owner, publicKey, l2Address, resolverOperator, rollupVersion, beneficiaryId, bytes32(0)
    );
  }

  function _registrationDataFullWithTerms(
    bytes32 nameHash,
    address owner,
    AccountRegistry.K1Point memory publicKey,
    bytes32 l2Address,
    address resolverOperator,
    uint256 rollupVersion,
    uint256 beneficiaryId,
    bytes32 termsCommitment
  ) internal pure returns (bytes memory) {
    bytes memory recordData = abi.encode(
      owner,
      AccountRegistry.User({
        nameHash: nameHash,
        l2Address: l2Address,
        rollupVersion: rollupVersion,
        publicKey: publicKey,
        resolverOperator: resolverOperator,
        resolver: address(0)
      })
    );
    return _encodeIntent(recordData, beneficiaryId, termsCommitment);
  }

  /// @dev consentSig: a raw-ECDSA signature by the bootstrap key over keccak256(recordData, chainId, registry) —
  ///      the identity slice of `registrationData`, not the whole intent (the payment routing is the payer's alone).
  function _consentSig(uint256 _bootstrapKey, bytes memory registrationData) internal view returns (bytes memory) {
    (bytes memory recordData,,,) = abi.decode(registrationData, (bytes, uint256, bytes32, bytes32));
    bytes32 digest = keccak256(abi.encode(recordData, block.chainid, address(accountRegistry)));
    (uint8 v, bytes32 r, bytes32 s) = vm.sign(_bootstrapKey, digest);
    return abi.encodePacked(r, s, v);
  }

  function _domainSeparator() internal view returns (bytes32) {
    return keccak256(
      abi.encode(
        EIP712_DOMAIN_TYPEHASH,
        keccak256(bytes("Oxide AccountRegistry")),
        keccak256(bytes("1")),
        block.chainid,
        address(accountRegistry)
      )
    );
  }

  /// @dev Signed terms are verified by `RegistrationController` against its own EIP-712 domain, distinct from the
  ///      registry's NameClaim domain above.
  function _termsDomainSeparator() internal view returns (bytes32) {
    return keccak256(
      abi.encode(
        EIP712_DOMAIN_TYPEHASH,
        keccak256(bytes("Oxide RegistrationController")),
        keccak256(bytes("1")),
        block.chainid,
        address(registrationController)
      )
    );
  }

  function _domainAuth(bytes32 nameHash, address owner, uint256 nonce, uint256 deadline)
    internal
    view
    returns (DomainAuth memory)
  {
    return _domainAuthSignedBy(regDomainOwnerKey, nameHash, owner, nonce, deadline);
  }

  function _domainAuthSignedBy(uint256 signerKey, bytes32 nameHash, address owner, uint256 nonce, uint256 deadline)
    internal
    view
    returns (DomainAuth memory)
  {
    bytes32 structHash = keccak256(abi.encode(NAME_CLAIM_TYPEHASH, nameHash, owner, nonce, deadline));
    bytes32 digest = keccak256(abi.encodePacked("\x19\x01", _domainSeparator(), structHash));
    (uint8 v, bytes32 r, bytes32 s) = vm.sign(signerKey, digest);
    return DomainAuth({nonce: nonce, deadline: deadline, signature: abi.encodePacked(r, s, v)});
  }

  function _signedTerms(
    bytes32 nameHash,
    address owner,
    uint256 fee,
    uint256 minDeposit,
    uint256 nonce,
    uint256 deadline
  ) internal view returns (SignedTerms memory) {
    return _signedTermsSignedBy(regDomainOwnerKey, nameHash, owner, fee, minDeposit, nonce, deadline);
  }

  function _signedTermsSignedBy(
    uint256 signerKey,
    bytes32 nameHash,
    address owner,
    uint256 fee,
    uint256 minDeposit,
    uint256 nonce,
    uint256 deadline
  ) internal view returns (SignedTerms memory) {
    SignedTerms memory unsigned = SignedTerms({
      fee: fee, minDeposit: minDeposit, nonce: nonce, deadline: deadline, signature: ""
    });
    bytes32 structHash = _termsCommitment(nameHash, owner, unsigned);

    bytes32 digest = keccak256(abi.encodePacked("\x19\x01", _termsDomainSeparator(), structHash));
    (uint8 v, bytes32 r, bytes32 s) = vm.sign(signerKey, digest);
    return SignedTerms({
      fee: fee, minDeposit: minDeposit, nonce: nonce, deadline: deadline, signature: abi.encodePacked(r, s, v)
    });
  }

  function _noTerms() internal pure returns (SignedTerms memory t) {
    t.signature = "";
  }

  // ── SIPA deployment + funding ──

  function _deployRegistrationSIPA(bytes memory registrationData) internal returns (SIPABase) {
    return SIPABase(
      sipaFactory.deploySIPA(
        sipaFactory.registrationSIPAImplementation(),
        keccak256(registrationData),
        makeAddr("recovery"),
        ROLLUP_VERSION,
        address(pool),
        address(feeStore),
        true
      )
    );
  }

  function _deployAndFund(bytes memory registrationData, uint256 amount) internal returns (SIPABase sipa) {
    sipa = _deployRegistrationSIPA(registrationData);
    underlying.mint(address(sipa), amount);
  }

  /// @dev The registration sweep proofs: the authorizations `RegistrationSIPA` decodes and hands to `register`.
  function _regProofs(bytes memory consentSig, DomainAuth memory domainAuth, SignedTerms memory signedTerms)
    internal
    pure
    returns (bytes memory)
  {
    return abi.encode(consentSig, domainAuth, signedTerms);
  }

  /// @dev A single-external-call registration sweep, so tests keep a shallow stack and `vm.expectRevert` targets the
  ///      sweep directly.
  function _sweepRegistration(
    SIPABase sipa,
    bytes memory registrationData,
    bytes memory consentSig,
    DomainAuth memory domainAuth,
    SignedTerms memory signedTerms
  ) internal {
    sipa.sweep(
      address(underlying),
      relayer,
      address(depositSubsidyManager),
      registrationData,
      _regProofs(consentSig, domainAuth, signedTerms)
    );
  }
}
