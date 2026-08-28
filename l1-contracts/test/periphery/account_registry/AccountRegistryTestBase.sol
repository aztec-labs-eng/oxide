// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test} from "forge-std/Test.sol";
import {OxideConstants} from "@generated/OxideConstants.gen.sol";
import {AccountRegistry} from "@periphery/AccountRegistry.sol";
import {SIPAV1ResolutionProfile} from "@periphery/SIPAV1ResolutionProfile.sol";
import {ResolverRouter} from "@periphery/ResolverRouter.sol";
import {SIPAFactory} from "@periphery/SIPAFactory.sol";
import {DepositFeeStore} from "@periphery/DepositFeeStore.sol";
import {OxideAccountFactory} from "@periphery/OxideAccountFactory.sol";
import {DomainAuth, UserIdentity, OpaqueRecord, ProfileDefinition} from "@periphery/interfaces/IAccountRegistry.sol";
import {MockVerifier} from "./mocks/MockVerifier.sol";
import {MockDepositPool} from "./mocks/MockDepositPool.sol";

abstract contract AccountRegistryTestBase is Test {
  bytes32 internal constant NAME_CLAIM_TYPEHASH =
    keccak256("NameClaim(bytes32 nameHash,address userAddress,uint256 nonce,uint256 deadline)");
  bytes32 internal constant EIP712_DOMAIN_TYPEHASH =
    keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
  bytes4 internal constant ADDR_SELECTOR = 0x3b3b57de;

  uint256 internal constant SECP256K1_N = (uint256(OxideConstants.K1_N_HI) << 128) | uint256(OxideConstants.K1_N_LO);
  uint256 internal constant SECP256K1_P = (uint256(OxideConstants.K1_P_HI) << 128) | uint256(OxideConstants.K1_P_LO);
  uint256 internal constant ROLLUP_VERSION = 7;
  uint64 internal constant VALIDATION_GAS_LIMIT = 1_000_000;
  uint64 internal constant RESOLUTION_GAS_LIMIT = 5_000_000;

  bytes32 internal constant NAME_HASH = keccak256("namehash(alice.oxide.eth)");
  bytes32 internal constant NAME_HASH_2 = keccak256("namehash(bob.oxide.eth)");
  bytes32 internal constant USER_L2_ADDRESS =
    bytes32(0x0ead00000000000000000000000000000000000000000000000000000000bee0);
  uint256 internal constant USER_PUBLIC_KEY_X = 0x88e2ddeb04657dbd0edadf9c1f98da3b3895faa1f00527934dd35d17542ffe9b;
  uint256 internal constant USER_PUBLIC_KEY_Y = 0x1e7640d7737e24e36d208effb77e86affe670a9a497aa7fb52bf4e687a17fff4;
  uint256 internal constant G_X = 0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798;
  uint256 internal constant G_Y = 0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8;
  uint256 internal constant RESOLVER_OPERATOR_PUBLIC_KEY_X =
    0xbb50e2d89a4ed70663d080659fe0ad4b9bc3e06c17a227433966cb59ceee020d;
  uint256 internal constant RESOLVER_OPERATOR_PUBLIC_KEY_Y =
    0xecddbf6e00192011648d13b1c00af770c0c1bb609d4d3a5c98a43772e0e18ef4;
  bytes32 internal constant RESOLVER_OPERATOR_L2_ADDRESS = keccak256("resolverOperator-l2-address");
  string internal constant RESOLVER_OPERATOR_URL = "https://gateway.example.com/resolve";

  AccountRegistry internal registry;
  SIPAV1ResolutionProfile internal profile;
  ResolverRouter internal router;
  SIPAFactory internal sipaFactory;
  MockVerifier internal verifier;
  MockDepositPool internal depositPool;
  DepositFeeStore internal depositFeeStore;
  OxideAccountFactory internal accountFactory;

  address internal registryOwner;
  address internal domainOwner;
  uint256 internal domainOwnerKey;
  address internal resolverOperatorAddr;
  address internal registrationControllerAddr;
  address internal userAddr;
  address internal userAddr2;
  bytes32 internal profileId;
  uint256 internal nextDomainNonce = 1000;

  function setUp() public virtual {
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
    registry = new AccountRegistry(registryOwner, domainOwner);
    profile = new SIPAV1ResolutionProfile(sipaFactory, verifier);
    profileId = profile.profileId();

    vm.startPrank(registryOwner);
    registry.registerProfile(profileId, _profileDefinition(address(profile), true));
    router = new ResolverRouter(registry);
    registry.updateResolverRouter(address(router));
    registry.setRecommendedProfile(profileId);
    registry.updateRegistrationController(registrationControllerAddr);
    registry.registerSIPAImplementation(sipaFactory.depositSIPAImplementation(), address(sipaFactory));
    registry.registerSIPAImplementation(sipaFactory.registrationSIPAImplementation(), address(sipaFactory));
    vm.stopPrank();
    _registerDefaultResolverOperator();
  }

  function _profileDefinition(address module, bool enabled) internal view returns (ProfileDefinition memory) {
    return ProfileDefinition({
      module: module,
      moduleCodeHash: module.codehash,
      maxUserRecordBytes: 512,
      maxOperatorRecordBytes: 2560,
      validationGasLimit: VALIDATION_GAS_LIMIT,
      resolutionGasLimit: RESOLUTION_GAS_LIMIT,
      resolutionEnabled: enabled
    });
  }

  function _userFixture() internal view returns (SIPAV1ResolutionProfile.UserRecord memory user) {
    user.l2Address = USER_L2_ADDRESS;
    user.rollupVersion = ROLLUP_VERSION;
    user.publicKey = SIPAV1ResolutionProfile.K1Point(USER_PUBLIC_KEY_X, USER_PUBLIC_KEY_Y);
    user.resolverOperator = resolverOperatorAddr;
  }

  function _userFixture2() internal view returns (SIPAV1ResolutionProfile.UserRecord memory user) {
    user = _userFixture();
    user.l2Address = keccak256("bob-l2-address");
  }

  function _operatorFixture() internal view returns (SIPAV1ResolutionProfile.OperatorRecord memory operator) {
    operator.publicKey = SIPAV1ResolutionProfile.K1Point(RESOLVER_OPERATOR_PUBLIC_KEY_X, RESOLVER_OPERATOR_PUBLIC_KEY_Y);
    operator.l2Address = RESOLVER_OPERATOR_L2_ADDRESS;
    operator.url = RESOLVER_OPERATOR_URL;
    operator.oxidePortal = address(depositPool);
    operator.depositFeeStore = depositFeeStore;
  }

  function _recordData(
    address owner,
    bytes32 nameHash,
    bytes32 selectedProfileId,
    SIPAV1ResolutionProfile.UserRecord memory user
  ) internal pure returns (bytes memory) {
    return abi.encode(owner, nameHash, selectedProfileId, abi.encode(user));
  }

  function _registerUser(address owner, bytes32 nameHash, SIPAV1ResolutionProfile.UserRecord memory user) internal {
    DomainAuth memory auth = _domainAuth(nameHash, owner, nextDomainNonce++, block.timestamp + 1 days);
    vm.prank(registrationControllerAddr);
    registry.registerUser(_recordData(owner, nameHash, profileId, user), auth);
  }

  function _registerDefaultUser() internal {
    _registerUser(userAddr, NAME_HASH, _userFixture());
  }

  function _registerDefaultResolverOperator() internal {
    vm.prank(resolverOperatorAddr);
    registry.setOperatorProfile(profileId, abi.encode(_operatorFixture()));
  }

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

  function _emptyDomainAuth() internal view returns (DomainAuth memory auth) {
    auth.deadline = block.timestamp + 1 days;
  }

  function _userRecord(address owner, bytes32 selectedProfileId) internal view returns (OpaqueRecord memory) {
    return registry.getUserProfileRecord(owner, selectedProfileId);
  }

  function _identity(address owner) internal view returns (UserIdentity memory) {
    return registry.getUser(owner);
  }
}
