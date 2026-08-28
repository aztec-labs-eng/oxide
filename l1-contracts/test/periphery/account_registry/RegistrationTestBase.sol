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

  // BN254 G2 generator (EIP-197 imaginary-first order) — a valid key the registry accepts as the record's `bn254Key`.
  uint256 internal constant BN254_G2_X_IM = 0x198e9393920d483a7260bfb731fb5d25f1aa493335a9e71297e485b7aef312c2;
  uint256 internal constant BN254_G2_X_RE = 0x1800deef121f1e76426a00665e5c4479674322d4f75edadd46debd5cd992f6ed;
  uint256 internal constant BN254_G2_Y_IM = 0x090689d0585ff075ec9e99ad690c3395bc4b313370b38ef355acdadcd122975b;
  uint256 internal constant BN254_G2_Y_RE = 0x12c85ea5db8c6deb4aab71808dcb408fe3d1e7690c43d37b4ce6cc0166fa7daa;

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
  function _bn254KeyFixture() internal pure returns (AccountRegistry.G2Point memory) {
    return AccountRegistry.G2Point(BN254_G2_X_IM, BN254_G2_X_RE, BN254_G2_Y_IM, BN254_G2_Y_RE);
  }

  function _recordData(bytes32 nameHash, address owner) internal view returns (bytes memory) {
    return abi.encode(
      owner,
      AccountRegistry.User({
        nameHash: nameHash,
        l2Address: L2_ADDRESS,
        rollupVersion: ROLLUP_VERSION,
        publicKey: AccountRegistry.K1Point(G_X, G_Y),
        bn254Key: _bn254KeyFixture(),
        resolverOperator: resolverOperatorAddr,
        resolver: address(0)
      })
    );
  }

  /// @dev The full registration intent the SIPA commits to: the identity record plus the payment routing only the
  ///      controller reads.
  function _registrationData(bytes32 nameHash, address owner) internal view returns (bytes memory) {
    return abi.encode(_recordData(nameHash, owner), DEFAULT_BENEFICIARY_ID, RECIPIENT_COMMITMENT);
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
    bytes memory recordData = abi.encode(
      owner,
      AccountRegistry.User({
        nameHash: nameHash,
        l2Address: l2Address,
        rollupVersion: rollupVersion,
        publicKey: publicKey,
        bn254Key: _bn254KeyFixture(),
        resolverOperator: resolverOperator,
        resolver: address(0)
      })
    );
    return abi.encode(recordData, beneficiaryId, RECIPIENT_COMMITMENT);
  }

  /// @dev consentSig: a raw-ECDSA signature by the bootstrap key over keccak256(recordData, chainId, registry) —
  ///      the identity slice of `registrationData`, not the whole intent (the payment routing is the payer's alone).
  function _consentSig(uint256 _bootstrapKey, bytes memory registrationData) internal view returns (bytes memory) {
    (bytes memory recordData,,) = abi.decode(registrationData, (bytes, uint256, bytes32));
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
    bytes32 structHash = keccak256(abi.encode(SIGNED_TERMS_TYPEHASH, nameHash, owner, fee, minDeposit, nonce, deadline));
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
