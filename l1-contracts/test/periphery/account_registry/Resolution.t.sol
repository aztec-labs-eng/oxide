// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IVerifier} from "@aztec/core/interfaces/IVerifier.sol";

import {AccountRegistry} from "@periphery/AccountRegistry.sol";
import {SIPAResolver} from "@periphery/SIPAResolver.sol";
import {AccountRegistryTestBase} from "./AccountRegistryTestBase.sol";
import {IExtendedResolver} from "@periphery/interfaces/IExtendedResolver.sol";
import {ISupportsInterface} from "@periphery/interfaces/ISupportsInterface.sol";
import {Errors} from "@periphery/Errors.sol";
import {DepositFeeStore} from "@periphery/DepositFeeStore.sol";
import {MockDepositPool} from "./mocks/MockDepositPool.sol";

contract SIPAResolverConstructionTest is AccountRegistryTestBase {
  function test_constructorWiresImmutables() public view {
    assertEq(address(sipaResolver.REGISTRY()), address(registry));
    assertEq(address(sipaResolver.SIPA_FACTORY()), address(sipaFactory));
    assertEq(address(sipaResolver.VERIFIER()), address(verifier));
  }

  // ENSIP-10 clients discover wildcard resolvers via ERC-165.
  function test_supportsInterface() public view {
    assertTrue(sipaResolver.supportsInterface(type(IExtendedResolver).interfaceId));
    assertTrue(sipaResolver.supportsInterface(type(ISupportsInterface).interfaceId));
    assertFalse(sipaResolver.supportsInterface(0xffffffff));
    assertFalse(sipaResolver.supportsInterface(0xdeadbeef));
  }
}

