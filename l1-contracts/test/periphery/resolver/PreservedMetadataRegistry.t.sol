// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {RegistriesTestBase} from "@test/periphery/registries/RegistriesTestBase.sol";
import {AccountMetadataRegistry} from "@periphery/AccountMetadataRegistry.sol";
import {Resolver} from "@periphery/Resolver.sol";

/// @notice An `AccountMetadataRegistry` whose `ResolverOperator` carries the extra trailing `depositFeeStore` word
/// that the tuple held before it was dropped. It stands in for a registry a deployment env deployed under the
/// earlier generation and now preserves, so this generation's `Resolver` meets the older return shape.
contract WiderResolverOperatorRegistry {
  struct WiderResolverOperator {
    AccountMetadataRegistry.K1Point publicKey;
    bytes32 l2Address;
    string url;
    address oxidePortal;
    address depositFeeStore;
  }

  mapping(address => WiderResolverOperator) public entries;
  mapping(address => AccountMetadataRegistry.UserRecord) public records;

  function setResolverOperator(address operator, WiderResolverOperator calldata entry) external {
    entries[operator] = entry;
  }

  function setUserRecord(address user, AccountMetadataRegistry.UserRecord calldata record) external {
    records[user] = record;
  }

  function getResolverOperator(address operator) external view returns (WiderResolverOperator memory) {
    return entries[operator];
  }

  function getUserRecord(address user) external view returns (AccountMetadataRegistry.UserRecord memory) {
    return records[user];
  }
}

/// A deployment env that preserves its `NameRegistry` keeps the `AccountMetadataRegistry` the registry already
/// names, so this generation's `Resolver` reads records written under the earlier one. The tuple the earlier
/// registry returns carries one member this generation dropped.
contract PreservedMetadataRegistryTest is RegistriesTestBase {
  bytes internal name = hex"05616c696365056f7869646503657468";
  bytes internal data;
  WiderResolverOperatorRegistry internal preserved;

  function setUp() public override {
    super.setUp();
    data = abi.encodeWithSelector(ADDR_SELECTOR, NAME_HASH);

    preserved = new WiderResolverOperatorRegistry();
    preserved.setResolverOperator(
      resolverOperatorAddr,
      WiderResolverOperatorRegistry.WiderResolverOperator({
        publicKey: AccountMetadataRegistry.K1Point(RESOLVER_OPERATOR_PUBLIC_KEY_X, RESOLVER_OPERATOR_PUBLIC_KEY_Y),
        l2Address: RESOLVER_OPERATOR_L2_ADDRESS,
        url: RESOLVER_OPERATOR_URL,
        oxidePortal: address(depositPool),
        depositFeeStore: makeAddr("depositFeeStore")
      })
    );
    preserved.setUserRecord(userAddr, _recordFixture());

    _claimName(NAME_HASH, userAddr);
    vm.prank(registryOwner);
    nameRegistry.updateAccountMetadataRegistry(address(preserved));
  }

  /// The decision to preserve the registry rests on this: the dropped member is the last of the tuple, so it lands
  /// past every head word this generation reads, and the string offset it follows still resolves.
  function test_resolvesAgainstAPreservedRegistryCarryingTheWiderTuple() public {
    string[] memory urls = new string[](1);
    urls[0] = RESOLVER_OPERATOR_URL;
    vm.expectRevert(
      abi.encodeWithSelector(
        Resolver.OffchainLookup.selector,
        address(resolver),
        urls,
        abi.encodeWithSelector(Resolver.resolve.selector, name, data),
        Resolver.resolveWithProof.selector,
        abi.encode(NAME_HASH)
      )
    );
    resolver.resolve(name, data);
  }
}
