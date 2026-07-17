// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test} from "forge-std/Test.sol";

import {AccountRegistry} from "@periphery/AccountRegistry.sol";
import {MockVerifier} from "./mocks/MockVerifier.sol";
import {DepositFeeStore} from "@periphery/DepositFeeStore.sol";
import {MockDepositPool} from "./mocks/MockDepositPool.sol";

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

  uint256 internal constant ROLLUP_VERSION = 7;

  // Canonical user fixture. Stealth keys and the L2 address are arbitrary full-width words so the
  // 128-bit limb (de)serialization in resolution is exercised with all four limbs non-zero.
  bytes32 internal constant NAME_HASH = keccak256("namehash(alice.oxide.eth)");
  bytes32 internal constant USER_L2_ADDRESS = keccak256("alice-l2-address");
  uint256 internal constant USER_STEALTH_X = uint256(keccak256("alice-stealth-x"));
  uint256 internal constant USER_STEALTH_Y = uint256(keccak256("alice-stealth-y"));

  // Secondary user fixture, for collision tests.
  bytes32 internal constant NAME_HASH_2 = keccak256("namehash(bob.oxide.eth)");

  uint256 internal constant RESOLVER_STEALTH_X = uint256(keccak256("resolver-stealth-x"));
  uint256 internal constant RESOLVER_STEALTH_Y = uint256(keccak256("resolver-stealth-y"));
  bytes32 internal constant RESOLVER_L2_ADDRESS = keccak256("resolver-l2-address");
  string internal constant RESOLVER_URL = "https://gateway.example.com/resolve";

  AccountRegistry internal registry;
  MockVerifier internal verifier;
  MockDepositPool internal depositPool;
  DepositFeeStore internal depositFeeStore;

  address internal domainOwner;
  uint256 internal domainOwnerKey;
  address internal resolverAddr;

  // User account addresses (the stable identities).
  address internal userAddr;
  address internal userAddr2;

  // Monotonic domain-owner nonce so helpers never collide; tests that need a specific nonce pass
  // their own.
  uint256 internal nextDomainNonce = 1000;

  function setUp() public virtual {
    // A fixed, deterministic "today" well past any deadline-zero edge cases.
    vm.warp(1_770_000_000);

    (domainOwner, domainOwnerKey) = makeAddrAndKey("domainOwner");
    resolverAddr = makeAddr("resolver");
    userAddr = makeAddr("alice");
    userAddr2 = makeAddr("bob");

    verifier = new MockVerifier();
    depositPool = new MockDepositPool(ROLLUP_VERSION);
    depositFeeStore = new DepositFeeStore();
    registry = new AccountRegistry(verifier, domainOwner);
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
  ) internal view returns (AccountRegistry.DomainAuth memory) {
    (uint8 v, bytes32 r, bytes32 s) = vm.sign(signerKey, _nameClaimDigest(nameHash, userAddress, nonce, deadline));
    return AccountRegistry.DomainAuth({nonce: nonce, deadline: deadline, signature: abi.encodePacked(r, s, v)});
  }

  function _domainAuth(bytes32 nameHash, address userAddress, uint256 nonce, uint256 deadline)
    internal
    view
    returns (AccountRegistry.DomainAuth memory)
  {
    return _domainAuthSignedBy(domainOwnerKey, nameHash, userAddress, nonce, deadline);
  }

  // ---------------------------------------------------------------------------
  // Fixtures
  // ---------------------------------------------------------------------------

  function _userFixture() internal view returns (AccountRegistry.User memory user) {
    user.nameHash = NAME_HASH;
    user.l2Address = USER_L2_ADDRESS;
    user.rollupVersion = ROLLUP_VERSION;
    user.stealthPublicKey = AccountRegistry.K1Point(USER_STEALTH_X, USER_STEALTH_Y);
    user.resolver = resolverAddr;
  }

  function _userFixture2() internal view returns (AccountRegistry.User memory user) {
    user = _userFixture();
    user.nameHash = NAME_HASH_2;
    user.l2Address = keccak256("bob-l2-address");
  }

  function _signupUser(address account, AccountRegistry.User memory user) internal {
    AccountRegistry.DomainAuth memory domainAuth =
      _domainAuth(user.nameHash, account, nextDomainNonce++, block.timestamp + 1 days);
    vm.prank(account);
    registry.userSignup(user, domainAuth);
  }

  function _signupDefaultUser() internal {
    _signupUser(userAddr, _userFixture());
  }

  function _resolverFixture() internal view returns (AccountRegistry.Resolver memory resolver) {
    resolver.stealthPublicKey = AccountRegistry.K1Point(RESOLVER_STEALTH_X, RESOLVER_STEALTH_Y);
    resolver.l2Address = RESOLVER_L2_ADDRESS;
    resolver.url = RESOLVER_URL;
    resolver.depositPool = depositPool;
    resolver.depositFeeStore = depositFeeStore;
  }

  function _signupDefaultResolver() internal {
    vm.prank(resolverAddr);
    registry.resolverSignup(_resolverFixture());
  }

  function _emptyDomainAuth() internal view returns (AccountRegistry.DomainAuth memory domainAuth) {
    domainAuth.deadline = block.timestamp + 1 days;
  }
}
