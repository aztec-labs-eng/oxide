// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IDepositPool} from "../../src/deposit/IDepositPool.sol";
import {Registry} from "../../src/registry/Registry.sol";
import {MockDepositPool} from "./mocks/MockDepositPool.sol";
import {RegistryTestBase} from "./RegistryTestBase.sol";

contract ResolverManagementTest is RegistryTestBase {
  // ---------------------------------------------------------------------------
  // resolverSignup
  // ---------------------------------------------------------------------------

  function test_resolverSignup_storesRecordKeyedBySender() public {
    _signupDefaultResolver();

    Registry.Resolver memory stored = registry.getResolver(resolverAddr);
    assertEq(stored.url, RESOLVER_URL);
    assertEq(address(stored.depositPool), address(depositPool));
    assertEq(stored.subsidyManager, subsidyManager);
    assertEq(stored.stealthPublicKey.x, RESOLVER_STEALTH_X);
    assertEq(stored.stealthPublicKey.y, RESOLVER_STEALTH_Y);

    // Records are keyed strictly by msg.sender; other addresses are untouched.
    assertEq(bytes(registry.getResolver(makeAddr("other")).url).length, 0);
  }

  function test_resolverSignup_emitsAllCreationEvents() public {
    Registry.Resolver memory resolver = _resolverFixture();

    vm.expectEmit(address(registry));
    emit Registry.ResolverSignup(resolverAddr);
    vm.expectEmit(address(registry));
    emit Registry.ResolverURLChange(resolverAddr, "", RESOLVER_URL);
    vm.expectEmit(address(registry));
    emit Registry.ResolverDepositPoolChange(resolverAddr, IDepositPool(address(0)), depositPool);
    vm.expectEmit(address(registry));
    emit Registry.ResolverSubsidyManagerChange(resolverAddr, address(0), subsidyManager);
    vm.expectEmit(address(registry));
    emit Registry.ResolverStealthPublicKeyChange(resolverAddr, Registry.K1Point(0, 0), resolver.stealthPublicKey);

    vm.prank(resolverAddr);
    registry.resolverSignup(resolver);
  }

  function test_resolverSignup_twoSendersDoNotCollide() public {
    _signupDefaultResolver();

    address second = makeAddr("secondResolver");
    Registry.Resolver memory resolver = _resolverFixture();
    resolver.url = "https://second.example.com";
    vm.prank(second);
    registry.resolverSignup(resolver);

    assertEq(registry.getResolver(resolverAddr).url, RESOLVER_URL);
    assertEq(registry.getResolver(second).url, "https://second.example.com");
  }

  function test_resolverSignup_revertsOnEmptyURL() public {
    Registry.Resolver memory resolver = _resolverFixture();
    resolver.url = "";

    vm.prank(resolverAddr);
    vm.expectRevert(Registry.EmptyResolverURL.selector);
    registry.resolverSignup(resolver);
  }

  function test_resolverSignup_revertsIfAlreadyRegistered() public {
    _signupDefaultResolver();

    vm.prank(resolverAddr);
    vm.expectRevert(abi.encodeWithSelector(Registry.ResolverAlreadyExists.selector, resolverAddr));
    registry.resolverSignup(_resolverFixture());
  }

  function test_resolverSignup_revertsOnEmptyDepositPool() public {
    Registry.Resolver memory resolver = _resolverFixture();
    resolver.depositPool = IDepositPool(address(0));

    vm.prank(resolverAddr);
    vm.expectRevert(Registry.EmptyDepositPool.selector);
    registry.resolverSignup(resolver);
  }

  function test_resolverSignup_revertsOnEmptySubsidyManager() public {
    Registry.Resolver memory resolver = _resolverFixture();
    resolver.subsidyManager = address(0);

    vm.prank(resolverAddr);
    vm.expectRevert(Registry.EmptySubsidyManager.selector);
    registry.resolverSignup(resolver);
  }

  // ---------------------------------------------------------------------------
  // Updates (all gated by onlyRegisteredResolver on msg.sender)
  // ---------------------------------------------------------------------------

  function test_updateURL_updatesStateAndEmits() public {
    _signupDefaultResolver();

    vm.expectEmit(address(registry));
    emit Registry.ResolverURLChange(resolverAddr, RESOLVER_URL, "https://new.example.com");
    vm.prank(resolverAddr);
    registry.updateResolverURL("https://new.example.com");

    assertEq(registry.getResolver(resolverAddr).url, "https://new.example.com");
  }

  function test_updateURL_revertsIfNotRegistered() public {
    vm.prank(resolverAddr);
    vm.expectRevert(abi.encodeWithSelector(Registry.ResolverNotFound.selector, resolverAddr));
    registry.updateResolverURL("https://new.example.com");
  }

  function test_updateURL_revertsOnEmptyURL() public {
    _signupDefaultResolver();

    vm.prank(resolverAddr);
    vm.expectRevert(Registry.EmptyResolverURL.selector);
    registry.updateResolverURL("");
  }

  function test_updateDepositPool_updatesStateAndEmits() public {
    _signupDefaultResolver();
    MockDepositPool newPool = new MockDepositPool(ROLLUP_VERSION + 1);

    vm.expectEmit(address(registry));
    emit Registry.ResolverDepositPoolChange(resolverAddr, depositPool, newPool);
    vm.prank(resolverAddr);
    registry.updateResolverDepositPool(newPool);

    assertEq(address(registry.getResolver(resolverAddr).depositPool), address(newPool));
  }

  function test_updateDepositPool_revertsIfNotRegistered() public {
    vm.prank(resolverAddr);
    vm.expectRevert(abi.encodeWithSelector(Registry.ResolverNotFound.selector, resolverAddr));
    registry.updateResolverDepositPool(depositPool);
  }

  function test_updateDepositPool_revertsOnEmptyPool() public {
    _signupDefaultResolver();

    vm.prank(resolverAddr);
    vm.expectRevert(Registry.EmptyDepositPool.selector);
    registry.updateResolverDepositPool(IDepositPool(address(0)));
  }

  function test_updateSubsidyManager_updatesStateAndEmits() public {
    _signupDefaultResolver();
    address newManager = makeAddr("newSubsidyManager");

    vm.expectEmit(address(registry));
    emit Registry.ResolverSubsidyManagerChange(resolverAddr, subsidyManager, newManager);
    vm.prank(resolverAddr);
    registry.updateResolverSubsidyManager(newManager);

    assertEq(registry.getResolver(resolverAddr).subsidyManager, newManager);
  }

  function test_updateSubsidyManager_revertsIfNotRegistered() public {
    vm.prank(resolverAddr);
    vm.expectRevert(abi.encodeWithSelector(Registry.ResolverNotFound.selector, resolverAddr));
    registry.updateResolverSubsidyManager(makeAddr("newSubsidyManager"));
  }

  function test_updateSubsidyManager_revertsOnEmptyManager() public {
    _signupDefaultResolver();

    vm.prank(resolverAddr);
    vm.expectRevert(Registry.EmptySubsidyManager.selector);
    registry.updateResolverSubsidyManager(address(0));
  }

  function test_updateStealthPublicKey_updatesStateAndEmits() public {
    _signupDefaultResolver();
    Registry.K1Point memory oldKey = Registry.K1Point(RESOLVER_STEALTH_X, RESOLVER_STEALTH_Y);
    Registry.K1Point memory newKey = Registry.K1Point(uint256(keccak256("new-rx")), uint256(keccak256("new-ry")));

    vm.expectEmit(address(registry));
    emit Registry.ResolverStealthPublicKeyChange(resolverAddr, oldKey, newKey);
    vm.prank(resolverAddr);
    registry.updateResolverStealthPublicKey(newKey);

    assertEq(registry.getResolver(resolverAddr).stealthPublicKey.x, newKey.x);
    assertEq(registry.getResolver(resolverAddr).stealthPublicKey.y, newKey.y);
  }

  function test_updateStealthPublicKey_revertsIfNotRegistered() public {
    vm.prank(resolverAddr);
    vm.expectRevert(abi.encodeWithSelector(Registry.ResolverNotFound.selector, resolverAddr));
    registry.updateResolverStealthPublicKey(Registry.K1Point(1, 2));
  }
}
