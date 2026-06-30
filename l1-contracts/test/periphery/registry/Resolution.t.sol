// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IVerifier} from "@aztec/core/interfaces/IVerifier.sol";

import {Registry} from "@periphery/Registry.sol";
import {RegistryTestBase} from "./RegistryTestBase.sol";
import {Errors} from "@periphery/Errors.sol";

contract ResolutionTest is RegistryTestBase {
  uint256 internal constant SECONDS_PER_DAY = 86_400;
  uint256 internal constant DAY_BOUNDARY_GRACE = 30 minutes;

  // Opaque proof bytes: the verifier is mocked, the Registry must pass them through untouched.
  bytes internal constant PROOF = hex"50524f4f46";

  // DNS-encoded "alice.oxide.eth"; opaque to the Registry (only `data` is interpreted).
  bytes internal name = hex"05616c696365056f7869646503657468";
  bytes internal data;

  address internal recoveryAddr;

  function setUp() public override {
    super.setUp();
    _signupDefaultResolver();
    _signupDefaultUser();
    data = abi.encodeWithSelector(ADDR_SELECTOR, NAME_HASH);
    recoveryAddr = makeAddr("recovery");
  }

  // ---------------------------------------------------------------------------
  // Public-inputs serialization (mirrors the resolver circuit's layout)
  // ---------------------------------------------------------------------------

  function _writeK1(bytes32[] memory inputs, uint256 offset, Registry.K1Point memory point) internal pure {
    inputs[offset] = bytes32(point.x & type(uint128).max);
    inputs[offset + 1] = bytes32(point.x >> 128);
    inputs[offset + 2] = bytes32(point.y & type(uint128).max);
    inputs[offset + 3] = bytes32(point.y >> 128);
  }

  function _serialize(Registry.ResolutionPublicInputs memory resolution) internal pure returns (bytes32[] memory) {
    bytes32[] memory inputs = new bytes32[](12);
    inputs[0] = resolution.recipientHash;
    inputs[1] = bytes32(uint256(uint160(resolution.recoveryAddress)));
    _writeK1(inputs, 2, resolution.userPublicKey);
    inputs[6] = resolution.userL2Address;
    _writeK1(inputs, 7, resolution.resolverPublicKey);
    inputs[11] = bytes32(uint256(resolution.day));
    return inputs;
  }

  /// @dev Public inputs matching the canonical user + resolver records, dated today.
  function _validResolution() internal view returns (Registry.ResolutionPublicInputs memory resolution) {
    resolution.recipientHash = keccak256("recipient-hash");
    resolution.recoveryAddress = recoveryAddr;
    resolution.userPublicKey = Registry.K1Point(USER_STEALTH_X, USER_STEALTH_Y);
    resolution.userL2Address = USER_L2_ADDRESS;
    resolution.resolverPublicKey = Registry.K1Point(RESOLVER_STEALTH_X, RESOLVER_STEALTH_Y);
    // The warped test timestamp keeps the day count well inside uint32.
    // forge-lint: disable-next-line(unsafe-typecast)
    resolution.day = uint32(block.timestamp / SECONDS_PER_DAY);
  }

  function _response(Registry.ResolutionPublicInputs memory resolution) internal pure returns (bytes memory) {
    return abi.encode(PROOF, _serialize(resolution));
  }

  // ---------------------------------------------------------------------------
  // resolve (EIP-3668 OffchainLookup)
  // ---------------------------------------------------------------------------

  // The lookup must point the client at the user's resolver gateway and route the answer back to
  // resolveWithProof with the nameHash as extraData.
  function test_resolve_revertsWithOffchainLookupPayload() public {
    string[] memory urls = new string[](1);
    urls[0] = RESOLVER_URL;
    bytes memory callData = abi.encodeWithSelector(Registry.resolve.selector, name, data);

    vm.expectRevert(
      abi.encodeWithSelector(
        Registry.OffchainLookup.selector,
        address(registry),
        urls,
        callData,
        Registry.resolveWithProof.selector,
        abi.encode(NAME_HASH)
      )
    );
    registry.resolve(name, data);
  }

  function test_resolve_revertsOnUnknownName() public {
    vm.expectRevert(Errors.Registry__UserNotFound.selector);
    registry.resolve(name, abi.encodeWithSelector(ADDR_SELECTOR, keccak256("namehash(unknown.oxide.eth)")));
  }

  // Signup does not require the user's resolver to be registered; resolution is where that gap
  // surfaces. Pinned intentionally; see audit notes.
  function test_resolve_revertsOnUnregisteredResolver() public {
    address ghost = makeAddr("ghostResolver");
    Registry.User memory user2 = _userFixture2();
    user2.resolver = ghost;
    _signupUser(userAddr2, user2);

    vm.expectRevert(abi.encodeWithSelector(Errors.Registry__ResolverNotFound.selector, ghost));
    registry.resolve(name, abi.encodeWithSelector(ADDR_SELECTOR, NAME_HASH_2));
  }

  function test_resolve_revertsOnRollupVersionMismatch() public {
    depositPool.setRollupVersion(ROLLUP_VERSION + 1);

    vm.expectRevert(
      abi.encodeWithSelector(Errors.Registry__RollupVersionMismatch.selector, ROLLUP_VERSION + 1, ROLLUP_VERSION)
    );
    registry.resolve(name, data);
  }

  function testFuzz_resolve_revertsOnShortData(uint256 length) public {
    length = bound(length, 0, 35);
    vm.expectRevert(Errors.Registry__MalformedResolveData.selector);
    registry.resolve(name, new bytes(length));
  }

  function testFuzz_resolve_revertsOnLongData(uint256 length) public {
    length = bound(length, 37, 1000);
    vm.expectRevert(Errors.Registry__MalformedResolveData.selector);
    registry.resolve(name, new bytes(length));
  }

  function testFuzz_resolve_revertsOnUnsupportedSelector(bytes4 selector) public {
    vm.assume(selector != ADDR_SELECTOR);
    vm.expectRevert(abi.encodeWithSelector(Errors.Registry__UnsupportedResolverFunction.selector, selector));
    registry.resolve(name, abi.encodeWithSelector(selector, NAME_HASH));
  }

  // ---------------------------------------------------------------------------
  // resolveWithProof
  // ---------------------------------------------------------------------------

  function test_resolveWithProof_returnsDeterministicDepositAddress() public {
    Registry.ResolutionPublicInputs memory resolution = _validResolution();

    // The Registry must forward the gateway's proof and public inputs to the verifier verbatim.
    vm.expectCall(address(verifier), abi.encodeCall(IVerifier.verify, (PROOF, _serialize(resolution))));
    bytes memory result = registry.resolveWithProof(_response(resolution), abi.encode(NAME_HASH));
    address depositAddr = abi.decode(result, (address));

    assertEq(
      depositAddr,
      registry.predictDepositAddress(
        resolution.recipientHash, recoveryAddr, ROLLUP_VERSION, address(depositPool), address(depositFeeStore)
      )
    );

    // The returned address is where the deposit actually lands.
    assertEq(
      registry.deployDeposit(
        resolution.recipientHash, recoveryAddr, ROLLUP_VERSION, address(depositPool), address(depositFeeStore)
      ),
      depositAddr
    );
  }

  function test_resolveWithProof_revertsOnUnknownName() public {
    vm.expectRevert(Errors.Registry__UserNotFound.selector);
    registry.resolveWithProof(_response(_validResolution()), abi.encode(keccak256("namehash(unknown.oxide.eth)")));
  }

  function test_resolveWithProof_revertsOnRollupVersionMismatch() public {
    depositPool.setRollupVersion(ROLLUP_VERSION + 1);

    vm.expectRevert(
      abi.encodeWithSelector(Errors.Registry__RollupVersionMismatch.selector, ROLLUP_VERSION + 1, ROLLUP_VERSION)
    );
    registry.resolveWithProof(_response(_validResolution()), abi.encode(NAME_HASH));
  }

  function test_resolveWithProof_revertsOnInvalidProof() public {
    verifier.setResult(false);

    vm.expectRevert(Errors.Registry__InvalidProof.selector);
    registry.resolveWithProof(_response(_validResolution()), abi.encode(NAME_HASH));
  }

  function testFuzz_resolveWithProof_revertsOnWrongDay(uint32 day) public {
    // forge-lint: disable-next-line(unsafe-typecast)
    uint32 currentDay = uint32(block.timestamp / SECONDS_PER_DAY);
    vm.assume(day != currentDay);

    Registry.ResolutionPublicInputs memory resolution = _validResolution();
    resolution.day = day;

    vm.expectRevert(abi.encodeWithSelector(Errors.Registry__StaleProof.selector, day, currentDay));
    registry.resolveWithProof(_response(resolution), abi.encode(NAME_HASH));
  }

  // A proof valid today must die once the grace window past midnight has elapsed.
  function test_resolveWithProof_revertsAfterGraceWindow() public {
    Registry.ResolutionPublicInputs memory resolution = _validResolution();
    vm.warp((uint256(resolution.day) + 1) * SECONDS_PER_DAY + DAY_BOUNDARY_GRACE + 1);

    vm.expectRevert(abi.encodeWithSelector(Errors.Registry__StaleProof.selector, resolution.day, resolution.day + 1));
    registry.resolveWithProof(_response(resolution), abi.encode(NAME_HASH));
  }

  // Yesterday's proof still resolves within the grace window just after midnight.
  function test_resolveWithProof_acceptsYesterdayWithinGrace() public {
    Registry.ResolutionPublicInputs memory resolution = _validResolution();
    vm.warp((uint256(resolution.day) + 1) * SECONDS_PER_DAY + DAY_BOUNDARY_GRACE - 1);

    registry.resolveWithProof(_response(resolution), abi.encode(NAME_HASH));
  }

  // Tomorrow's proof resolves within the grace window just before midnight.
  function test_resolveWithProof_acceptsTomorrowWithinGrace() public {
    Registry.ResolutionPublicInputs memory resolution = _validResolution();
    resolution.day += 1;
    vm.warp(uint256(resolution.day) * SECONDS_PER_DAY - DAY_BOUNDARY_GRACE);

    registry.resolveWithProof(_response(resolution), abi.encode(NAME_HASH));
  }

  function test_resolveWithProof_revertsOnUserKeyXMismatch() public {
    Registry.ResolutionPublicInputs memory resolution = _validResolution();
    resolution.userPublicKey.x ^= 1;

    vm.expectRevert(Errors.Registry__UserRecordMismatch.selector);
    registry.resolveWithProof(_response(resolution), abi.encode(NAME_HASH));
  }

  function test_resolveWithProof_revertsOnUserKeyYMismatch() public {
    Registry.ResolutionPublicInputs memory resolution = _validResolution();
    resolution.userPublicKey.y ^= 1;

    vm.expectRevert(Errors.Registry__UserRecordMismatch.selector);
    registry.resolveWithProof(_response(resolution), abi.encode(NAME_HASH));
  }

  function test_resolveWithProof_revertsOnL2AddressMismatch() public {
    Registry.ResolutionPublicInputs memory resolution = _validResolution();
    resolution.userL2Address = keccak256("someone-elses-l2");

    vm.expectRevert(Errors.Registry__UserRecordMismatch.selector);
    registry.resolveWithProof(_response(resolution), abi.encode(NAME_HASH));
  }

  function test_resolveWithProof_revertsOnResolverKeyMismatch() public {
    Registry.ResolutionPublicInputs memory resolution = _validResolution();
    resolution.resolverPublicKey.y ^= 1;

    vm.expectRevert(Errors.Registry__ResolverRecordMismatch.selector);
    registry.resolveWithProof(_response(resolution), abi.encode(NAME_HASH));
  }

  // Corrupting a single 128-bit limb must surface as a record mismatch
  function test_resolveWithProof_revertsOnTamperedKeyLimb() public {
    bytes32[] memory inputs = _serialize(_validResolution());
    inputs[3] = bytes32(uint256(inputs[3]) ^ 1); // user pk x, high limb

    vm.expectRevert(Errors.Registry__UserRecordMismatch.selector);
    registry.resolveWithProof(abi.encode(PROOF, inputs), abi.encode(NAME_HASH));
  }
}
