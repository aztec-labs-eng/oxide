// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test} from "forge-std/Test.sol";

import {AccountRegistry} from "@periphery/AccountRegistry.sol";
import {DomainAuth} from "@periphery/interfaces/IAccountRegistry.sol";
import {SIPAFactory} from "@periphery/SIPAFactory.sol";
import {Resolver} from "@periphery/Resolver.sol";
import {OxideConstants} from "@generated/OxideConstants.gen.sol";
import {MockVerifier} from "./mocks/MockVerifier.sol";
import {DepositFeeStore} from "@periphery/DepositFeeStore.sol";
import {MockDepositPool} from "./mocks/MockDepositPool.sol";
import {OxideAccountFactory} from "@periphery/OxideAccountFactory.sol";

/// Shared fixture for AccountRegistry tests.
///
/// Users are account addresses: a record is keyed by the address that owns it, and updates are
/// authorized simply by `msg.sender` being that address (the account contract enforces its own
/// r1-key signing before driving these calls — out of scope here). Name claims additionally need a
/// domain-owner authorization, a real secp256k1 EIP-712 signature produced with `vm.sign` against a
/// locally recomputed "Oxide AccountRegistry"/"1" domain separator binding the name to the claiming address.
///
/// Only the ZK verifier (no resolver-circuit proof fixtures exist) and the deposit pool (only
/// `rollupVersion()` is consulted) are mocked.
abstract contract AccountRegistryTestBase is Test {
  // Mirrors of the AccountRegistry's private EIP-712 constants.
  bytes32 internal constant NAME_CLAIM_TYPEHASH =
    keccak256("NameClaim(bytes32 nameHash,address userAddress,uint256 nonce,uint256 deadline)");
  bytes32 internal constant EIP712_DOMAIN_TYPEHASH =
    keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");

  bytes4 internal constant ADDR_SELECTOR = 0x3b3b57de;

  // Mirrors of the AccountRegistry's private secp256k1 group and base-field orders.
  uint256 internal constant SECP256K1_N = (uint256(OxideConstants.K1_N_HI) << 128) | uint256(OxideConstants.K1_N_LO);
  uint256 internal constant SECP256K1_P = (uint256(OxideConstants.K1_P_HI) << 128) | uint256(OxideConstants.K1_P_LO);

  uint256 internal constant ROLLUP_VERSION = 7;

  // Canonical user fixture, taken from the resolver circuit's `valid()` vector (resolver_circuit/src/main.nr) so
  // that Resolution.t.sol checks the registry's derivations against values the circuit itself produced.
  bytes32 internal constant NAME_HASH = keccak256("namehash(alice.oxide.eth)");
  bytes32 internal constant USER_L2_ADDRESS =
    bytes32(0x0ead00000000000000000000000000000000000000000000000000000000bee0);
  uint256 internal constant USER_PUBLIC_KEY_X = 0x88e2ddeb04657dbd0edadf9c1f98da3b3895faa1f00527934dd35d17542ffe9b;
  uint256 internal constant USER_PUBLIC_KEY_Y = 0x1e7640d7737e24e36d208effb77e86affe670a9a497aa7fb52bf4e687a17fff4;

  // Secondary user fixture, for collision tests.
  bytes32 internal constant NAME_HASH_2 = keccak256("namehash(bob.oxide.eth)");

  // secp256k1 generator
  uint256 internal constant G_X = 0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798;
  uint256 internal constant G_Y = 0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8;

  uint256 internal constant RESOLVER_OPERATOR_PUBLIC_KEY_X =
    0xbb50e2d89a4ed70663d080659fe0ad4b9bc3e06c17a227433966cb59ceee020d;
  uint256 internal constant RESOLVER_OPERATOR_PUBLIC_KEY_Y =
    0xecddbf6e00192011648d13b1c00af770c0c1bb609d4d3a5c98a43772e0e18ef4;
  bytes32 internal constant RESOLVER_OPERATOR_L2_ADDRESS = keccak256("resolverOperator-l2-address");
  string internal constant RESOLVER_OPERATOR_URL = "https://gateway.example.com/resolve";

  // BN254 base-field modulus, for non-canonical-coordinate fixtures.
  uint256 internal constant BN254_P =
    21_888_242_871_839_275_222_246_405_745_257_275_088_696_311_157_297_823_662_689_037_894_645_226_208_583;

  // BN254 G2 generator, EIP-197 coefficient order (imaginary before real).
  uint256 internal constant BN254_G2_X_IM = 0x198e9393920d483a7260bfb731fb5d25f1aa493335a9e71297e485b7aef312c2;
  uint256 internal constant BN254_G2_X_RE = 0x1800deef121f1e76426a00665e5c4479674322d4f75edadd46debd5cd992f6ed;
  uint256 internal constant BN254_G2_Y_IM = 0x090689d0585ff075ec9e99ad690c3395bc4b313370b38ef355acdadcd122975b;
  uint256 internal constant BN254_G2_Y_RE = 0x12c85ea5db8c6deb4aab71808dcb408fe3d1e7690c43d37b4ce6cc0166fa7daa;

  // The user's BN254 G2 key B2 = [7]g2 (@noble/curves/bn254).
  uint256 internal constant USER_BN254_KEY_X_IM = 0x2903ba015a9abde26a5d081e84551e63be0fd4516e46ee6d593edeba46362455;
  uint256 internal constant USER_BN254_KEY_X_RE = 0x224bdc5d4327fcf8ed702e01de1c2f1657a253ba75e32a89c390142aaa28b308;
  uint256 internal constant USER_BN254_KEY_Y_IM = 0x03c8b7cda6b2dedb7aeeaf5fda464ad17036bea1c4e6f7adbaed1ebe0335e0d8;
  uint256 internal constant USER_BN254_KEY_Y_RE = 0x1d92fff52a265017eeccb372e37d7a7bd431800eca28dfd82e21e8054114233f;

  // The operator's BN254 pair with scalar a = 42: A1 = [42]g1 (the SIPA v2 design-doc DLEQ vector value), A2 = [42]g2.
  uint256 internal constant OPERATOR_BN254_G1_X = 0x0988f35db6971fd77c8f9afdae27f7fb355577586de4c517537d17882f9b3f34;
  uint256 internal constant OPERATOR_BN254_G1_Y = 0x23baffa63fafc8c67007390a6e6dd52860b4a8ae95f49905d52cdb2c3b4cb203;
  uint256 internal constant OPERATOR_BN254_G2_X_IM = 0x12740934ba9615b77b6a49b06fcce83ce90d67b1d0e2a530069e3a7306569a91;
  uint256 internal constant OPERATOR_BN254_G2_X_RE = 0x116da8c89a0d090f3d8644ada33a5f1c8013ba7204aeca62d66d931b99afe6e7;
  uint256 internal constant OPERATOR_BN254_G2_Y_IM = 0x25222d9816e5f86b4a7dedd00d04acc5c979c18bd22b834ea8c6d07c0ba441db;
  uint256 internal constant OPERATOR_BN254_G2_Y_RE = 0x076441042e77b6309644b56251f059cf14befc72ac8a6157d30924e58dc4c172;

  // On the EIP-197 twist (x = 1) but NOT in the prime-order G2 subgroup; the pairing precompile must reject it.
  uint256 internal constant WRONG_SUBGROUP_X_IM = 0;
  uint256 internal constant WRONG_SUBGROUP_X_RE = 1;
  uint256 internal constant WRONG_SUBGROUP_Y_IM = 0x2351dcdda257b62181cbd745dfee16d5fdf4eb185bbcf33c20a0fe6eaa9cb4a3;
  uint256 internal constant WRONG_SUBGROUP_Y_RE = 0x07fb3d558dafafb6bf6dd326a5fefe0beca3f9ac3bd999a390d504fad34b0b8c;

  AccountRegistry internal registry;
  SIPAFactory internal sipaFactory;
  Resolver internal resolver;
  MockVerifier internal verifier;
  MockDepositPool internal depositPool;
  DepositFeeStore internal depositFeeStore;
  OxideAccountFactory internal accountFactory;

  address internal registryOwner;
  address internal domainOwner;
  uint256 internal domainOwnerKey;
  address internal resolverOperatorAddr;
  // Stand-in for the blessed RegistrationController: user records are only created through `registerUser`, gated on
  // this address. The controller's own policy (payment, consent, SIPA authentication) is covered in Register.t.sol.
  address internal registrationControllerAddr;

  // User account addresses (the stable identities).
  address internal userAddr;
  address internal userAddr2;

  // Monotonic domain-owner nonce so helpers never collide; tests that need a specific nonce pass
  // their own.
  uint256 internal nextDomainNonce = 1000;

  function setUp() public virtual {
    // A fixed, deterministic "today" well past any deadline-zero edge cases.
    vm.warp(1_770_000_000);

    registryOwner = makeAddr("registryOwner");
    (domainOwner, domainOwnerKey) = makeAddrAndKey("domainOwner");
    resolverOperatorAddr = makeAddr("resolverOperator");
    registrationControllerAddr = makeAddr("registrationController");
    userAddr = makeAddr("alice");
    userAddr2 = makeAddr("bob");

    verifier = new MockVerifier();
    depositPool = new MockDepositPool(ROLLUP_VERSION);
    depositFeeStore = new DepositFeeStore();
    accountFactory = new OxideAccountFactory();
    sipaFactory = new SIPAFactory();
    // The registry ctor takes the initial resolver and the resolver ctor takes the registry, so the resolver is
    // built against the registry's precomputed CREATE address.
    AccountRegistry predictedRegistry =
      AccountRegistry(vm.computeCreateAddress(address(this), vm.getNonce(address(this)) + 1));
    resolver = new Resolver(predictedRegistry, sipaFactory, verifier);
    registry = new AccountRegistry(registryOwner, domainOwner, address(resolver));
    assertEq(address(registry), address(predictedRegistry));
    vm.prank(registryOwner);
    registry.updateRegistrationController(registrationControllerAddr);
  }

  // ---------------------------------------------------------------------------
  // Domain-owner authorization (real secp256k1 EIP-712)
  // ---------------------------------------------------------------------------

  function _nameClaimDigest(bytes32 nameHash, address userAddress, uint256 nonce, uint256 deadline)
    internal
    view
    returns (bytes32)
  {
    bytes32 domainSeparator = keccak256(
      abi.encode(
        EIP712_DOMAIN_TYPEHASH,
        keccak256(bytes("Oxide AccountRegistry")),
        keccak256(bytes("1")),
        block.chainid,
        address(registry)
      )
    );
    bytes32 structHash = keccak256(abi.encode(NAME_CLAIM_TYPEHASH, nameHash, userAddress, nonce, deadline));
    return keccak256(abi.encodePacked("\x19\x01", domainSeparator, structHash));
  }

  /// @dev A domain-owner authorization for `userAddress` to claim `nameHash`, signed by `signerKey`.
  function _domainAuthSignedBy(
    uint256 signerKey,
    bytes32 nameHash,
    address userAddress,
    uint256 nonce,
    uint256 deadline
  ) internal view returns (DomainAuth memory) {
    (uint8 v, bytes32 r, bytes32 s) = vm.sign(signerKey, _nameClaimDigest(nameHash, userAddress, nonce, deadline));
    return DomainAuth({nonce: nonce, deadline: deadline, signature: abi.encodePacked(r, s, v)});
  }

  function _domainAuth(bytes32 nameHash, address userAddress, uint256 nonce, uint256 deadline)
    internal
    view
    returns (DomainAuth memory)
  {
    return _domainAuthSignedBy(domainOwnerKey, nameHash, userAddress, nonce, deadline);
  }

  // ---------------------------------------------------------------------------
  // Fixtures
  // ---------------------------------------------------------------------------

  function _userBn254Key() internal pure returns (AccountRegistry.G2Point memory) {
    return AccountRegistry.G2Point(USER_BN254_KEY_X_IM, USER_BN254_KEY_X_RE, USER_BN254_KEY_Y_IM, USER_BN254_KEY_Y_RE);
  }

  function _g2Generator() internal pure returns (AccountRegistry.G2Point memory) {
    return AccountRegistry.G2Point(BN254_G2_X_IM, BN254_G2_X_RE, BN254_G2_Y_IM, BN254_G2_Y_RE);
  }

  function _userFixture() internal view returns (AccountRegistry.User memory user) {
    user.nameHash = NAME_HASH;
    user.l2Address = USER_L2_ADDRESS;
    user.rollupVersion = ROLLUP_VERSION;
    user.publicKey = AccountRegistry.K1Point(USER_PUBLIC_KEY_X, USER_PUBLIC_KEY_Y);
    user.bn254Key = _userBn254Key();
    user.resolverOperator = resolverOperatorAddr;
  }

  function _userFixture2() internal view returns (AccountRegistry.User memory user) {
    user = _userFixture();
    user.nameHash = NAME_HASH_2;
    user.l2Address = keccak256("bob-l2-address");
  }

  function _registerUser(address account, AccountRegistry.User memory user) internal {
    DomainAuth memory domainAuth = _domainAuth(user.nameHash, account, nextDomainNonce++, block.timestamp + 1 days);
    vm.prank(registrationControllerAddr);
    registry.registerUser(abi.encode(account, user), domainAuth);
  }

  function _registerDefaultUser() internal {
    _registerUser(userAddr, _userFixture());
  }

  function _resolverOperatorFixture() internal view returns (AccountRegistry.ResolverOperator memory resolverOperator) {
    resolverOperator.bn254KeyG1 = AccountRegistry.G1Point(OPERATOR_BN254_G1_X, OPERATOR_BN254_G1_Y);
    resolverOperator.bn254KeyG2 = AccountRegistry.G2Point(
      OPERATOR_BN254_G2_X_IM, OPERATOR_BN254_G2_X_RE, OPERATOR_BN254_G2_Y_IM, OPERATOR_BN254_G2_Y_RE
    );
    resolverOperator.l2Address = RESOLVER_OPERATOR_L2_ADDRESS;
    resolverOperator.url = RESOLVER_OPERATOR_URL;
    resolverOperator.oxidePortal = address(depositPool);
    resolverOperator.depositFeeStore = depositFeeStore;
  }

  /// @dev The two writes a live operator performs at signup: the registry record and the module-local circuit key.
  function _registerDefaultResolverOperator() internal {
    vm.prank(resolverOperatorAddr);
    registry.updateResolverOperator(_resolverOperatorFixture());
    vm.prank(resolverOperatorAddr);
    resolver.updateOperatorPublicKey(
      AccountRegistry.K1Point(RESOLVER_OPERATOR_PUBLIC_KEY_X, RESOLVER_OPERATOR_PUBLIC_KEY_Y)
    );
  }

  function _emptyDomainAuth() internal view returns (DomainAuth memory domainAuth) {
    domainAuth.deadline = block.timestamp + 1 days;
  }
}
