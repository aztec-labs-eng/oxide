// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test} from "forge-std/Test.sol";

import {AccountRegistry} from "@periphery/AccountRegistry.sol";
import {DomainAuth, FeeWaiver} from "@periphery/interfaces/IAccountRegistry.sol";
import {OxideConstants} from "@generated/OxideConstants.gen.sol";
import {MockVerifier} from "./mocks/MockVerifier.sol";
import {DepositFeeStore} from "@periphery/DepositFeeStore.sol";
import {MockDepositPool} from "./mocks/MockDepositPool.sol";
import {OxideAccountFactory} from "@periphery/OxideAccountFactory.sol";
import {Drip} from "@periphery/Drip.sol";
import {TestERC20} from "@aztec/mock/TestERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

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

  uint256 internal constant RESOLVER_PUBLIC_KEY_X = 0xbb50e2d89a4ed70663d080659fe0ad4b9bc3e06c17a227433966cb59ceee020d;
  uint256 internal constant RESOLVER_PUBLIC_KEY_Y = 0xecddbf6e00192011648d13b1c00af770c0c1bb609d4d3a5c98a43772e0e18ef4;
  bytes32 internal constant RESOLVER_L2_ADDRESS = keccak256("resolver-l2-address");
  string internal constant RESOLVER_URL = "https://gateway.example.com/resolve";

  AccountRegistry internal registry;
  MockVerifier internal verifier;
  MockDepositPool internal depositPool;
  DepositFeeStore internal depositFeeStore;
  OxideAccountFactory internal accountFactory;
  Drip internal drip;
  TestERC20 internal feeToken;

  // Registration constants for the test registry: the fee token is a local TestERC20, the floor and fee are round
  // numbers well above the pool's deposit fee.
  address internal dripRecipient = makeAddr("fpcFunder");
  uint256 internal constant REGISTRATION_MIN = 10 ether;
  uint256 internal constant REGISTRATION_FEE = 1 ether;
  uint256 internal constant DRIP_RATE_BPS = 1000;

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
    accountFactory = new OxideAccountFactory();
    feeToken = new TestERC20("Fee", "FEE", address(this));
    drip = new Drip(IERC20(address(feeToken)), dripRecipient, DRIP_RATE_BPS);
    registry = new AccountRegistry(
      verifier,
      domainOwner,
      accountFactory,
      address(drip),
      IERC20(address(feeToken)),
      REGISTRATION_MIN,
      REGISTRATION_FEE
    );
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

  function _userFixture() internal view returns (AccountRegistry.User memory user) {
    user.nameHash = NAME_HASH;
    user.l2Address = USER_L2_ADDRESS;
    user.rollupVersion = ROLLUP_VERSION;
    user.publicKey = AccountRegistry.K1Point(USER_PUBLIC_KEY_X, USER_PUBLIC_KEY_Y);
    user.resolver = resolverAddr;
  }

  function _userFixture2() internal view returns (AccountRegistry.User memory user) {
    user = _userFixture();
    user.nameHash = NAME_HASH_2;
    user.l2Address = keccak256("bob-l2-address");
  }

  function _signupUser(address account, AccountRegistry.User memory user) internal {
    DomainAuth memory domainAuth = _domainAuth(user.nameHash, account, nextDomainNonce++, block.timestamp + 1 days);
    vm.prank(account);
    registry.userSignup(user, domainAuth);
  }

  function _signupDefaultUser() internal {
    _signupUser(userAddr, _userFixture());
  }

  function _resolverFixture() internal view returns (AccountRegistry.Resolver memory resolver) {
    resolver.publicKey = AccountRegistry.K1Point(RESOLVER_PUBLIC_KEY_X, RESOLVER_PUBLIC_KEY_Y);
    resolver.l2Address = RESOLVER_L2_ADDRESS;
    resolver.url = RESOLVER_URL;
    resolver.depositPool = depositPool;
    resolver.depositFeeStore = depositFeeStore;
  }

  function _signupDefaultResolver() internal {
    vm.prank(resolverAddr);
    registry.resolverSignup(_resolverFixture());
  }

  function _emptyDomainAuth() internal view returns (DomainAuth memory domainAuth) {
    domainAuth.deadline = block.timestamp + 1 days;
  }
}
