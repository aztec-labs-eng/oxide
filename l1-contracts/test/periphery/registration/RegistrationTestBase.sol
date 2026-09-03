// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {OxidePortalBase} from "@test/core/OxidePortalBase.t.sol";
import {AccountMetadataRegistry} from "@periphery/AccountMetadataRegistry.sol";
import {DomainAuth} from "@periphery/interfaces/INameRegistry.sol";
import {SignedTerms} from "@periphery/interfaces/IRegistrationController.sol";
import {SIPABase} from "@periphery/SIPABase.sol";
import {DepositFeeStore} from "@periphery/DepositFeeStore.sol";
import {OxideAccountFactory} from "@periphery/OxideAccountFactory.sol";
import {IOxideAccountFactory} from "@periphery/interfaces/IOxideAccountFactory.sol";
import {IOxideAccountData} from "@periphery/interfaces/IOxideAccountData.sol";
import {EntryPoint} from "@account-abstraction/contracts/core/EntryPoint.sol";
import {PackedUserOperation} from "@account-abstraction/contracts/interfaces/PackedUserOperation.sol";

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

  /// @dev The account implementation pins the canonical v0.8 EntryPoint address; the suite deploys the real one there.
  address internal constant ENTRYPOINT = 0x4337084D9E255Ff0702461CF8895CE9E3b5Ff108;
  /// Mirror of the controller's KV slot; a drift breaks the happy-path assertion.
  bytes32 internal constant XMTP_KV_KEY = keccak256("OBSIDION_XMTP_BINDING");
  /// Mirrors of the gas the controller rebuilds the binding op with; a drift breaks the happy-path signature.
  uint256 internal constant BINDING_VERIFICATION_GAS = 150_000;
  uint256 internal constant BINDING_CALL_GAS = 400_000;
  /// A stand-in for the wallet's signed XMTP binding — 97 bytes, so the KV write spans several slots.
  bytes internal constant XMTP_BINDING = hex"1f8b4a7c2d0e5b93a604c7e81d2f36b0958ae7c41d63028fb5e97a10c3d426f8"
    hex"7c15e0934ba6d82f01573ce9a4b8d206f31e5a7c98d04b62ef135a09c7d84e26"
    hex"03b9d1f7a5c284e60193bd7fa2c845e13096b7da5f28c401e935a7bd6cf81420" hex"1b";

  bytes32 internal constant NAME_HASH = keccak256("namehash(alice.oxide.eth)");
  bytes32 internal constant L2_ADDRESS = bytes32(uint256(0xA11CE12));
  // The L2 recipient the deposit remainder bridges to; distinct from the persistent account `L2_ADDRESS`.
  bytes32 internal constant RECIPIENT_COMMITMENT = keccak256("recipientCommitment");
  // The controller's initial allowlisted funder (`FEE_BENEFICIARY` in `OxidePortalBase`) is id 0.
  uint256 internal constant DEFAULT_BENEFICIARY_ID = 0;

  EntryPoint internal entryPoint;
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

    // The binding write rides `EntryPoint.handleOps`, so the suite needs the real EntryPoint at the pinned address.
    deployCodeTo("EntryPoint.sol:EntryPoint", ENTRYPOINT);
    entryPoint = EntryPoint(payable(ENTRYPOINT));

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

  /// @dev The registration record — `abi.encode(owner, nameHash, Record, binding)` — the slice the consent
  /// signature
  ///      covers. The no-binding overload is what the policy tests use.
  function _recordData(bytes32 nameHash, address owner) internal view returns (bytes memory) {
    return _recordData(nameHash, owner, "");
  }

  function _recordData(bytes32 nameHash, address owner, bytes memory binding) internal view returns (bytes memory) {
    return abi.encode(
      owner,
      nameHash,
      _record(AccountMetadataRegistry.K1Point(G_X, G_Y), L2_ADDRESS, resolverOperatorAddr, ROLLUP_VERSION),
      binding
    );
  }

  /// @dev The full registration intent the SIPA commits to: the record plus the payment routing.
  function _registrationData(bytes32 nameHash, address owner) internal view returns (bytes memory) {
    return _registrationData(nameHash, owner, "");
  }

  function _registrationData(bytes32 nameHash, address owner, bytes memory binding)
    internal
    view
    returns (bytes memory)
  {
    return abi.encode(_recordData(nameHash, owner, binding), DEFAULT_BENEFICIARY_ID, RECIPIENT_COMMITMENT);
  }

  function _registrationDataFull(
    bytes32 nameHash,
    address owner,
    AccountMetadataRegistry.K1Point memory publicKey,
    bytes32 l2Address,
    address resolverOperator,
    uint256 rollupVersion,
    uint256 beneficiaryId
  ) internal pure returns (bytes memory) {
    bytes memory recordData = abi.encode(
      owner, nameHash, _record(publicKey, l2Address, resolverOperator, rollupVersion), bytes("")
    );
    return abi.encode(recordData, beneficiaryId, RECIPIENT_COMMITMENT);
  }

  /// @dev consentSig: raw ECDSA by the bootstrap key over keccak256(recordData, chainId, currentMetadataRegistry).
  function _consentSig(uint256 _bootstrapKey, bytes memory registrationData) internal view returns (bytes memory) {
    return _consentSigFor(_bootstrapKey, registrationData, nameRegistry.accountMetadataRegistry());
  }

  function _consentSigFor(uint256 _bootstrapKey, bytes memory registrationData, address boundRegistry)
    internal
    view
    returns (bytes memory)
  {
    (bytes memory recordData,,) = abi.decode(registrationData, (bytes, uint256, bytes32));
    bytes32 digest = keccak256(abi.encode(recordData, block.chainid, boundRegistry));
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

  /// @dev The registration sweep proofs `RegistrationSIPA` hands to `register`. The short overload carries no binding
  ///      signature, which is what a record with an empty binding needs.
  function _regProofs(bytes memory consentSig, DomainAuth memory domainAuth, SignedTerms memory signedTerms)
    internal
    pure
    returns (bytes memory)
  {
    return _regProofs(consentSig, domainAuth, signedTerms, "");
  }

  function _regProofs(
    bytes memory consentSig,
    DomainAuth memory domainAuth,
    SignedTerms memory signedTerms,
    bytes memory bindingUserOpSig
  ) internal pure returns (bytes memory) {
    return abi.encode(consentSig, domainAuth, signedTerms, bindingUserOpSig);
  }

  /// @dev A single-external-call registration sweep, so `vm.expectRevert` targets the sweep directly.
  function _sweepRegistration(
    SIPABase sipa,
    bytes memory registrationData,
    bytes memory consentSig,
    DomainAuth memory domainAuth,
    SignedTerms memory signedTerms
  ) internal {
    _sweepRegistration(sipa, registrationData, consentSig, domainAuth, signedTerms, "");
  }

  function _sweepRegistration(
    SIPABase sipa,
    bytes memory registrationData,
    bytes memory consentSig,
    DomainAuth memory domainAuth,
    SignedTerms memory signedTerms,
    bytes memory bindingUserOpSig
  ) internal {
    sipa.sweep(
      address(underlying),
      relayer,
      address(depositSubsidyManager),
      registrationData,
      _regProofs(consentSig, domainAuth, signedTerms, bindingUserOpSig)
    );
  }

  // ── the binding UserOp ──

  /// @dev The op the controller reconstructs for the binding write. Mirrors `RegistrationController._bindAccount`
  ///      field for field: any drift shows up as a failing signature on the happy path.
  function _bindingUserOp(address account, bytes memory binding) internal pure returns (PackedUserOperation memory op) {
    op.sender = account;
    op.nonce = 0;
    op.callData = abi.encodeCall(IOxideAccountData.setData, (XMTP_KV_KEY, binding));
    op.accountGasLimits = bytes32((BINDING_VERIFICATION_GAS << 128) | BINDING_CALL_GAS);
  }

  /// @dev The owner's authorization of the binding write: a raw k1 signature over the v0.8 `userOpHash`, which is what
  ///      an account still on its bootstrap key validates.
  function _bindingOpSig(uint256 signerKey, address account, bytes memory binding)
    internal
    view
    returns (bytes memory)
  {
    return _signOp(signerKey, _bindingUserOp(account, binding));
  }

  function _signOp(uint256 signerKey, PackedUserOperation memory op) internal view returns (bytes memory) {
    (uint8 v, bytes32 r, bytes32 s) = vm.sign(signerKey, entryPoint.getUserOpHash(op));
    return abi.encodePacked(r, s, v);
  }

  /// @dev Submits one op to the EntryPoint directly, the way a front-runner would.
  function _handleOp(PackedUserOperation memory op, address bundler) internal {
    PackedUserOperation[] memory ops = new PackedUserOperation[](1);
    ops[0] = op;
    vm.prank(bundler, bundler);
    entryPoint.handleOps(ops, payable(bundler));
  }

  /// @dev The binding stored on `account`.
  function _storedBinding(address account) internal view returns (bytes memory) {
    return IOxideAccountData(account).getData(XMTP_KV_KEY);
  }
}
