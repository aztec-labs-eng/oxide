// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {AccountRegistry} from "@periphery/AccountRegistry.sol";
import {AccountRegistryTestBase} from "./AccountRegistryTestBase.sol";
import {Errors} from "@periphery/Errors.sol";

/// Two-step CCIP challenge flow (test instrumentation): resolvers with a challenge URL send clients through a
/// challenge lookup whose callback burns `challengeHashRounds` keccaks before re-reverting into the proof lookup.
contract ChallengeResolutionTest is AccountRegistryTestBase {
  string internal constant CHALLENGE_URL = "https://gateway.example.com/challenge/{sender}/{data}.json";

  // DNS-encoded "alice.oxide.eth"; opaque to the AccountRegistry (only `data` is interpreted).
  bytes internal name = hex"05616c696365056f7869646503657468";
  bytes internal data;

  function setUp() public override {
    super.setUp();
    _signupDefaultResolver();
    _signupDefaultUser();
    data = abi.encodeWithSelector(ADDR_SELECTOR, NAME_HASH);
  }

  function _enableChallenge() internal {
    vm.prank(resolverAddr);
    registry.updateResolverChallengeURL(CHALLENGE_URL);
  }

  /// @dev Strips the 4-byte selector off an ABI-encoded error payload.
  function _stripSelector(bytes memory payload) internal pure returns (bytes memory rest) {
    rest = new bytes(payload.length - 4);
    for (uint256 i = 0; i < rest.length; i++) {
      rest[i] = payload[i + 4];
    }
  }

  /// @dev Calls resolveWithChallenge expecting an OffchainLookup revert, and returns its decoded fields.
  function _callResolveWithChallenge(bytes memory response, bytes memory extraData)
    internal
    view
    returns (string[] memory urls, bytes memory callData, bytes4 callback, bytes memory lookupExtraData)
  {
    try registry.resolveWithChallenge(response, extraData) returns (bytes memory) {
      revert("expected OffchainLookup revert");
    } catch (bytes memory revertData) {
      bytes4 selector;
      // forge-lint: disable-next-line(asm-keccak256)
      assembly {
        selector := mload(add(revertData, 0x20))
      }
      assertEq(selector, AccountRegistry.OffchainLookup.selector, "not an OffchainLookup revert");
      address sender;
      (sender, urls, callData, callback, lookupExtraData) =
        abi.decode(_stripSelector(revertData), (address, string[], bytes, bytes4, bytes));
      assertEq(sender, address(registry));
    }
  }

  // ---------------------------------------------------------------------------
  // Settings
  // ---------------------------------------------------------------------------

  function test_updateResolverChallengeURL_revertsForUnregistered() public {
    address stranger = makeAddr("stranger");
    vm.expectRevert(abi.encodeWithSelector(Errors.AccountRegistry__ResolverNotFound.selector, stranger));
    vm.prank(stranger);
    registry.updateResolverChallengeURL(CHALLENGE_URL);
  }

  function test_updateResolverChallengeURL_setsAndEmits() public {
    vm.expectEmit(address(registry));
    emit AccountRegistry.ResolverChallengeURLChange(resolverAddr, "", CHALLENGE_URL);
    _enableChallenge();
    assertEq(registry.resolverChallengeUrls(resolverAddr), CHALLENGE_URL);

    vm.expectEmit(address(registry));
    emit AccountRegistry.ResolverChallengeURLChange(resolverAddr, CHALLENGE_URL, "");
    vm.prank(resolverAddr);
    registry.updateResolverChallengeURL("");
    assertEq(registry.resolverChallengeUrls(resolverAddr), "");
  }

  function test_setChallengeHashRounds_isPermissionless() public {
    vm.expectEmit(address(registry));
    emit AccountRegistry.ChallengeHashRoundsChange(0, 42);
    vm.prank(makeAddr("anyone"));
    registry.setChallengeHashRounds(42);
    assertEq(registry.challengeHashRounds(), 42);
  }

  // ---------------------------------------------------------------------------
  // resolve (challenge step)
  // ---------------------------------------------------------------------------

  function test_resolve_withoutChallengeUrl_keepsSingleStepLookup() public {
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

  function test_resolve_withChallengeUrl_revertsWithChallengeLookup() public {
    _enableChallenge();

    string[] memory urls = new string[](1);
    urls[0] = CHALLENGE_URL;

    vm.expectRevert(
      abi.encodeWithSelector(
        AccountRegistry.OffchainLookup.selector,
        address(registry),
        urls,
        abi.encodeWithSignature("getChallenge(bytes,bytes)", name, data),
        AccountRegistry.resolveWithChallenge.selector,
        abi.encode(NAME_HASH, name, data)
      )
    );
    registry.resolve(name, data);
  }

  // ---------------------------------------------------------------------------
  // resolveWithChallenge
  // ---------------------------------------------------------------------------

  function test_resolveWithChallenge_hashesAndRevertsIntoProofLookup() public {
    _enableChallenge();
    uint256 rounds = 100;
    registry.setChallengeHashRounds(rounds);

    bytes32 challenge = keccak256("challenge");
    (string[] memory urls, bytes memory callData, bytes4 callback, bytes memory lookupExtraData) =
      _callResolveWithChallenge(abi.encode(challenge), abi.encode(NAME_HASH, name, data));

    // The second lookup targets the resolver's main URL and routes back into resolveWithProof, exactly like the
    // single-step flow.
    assertEq(urls.length, 1);
    assertEq(urls[0], RESOLVER_URL);
    assertEq(callback, AccountRegistry.resolveWithProof.selector);
    assertEq(lookupExtraData, abi.encode(NAME_HASH));

    (bytes memory lookupName, bytes memory lookupData, bytes32 hashed, uint256 gasAtEntry, uint256 gasAfterHashing) =
      abi.decode(_stripSelector(callData), (bytes, bytes, bytes32, uint256, uint256));
    assertEq(lookupName, name);
    assertEq(lookupData, data);

    bytes32 expected = challenge;
    for (uint256 i = 0; i < rounds; i++) {
      expected = keccak256(abi.encodePacked(expected));
    }
    assertEq(hashed, expected, "hash chain mismatch");
    assertGt(gasAtEntry, gasAfterHashing, "hashing must consume gas");

    bytes4 resultSelector;
    // forge-lint: disable-next-line(asm-keccak256)
    assembly {
      resultSelector := mload(add(callData, 0x20))
    }
    assertEq(resultSelector, bytes4(keccak256("resolveWithChallengeResult(bytes,bytes,bytes32,uint256,uint256)")));
  }

  function test_resolveWithChallenge_zeroRounds_passesChallengeThrough() public {
    _enableChallenge();
    bytes32 challenge = keccak256("unhashed");

    (, bytes memory callData,,) = _callResolveWithChallenge(abi.encode(challenge), abi.encode(NAME_HASH, name, data));
    (,, bytes32 hashed,,) = abi.decode(_stripSelector(callData), (bytes, bytes, bytes32, uint256, uint256));
    assertEq(hashed, challenge);
  }

  function test_resolveWithChallenge_revertsOnUnknownName() public {
    bytes32 unknown = keccak256("namehash(unknown.oxide.eth)");
    vm.expectRevert(Errors.AccountRegistry__UserNotFound.selector);
    registry.resolveWithChallenge(abi.encode(bytes32(0)), abi.encode(unknown, name, data));
  }
}
