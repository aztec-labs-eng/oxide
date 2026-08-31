// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test} from "forge-std/Test.sol";

import {AccountMetadataRegistry} from "@periphery/AccountMetadataRegistry.sol";
import {NameRegistry} from "@periphery/NameRegistry.sol";
import {DomainAuth, INameRegistry} from "@periphery/interfaces/INameRegistry.sol";
import {ResolverV2} from "@periphery/ResolverV2.sol";
import {SIPAFactory} from "@periphery/SIPAFactory.sol";

/// @dev Exposes the module's internal transcript builders and decoders, so the differential test can compare
///      every intermediate byte string against the TypeScript-generated fixture. The harness IS the module.
contract ResolverV2Harness is ResolverV2 {
  constructor(INameRegistry _nameRegistry, SIPAFactory _sipaFactory) ResolverV2(_nameRegistry, _sipaFactory) {}

  function transcriptPrefix(
    bytes32 node,
    AccountMetadataRegistry.G1Point memory a1,
    AccountMetadataRegistry.G2Point memory b2
  ) external view returns (bytes memory) {
    return _transcriptPrefix(node, a1, b2);
  }

  function indexMessage(bytes memory prefix, uint32 day, uint32 nonce) external pure returns (bytes memory) {
    return _indexMessage(prefix, day, nonce);
  }

  function proofContext(bytes memory prefix, uint256[2] memory p, uint256[2] memory v, Response memory r)
    external
    pure
    returns (bytes memory)
  {
    return _proofContext(prefix, p, v, r);
  }

  function decodeResponse(bytes calldata response) external pure returns (Response memory) {
    return _decodeResponse(response);
  }

  function pairingKey(AccountMetadataRegistry.G2Point memory b2) external pure returns (uint256[4] memory) {
    return _pairingKey(b2);
  }

  function deriveRecoveryAddress(AccountMetadataRegistry.K1Point memory pk, uint256 tweak)
    external
    pure
    returns (address)
  {
    return _deriveRecoveryAddress(pk, tweak);
  }
}

