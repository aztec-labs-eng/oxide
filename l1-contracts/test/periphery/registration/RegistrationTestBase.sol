// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Constants} from "@aztec/core/libraries/ConstantsGen.sol";

import {OxidePortalBase} from "@test/core/OxidePortalBase.t.sol";
import {AccountMetadataRegistry} from "@periphery/AccountMetadataRegistry.sol";
import {RegistrationController} from "@periphery/RegistrationController.sol";
import {INameRegistry} from "@periphery/interfaces/INameRegistry.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {DomainAuth} from "@periphery/interfaces/INameRegistry.sol";
import {SignedTerms} from "@periphery/interfaces/IRegistrationController.sol";
import {SIPABase} from "@periphery/SIPABase.sol";
import {OxideAccountFactory} from "@periphery/OxideAccountFactory.sol";
import {IOxideAccountFactory} from "@periphery/interfaces/IOxideAccountFactory.sol";

/// @notice Shared fixture for the registration-by-deposit flow over `OxidePortalBase`'s real Pool + Portal +
///         registries. Domain ownership moves to a key the tests control so claims and signed terms can be signed.
abstract contract RegistrationTestBase is OxidePortalBase {
  // secp256k1 generator — a valid public key for the record.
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
  // The L2 recipient the deposit remainder bridges to; distinct from the persistent account `L2_ADDRESS`.
  // Reduced into the BN254 field, as every L2 commitment the resolver produces is: the Inbox rejects anything above
  // it, so a fixture carrying a raw keccak would only pass against a mock.
  bytes32 internal constant RECIPIENT_COMMITMENT =
    bytes32(uint256(keccak256("recipientCommitment")) % Constants.MAX_FIELD_VALUE);
  // The L2 address the name portal notifies at registration; zero skips the notification.
  bytes32 internal constant NAME_PORTAL_RECIPIENT =
    bytes32(uint256(keccak256("namePortalRecipient")) % Constants.MAX_FIELD_VALUE);

  address internal relayer = makeAddr("relayer");
  address internal resolverOperatorAddr = makeAddr("resolverOperator");
  // The recovery address the fixture's registration SIPAs carry. A field, so the prediction the consent binds to
  // stays `view`.
  address internal regRecovery = makeAddr("recovery");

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

    (regDomainOwner, regDomainOwnerKey) = makeAddrAndKey("regDomainOwner");
    vm.prank(OWNER);
    nameRegistry.updateDomainOwner(regDomainOwner);

    (bootstrap, bootstrapKey) = makeAddrAndKey("bootstrap");
    defaultOwner = accountFactory.predictAccountAddress(bootstrap);
  }

  /// @dev `register` deploys the owner account, so these suites need a real factory.
  function _deployAccountFactory() internal override returns (IOxideAccountFactory) {
    return new OxideAccountFactory();
  }

  // ── record + signatures ──

  function _ownerOf(uint256 _bootstrapKey) internal view returns (address) {
    return accountFactory.predictAccountAddress(vm.addr(_bootstrapKey));
  }

  function _record(
    AccountMetadataRegistry.K1Point memory publicKey,
    bytes32 l2Address,
    address resolverOperator,
    uint256 rollupVersion
  ) internal pure returns (AccountMetadataRegistry.UserRecord memory) {
    return AccountMetadataRegistry.UserRecord({
      l2Address: l2Address, rollupVersion: rollupVersion, publicKey: publicKey, resolverOperator: resolverOperator
    });
  }

  /// @dev The registration record — `abi.encode(owner, nameHash, Record)` — the slice the consent signature covers.
  function _recordData(bytes32 nameHash, address owner) internal view returns (bytes memory) {
    return abi.encode(
      owner,
      nameHash,
      _record(AccountMetadataRegistry.K1Point(G_X, G_Y), L2_ADDRESS, resolverOperatorAddr, ROLLUP_VERSION)
    );
  }

  /// @dev The full registration intent the SIPA commits to: the record plus the payment — the schedule's fee to the
  ///      controller's seeded beneficiary (`FEE_BENEFICIARY` in `OxidePortalBase`), remainder to the L2 recipient.
  function _registrationData(bytes32 nameHash, address owner) internal view returns (bytes memory) {
    return _registrationDataFor(REGISTRATION_FEE, FEE_BENEFICIARY, nameHash, owner);
  }

  /// @dev A registration intent committing to an explicit payment: `fee` to `beneficiary`.
  function _registrationDataFor(uint256 fee, address beneficiary, bytes32 nameHash, address owner)
    internal
    view
    returns (bytes memory)
  {
    return abi.encode(_recordData(nameHash, owner), fee, beneficiary, RECIPIENT_COMMITMENT, NAME_PORTAL_RECIPIENT);
  }

  /// @dev The full intent with every routing word chosen — the slice `consentSig` does not sign directly, so the
  ///      tests that re-encode it keep the layout knowledge here.
  function _registrationDataRouted(
    bytes32 nameHash,
    address owner,
    uint256 fee,
    address beneficiary,
    bytes32 recipientCommitment,
    bytes32 namePortalRecipient
  ) internal view returns (bytes memory) {
    return abi.encode(_recordData(nameHash, owner), fee, beneficiary, recipientCommitment, namePortalRecipient);
  }

  function _registrationDataFull(
    bytes32 nameHash,
    address owner,
    AccountMetadataRegistry.K1Point memory publicKey,
    bytes32 l2Address,
    address resolverOperator,
    uint256 rollupVersion,
    uint256 fee,
    address beneficiary,
    bytes32 namePortalRecipient
  ) internal pure returns (bytes memory) {
    bytes memory recordData = abi.encode(
      owner, nameHash, _record(publicKey, l2Address, resolverOperator, rollupVersion)
    );
    return abi.encode(recordData, fee, beneficiary, RECIPIENT_COMMITMENT, namePortalRecipient);
  }

  /// @dev consentSig for the SIPA `_deployRegistrationSIPA` produces from this payload — the address the payer is
  ///      given, and the only one the signature authorizes.
  function _consentSig(uint256 _bootstrapKey, bytes memory registrationData) internal view returns (bytes memory) {
    return _consentSigAt(_bootstrapKey, registrationData, _predictRegistrationSIPA(registrationData));
  }

  /// @dev consentSig naming an arbitrary settling address, for the tests that deploy their own clone.
  function _consentSigAt(uint256 _bootstrapKey, bytes memory registrationData, address sipa)
    internal
    view
    returns (bytes memory)
  {
    return _consentSigFor(_bootstrapKey, registrationData, nameRegistry.accountMetadataRegistry(), sipa);
  }

  /// @dev consentSig: raw ECDSA by the bootstrap key over keccak256(recordData, chainId, boundRegistry, sipa).
  ///      Only the leading record is decoded, so the routing words beside it are the intent codec's business.
  function _consentSigFor(uint256 _bootstrapKey, bytes memory registrationData, address boundRegistry, address sipa)
    internal
    view
    returns (bytes memory)
  {
    bytes memory recordData = abi.decode(registrationData, (bytes));
    bytes32 digest = keccak256(abi.encode(recordData, block.chainid, boundRegistry, sipa));
    (uint8 v, bytes32 r, bytes32 s) = vm.sign(_bootstrapKey, digest);
    return abi.encodePacked(r, s, v);
  }

  function _domainSeparator() internal view returns (bytes32) {
    return keccak256(
      abi.encode(
        EIP712_DOMAIN_TYPEHASH,
        keccak256(bytes("Oxide NameRegistry")),
        keccak256(bytes("1")),
        block.chainid,
        address(nameRegistry)
      )
    );
  }

  /// @dev Signed terms use the controller's own EIP-712 domain, distinct from the NameClaim domain.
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

  // ── controller swaps ──

  /// @dev A second controller with the fixture's wiring and its own schedule and seeded beneficiary.
  function _deployController(uint256 registrationMin, uint256 registrationFee, address initialBeneficiary)
    internal
    returns (RegistrationController)
  {
    return new RegistrationController(
      INameRegistry(address(nameRegistry)),
      sipaFactory,
      accountFactory,
      namePortal,
      IERC20(address(underlying)),
      registrationMin,
      registrationFee,
      initialBeneficiary
    );
  }

  /// @dev The registry owner points the registry at another controller; every later sweep goes through it.
  function _setController(address controller) internal {
    vm.prank(OWNER);
    nameRegistry.updateRegistrationController(controller);
  }

  // ── SIPA deployment + funding ──

  function _deployRegistrationSIPA(bytes memory registrationData) internal returns (SIPABase) {
    return SIPABase(
      sipaFactory.deploySIPA(
        address(registrationSIPAImplementation), keccak256(registrationData), regRecovery, ROLLUP_VERSION, true
      )
    );
  }

  /// @dev Where `_deployRegistrationSIPA` lands, without deploying.
  function _predictRegistrationSIPA(bytes memory registrationData) internal view returns (address) {
    return sipaFactory.predictSIPA(
      address(registrationSIPAImplementation), keccak256(registrationData), regRecovery, ROLLUP_VERSION, true
    );
  }

  function _deployAndFund(bytes memory registrationData, uint256 amount) internal returns (SIPABase sipa) {
    sipa = _deployRegistrationSIPA(registrationData);
    underlying.mint(address(sipa), amount);
  }

  /// @dev The registration sweep proofs `RegistrationSIPA` hands to `register`.
  function _regProofs(bytes memory consentSig, DomainAuth memory domainAuth, SignedTerms memory signedTerms)
    internal
    pure
    returns (bytes memory)
  {
    return abi.encode(consentSig, domainAuth, signedTerms);
  }

  /// @dev A single-external-call registration sweep, so `vm.expectRevert` targets the sweep directly.
  function _sweepRegistration(
    SIPABase sipa,
    bytes memory registrationData,
    bytes memory consentSig,
    DomainAuth memory domainAuth,
    SignedTerms memory signedTerms
  ) internal {
    sipa.sweep(address(underlying), relayer, registrationData, _regProofs(consentSig, domainAuth, signedTerms));
  }
}
