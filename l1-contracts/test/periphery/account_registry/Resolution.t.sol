// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IVerifier} from "@aztec/core/interfaces/IVerifier.sol";
import {AccountRegistryTestBase} from "./AccountRegistryTestBase.sol";
import {ResolverRouter} from "@periphery/ResolverRouter.sol";
import {SIPAV1ResolutionProfile} from "@periphery/SIPAV1ResolutionProfile.sol";
import {IExtendedResolver} from "@periphery/interfaces/IExtendedResolver.sol";
import {ISupportsInterface} from "@periphery/interfaces/ISupportsInterface.sol";
import {ResolutionSnapshot} from "@periphery/interfaces/IResolutionProfile.sol";
import {Errors} from "@periphery/Errors.sol";
import {SIPAFactory} from "@periphery/SIPAFactory.sol";
import {MockResolutionProfile} from "./mocks/MockResolutionProfile.sol";

contract ResolutionTest is AccountRegistryTestBase {
  uint256 internal constant SECONDS_PER_DAY = 86_400;
  uint256 internal constant DAY_BOUNDARY_GRACE = 30 minutes;
  bytes internal constant PROOF = hex"50524f4f46";
  bytes32 internal constant FIXTURE_SHARED_SECRET_SALT =
    bytes32(0x00bbabe215b1c7a1ccf8abc5196bd9bcd584403fcaad9322edda988f9899e7fb);
  bytes32 internal constant FIXTURE_RECIPIENT_COMMITMENT =
    bytes32(0x2d2b85117fb7b9c18c24f74d964a952070dc83713469c0493c8ac1bcbed0e171);
  address internal constant FIXTURE_RECOVERY_ADDRESS = 0xFD9DF8EA9D7350063dA52e60e7E1B6d78449786a;

  bytes internal name = hex"05616c696365056f7869646503657468";
  bytes internal data;

  function setUp() public override {
    super.setUp();
    _registerDefaultUser();
    data = abi.encodeWithSelector(ADDR_SELECTOR, NAME_HASH);
  }

  function test_routerConstructionAndInterfaces() public view {
    assertEq(address(router.REGISTRY()), address(registry));
    assertTrue(router.supportsInterface(type(IExtendedResolver).interfaceId));
    assertTrue(router.supportsInterface(type(ISupportsInterface).interfaceId));
    assertFalse(router.supportsInterface(0xffffffff));
  }

  function test_resolveUsesProfileGatewayAndSnapshot() public {
    ResolutionSnapshot memory snapshot = _snapshot();
    string[] memory urls = new string[](1);
    urls[0] = RESOLVER_OPERATOR_URL;
    bytes memory request = abi.encode(name, data);

    vm.expectRevert(
      abi.encodeWithSelector(
        ResolverRouter.OffchainLookup.selector,
        address(router),
        urls,
        abi.encode(snapshot, request),
        router.resolveWithProof.selector,
        abi.encode(snapshot, abi.encode(snapshot.queryHash))
      )
    );
    router.resolve(name, data);
  }

  function test_resolveRejectsUnknownName() public {
    vm.expectRevert(Errors.Resolver__UserNotFound.selector);
    router.resolve(name, abi.encodeWithSelector(ADDR_SELECTOR, NAME_HASH_2));
  }

  function test_resolveRejectsUnsupportedSelector() public {
    bytes4 selector = 0xdeadbeef;
    vm.expectRevert(abi.encodeWithSelector(Errors.Resolver__UnsupportedResolverFunction.selector, selector));
    router.resolve(name, abi.encodeWithSelector(selector, NAME_HASH));
  }

  function test_resolveWithProofReturnsDeterministicSIPA() public {
    SIPAV1ResolutionProfile.ResolutionPublicInputs memory resolution = _validResolution();
    bytes32[] memory publicInputs = _serialize(resolution);
    vm.expectCall(address(verifier), abi.encodeCall(IVerifier.verify, (PROOF, publicInputs)));

    bytes memory result = router.resolveWithProof(_response(resolution), _extraData());
    assertEq(abi.decode(result, (address)), _expectedSIPA());
  }

  function test_resolveWithProofRejectsStaleUserRevision() public {
    bytes memory extraData = _extraData();
    vm.prank(userAddr);
    registry.setUserProfile(profileId, abi.encode(_userFixture()));

    bytes memory response = _response(_validResolution());
    vm.expectRevert(Errors.ResolverRouter__StaleSnapshot.selector);
    router.resolveWithProof(response, extraData);
  }

  function test_resolveWithProofRejectsStaleOperatorRevision() public {
    bytes memory extraData = _extraData();
    vm.prank(resolverOperatorAddr);
    registry.setOperatorProfile(profileId, abi.encode(_operatorFixture()));

    bytes memory response = _response(_validResolution());
    vm.expectRevert(Errors.ResolverRouter__StaleSnapshot.selector);
    router.resolveWithProof(response, extraData);
  }

  function test_resolveWithProofRejectsActiveProfileChange() public {
    bytes memory extraData = _extraData();
    bytes memory response = _response(_validResolution());
    MockResolutionProfile other = new MockResolutionProfile();
    bytes32 otherId = other.profileId();
    vm.prank(registryOwner);
    registry.registerProfile(otherId, _profileDefinition(address(other), true));
    vm.prank(resolverOperatorAddr);
    registry.setOperatorProfile(otherId, hex"");
    vm.prank(userAddr);
    registry.setAndActivateUserProfile(otherId, abi.encode(resolverOperatorAddr));

    vm.expectRevert(Errors.ResolverRouter__StaleSnapshot.selector);
    router.resolveWithProof(response, extraData);
  }

  function test_resolveWithProofRejectsDisabledProfile() public {
    bytes memory extraData = _extraData();
    bytes memory response = _response(_validResolution());
    vm.prank(registryOwner);
    registry.setProfileResolutionEnabled(profileId, false);

    vm.expectRevert(abi.encodeWithSelector(Errors.ResolverRouter__ProfileDisabled.selector, profileId));
    router.resolveWithProof(response, extraData);
  }

  function test_resolveWithProofRejectsInvalidProof() public {
    verifier.setResult(false);
    bytes memory response = _response(_validResolution());
    bytes memory extraData = _extraData();
    vm.expectRevert(Errors.Resolver__InvalidProof.selector);
    router.resolveWithProof(response, extraData);
  }

  function test_resolveWithProofRejectsChangedNameOwnerSnapshot() public {
    bytes memory extraData = _extraData();
    bytes memory response = _response(_validResolution());
    vm.prank(userAddr);
    registry.updateUserNameHash(
      NAME_HASH_2, _domainAuth(NAME_HASH_2, userAddr, nextDomainNonce++, block.timestamp + 1 days)
    );

    vm.expectRevert(Errors.ResolverRouter__StaleSnapshot.selector);
    router.resolveWithProof(response, extraData);
  }

  function test_resolveWithProofRejectsChangedQueryContext() public {
    ResolutionSnapshot memory snapshot = _snapshot();
    bytes memory extraData = abi.encode(snapshot, abi.encode(keccak256("other query")));
    bytes memory response = _response(_validResolution());

    vm.expectRevert(Errors.Resolver__QueryContextMismatch.selector);
    router.resolveWithProof(response, extraData);
  }

  function test_resolveWithProofRejectsRollupVersionMismatch() public {
    bytes memory response = _response(_validResolution());
    bytes memory extraData = _extraData();
    depositPool.setRollupVersion(ROLLUP_VERSION + 1);

    vm.expectRevert(
      abi.encodeWithSelector(Errors.Resolver__RollupVersionMismatch.selector, ROLLUP_VERSION + 1, ROLLUP_VERSION)
    );
    router.resolveWithProof(response, extraData);
  }

  function test_resolveWithProofRejectsExpiredDay() public {
    SIPAV1ResolutionProfile.ResolutionPublicInputs memory resolution = _validResolution();
    bytes memory response = _response(resolution);
    bytes memory extraData = _extraData();
    vm.warp((uint256(resolution.day) + 1) * SECONDS_PER_DAY + DAY_BOUNDARY_GRACE + 1);

    vm.expectRevert(abi.encodeWithSelector(Errors.Resolver__StaleProof.selector, resolution.day, resolution.day + 1));
    router.resolveWithProof(response, extraData);
  }

  function test_resolveWithProofAcceptsYesterdayWithinGrace() public {
    SIPAV1ResolutionProfile.ResolutionPublicInputs memory resolution = _validResolution();
    vm.warp((uint256(resolution.day) + 1) * SECONDS_PER_DAY + DAY_BOUNDARY_GRACE - 1);

    router.resolveWithProof(_response(resolution), _extraData());
  }

  function test_resolveWithProofAcceptsTomorrowWithinGrace() public {
    SIPAV1ResolutionProfile.ResolutionPublicInputs memory resolution = _validResolution();
    resolution.day += 1;
    vm.warp(uint256(resolution.day) * SECONDS_PER_DAY - DAY_BOUNDARY_GRACE);

    router.resolveWithProof(_response(resolution), _extraData());
  }

  function test_resolveWithProofRejectsUserKeyXMismatch() public {
    SIPAV1ResolutionProfile.ResolutionPublicInputs memory resolution = _validResolution();
    resolution.userPublicKey.x ^= 1;
    bytes memory response = _response(resolution);
    bytes memory extraData = _extraData();

    vm.expectRevert(Errors.Resolver__UserRecordMismatch.selector);
    router.resolveWithProof(response, extraData);
  }

  function test_resolveWithProofRejectsUserKeyYMismatch() public {
    SIPAV1ResolutionProfile.ResolutionPublicInputs memory resolution = _validResolution();
    resolution.userPublicKey.y ^= 1;
    bytes memory response = _response(resolution);
    bytes memory extraData = _extraData();

    vm.expectRevert(Errors.Resolver__UserRecordMismatch.selector);
    router.resolveWithProof(response, extraData);
  }

  function test_resolveWithProofRejectsUserL2AddressMismatch() public {
    SIPAV1ResolutionProfile.ResolutionPublicInputs memory resolution = _validResolution();
    resolution.userL2Address = keccak256("other l2 address");
    bytes memory response = _response(resolution);
    bytes memory extraData = _extraData();

    vm.expectRevert(Errors.Resolver__UserRecordMismatch.selector);
    router.resolveWithProof(response, extraData);
  }

  function test_resolveWithProofRejectsOperatorKeyMismatch() public {
    SIPAV1ResolutionProfile.ResolutionPublicInputs memory resolution = _validResolution();
    resolution.resolverPublicKey.y ^= 1;
    bytes memory response = _response(resolution);
    bytes memory extraData = _extraData();

    vm.expectRevert(Errors.Resolver__ResolverOperatorRecordMismatch.selector);
    router.resolveWithProof(response, extraData);
  }

  function test_resolveWithProofRejectsInvalidPublicInputLength() public {
    bytes32[] memory publicInputs = new bytes32[](11);
    bytes memory response = abi.encode(PROOF, publicInputs, _expectedSIPA());
    bytes memory extraData = _extraData();

    vm.expectRevert(Errors.Resolver__InvalidPublicInputsLength.selector);
    router.resolveWithProof(response, extraData);
  }

  function test_resolveWithProofRejectsTamperedExpectedSIPA() public {
    SIPAV1ResolutionProfile.ResolutionPublicInputs memory resolution = _validResolution();
    address tampered = makeAddr("tampered sipa");

    vm.expectRevert(abi.encodeWithSelector(Errors.Resolver__SIPAMismatch.selector, tampered, _expectedSIPA()));
    router.resolveWithProof(abi.encode(PROOF, _serialize(resolution), tampered), _extraData());
  }

  function test_isSIPAUsesAppendOnlyImplementationCatalog() public {
    address sipa = sipaFactory.deploySIPA(
      sipaFactory.depositSIPAImplementation(),
      keccak256(abi.encode(FIXTURE_RECIPIENT_COMMITMENT)),
      FIXTURE_RECOVERY_ADDRESS,
      ROLLUP_VERSION,
      address(depositPool),
      address(depositFeeStore),
      true
    );
    assertTrue(router.isSIPA(sipa));

    address implementation = sipaFactory.depositSIPAImplementation();
    vm.prank(registryOwner);
    registry.setSIPAImplementationEnabled(implementation, false);
    assertFalse(router.isSIPA(sipa));
  }

  function test_isSIPARejectsCloneFromWrongFactory() public {
    SIPAFactory otherFactory = new SIPAFactory();
    address clone = otherFactory.deploySIPA(
      sipaFactory.depositSIPAImplementation(),
      keccak256("intent"),
      makeAddr("recovery"),
      ROLLUP_VERSION,
      address(depositPool),
      address(depositFeeStore),
      true
    );
    assertFalse(router.isSIPA(clone));
  }

  function _snapshot() internal view returns (ResolutionSnapshot memory) {
    return ResolutionSnapshot({
      nameHash: NAME_HASH,
      owner: userAddr,
      profileId: profileId,
      userRevision: 1,
      resolverOperator: resolverOperatorAddr,
      operatorRevision: 1,
      queryHash: keccak256(abi.encode(name, data))
    });
  }

  function _extraData() internal view returns (bytes memory) {
    ResolutionSnapshot memory snapshot = _snapshot();
    return abi.encode(snapshot, abi.encode(snapshot.queryHash));
  }

  function _writeK1(bytes32[] memory inputs, uint256 offset, SIPAV1ResolutionProfile.K1Point memory point)
    internal
    pure
  {
    inputs[offset] = bytes32(point.x & type(uint128).max);
    inputs[offset + 1] = bytes32(point.x >> 128);
    inputs[offset + 2] = bytes32(point.y & type(uint128).max);
    inputs[offset + 3] = bytes32(point.y >> 128);
  }

  function _serialize(SIPAV1ResolutionProfile.ResolutionPublicInputs memory resolution)
    internal
    pure
    returns (bytes32[] memory inputs)
  {
    inputs = new bytes32[](12);
    inputs[0] = resolution.recipientCommitment;
    inputs[1] = resolution.sharedSecretSalt;
    _writeK1(inputs, 2, resolution.userPublicKey);
    inputs[6] = resolution.userL2Address;
    _writeK1(inputs, 7, resolution.resolverPublicKey);
    inputs[11] = bytes32(uint256(resolution.day));
  }

  function _validResolution() internal view returns (SIPAV1ResolutionProfile.ResolutionPublicInputs memory resolution) {
    resolution.recipientCommitment = FIXTURE_RECIPIENT_COMMITMENT;
    resolution.sharedSecretSalt = FIXTURE_SHARED_SECRET_SALT;
    resolution.userPublicKey = SIPAV1ResolutionProfile.K1Point(USER_PUBLIC_KEY_X, USER_PUBLIC_KEY_Y);
    resolution.userL2Address = USER_L2_ADDRESS;
    resolution.resolverPublicKey =
      SIPAV1ResolutionProfile.K1Point(RESOLVER_OPERATOR_PUBLIC_KEY_X, RESOLVER_OPERATOR_PUBLIC_KEY_Y);
    // forge-lint: disable-next-line(unsafe-typecast)
    resolution.day = uint32(block.timestamp / SECONDS_PER_DAY);
  }

  function _expectedSIPA() internal view returns (address) {
    return sipaFactory.predictSIPA(
      sipaFactory.depositSIPAImplementation(),
      keccak256(abi.encode(FIXTURE_RECIPIENT_COMMITMENT)),
      FIXTURE_RECOVERY_ADDRESS,
      ROLLUP_VERSION,
      address(depositPool),
      address(depositFeeStore),
      true
    );
  }

  function _response(SIPAV1ResolutionProfile.ResolutionPublicInputs memory resolution)
    internal
    view
    returns (bytes memory)
  {
    return abi.encode(PROOF, _serialize(resolution), _expectedSIPA());
  }
}