/// Shared fixture for the resolution module tests.
///
/// Every transcript and the CREATE2 derivation bind concrete deployment addresses, so the TypeScript vector
/// generator (`yarn-project/resolver-lib/src/resolution_v2.test.ts`) pins them and this base etches the real
/// contracts at exactly those addresses with `deployCodeTo`. The module itself is deployed normally: no
/// transcript binds its address.
abstract contract ResolverV2TestBase is Test {
  // Mirrors of the NameRegistry's private EIP-712 constants, for real domain-owner signatures.
  bytes32 internal constant NAME_CLAIM_TYPEHASH =
    keccak256("NameClaim(bytes32 nameHash,address userAddress,uint256 nonce,uint256 deadline)");
  bytes32 internal constant EIP712_DOMAIN_TYPEHASH =
    keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");

  // The fixture's pinned deployment (the `deployment` block of resolver_v2_vectors.json).
  address internal constant REGISTRY_ADDR = 0x1000000000000000000000000000000000000001;
  address internal constant FACTORY_ADDR = 0x1000000000000000000000000000000000000002;
  address internal constant DEPOSIT_SIPA_V2_IMPL = 0x1000000000000000000000000000000000000003;
  address internal constant POOL_ADDR = 0x1000000000000000000000000000000000000004;
  uint256 internal constant SWEEP_FEE = 25e16;
  uint256 internal constant ROLLUP_VERSION = 7;

  // secp256k1 generator: a valid stealth-unrelated key for the operator entry, which the flow never reads.
  uint256 internal constant G_X = 0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798;
  uint256 internal constant G_Y = 0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8;

  uint256 internal constant SECONDS_PER_DAY = 86_400;

  /// @dev One fixture case: the record inputs, every derivation intermediate, and the CCIP response.
  struct Case {
    bytes32 node;
    uint32 day;
    uint32 nonce;
    AccountMetadataRegistry.G1Point a1;
    AccountMetadataRegistry.G2Point a2;
    AccountMetadataRegistry.G2Point b2;
    AccountMetadataRegistry.K1Point stealthPublicKey;
    bytes32 l2Address;
    bytes msg;
    uint256[2] p;
    uint256[2] v;
    bytes gtBytes;
    uint256 commitmentScalar;
    uint256 recoveryTweak;
    bytes32 recipientCommitment;
    address recoveryAddress;
    bytes intentData;
    bytes32 intentHash;
    address expectedSipa;
    bytes ctx;
    uint256 c;
    uint256 z;
    bytes response;
  }

  string internal json;
  ResolverV2Harness internal resolver;
  NameRegistry internal nameRegistry;
  AccountMetadataRegistry internal metadataRegistry;

  address internal registryOwner;
  address internal domainOwner;
  uint256 internal domainOwnerKey;
  address internal registrationControllerAddr;

  uint256 internal nextDomainNonce = 1000;

  function setUp() public virtual {
    json = vm.readFile("test/fixtures/resolver_v2_vectors.json");
    require(vm.parseJsonUint(json, ".deployment.chainId") == block.chainid, "fixture chainId mismatch");

    registryOwner = makeAddr("registryOwner");
    (domainOwner, domainOwnerKey) = makeAddrAndKey("domainOwner");
    registrationControllerAddr = makeAddr("registrationController");

    // The contracts every transcript and derivation bind, at the fixture's pinned addresses.
    address factoryOwner = makeAddr("factoryOwner");
    deployCodeTo("src/periphery/SIPAFactory.sol:SIPAFactory", abi.encode(factoryOwner), FACTORY_ADDR);
    deployCodeTo(
      "test/periphery/registries/mocks/MockDepositPool.sol:MockDepositPool", abi.encode(ROLLUP_VERSION), POOL_ADDR
    );
    deployCodeTo(
      "src/periphery/DepositSIPAV2.sol:DepositSIPAV2", abi.encode(POOL_ADDR, SWEEP_FEE), DEPOSIT_SIPA_V2_IMPL
    );
    // The module derives against the pool's blessed v2 implementation, so the factory has to point at it.
    vm.prank(factoryOwner);
    SIPAFactory(FACTORY_ADDR).bless(DEPOSIT_SIPA_V2_IMPL);

    // The transcripts bind only the permanent NameRegistry, so it lands at the fixture's pinned address; the
    // module and the replaceable metadata registry deploy normally and the pointers wire them together.
    resolver = new ResolverV2Harness(INameRegistry(REGISTRY_ADDR), SIPAFactory(FACTORY_ADDR));
    deployCodeTo("src/periphery/NameRegistry.sol:NameRegistry", abi.encode(registryOwner, domainOwner), REGISTRY_ADDR);
    nameRegistry = NameRegistry(REGISTRY_ADDR);
    metadataRegistry = new AccountMetadataRegistry(nameRegistry);

    vm.startPrank(registryOwner);
    nameRegistry.updateAccountMetadataRegistry(address(metadataRegistry));
    nameRegistry.updateResolver(address(resolver));
    nameRegistry.updateRegistrationController(registrationControllerAddr);
    vm.stopPrank();
  }

  // ---------------------------------------------------------------------------
  // Fixture parsing
  // ---------------------------------------------------------------------------

  function _caseCount() internal view returns (uint256) {
    return vm.parseJsonUint(json, ".count");
  }

  function _case(uint256 i) internal view returns (Case memory c_) {
    string memory at = string.concat(".cases[", vm.toString(i), "]");
    c_.node = vm.parseJsonBytes32(json, string.concat(at, ".node"));
    // casting to 'uint32' is safe because the generator bounds both values as u32.
    // forge-lint: disable-start(unsafe-typecast)
    c_.day = uint32(vm.parseJsonUint(json, string.concat(at, ".day")));
    c_.nonce = uint32(vm.parseJsonUint(json, string.concat(at, ".nonce")));
    // forge-lint: disable-end(unsafe-typecast)
    uint256[2] memory a1 = _read2(string.concat(at, ".a1"));
    c_.a1 = AccountMetadataRegistry.G1Point(a1[0], a1[1]);
    c_.a2 = _g2(string.concat(at, ".a2"));
    c_.b2 = _g2(string.concat(at, ".b2"));
    uint256[2] memory stealth = _read2(string.concat(at, ".stealthPublicKey"));
    c_.stealthPublicKey = AccountMetadataRegistry.K1Point(stealth[0], stealth[1]);
    c_.l2Address = vm.parseJsonBytes32(json, string.concat(at, ".l2Address"));
    c_.msg = vm.parseJsonBytes(json, string.concat(at, ".msg"));
    c_.p = _read2(string.concat(at, ".p"));
    c_.v = _read2(string.concat(at, ".v"));
    c_.gtBytes = vm.parseJsonBytes(json, string.concat(at, ".gtBytes"));
    c_.commitmentScalar = vm.parseJsonUint(json, string.concat(at, ".commitmentScalar"));
    c_.recoveryTweak = vm.parseJsonUint(json, string.concat(at, ".recoveryTweak"));
    c_.recipientCommitment = vm.parseJsonBytes32(json, string.concat(at, ".recipientCommitment"));
    c_.recoveryAddress = vm.parseJsonAddress(json, string.concat(at, ".recoveryAddress"));
    c_.intentData = vm.parseJsonBytes(json, string.concat(at, ".intentData"));
    c_.intentHash = vm.parseJsonBytes32(json, string.concat(at, ".intentHash"));
    c_.expectedSipa = vm.parseJsonAddress(json, string.concat(at, ".expectedSipa"));
    c_.ctx = vm.parseJsonBytes(json, string.concat(at, ".ctx"));
    c_.c = vm.parseJsonUint(json, string.concat(at, ".c"));
    c_.z = vm.parseJsonUint(json, string.concat(at, ".z"));
    c_.response = vm.parseJsonBytes(json, string.concat(at, ".response"));
  }

  function _read2(string memory path) private view returns (uint256[2] memory out) {
    uint256[] memory limbs = vm.parseJsonUintArray(json, path);
    require(limbs.length == 2, "expected 2 limbs");
    (out[0], out[1]) = (limbs[0], limbs[1]);
  }

  /// @dev Fixture G2 points are `[xIm, xRe, yIm, yRe]`, the metadata registry's field order.
  function _g2(string memory path) private view returns (AccountMetadataRegistry.G2Point memory out) {
    uint256[] memory limbs = vm.parseJsonUintArray(json, path);
    require(limbs.length == 4, "expected 4 limbs");
    out = AccountMetadataRegistry.G2Point(limbs[0], limbs[1], limbs[2], limbs[3]);
  }

  // ---------------------------------------------------------------------------
  // Record registration
  // ---------------------------------------------------------------------------

  /// @dev Registers the case's operator and user records through the real registry validation, and warps to
  ///      noon of the case's day so the response is inside the acceptance window.
  function _registerCase(Case memory c_, uint256 i) internal returns (address userAddr, address operatorAddr) {
    operatorAddr = makeAddr(string.concat("operator", vm.toString(i)));
    userAddr = makeAddr(string.concat("user", vm.toString(i)));

    vm.prank(operatorAddr);
    metadataRegistry.setResolverOperator(
      AccountMetadataRegistry.ResolverOperator({
        publicKey: AccountMetadataRegistry.K1Point(G_X, G_Y),
        bn254KeyG1: c_.a1,
        bn254KeyG2: c_.a2,
        l2Address: keccak256("operator-l2-address"),
        url: "https://gateway.example.com/resolve",
        oxidePortal: POOL_ADDR
      })
    );

    _registerUser(
      userAddr,
      c_.node,
      AccountMetadataRegistry.UserRecord({
        l2Address: c_.l2Address,
        rollupVersion: ROLLUP_VERSION,
        publicKey: c_.stealthPublicKey,
        bn254Key: c_.b2,
        resolverOperator: operatorAddr
      })
    );

    vm.warp(uint256(c_.day) * SECONDS_PER_DAY + 12 hours);
  }

  function _registerUser(address account, bytes32 nameHash, AccountMetadataRegistry.UserRecord memory record) internal {
    DomainAuth memory domainAuth = _domainAuth(nameHash, account, nextDomainNonce++, block.timestamp + 1 days);
    vm.startPrank(registrationControllerAddr);
    nameRegistry.claimName(nameHash, account, domainAuth);
    metadataRegistry.setUserRecord(account, record);
    vm.stopPrank();
  }

  function _domainAuth(bytes32 nameHash, address userAddress, uint256 nonce, uint256 deadline)
    internal
    view
    returns (DomainAuth memory)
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
    bytes32 digest = keccak256(abi.encodePacked("\x19\x01", domainSeparator, structHash));
    (uint8 v, bytes32 r, bytes32 s) = vm.sign(domainOwnerKey, digest);
    return DomainAuth({nonce: nonce, deadline: deadline, signature: abi.encodePacked(r, s, v)});
  }
}