contract ResolutionTest is AccountRegistryTestBase {
  uint256 internal constant SECONDS_PER_DAY = 86_400;
  uint256 internal constant DAY_BOUNDARY_GRACE = 30 minutes;

  // Opaque proof bytes: the verifier is mocked, the SIPAResolver must pass them through untouched.
  bytes internal constant PROOF = hex"50524f4f46";

  // The resolver circuit's `valid()` vector: the salt and commitment it derives for the fixture keys, and the
  // recovery address its TypeScript mirror derives from that salt. Pinning them here makes the module's on-chain
  // recovery-address derivation a differential test against the other two implementations.
  bytes32 internal constant FIXTURE_SHARED_SECRET_SALT =
    bytes32(0x00bbabe215b1c7a1ccf8abc5196bd9bcd584403fcaad9322edda988f9899e7fb);
  bytes32 internal constant FIXTURE_RECIPIENT_COMMITMENT =
    bytes32(0x2d2b85117fb7b9c18c24f74d964a952070dc83713469c0493c8ac1bcbed0e171);
  address internal constant FIXTURE_RECOVERY_ADDRESS = 0xFD9DF8EA9D7350063dA52e60e7E1B6d78449786a;

  // DNS-encoded "alice.oxide.eth"; opaque to the SIPAResolver (only `data` is interpreted).
  bytes internal name = hex"05616c696365056f7869646503657468";
  bytes internal data;

  function setUp() public override {
    super.setUp();
    _signupDefaultResolverOperator();
    _signupDefaultUser();
    data = abi.encodeWithSelector(ADDR_SELECTOR, NAME_HASH);
  }

  // ---------------------------------------------------------------------------
  // Public-inputs serialization (mirrors the resolver circuit's layout)
  // ---------------------------------------------------------------------------

  function _writeK1(bytes32[] memory inputs, uint256 offset, AccountRegistry.K1Point memory point) internal pure {
    inputs[offset] = bytes32(point.x & type(uint128).max);
    inputs[offset + 1] = bytes32(point.x >> 128);
    inputs[offset + 2] = bytes32(point.y & type(uint128).max);
    inputs[offset + 3] = bytes32(point.y >> 128);
  }

  function _serialize(SIPAResolver.ResolutionPublicInputs memory resolution) internal pure returns (bytes32[] memory) {
    bytes32[] memory inputs = new bytes32[](12);
    inputs[0] = resolution.recipientCommitment;
    inputs[1] = resolution.sharedSecretSalt;
    _writeK1(inputs, 2, resolution.userPublicKey);
    inputs[6] = resolution.userL2Address;
    _writeK1(inputs, 7, resolution.resolverPublicKey);
    inputs[11] = bytes32(uint256(resolution.day));
    return inputs;
  }

  /// @dev Public inputs matching the canonical user + resolver-operator records, dated today.
  function _validResolution() internal view returns (SIPAResolver.ResolutionPublicInputs memory resolution) {
    resolution.recipientCommitment = FIXTURE_RECIPIENT_COMMITMENT;
    resolution.sharedSecretSalt = FIXTURE_SHARED_SECRET_SALT;
    resolution.userPublicKey = AccountRegistry.K1Point(USER_PUBLIC_KEY_X, USER_PUBLIC_KEY_Y);
    resolution.userL2Address = USER_L2_ADDRESS;
    resolution.resolverPublicKey =
      AccountRegistry.K1Point(RESOLVER_OPERATOR_PUBLIC_KEY_X, RESOLVER_OPERATOR_PUBLIC_KEY_Y);
    // The warped test timestamp keeps the day count well inside uint32.
    // forge-lint: disable-next-line(unsafe-typecast)
    resolution.day = uint32(block.timestamp / SECONDS_PER_DAY);
  }

  /// @dev The deposit-intent SIPA for the canonical fixture's derived preimage under an explicit derivation state. A
  ///      CCIP resolution produces a `DepositSIPA` whose intentHash commits to the recipient commitment.
  function _sipaWith(uint256 rollupVersion, address pool, address feeStore) internal view returns (address) {
    return sipaFactory.predictSIPA(
      sipaFactory.depositSIPAImplementation(),
      keccak256(abi.encode(FIXTURE_RECIPIENT_COMMITMENT)),
      FIXTURE_RECOVERY_ADDRESS,
      rollupVersion,
      pool,
      feeStore,
      true
    );
  }

  function _response(SIPAResolver.ResolutionPublicInputs memory resolution, address expectedSIPA)
    internal
    pure
    returns (bytes memory)
  {
    return abi.encode(PROOF, _serialize(resolution), expectedSIPA);
  }

  /// @dev Response whose expected SIPA matches the canonical fixture state.
  function _response(SIPAResolver.ResolutionPublicInputs memory resolution) internal view returns (bytes memory) {
    return _response(resolution, _sipaWith(ROLLUP_VERSION, address(depositPool), address(depositFeeStore)));
  }

  // ---------------------------------------------------------------------------
  // resolve (EIP-3668 OffchainLookup)
  // ---------------------------------------------------------------------------

  // The lookup must point the client at the gateway of the user's resolver operator and route the answer back to the
  // module's own resolveWithProof (EIP-3668 clients call back the contract they called) with the nameHash as extraData.
  function test_resolve_revertsWithOffchainLookupPayload() public {
    string[] memory urls = new string[](1);
    urls[0] = RESOLVER_OPERATOR_URL;
    bytes memory callData = abi.encodeWithSelector(SIPAResolver.resolve.selector, name, data);

    vm.expectRevert(
      abi.encodeWithSelector(
        SIPAResolver.OffchainLookup.selector,
        address(sipaResolver),
        urls,
        callData,
        SIPAResolver.resolveWithProof.selector,
        abi.encode(NAME_HASH)
      )
    );
    sipaResolver.resolve(name, data);
  }

  function test_resolve_revertsOnUnknownName() public {
    vm.expectRevert(Errors.SIPAResolver__UserNotFound.selector);
    sipaResolver.resolve(name, abi.encodeWithSelector(ADDR_SELECTOR, keccak256("namehash(unknown.oxide.eth)")));
  }

  // Signup does not require the user's resolver operator to be registered; resolution is where that gap
  // surfaces. Pinned intentionally; see audit notes.
  function test_resolve_revertsOnUnregisteredResolverOperator() public {
    address ghost = makeAddr("ghostResolverOperator");
    AccountRegistry.User memory user2 = _userFixture2();
    user2.resolverOperator = ghost;
    _signupUser(userAddr2, user2);

    vm.expectRevert(abi.encodeWithSelector(Errors.SIPAResolver__ResolverOperatorNotFound.selector, ghost));
    sipaResolver.resolve(name, abi.encodeWithSelector(ADDR_SELECTOR, NAME_HASH_2));
  }

  function test_resolve_revertsOnRollupVersionMismatch() public {
    depositPool.setRollupVersion(ROLLUP_VERSION + 1);

    vm.expectRevert(
      abi.encodeWithSelector(Errors.SIPAResolver__RollupVersionMismatch.selector, ROLLUP_VERSION + 1, ROLLUP_VERSION)
    );
    sipaResolver.resolve(name, data);
  }

  function testFuzz_resolve_revertsOnShortData(uint256 length) public {
    length = bound(length, 0, 35);
    vm.expectRevert(Errors.SIPAResolver__MalformedResolveData.selector);
    sipaResolver.resolve(name, new bytes(length));
  }

  function testFuzz_resolve_revertsOnLongData(uint256 length) public {
    length = bound(length, 37, 1000);
    vm.expectRevert(Errors.SIPAResolver__MalformedResolveData.selector);
    sipaResolver.resolve(name, new bytes(length));
  }

  function testFuzz_resolve_revertsOnUnsupportedSelector(bytes4 selector) public {
    vm.assume(selector != ADDR_SELECTOR);
    vm.expectRevert(abi.encodeWithSelector(Errors.SIPAResolver__UnsupportedResolverFunction.selector, selector));
    sipaResolver.resolve(name, abi.encodeWithSelector(selector, NAME_HASH));
  }

  // ---------------------------------------------------------------------------
  // resolveWithProof
  // ---------------------------------------------------------------------------

  function test_resolveWithProof_returnsDeterministicSIPA() public {
    SIPAResolver.ResolutionPublicInputs memory resolution = _validResolution();

    // The SIPAResolver must forward the gateway's proof and public inputs to the verifier verbatim.
    vm.expectCall(address(verifier), abi.encodeCall(IVerifier.verify, (PROOF, _serialize(resolution))));
    bytes memory result = sipaResolver.resolveWithProof(_response(resolution), abi.encode(NAME_HASH));
    address sipa = abi.decode(result, (address));

    assertEq(sipa, _sipaWith(ROLLUP_VERSION, address(depositPool), address(depositFeeStore)));

    // The returned address is where the deposit actually lands.
    assertEq(
      sipaFactory.deploySIPA(
        sipaFactory.depositSIPAImplementation(),
        keccak256(abi.encode(FIXTURE_RECIPIENT_COMMITMENT)),
        FIXTURE_RECOVERY_ADDRESS,
        ROLLUP_VERSION,
        address(depositPool),
        address(depositFeeStore),
        true
      ),
      sipa
    );
  }

  function test_resolveWithProof_revertsOnUnknownName() public {
    bytes memory response = _response(_validResolution());

    vm.expectRevert(Errors.SIPAResolver__UserNotFound.selector);
    sipaResolver.resolveWithProof(response, abi.encode(keccak256("namehash(unknown.oxide.eth)")));
  }

  function test_resolveWithProof_revertsOnRollupVersionMismatch() public {
    bytes memory response = _response(_validResolution());
    depositPool.setRollupVersion(ROLLUP_VERSION + 1);

    vm.expectRevert(
      abi.encodeWithSelector(Errors.SIPAResolver__RollupVersionMismatch.selector, ROLLUP_VERSION + 1, ROLLUP_VERSION)
    );
    sipaResolver.resolveWithProof(response, abi.encode(NAME_HASH));
  }

  function test_resolveWithProof_revertsOnInvalidProof() public {
    bytes memory response = _response(_validResolution());
    verifier.setResult(false);

    vm.expectRevert(Errors.SIPAResolver__InvalidProof.selector);
    sipaResolver.resolveWithProof(response, abi.encode(NAME_HASH));
  }

  function testFuzz_resolveWithProof_revertsOnWrongDay(uint32 day) public {
    // forge-lint: disable-next-line(unsafe-typecast)
    uint32 currentDay = uint32(block.timestamp / SECONDS_PER_DAY);
    vm.assume(day != currentDay);

    SIPAResolver.ResolutionPublicInputs memory resolution = _validResolution();
    resolution.day = day;
    bytes memory response = _response(resolution);

    vm.expectRevert(abi.encodeWithSelector(Errors.SIPAResolver__StaleProof.selector, day, currentDay));
    sipaResolver.resolveWithProof(response, abi.encode(NAME_HASH));
  }

  // A proof valid today must die once the grace window past midnight has elapsed.
  function test_resolveWithProof_revertsAfterGraceWindow() public {
    SIPAResolver.ResolutionPublicInputs memory resolution = _validResolution();
    bytes memory response = _response(resolution);
    vm.warp((uint256(resolution.day) + 1) * SECONDS_PER_DAY + DAY_BOUNDARY_GRACE + 1);

    vm.expectRevert(
      abi.encodeWithSelector(Errors.SIPAResolver__StaleProof.selector, resolution.day, resolution.day + 1)
    );
    sipaResolver.resolveWithProof(response, abi.encode(NAME_HASH));
  }

  // Yesterday's proof still resolves within the grace window just after midnight.
  function test_resolveWithProof_acceptsYesterdayWithinGrace() public {
    SIPAResolver.ResolutionPublicInputs memory resolution = _validResolution();
    vm.warp((uint256(resolution.day) + 1) * SECONDS_PER_DAY + DAY_BOUNDARY_GRACE - 1);

    sipaResolver.resolveWithProof(_response(resolution), abi.encode(NAME_HASH));
  }

  // Tomorrow's proof resolves within the grace window just before midnight.
  function test_resolveWithProof_acceptsTomorrowWithinGrace() public {
    SIPAResolver.ResolutionPublicInputs memory resolution = _validResolution();
    resolution.day += 1;
    vm.warp(uint256(resolution.day) * SECONDS_PER_DAY - DAY_BOUNDARY_GRACE);

    sipaResolver.resolveWithProof(_response(resolution), abi.encode(NAME_HASH));
  }

  function test_resolveWithProof_revertsOnUserKeyXMismatch() public {
    SIPAResolver.ResolutionPublicInputs memory resolution = _validResolution();
    resolution.userPublicKey.x ^= 1;
    bytes memory response = _response(resolution);

    vm.expectRevert(Errors.SIPAResolver__UserRecordMismatch.selector);
    sipaResolver.resolveWithProof(response, abi.encode(NAME_HASH));
  }

  function test_resolveWithProof_revertsOnUserKeyYMismatch() public {
    SIPAResolver.ResolutionPublicInputs memory resolution = _validResolution();
    resolution.userPublicKey.y ^= 1;
    bytes memory response = _response(resolution);

    vm.expectRevert(Errors.SIPAResolver__UserRecordMismatch.selector);
    sipaResolver.resolveWithProof(response, abi.encode(NAME_HASH));
  }

  function test_resolveWithProof_revertsOnL2AddressMismatch() public {
    SIPAResolver.ResolutionPublicInputs memory resolution = _validResolution();
    resolution.userL2Address = keccak256("someone-elses-l2");
    bytes memory response = _response(resolution);

    vm.expectRevert(Errors.SIPAResolver__UserRecordMismatch.selector);
    sipaResolver.resolveWithProof(response, abi.encode(NAME_HASH));
  }

  function test_resolveWithProof_revertsOnResolverOperatorKeyMismatch() public {
    SIPAResolver.ResolutionPublicInputs memory resolution = _validResolution();
    resolution.resolverPublicKey.y ^= 1;
    bytes memory response = _response(resolution);

    vm.expectRevert(Errors.SIPAResolver__ResolverOperatorRecordMismatch.selector);
    sipaResolver.resolveWithProof(response, abi.encode(NAME_HASH));
  }

  // Corrupting a single 128-bit limb must surface as a record mismatch
  function test_resolveWithProof_revertsOnTamperedKeyLimb() public {
    bytes32[] memory inputs = _serialize(_validResolution());
    inputs[3] = bytes32(uint256(inputs[3]) ^ 1); // user pk x, high limb

    vm.expectRevert(Errors.SIPAResolver__UserRecordMismatch.selector);
    sipaResolver.resolveWithProof(abi.encode(PROOF, inputs, address(0)), abi.encode(NAME_HASH));
  }

  // ---------------------------------------------------------------------------
  // Recovery-address derivation from the proven salt
  // ---------------------------------------------------------------------------

  // The salt is a scalar tweak on the user's key: `address(pk + salt * G)`. With pk = G and salt = 1 the derivation
  // collapses to the well-known address of 2G.
  function test_recoveryAddressMatchesGeneratorMultiples() public {
    AccountRegistry.User memory user2 = _userFixture2();
    user2.publicKey = AccountRegistry.K1Point(G_X, G_Y);
    _signupUser(userAddr2, user2);

    SIPAResolver.ResolutionPublicInputs memory resolution = _validResolution();
    resolution.userPublicKey = AccountRegistry.K1Point(G_X, G_Y);
    resolution.userL2Address = user2.l2Address;
    resolution.sharedSecretSalt = bytes32(uint256(1));

    address twoG = 0x2B5AD5c4795c026514f8317c7a215E218DcCD6cF;
    address expected = sipaFactory.predictSIPA(
      sipaFactory.depositSIPAImplementation(),
      keccak256(abi.encode(resolution.recipientCommitment)),
      twoG,
      ROLLUP_VERSION,
      address(depositPool),
      address(depositFeeStore),
      true
    );
    bytes memory result =
      sipaResolver.resolveWithProof(abi.encode(PROOF, _serialize(resolution), expected), abi.encode(NAME_HASH_2));
    assertEq(abi.decode(result, (address)), expected);
  }

  // ---------------------------------------------------------------------------
  // Expected-SIPA binding: registry state moving between the gateway's prediction and the callback
  // must revert instead of silently returning an address the gateway's watcher never scans.
  // ---------------------------------------------------------------------------

  function test_resolveWithProof_revertsWhenDepositPoolRotatedAfterPrediction() public {
    SIPAResolver.ResolutionPublicInputs memory resolution = _validResolution();
    bytes memory response = _response(resolution);

    MockDepositPool newPool = new MockDepositPool(ROLLUP_VERSION);
    vm.prank(resolverOperatorAddr);
    registry.updateResolverOperatorDepositPool(newPool);

    address predicted = _sipaWith(ROLLUP_VERSION, address(depositPool), address(depositFeeStore));
    address live = _sipaWith(ROLLUP_VERSION, address(newPool), address(depositFeeStore));
    vm.expectRevert(abi.encodeWithSelector(Errors.SIPAResolver__SIPAMismatch.selector, predicted, live));
    sipaResolver.resolveWithProof(response, abi.encode(NAME_HASH));
  }

  function test_resolveWithProof_revertsWhenDepositFeeStoreRotatedAfterPrediction() public {
    SIPAResolver.ResolutionPublicInputs memory resolution = _validResolution();
    bytes memory response = _response(resolution);

    DepositFeeStore newFeeStore = new DepositFeeStore();
    vm.prank(resolverOperatorAddr);
    registry.updateResolverOperatorDepositFeeStore(newFeeStore);

    address predicted = _sipaWith(ROLLUP_VERSION, address(depositPool), address(depositFeeStore));
    address live = _sipaWith(ROLLUP_VERSION, address(depositPool), address(newFeeStore));
    vm.expectRevert(abi.encodeWithSelector(Errors.SIPAResolver__SIPAMismatch.selector, predicted, live));
    sipaResolver.resolveWithProof(response, abi.encode(NAME_HASH));
  }

  function test_resolveWithProof_revertsWhenRollupVersionChangedAfterPrediction() public {
    SIPAResolver.ResolutionPublicInputs memory resolution = _validResolution();
    bytes memory response = _response(resolution);

    // Coordinated migration: pool and user move to the new version together, so the live
    // rollup-version check passes and only the expected-SIPA check catches the drift.
    depositPool.setRollupVersion(ROLLUP_VERSION + 1);
    vm.prank(userAddr);
    registry.updateUserL2Address(USER_L2_ADDRESS, ROLLUP_VERSION + 1);

    address predicted = _sipaWith(ROLLUP_VERSION, address(depositPool), address(depositFeeStore));
    address live = _sipaWith(ROLLUP_VERSION + 1, address(depositPool), address(depositFeeStore));
    vm.expectRevert(abi.encodeWithSelector(Errors.SIPAResolver__SIPAMismatch.selector, predicted, live));
    sipaResolver.resolveWithProof(response, abi.encode(NAME_HASH));
  }

  // A tampered expected SIPA can only force a revert, never redirect the returned address.
  function test_resolveWithProof_revertsOnTamperedExpectedSIPA() public {
    SIPAResolver.ResolutionPublicInputs memory resolution = _validResolution();
    address live = _sipaWith(ROLLUP_VERSION, address(depositPool), address(depositFeeStore));
    address tampered = makeAddr("tampered");

    vm.expectRevert(abi.encodeWithSelector(Errors.SIPAResolver__SIPAMismatch.selector, tampered, live));
    sipaResolver.resolveWithProof(_response(resolution, tampered), abi.encode(NAME_HASH));
  }
}
