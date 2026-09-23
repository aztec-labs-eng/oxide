// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;
import {Test} from "forge-std/Test.sol";

import {NameRegistry} from "@periphery/NameRegistry.sol";
import {DepositSIPA, DEPOSIT_FEE} from "@periphery/DepositSIPA.sol";
import {RegistrationSIPA, REGISTRATION_SWEEP_FEE} from "@periphery/RegistrationSIPA.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {INameRegistry} from "@periphery/interfaces/INameRegistry.sol";
import {AccountMetadataRegistry} from "@periphery/AccountMetadataRegistry.sol";
import {DomainAuth} from "@periphery/interfaces/INameRegistry.sol";
import {SIPAFactory} from "@periphery/SIPAFactory.sol";
import {Resolver} from "@periphery/Resolver.sol";
import {OxideConstants} from "@generated/OxideConstants.gen.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {MockVerifier} from "./mocks/MockVerifier.sol";
import {MockPortal} from "@test/mocks/MockPortal.sol";

abstract contract RegistriesTestBase is Test {
  bytes32 internal constant NAME_CLAIM_TYPEHASH =
    keccak256("NameClaim(bytes32 nameHash,address userAddress,uint256 nonce,uint256 deadline)");
  bytes32 internal constant EIP712_DOMAIN_TYPEHASH =
    keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");

  bytes4 internal constant ADDR_SELECTOR = 0x3b3b57de;

  uint256 internal constant SECP256K1_N = (uint256(OxideConstants.K1_N_HI) << 128) | uint256(OxideConstants.K1_N_LO);
  uint256 internal constant SECP256K1_P = (uint256(OxideConstants.K1_P_HI) << 128) | uint256(OxideConstants.K1_P_LO);

  uint256 internal constant ROLLUP_VERSION = 7;

  bytes32 internal constant NAME_HASH = keccak256("namehash(alice.oxide.eth)");
  bytes32 internal constant USER_L2_ADDRESS =
    bytes32(0x0ead00000000000000000000000000000000000000000000000000000000bee0);
  uint256 internal constant USER_PUBLIC_KEY_X = 0x88e2ddeb04657dbd0edadf9c1f98da3b3895faa1f00527934dd35d17542ffe9b;
  uint256 internal constant USER_PUBLIC_KEY_Y = 0x1e7640d7737e24e36d208effb77e86affe670a9a497aa7fb52bf4e687a17fff4;

  bytes32 internal constant NAME_HASH_2 = keccak256("namehash(bob.oxide.eth)");

  uint256 internal constant G_X = 0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798;
  uint256 internal constant G_Y = 0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8;

  uint256 internal constant RESOLVER_OPERATOR_PUBLIC_KEY_X =
    0xbb50e2d89a4ed70663d080659fe0ad4b9bc3e06c17a227433966cb59ceee020d;
  uint256 internal constant RESOLVER_OPERATOR_PUBLIC_KEY_Y =
    0xecddbf6e00192011648d13b1c00af770c0c1bb609d4d3a5c98a43772e0e18ef4;
  bytes32 internal constant RESOLVER_OPERATOR_L2_ADDRESS = keccak256("resolverOperator-l2-address");
  string internal constant RESOLVER_OPERATOR_URL = "https://gateway.example.com/resolve";

  uint256 internal constant BN254_P =
    21_888_242_871_839_275_222_246_405_745_257_275_088_696_311_157_297_823_662_689_037_894_645_226_208_583;

  uint256 internal constant BN254_FR =
    21_888_242_871_839_275_222_246_405_745_257_275_088_548_364_400_416_034_343_698_204_186_575_808_495_617;

  uint256 internal constant BN254_G2_X_IM = 0x198e9393920d483a7260bfb731fb5d25f1aa493335a9e71297e485b7aef312c2;
  uint256 internal constant BN254_G2_X_RE = 0x1800deef121f1e76426a00665e5c4479674322d4f75edadd46debd5cd992f6ed;
  uint256 internal constant BN254_G2_Y_IM = 0x090689d0585ff075ec9e99ad690c3395bc4b313370b38ef355acdadcd122975b;
  uint256 internal constant BN254_G2_Y_RE = 0x12c85ea5db8c6deb4aab71808dcb408fe3d1e7690c43d37b4ce6cc0166fa7daa;

  uint256 internal constant USER_BN254_KEY_X_IM = 0x2903ba015a9abde26a5d081e84551e63be0fd4516e46ee6d593edeba46362455;
  uint256 internal constant USER_BN254_KEY_X_RE = 0x224bdc5d4327fcf8ed702e01de1c2f1657a253ba75e32a89c390142aaa28b308;
  uint256 internal constant USER_BN254_KEY_Y_IM = 0x03c8b7cda6b2dedb7aeeaf5fda464ad17036bea1c4e6f7adbaed1ebe0335e0d8;
  uint256 internal constant USER_BN254_KEY_Y_RE = 0x1d92fff52a265017eeccb372e37d7a7bd431800eca28dfd82e21e8054114233f;

  uint256 internal constant OPERATOR_BN254_G1_X = 0x0988f35db6971fd77c8f9afdae27f7fb355577586de4c517537d17882f9b3f34;
  uint256 internal constant OPERATOR_BN254_G1_Y = 0x23baffa63fafc8c67007390a6e6dd52860b4a8ae95f49905d52cdb2c3b4cb203;
  uint256 internal constant OPERATOR_BN254_G2_X_IM = 0x12740934ba9615b77b6a49b06fcce83ce90d67b1d0e2a530069e3a7306569a91;
  uint256 internal constant OPERATOR_BN254_G2_X_RE = 0x116da8c89a0d090f3d8644ada33a5f1c8013ba7204aeca62d66d931b99afe6e7;
  uint256 internal constant OPERATOR_BN254_G2_Y_IM = 0x25222d9816e5f86b4a7dedd00d04acc5c979c18bd22b834ea8c6d07c0ba441db;
  uint256 internal constant OPERATOR_BN254_G2_Y_RE = 0x076441042e77b6309644b56251f059cf14befc72ac8a6157d30924e58dc4c172;

  uint256 internal constant WRONG_SUBGROUP_X_IM = 0;
  uint256 internal constant WRONG_SUBGROUP_X_RE = 1;
  uint256 internal constant WRONG_SUBGROUP_Y_IM = 0x2351dcdda257b62181cbd745dfee16d5fdf4eb185bbcf33c20a0fe6eaa9cb4a3;
  uint256 internal constant WRONG_SUBGROUP_Y_RE = 0x07fb3d558dafafb6bf6dd326a5fefe0beca3f9ac3bd999a390d504fad34b0b8c;

  NameRegistry internal nameRegistry;
  AccountMetadataRegistry internal metadataRegistry;
  SIPAFactory internal sipaFactory;
  Resolver internal resolver;
  MockVerifier internal verifier;
  MockPortal internal mockPortal;
  IERC20 internal mockUnderlying;

  address internal registryOwner;
  address internal domainOwner;
  uint256 internal domainOwnerKey;
  address internal resolverOperatorAddr;
  address internal registrationControllerAddr;

  DepositSIPA internal depositSIPAImplementation;
  RegistrationSIPA internal registrationSIPAImplementation;

  address internal userAddr;
  address internal userAddr2;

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
    mockUnderlying = IERC20(makeAddr("mockUnderlying"));
    mockPortal = new MockPortal(mockUnderlying, ROLLUP_VERSION);
    nameRegistry = new NameRegistry(registryOwner, domainOwner);
    sipaFactory = new SIPAFactory(registryOwner);
    metadataRegistry = new AccountMetadataRegistry(nameRegistry);
    resolver = new Resolver(nameRegistry, sipaFactory, verifier);
    depositSIPAImplementation = new DepositSIPA(IOxidePortal(address(mockPortal)), DEPOSIT_FEE);
    registrationSIPAImplementation = new RegistrationSIPA(
      IOxidePortal(address(mockPortal)), INameRegistry(address(nameRegistry)), REGISTRATION_SWEEP_FEE
    );

    vm.startPrank(registryOwner);
    nameRegistry.updateAccountMetadataRegistry(address(metadataRegistry));
    nameRegistry.updateResolver(address(resolver));
    nameRegistry.updateRegistrationController(registrationControllerAddr);
    sipaFactory.bless(address(depositSIPAImplementation));
    sipaFactory.bless(address(registrationSIPAImplementation));
    vm.stopPrank();
  }

  function _nameClaimDigest(bytes32 nameHash, address userAddress, uint256 nonce, uint256 deadline)
    internal
    view
    returns (bytes32)
  {
    bytes32 domainSeparator = keccak256(
      abi.encode(
        EIP712_DOMAIN_TYPEHASH,
        keccak256(bytes("Oxide NameRegistry")),
        keccak256(bytes("1")),
        block.chainid,
        address(nameRegistry)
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

  function _emptyDomainAuth() internal view returns (DomainAuth memory domainAuth) {
    domainAuth.deadline = block.timestamp + 1 days;
  }

  function _userBn254Key() internal pure returns (AccountMetadataRegistry.G2Point memory) {
    return
      AccountMetadataRegistry.G2Point(
        USER_BN254_KEY_X_IM, USER_BN254_KEY_X_RE, USER_BN254_KEY_Y_IM, USER_BN254_KEY_Y_RE
      );
  }

  function _g2Generator() internal pure returns (AccountMetadataRegistry.G2Point memory) {
    return AccountMetadataRegistry.G2Point(BN254_G2_X_IM, BN254_G2_X_RE, BN254_G2_Y_IM, BN254_G2_Y_RE);
  }

  function _recordFixture() internal view returns (AccountMetadataRegistry.UserRecord memory record) {
    record.l2Address = USER_L2_ADDRESS;
    record.rollupVersion = ROLLUP_VERSION;
    record.publicKey = AccountMetadataRegistry.K1Point(USER_PUBLIC_KEY_X, USER_PUBLIC_KEY_Y);
    record.bn254Key = _userBn254Key();
    record.resolverOperator = resolverOperatorAddr;
  }

  function _recordFixture2() internal view returns (AccountMetadataRegistry.UserRecord memory record) {
    record = _recordFixture();
    record.l2Address = keccak256("bob-l2-address");
  }

  function _claimName(bytes32 nameHash, address owner) internal {
    DomainAuth memory domainAuth = _domainAuth(nameHash, owner, nextDomainNonce++, block.timestamp + 1 days);
    vm.prank(registrationControllerAddr);
    nameRegistry.claimName(nameHash, owner, domainAuth);
  }

  function _setUserRecord(address user, AccountMetadataRegistry.UserRecord memory record) internal {
    vm.prank(registrationControllerAddr);
    metadataRegistry.setUserRecord(user, record);
  }

  function _registerUser(address account, bytes32 nameHash, AccountMetadataRegistry.UserRecord memory record) internal {
    _claimName(nameHash, account);
    _setUserRecord(account, record);
  }

  function _registerDefaultUser() internal {
    _registerUser(userAddr, NAME_HASH, _recordFixture());
  }

  function _resolverOperatorFixture()
    internal
    view
    returns (AccountMetadataRegistry.ResolverOperator memory resolverOperator)
  {
    resolverOperator.publicKey =
      AccountMetadataRegistry.K1Point(RESOLVER_OPERATOR_PUBLIC_KEY_X, RESOLVER_OPERATOR_PUBLIC_KEY_Y);
    resolverOperator.bn254KeyG1 = AccountMetadataRegistry.G1Point(OPERATOR_BN254_G1_X, OPERATOR_BN254_G1_Y);
    resolverOperator.bn254KeyG2 = AccountMetadataRegistry.G2Point(
      OPERATOR_BN254_G2_X_IM, OPERATOR_BN254_G2_X_RE, OPERATOR_BN254_G2_Y_IM, OPERATOR_BN254_G2_Y_RE
    );
    resolverOperator.l2Address = RESOLVER_OPERATOR_L2_ADDRESS;
    resolverOperator.url = RESOLVER_OPERATOR_URL;
    resolverOperator.oxidePortal = address(mockPortal);
  }

  function _registerDefaultResolverOperator() internal {
    vm.prank(resolverOperatorAddr);
    metadataRegistry.setResolverOperator(_resolverOperatorFixture());
  }
}
