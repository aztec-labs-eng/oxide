// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test} from "forge-std/Test.sol";

import {WebAuthn} from "@oz5/utils/cryptography/WebAuthn.sol";
import {Base64} from "@oz5/utils/Base64.sol";

import {Registry} from "@periphery/Registry.sol";
import {MockVerifier} from "./mocks/MockVerifier.sol";
import {DepositFeeStore} from "@periphery/DepositFeeStore.sol";
import {MockDepositPool} from "./mocks/MockDepositPool.sol";

/// Shared fixture for Registry tests.
///
/// All authorization in the Registry is signature-driven, and the tests exercise the real
/// verification paths end to end:
///
/// * WebAuthn assertions are produced with `vm.signP256` over a synthetic-but-spec-conformant
///   `clientDataJSON` / `authenticatorData` pair, so OZ's `WebAuthn.verify` runs its full
///   validation (type, challenge, flags, P-256 signature).
/// * Domain-owner name claims are real secp256k1 EIP-712 signatures produced with `vm.sign`
///   against a locally recomputed "Oxide Registry"/"1" domain separator.
///
/// Only the ZK verifier (no resolver-circuit proof fixtures exist) and the deposit pool (only
/// `rollupVersion()` is consulted) are mocked.
abstract contract RegistryTestBase is Test {
  // secp256r1 group order; OZ's P256.verify rejects malleable (high) `s` values.
  uint256 internal constant P256_N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551;

  // Mirrors of the Registry's private EIP-712 constants.
  bytes32 internal constant NAME_CLAIM_TYPEHASH =
    keccak256("NameClaim(bytes32 nameHash,uint256 keyX,uint256 keyY,uint256 nonce,uint256 deadline)");
  bytes32 internal constant EIP712_DOMAIN_TYPEHASH =
    keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");

  bytes4 internal constant ADDR_SELECTOR = 0x3b3b57de;

  uint256 internal constant ROLLUP_VERSION = 7;

  // Canonical user fixture. Stealth keys and the L2 address are arbitrary full-width words so the
  // 128-bit limb (de)serialization in resolution is exercised with all four limbs non-zero.
  bytes32 internal constant USER_ID = bytes32(uint256(0xA11CE));
  bytes32 internal constant NAME_HASH = keccak256("namehash(alice.oxide.eth)");
  bytes32 internal constant USER_L2_ADDRESS = keccak256("alice-l2-address");
  uint256 internal constant USER_STEALTH_X = uint256(keccak256("alice-stealth-x"));
  uint256 internal constant USER_STEALTH_Y = uint256(keccak256("alice-stealth-y"));

  // Secondary user fixture, for collision tests.
  bytes32 internal constant USER_ID_2 = bytes32(uint256(0xB0B));
  bytes32 internal constant NAME_HASH_2 = keccak256("namehash(bob.oxide.eth)");

  uint256 internal constant RESOLVER_STEALTH_X = uint256(keccak256("resolver-stealth-x"));
  uint256 internal constant RESOLVER_STEALTH_Y = uint256(keccak256("resolver-stealth-y"));
  string internal constant RESOLVER_URL = "https://gateway.example.com/resolve";

  Registry internal registry;
  MockVerifier internal verifier;
  MockDepositPool internal depositPool;
  DepositFeeStore internal depositFeeStore;

  address internal domainOwner;
  uint256 internal domainOwnerKey;
  address internal resolverAddr;

  // P-256 keypairs. Key 1 is the canonical user's, key 2 the secondary user's; key 3 is spare for
  // multi-key tests.
  uint256 internal p256Key1;
  uint256 internal p256Key2;
  uint256 internal p256Key3;
  Registry.R1Point internal authKey1;
  Registry.R1Point internal authKey2;
  Registry.R1Point internal authKey3;

  // Monotonic domain-owner nonce so helpers never collide; tests that need a specific nonce pass
  // their own.
  uint256 internal nextDomainNonce = 1000;

  function setUp() public virtual {
    // A fixed, deterministic "today" well past any deadline-zero edge cases.
    vm.warp(1_770_000_000);

    (domainOwner, domainOwnerKey) = makeAddrAndKey("domainOwner");
    resolverAddr = makeAddr("resolver");

    verifier = new MockVerifier();
    depositPool = new MockDepositPool(ROLLUP_VERSION);
    depositFeeStore = new DepositFeeStore(resolverAddr);
    registry = new Registry(verifier, domainOwner);

    p256Key1 = uint256(keccak256("p256-key-1")) % P256_N;
    p256Key2 = uint256(keccak256("p256-key-2")) % P256_N;
    p256Key3 = uint256(keccak256("p256-key-3")) % P256_N;
    authKey1 = _p256PublicKey(p256Key1);
    authKey2 = _p256PublicKey(p256Key2);
    authKey3 = _p256PublicKey(p256Key3);
  }

  // ---------------------------------------------------------------------------
  // Signing helpers
  // ---------------------------------------------------------------------------

  function _p256PublicKey(uint256 privateKey) internal pure returns (Registry.R1Point memory point) {
    (point.x, point.y) = vm.publicKeyP256(privateKey);
  }

  /// @dev Builds a minimal valid WebAuthn assertion over `challenge`: a `webauthn.get` client data
  ///      JSON with the base64url challenge, a 37-byte authenticator data with only the
  ///      User-Present flag set (the Registry verifies with `requireUV = false`), and a low-`s`
  ///      P-256 signature over `authenticatorData || sha256(clientDataJSON)`.
  function _webAuthnSign(uint256 privateKey, bytes32 challenge)
    internal
    pure
    returns (WebAuthn.WebAuthnAuth memory auth)
  {
    auth.clientDataJSON =
      string.concat('{"type":"webauthn.get","challenge":"', Base64.encodeURL(abi.encodePacked(challenge)), '"}');
    auth.typeIndex = 1; // index of '"type":...' in the JSON above
    auth.challengeIndex = 23; // index of '"challenge":...' in the JSON above
      // rpIdHash (32, unchecked on-chain) ++ flags (UP only) ++ signature counter (4)
    auth.authenticatorData = abi.encodePacked(keccak256("rpIdHash"), bytes1(0x01), bytes4(0));

    bytes32 messageHash = sha256(abi.encodePacked(auth.authenticatorData, sha256(bytes(auth.clientDataJSON))));
    (bytes32 r, bytes32 s) = vm.signP256(privateKey, messageHash);
    if (uint256(s) > P256_N / 2) {
      s = bytes32(P256_N - uint256(s));
    }
    auth.r = r;
    auth.s = s;
  }

  /// @dev An assertion that fails verification without being structurally degenerate.
  function _invalidWebAuthnAuth() internal view returns (WebAuthn.WebAuthnAuth memory) {
    return _webAuthnSign(p256Key3, keccak256("unrelated challenge"));
  }

  function _nameClaimDigest(bytes32 nameHash, Registry.R1Point memory key, uint256 nonce, uint256 deadline)
    internal
    view
    returns (bytes32)
  {
    bytes32 domainSeparator = keccak256(
      abi.encode(
        EIP712_DOMAIN_TYPEHASH,
        keccak256(bytes("Oxide Registry")),
        keccak256(bytes("1")),
        block.chainid,
        address(registry)
      )
    );
    bytes32 structHash = keccak256(abi.encode(NAME_CLAIM_TYPEHASH, nameHash, key.x, key.y, nonce, deadline));
    return keccak256(abi.encodePacked("\x19\x01", domainSeparator, structHash));
  }

  /// @dev A domain-owner authorization for `key` to claim `nameHash`, signed by `signerKey`.
  function _domainAuthSignedBy(
    uint256 signerKey,
    bytes32 nameHash,
    Registry.R1Point memory key,
    uint256 nonce,
    uint256 deadline
  ) internal view returns (Registry.DomainAuth memory) {
    (uint8 v, bytes32 r, bytes32 s) = vm.sign(signerKey, _nameClaimDigest(nameHash, key, nonce, deadline));
    return Registry.DomainAuth({nonce: nonce, deadline: deadline, signature: abi.encodePacked(r, s, v)});
  }

  function _domainAuth(bytes32 nameHash, Registry.R1Point memory key, uint256 nonce, uint256 deadline)
    internal
    view
    returns (Registry.DomainAuth memory)
  {
    return _domainAuthSignedBy(domainOwnerKey, nameHash, key, nonce, deadline);
  }

  // ---------------------------------------------------------------------------
  // Challenge construction (mirrors the Registry's challenge encodings)
  // ---------------------------------------------------------------------------

  function _signupChallenge(bytes32 userIdentifier, Registry.User memory user, uint256 deadline)
    internal
    view
    returns (bytes32)
  {
    return keccak256(
      abi.encode(block.chainid, address(registry), Registry.userSignup.selector, userIdentifier, user, deadline)
    );
  }

  function _updateChallenge(bytes32 userIdentifier, uint256 nonce, uint256 deadline, bytes32 operationHash)
    internal
    view
    returns (bytes32)
  {
    return keccak256(abi.encode(block.chainid, address(registry), userIdentifier, nonce, deadline, operationHash));
  }

  function _signUpdate(
    uint256 privateKey,
    bytes32 userIdentifier,
    uint256 nonce,
    uint256 deadline,
    bytes32 operationHash
  ) internal view returns (WebAuthn.WebAuthnAuth memory) {
    return _webAuthnSign(privateKey, _updateChallenge(userIdentifier, nonce, deadline, operationHash));
  }

  // ---------------------------------------------------------------------------
  // Fixtures
  // ---------------------------------------------------------------------------

  function _userFixture() internal view returns (Registry.User memory user) {
    user.nameHash = NAME_HASH;
    user.l2Address = USER_L2_ADDRESS;
    user.rollupVersion = ROLLUP_VERSION;
    user.stealthPublicKey = Registry.K1Point(USER_STEALTH_X, USER_STEALTH_Y);
    user.authKeys = new Registry.AuthKey[](1);
    user.authKeys[0] = Registry.AuthKey({key: authKey1, metadata: "passkey:alice"});
    user.resolver = resolverAddr;
  }

  function _userFixture2() internal view returns (Registry.User memory user) {
    user = _userFixture();
    user.nameHash = NAME_HASH_2;
    user.l2Address = keccak256("bob-l2-address");
    user.authKeys[0] = Registry.AuthKey({key: authKey2, metadata: "passkey:bob"});
  }

  function _signupUser(bytes32 userIdentifier, Registry.User memory user, uint256 privateKey) internal {
    uint256 deadline = block.timestamp + 1 days;
    WebAuthn.WebAuthnAuth memory auth = _webAuthnSign(privateKey, _signupChallenge(userIdentifier, user, deadline));
    Registry.DomainAuth memory domainAuth =
      _domainAuth(user.nameHash, user.authKeys[0].key, nextDomainNonce++, deadline);
    registry.userSignup(userIdentifier, user, deadline, auth, domainAuth);
  }

  function _signupDefaultUser() internal {
    _signupUser(USER_ID, _userFixture(), p256Key1);
  }

  function _resolverFixture() internal view returns (Registry.Resolver memory resolver) {
    resolver.stealthPublicKey = Registry.K1Point(RESOLVER_STEALTH_X, RESOLVER_STEALTH_Y);
    resolver.url = RESOLVER_URL;
    resolver.depositPool = depositPool;
    resolver.depositFeeStore = depositFeeStore;
  }

  function _signupDefaultResolver() internal {
    vm.prank(resolverAddr);
    registry.resolverSignup(_resolverFixture());
  }

  function _emptyWebAuthnAuth() internal pure returns (WebAuthn.WebAuthnAuth memory auth) {}

  function _emptyDomainAuth() internal view returns (Registry.DomainAuth memory domainAuth) {
    domainAuth.deadline = block.timestamp + 1 days;
  }
}
