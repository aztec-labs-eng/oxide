// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IVerifier} from "@aztec/core/interfaces/IVerifier.sol";
import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";
import {OxideConstants} from "@generated/OxideConstants.gen.sol";

import {AccountRegistry} from "@periphery/AccountRegistry.sol";
import {AccountRegistryTestBase} from "./AccountRegistryTestBase.sol";
import {Errors} from "@periphery/Errors.sol";
import {DepositFeeStore} from "@periphery/DepositFeeStore.sol";
import {MockDepositPool} from "./mocks/MockDepositPool.sol";

contract ResolutionTest is AccountRegistryTestBase {
  uint256 internal constant SECONDS_PER_DAY = 86_400;
  uint256 internal constant DAY_BOUNDARY_GRACE = 30 minutes;

  // Opaque proof bytes: the verifier is mocked, the AccountRegistry must pass them through untouched.
  bytes internal constant PROOF = hex"50524f4f46";

  // The resolver circuit's `valid()` vector: the salt it derives for the fixture keys, and the commitment and
  // recovery address the circuit's Noir and TypeScript mirrors derive from that salt. Pinning them here makes the
  // registry's on-chain derivations a differential test against the other two implementations.
  bytes32 internal constant FIXTURE_SHARED_SECRET_SALT =
    bytes32(0x00bbabe215b1c7a1ccf8abc5196bd9bcd584403fcaad9322edda988f9899e7fb);
  bytes32 internal constant FIXTURE_RECIPIENT_COMMITMENT =
    bytes32(0x008510a33d9a405cd28d7c8d818033d65a02694711470b8b643042128a55e94b);
  address internal constant FIXTURE_RECOVERY_ADDRESS = 0xFD9DF8EA9D7350063dA52e60e7E1B6d78449786a;

  // DNS-encoded "alice.oxide.eth"; opaque to the AccountRegistry (only `data` is interpreted).
  bytes internal name = hex"05616c696365056f7869646503657468";
  bytes internal data;

  function setUp() public override {
    super.setUp();
    _signupDefaultResolver();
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

  function _serialize(AccountRegistry.ResolutionPublicInputs memory resolution)
    internal
    pure
    returns (bytes32[] memory)
  {
    bytes32[] memory inputs = new bytes32[](10);
    inputs[0] = resolution.sharedSecretSalt;
    _writeK1(inputs, 1, resolution.userPublicKey);
    _writeK1(inputs, 5, resolution.resolverPublicKey);
    inputs[9] = bytes32(uint256(resolution.day));
    return inputs;
  }

  /// @dev Public inputs matching the canonical user + resolver records, dated today.
  function _validResolution() internal view returns (AccountRegistry.ResolutionPublicInputs memory resolution) {
    resolution.sharedSecretSalt = FIXTURE_SHARED_SECRET_SALT;
    resolution.userPublicKey = AccountRegistry.K1Point(USER_STEALTH_X, USER_STEALTH_Y);
    resolution.resolverPublicKey = AccountRegistry.K1Point(RESOLVER_STEALTH_X, RESOLVER_STEALTH_Y);
    // The warped test timestamp keeps the day count well inside uint32.
    // forge-lint: disable-next-line(unsafe-typecast)
    resolution.day = uint32(block.timestamp / SECONDS_PER_DAY);
  }

  /// @dev The commitment the registry derives for a given salt and recipient.
  function _commitmentFor(bytes32 salt, bytes32 l2Address) internal pure returns (bytes32) {
    return Hash.sha256ToField(abi.encodePacked(OxideConstants.DOM_SEP__RECIPIENT_COMMITMENT, salt, l2Address));
  }

  /// @dev SIPA for the canonical fixture's derived preimage under an explicit derivation state.
  function _sipaWith(uint256 rollupVersion, address pool, address feeStore) internal view returns (address) {
    return
      registry.predictSIPA(FIXTURE_RECIPIENT_COMMITMENT, FIXTURE_RECOVERY_ADDRESS, rollupVersion, pool, feeStore, true);
  }

  function _response(AccountRegistry.ResolutionPublicInputs memory resolution, address expectedSIPA)
    internal
    pure
    returns (bytes memory)
  {
    return abi.encode(PROOF, _serialize(resolution), expectedSIPA);
  }

  /// @dev Response whose expected SIPA matches the canonical fixture state.
  function _response(AccountRegistry.ResolutionPublicInputs memory resolution) internal view returns (bytes memory) {
    return _response(resolution, _sipaWith(ROLLUP_VERSION, address(depositPool), address(depositFeeStore)));
  }

  // ---------------------------------------------------------------------------
  // resolve (EIP-3668 OffchainLookup)
  // ---------------------------------------------------------------------------

  // The lookup must point the client at the user's resolver gateway and route the answer back to
  // resolveWithProof with the nameHash as extraData.
  function test_resolve_revertsWithOffchainLookupPayload() public {
    string[] memory urls = new string[](1);
    urls[0] = RESOLVER_URL;
    bytes memory callData = abi.encodeWithSelector(AccountRegistry.resolve.selector, name, data);

    vm.expectRevert(
      abi.encodeWithSelector(
        AccountRegistry.OffchainLookup.selector,
        address(registry),
        urls,
        callData,
        AccountRegistry.resolveWithProof.selector,
        abi.encode(NAME_HASH)
      )
    );
    registry.resolve(name, data);
  }

  function test_resolve_revertsOnUnknownName() public {
    vm.expectRevert(Errors.AccountRegistry__UserNotFound.selector);
    registry.resolve(name, abi.encodeWithSelector(ADDR_SELECTOR, keccak256("namehash(unknown.oxide.eth)")));
  }

  // Signup does not require the user's resolver to be registered; resolution is where that gap
  // surfaces. Pinned intentionally; see audit notes.
  function test_resolve_revertsOnUnregisteredResolver() public {
    address ghost = makeAddr("ghostResolver");
    AccountRegistry.User memory user2 = _userFixture2();
    user2.resolver = ghost;
    _signupUser(userAddr2, user2);

    vm.expectRevert(abi.encodeWithSelector(Errors.AccountRegistry__ResolverNotFound.selector, ghost));
    registry.resolve(name, abi.encodeWithSelector(ADDR_SELECTOR, NAME_HASH_2));
  }

  function test_resolve_revertsOnRollupVersionMismatch() public {
    depositPool.setRollupVersion(ROLLUP_VERSION + 1);

    vm.expectRevert(
      abi.encodeWithSelector(Errors.AccountRegistry__RollupVersionMismatch.selector, ROLLUP_VERSION + 1, ROLLUP_VERSION)
    );
    registry.resolve(name, data);
  }

  function testFuzz_resolve_revertsOnShortData(uint256 length) public {
    length = bound(length, 0, 35);
    vm.expectRevert(Errors.AccountRegistry__MalformedResolveData.selector);
    registry.resolve(name, new bytes(length));
  }

  function testFuzz_resolve_revertsOnLongData(uint256 length) public {
    length = bound(length, 37, 1000);
    vm.expectRevert(Errors.AccountRegistry__MalformedResolveData.selector);
    registry.resolve(name, new bytes(length));
  }

  function testFuzz_resolve_revertsOnUnsupportedSelector(bytes4 selector) public {
    vm.assume(selector != ADDR_SELECTOR);
    vm.expectRevert(abi.encodeWithSelector(Errors.AccountRegistry__UnsupportedResolverFunction.selector, selector));
    registry.resolve(name, abi.encodeWithSelector(selector, NAME_HASH));
  }

  // ---------------------------------------------------------------------------
  // resolveWithProof
  // ---------------------------------------------------------------------------

  function test_resolveWithProof_returnsDeterministicSIPA() public {
    AccountRegistry.ResolutionPublicInputs memory resolution = _validResolution();

    // The AccountRegistry must forward the gateway's proof and public inputs to the verifier verbatim.
    vm.expectCall(address(verifier), abi.encodeCall(IVerifier.verify, (PROOF, _serialize(resolution))));
    bytes memory result = registry.resolveWithProof(_response(resolution), abi.encode(NAME_HASH));
    address sipa = abi.decode(result, (address));

    // Against the circuit's own commitment and recovery address, not against a recomputation of them.
    assertEq(
      sipa,
      registry.predictSIPA(
        FIXTURE_RECIPIENT_COMMITMENT,
        FIXTURE_RECOVERY_ADDRESS,
        ROLLUP_VERSION,
        address(depositPool),
        address(depositFeeStore),
        true
      )
    );

    // The returned address is where the deposit actually lands.
    assertEq(
      registry.deploySIPAContract(
        FIXTURE_RECIPIENT_COMMITMENT,
        FIXTURE_RECOVERY_ADDRESS,
        ROLLUP_VERSION,
        address(depositPool),
        address(depositFeeStore),
        true
      ),
      sipa
    );
  }

  // The registry's sha256 commitment must equal the one the Noir and TypeScript mirrors derive for the same inputs.
  function test_commitmentMatchesCircuitFixture() public pure {
    assertEq(_commitmentFor(FIXTURE_SHARED_SECRET_SALT, USER_L2_ADDRESS), FIXTURE_RECIPIENT_COMMITMENT);
  }

  function test_resolveWithProof_revertsOnUnknownName() public {
    bytes memory response = _response(_validResolution());

    vm.expectRevert(Errors.AccountRegistry__UserNotFound.selector);
    registry.resolveWithProof(response, abi.encode(keccak256("namehash(unknown.oxide.eth)")));
  }

  function test_resolveWithProof_revertsOnRollupVersionMismatch() public {
    bytes memory response = _response(_validResolution());
    depositPool.setRollupVersion(ROLLUP_VERSION + 1);

    vm.expectRevert(
      abi.encodeWithSelector(Errors.AccountRegistry__RollupVersionMismatch.selector, ROLLUP_VERSION + 1, ROLLUP_VERSION)
    );
    registry.resolveWithProof(response, abi.encode(NAME_HASH));
  }

  function test_resolveWithProof_revertsOnInvalidProof() public {
    bytes memory response = _response(_validResolution());
    verifier.setResult(false);

    vm.expectRevert(Errors.AccountRegistry__InvalidProof.selector);
    registry.resolveWithProof(response, abi.encode(NAME_HASH));
  }

  function testFuzz_resolveWithProof_revertsOnWrongDay(uint32 day) public {
    // forge-lint: disable-next-line(unsafe-typecast)
    uint32 currentDay = uint32(block.timestamp / SECONDS_PER_DAY);
    vm.assume(day != currentDay);

    AccountRegistry.ResolutionPublicInputs memory resolution = _validResolution();
    resolution.day = day;
    bytes memory response = _response(resolution);

    vm.expectRevert(abi.encodeWithSelector(Errors.AccountRegistry__StaleProof.selector, day, currentDay));
    registry.resolveWithProof(response, abi.encode(NAME_HASH));
  }

  // A proof valid today must die once the grace window past midnight has elapsed.
  function test_resolveWithProof_revertsAfterGraceWindow() public {
    AccountRegistry.ResolutionPublicInputs memory resolution = _validResolution();
    bytes memory response = _response(resolution);
    vm.warp((uint256(resolution.day) + 1) * SECONDS_PER_DAY + DAY_BOUNDARY_GRACE + 1);

    vm.expectRevert(
      abi.encodeWithSelector(Errors.AccountRegistry__StaleProof.selector, resolution.day, resolution.day + 1)
    );
    registry.resolveWithProof(response, abi.encode(NAME_HASH));
  }

  // Yesterday's proof still resolves within the grace window just after midnight.
  function test_resolveWithProof_acceptsYesterdayWithinGrace() public {
    AccountRegistry.ResolutionPublicInputs memory resolution = _validResolution();
    vm.warp((uint256(resolution.day) + 1) * SECONDS_PER_DAY + DAY_BOUNDARY_GRACE - 1);

    registry.resolveWithProof(_response(resolution), abi.encode(NAME_HASH));
  }

  // Tomorrow's proof resolves within the grace window just before midnight.
  function test_resolveWithProof_acceptsTomorrowWithinGrace() public {
    AccountRegistry.ResolutionPublicInputs memory resolution = _validResolution();
    resolution.day += 1;
    vm.warp(uint256(resolution.day) * SECONDS_PER_DAY - DAY_BOUNDARY_GRACE);

    registry.resolveWithProof(_response(resolution), abi.encode(NAME_HASH));
  }

  function test_resolveWithProof_revertsOnUserKeyXMismatch() public {
    AccountRegistry.ResolutionPublicInputs memory resolution = _validResolution();
    resolution.userPublicKey.x ^= 1;
    bytes memory response = _response(resolution);

    vm.expectRevert(Errors.AccountRegistry__UserRecordMismatch.selector);
    registry.resolveWithProof(response, abi.encode(NAME_HASH));
  }

  function test_resolveWithProof_revertsOnUserKeyYMismatch() public {
    AccountRegistry.ResolutionPublicInputs memory resolution = _validResolution();
    resolution.userPublicKey.y ^= 1;
    bytes memory response = _response(resolution);

    vm.expectRevert(Errors.AccountRegistry__UserRecordMismatch.selector);
    registry.resolveWithProof(response, abi.encode(NAME_HASH));
  }

  function test_resolveWithProof_revertsOnResolverKeyMismatch() public {
    AccountRegistry.ResolutionPublicInputs memory resolution = _validResolution();
    resolution.resolverPublicKey.y ^= 1;
    bytes memory response = _response(resolution);

    vm.expectRevert(Errors.AccountRegistry__ResolverRecordMismatch.selector);
    registry.resolveWithProof(response, abi.encode(NAME_HASH));
  }

  // Corrupting a single 128-bit limb must surface as a record mismatch
  function test_resolveWithProof_revertsOnTamperedKeyLimb() public {
    bytes32[] memory inputs = _serialize(_validResolution());
    inputs[2] = bytes32(uint256(inputs[2]) ^ 1); // user pk x, high limb

    vm.expectRevert(Errors.AccountRegistry__UserRecordMismatch.selector);
    registry.resolveWithProof(abi.encode(PROOF, inputs, address(0)), abi.encode(NAME_HASH));
  }

  // ---------------------------------------------------------------------------
  // Derivations from the proven salt
  // ---------------------------------------------------------------------------

  // The salt is a scalar tweak on the user's key: `address(pk + salt * G)`. With pk = G the derivation collapses to
  // the well-known address of 2G.
  function test_recoveryAddressMatchesGeneratorMultiples() public {
    AccountRegistry.User memory user2 = _userFixture2();
    user2.stealthPublicKey = AccountRegistry.K1Point(G_X, G_Y);
    _signupUser(userAddr2, user2);

    AccountRegistry.ResolutionPublicInputs memory resolution = _validResolution();
    resolution.userPublicKey = AccountRegistry.K1Point(G_X, G_Y);
    resolution.sharedSecretSalt = bytes32(uint256(1));

    address twoG = 0x2B5AD5c4795c026514f8317c7a215E218DcCD6cF;
    address expected = registry.predictSIPA(
      _commitmentFor(resolution.sharedSecretSalt, user2.l2Address),
      twoG,
      ROLLUP_VERSION,
      address(depositPool),
      address(depositFeeStore),
      true
    );
    bytes memory result =
      registry.resolveWithProof(abi.encode(PROOF, _serialize(resolution), expected), abi.encode(NAME_HASH_2));
    assertEq(abi.decode(result, (address)), expected);
  }

  // The commitment binds the recipient read from storage, so an L2-address rotation between the gateway's
  // prediction and the callback moves the SIPA instead of silently paying the old recipient.
  function test_resolveWithProof_revertsWhenL2AddressRotatedAfterPrediction() public {
    AccountRegistry.ResolutionPublicInputs memory resolution = _validResolution();
    bytes memory response = _response(resolution);

    bytes32 newL2Address = keccak256("alice-moved-l2");
    vm.prank(userAddr);
    registry.updateUserL2Address(newL2Address, ROLLUP_VERSION);

    address predicted = _sipaWith(ROLLUP_VERSION, address(depositPool), address(depositFeeStore));
    address live = registry.predictSIPA(
      _commitmentFor(FIXTURE_SHARED_SECRET_SALT, newL2Address),
      FIXTURE_RECOVERY_ADDRESS,
      ROLLUP_VERSION,
      address(depositPool),
      address(depositFeeStore),
      true
    );
    vm.expectRevert(abi.encodeWithSelector(Errors.AccountRegistry__SIPAMismatch.selector, predicted, live));
    registry.resolveWithProof(response, abi.encode(NAME_HASH));
  }

  // ---------------------------------------------------------------------------
  // Expected-SIPA binding: registry state moving between the gateway's prediction and the callback
  // must revert instead of silently returning an address the gateway's watcher never scans.
  // ---------------------------------------------------------------------------

  function test_resolveWithProof_revertsWhenDepositPoolRotatedAfterPrediction() public {
    AccountRegistry.ResolutionPublicInputs memory resolution = _validResolution();
    bytes memory response = _response(resolution);

    MockDepositPool newPool = new MockDepositPool(ROLLUP_VERSION);
    vm.prank(resolverAddr);
    registry.updateResolverDepositPool(newPool);

    address predicted = _sipaWith(ROLLUP_VERSION, address(depositPool), address(depositFeeStore));
    address live = _sipaWith(ROLLUP_VERSION, address(newPool), address(depositFeeStore));
    vm.expectRevert(abi.encodeWithSelector(Errors.AccountRegistry__SIPAMismatch.selector, predicted, live));
    registry.resolveWithProof(response, abi.encode(NAME_HASH));
  }

  function test_resolveWithProof_revertsWhenDepositFeeStoreRotatedAfterPrediction() public {
    AccountRegistry.ResolutionPublicInputs memory resolution = _validResolution();
    bytes memory response = _response(resolution);

    DepositFeeStore newFeeStore = new DepositFeeStore();
    vm.prank(resolverAddr);
    registry.updateResolverDepositFeeStore(newFeeStore);

    address predicted = _sipaWith(ROLLUP_VERSION, address(depositPool), address(depositFeeStore));
    address live = _sipaWith(ROLLUP_VERSION, address(depositPool), address(newFeeStore));
    vm.expectRevert(abi.encodeWithSelector(Errors.AccountRegistry__SIPAMismatch.selector, predicted, live));
    registry.resolveWithProof(response, abi.encode(NAME_HASH));
  }

  function test_resolveWithProof_revertsWhenRollupVersionChangedAfterPrediction() public {
    AccountRegistry.ResolutionPublicInputs memory resolution = _validResolution();
    bytes memory response = _response(resolution);

    // Coordinated migration: pool and user move to the new version together, so the live
    // rollup-version check passes and only the expected-SIPA check catches the drift.
    depositPool.setRollupVersion(ROLLUP_VERSION + 1);
    vm.prank(userAddr);
    registry.updateUserL2Address(USER_L2_ADDRESS, ROLLUP_VERSION + 1);

    address predicted = _sipaWith(ROLLUP_VERSION, address(depositPool), address(depositFeeStore));
    address live = _sipaWith(ROLLUP_VERSION + 1, address(depositPool), address(depositFeeStore));
    vm.expectRevert(abi.encodeWithSelector(Errors.AccountRegistry__SIPAMismatch.selector, predicted, live));
    registry.resolveWithProof(response, abi.encode(NAME_HASH));
  }

  // A tampered expected SIPA can only force a revert, never redirect the returned address.
  function test_resolveWithProof_revertsOnTamperedExpectedSIPA() public {
    AccountRegistry.ResolutionPublicInputs memory resolution = _validResolution();
    address live = _sipaWith(ROLLUP_VERSION, address(depositPool), address(depositFeeStore));
    address tampered = makeAddr("tampered");

    vm.expectRevert(abi.encodeWithSelector(Errors.AccountRegistry__SIPAMismatch.selector, tampered, live));
    registry.resolveWithProof(_response(resolution, tampered), abi.encode(NAME_HASH));
  }
}
