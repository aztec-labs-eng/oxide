// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {DepositFeeStore} from "@periphery/DepositFeeStore.sol";
import {IDepositFeeStore} from "@periphery/interfaces/IDepositFeeStore.sol";
import {IDepositPool} from "@periphery/interfaces/IDepositPool.sol";
import {AccountRegistry} from "@periphery/AccountRegistry.sol";
import {MockDepositPool} from "./mocks/MockDepositPool.sol";
import {AccountRegistryTestBase} from "./AccountRegistryTestBase.sol";
import {Errors} from "@periphery/Errors.sol";

contract ResolverManagementTest is AccountRegistryTestBase {
  // ---------------------------------------------------------------------------
  // resolverSignup
  // ---------------------------------------------------------------------------

  function test_resolverSignup_storesRecordKeyedBySender() public {
    _signupDefaultResolver();

    AccountRegistry.Resolver memory stored = registry.getResolver(resolverAddr);
    assertEq(stored.url, RESOLVER_URL);
    assertEq(address(stored.depositPool), address(depositPool));
    assertEq(address(stored.depositFeeStore), address(depositFeeStore));
    assertEq(stored.stealthPublicKey.x, RESOLVER_STEALTH_X);
    assertEq(stored.stealthPublicKey.y, RESOLVER_STEALTH_Y);
    assertEq(stored.l2Address, RESOLVER_L2_ADDRESS);

    // Records are keyed strictly by msg.sender; other addresses are untouched.
    assertEq(bytes(registry.getResolver(makeAddr("other")).url).length, 0);
  }

  function test_resolverSignup_emitsAllCreationEvents() public {
    AccountRegistry.Resolver memory resolver = _resolverFixture();

    vm.expectEmit(address(registry));
    emit AccountRegistry.ResolverSignup(resolverAddr);
    vm.expectEmit(address(registry));
    emit AccountRegistry.ResolverL2AddressChange(resolverAddr, 0, RESOLVER_L2_ADDRESS);
    vm.expectEmit(address(registry));
    emit AccountRegistry.ResolverURLChange(resolverAddr, "", RESOLVER_URL);
    vm.expectEmit(address(registry));
    emit AccountRegistry.ResolverDepositPoolChange(resolverAddr, IDepositPool(address(0)), depositPool);
    vm.expectEmit(address(registry));
    emit AccountRegistry.ResolverDepositFeeStoreChange(resolverAddr, IDepositFeeStore(address(0)), depositFeeStore);
    vm.expectEmit(address(registry));
    emit AccountRegistry.ResolverStealthPublicKeyChange(
      resolverAddr, AccountRegistry.K1Point(0, 0), resolver.stealthPublicKey
    );

    vm.prank(resolverAddr);
    registry.resolverSignup(resolver);
  }

  function test_resolverSignup_twoSendersDoNotCollide() public {
    _signupDefaultResolver();

    address second = makeAddr("secondResolver");
    AccountRegistry.Resolver memory resolver = _resolverFixture();
    resolver.url = "https://second.example.com";
    vm.prank(second);
    registry.resolverSignup(resolver);

    assertEq(registry.getResolver(resolverAddr).url, RESOLVER_URL);
    assertEq(registry.getResolver(second).url, "https://second.example.com");
  }

  function test_getResolvers_returnsRegisteredResolversInSignupOrder() public {
    address[] memory empty = registry.getResolvers();
    assertEq(empty.length, 0);

    _signupDefaultResolver();

    address second = makeAddr("secondResolver");
    AccountRegistry.Resolver memory resolver = _resolverFixture();
    resolver.url = "https://second.example.com";
    vm.prank(second);
    registry.resolverSignup(resolver);

    address[] memory registered = registry.getResolvers();
    assertEq(registered.length, 2);
    assertEq(registered[0], resolverAddr);
    assertEq(registered[1], second);
  }

  function test_resolverSignup_revertsOnEmptyURL() public {
    AccountRegistry.Resolver memory resolver = _resolverFixture();
    resolver.url = "";

    vm.prank(resolverAddr);
    vm.expectRevert(Errors.AccountRegistry__EmptyResolverURL.selector);
    registry.resolverSignup(resolver);
  }

  function test_resolverSignup_revertsIfAlreadyRegistered() public {
    _signupDefaultResolver();

    vm.prank(resolverAddr);
    vm.expectRevert(abi.encodeWithSelector(Errors.AccountRegistry__ResolverAlreadyExists.selector, resolverAddr));
    registry.resolverSignup(_resolverFixture());
  }

  // Full coverage of the stealth-key constraint lives in UserUpdates.t.sol; resolver records share the same validator.
  function test_resolverSignup_revertsOnOffCurveStealthKey() public {
    AccountRegistry.Resolver memory resolver = _resolverFixture();
    resolver.stealthPublicKey = AccountRegistry.K1Point(5, G_Y);

    vm.prank(resolverAddr);
    vm.expectRevert(Errors.AccountRegistry__InvalidPublicKey.selector);
    registry.resolverSignup(resolver);
  }

  function test_resolverSignup_revertsOnEmptyDepositPool() public {
    AccountRegistry.Resolver memory resolver = _resolverFixture();
    resolver.depositPool = IDepositPool(address(0));

    vm.prank(resolverAddr);
    vm.expectRevert(Errors.AccountRegistry__EmptyDepositPool.selector);
    registry.resolverSignup(resolver);
  }

  function test_resolverSignup_revertsOnEmptyDepositFeeStore() public {
    AccountRegistry.Resolver memory resolver = _resolverFixture();
    resolver.depositFeeStore = IDepositFeeStore(address(0));

    vm.prank(resolverAddr);
    vm.expectRevert(Errors.AccountRegistry__EmptyDepositFeeStore.selector);
    registry.resolverSignup(resolver);
  }

  function test_resolverSignup_revertsOnEmptyL2Address() public {
    AccountRegistry.Resolver memory resolver = _resolverFixture();
    resolver.l2Address = bytes32(0);

    vm.prank(resolverAddr);
    vm.expectRevert(Errors.AccountRegistry__EmptyResolverL2Address.selector);
    registry.resolverSignup(resolver);
  }

  // ---------------------------------------------------------------------------
  // Updates (all gated by onlyRegisteredResolver on msg.sender)
  // ---------------------------------------------------------------------------

  function test_updateURL_updatesStateAndEmits() public {
    _signupDefaultResolver();

    vm.expectEmit(address(registry));
    emit AccountRegistry.ResolverURLChange(resolverAddr, RESOLVER_URL, "https://new.example.com");
    vm.prank(resolverAddr);
    registry.updateResolverURL("https://new.example.com");

    assertEq(registry.getResolver(resolverAddr).url, "https://new.example.com");
  }

  function test_updateURL_revertsIfNotRegistered() public {
    vm.prank(resolverAddr);
    vm.expectRevert(abi.encodeWithSelector(Errors.AccountRegistry__ResolverNotFound.selector, resolverAddr));
    registry.updateResolverURL("https://new.example.com");
  }

  function test_updateURL_revertsOnEmptyURL() public {
    _signupDefaultResolver();

    vm.prank(resolverAddr);
    vm.expectRevert(Errors.AccountRegistry__EmptyResolverURL.selector);
    registry.updateResolverURL("");
  }

  function test_updateL2Address_updatesStateAndEmits() public {
    _signupDefaultResolver();
    bytes32 newL2Address = keccak256("resolver-l2-address-2");

    vm.expectEmit(address(registry));
    emit AccountRegistry.ResolverL2AddressChange(resolverAddr, RESOLVER_L2_ADDRESS, newL2Address);
    vm.prank(resolverAddr);
    registry.updateResolverL2Address(newL2Address);

    assertEq(registry.getResolver(resolverAddr).l2Address, newL2Address);
  }

  function test_updateL2Address_revertsIfNotRegistered() public {
    vm.prank(resolverAddr);
    vm.expectRevert(abi.encodeWithSelector(Errors.AccountRegistry__ResolverNotFound.selector, resolverAddr));
    registry.updateResolverL2Address(RESOLVER_L2_ADDRESS);
  }

  function test_updateL2Address_revertsOnEmptyL2Address() public {
    _signupDefaultResolver();

    vm.prank(resolverAddr);
    vm.expectRevert(Errors.AccountRegistry__EmptyResolverL2Address.selector);
    registry.updateResolverL2Address(bytes32(0));
  }

  function test_updateDepositPool_updatesStateAndEmits() public {
    _signupDefaultResolver();
    MockDepositPool newPool = new MockDepositPool(ROLLUP_VERSION + 1);

    vm.expectEmit(address(registry));
    emit AccountRegistry.ResolverDepositPoolChange(resolverAddr, depositPool, newPool);
    vm.prank(resolverAddr);
    registry.updateResolverDepositPool(newPool);

    assertEq(address(registry.getResolver(resolverAddr).depositPool), address(newPool));
  }

  function test_updateDepositPool_revertsIfNotRegistered() public {
    vm.prank(resolverAddr);
    vm.expectRevert(abi.encodeWithSelector(Errors.AccountRegistry__ResolverNotFound.selector, resolverAddr));
    registry.updateResolverDepositPool(depositPool);
  }

  function test_updateDepositPool_revertsOnEmptyPool() public {
    _signupDefaultResolver();

    vm.prank(resolverAddr);
    vm.expectRevert(Errors.AccountRegistry__EmptyDepositPool.selector);
    registry.updateResolverDepositPool(IDepositPool(address(0)));
  }

  function test_updateDepositFeeStore_updatesStateAndEmits() public {
    _signupDefaultResolver();
    DepositFeeStore newStore = new DepositFeeStore();

    vm.expectEmit(address(registry));
    emit AccountRegistry.ResolverDepositFeeStoreChange(resolverAddr, depositFeeStore, newStore);
    vm.prank(resolverAddr);
    registry.updateResolverDepositFeeStore(newStore);

    assertEq(address(registry.getResolver(resolverAddr).depositFeeStore), address(newStore));
  }

  function test_updateDepositFeeStore_revertsIfNotRegistered() public {
    vm.prank(resolverAddr);
    vm.expectRevert(abi.encodeWithSelector(Errors.AccountRegistry__ResolverNotFound.selector, resolverAddr));
    registry.updateResolverDepositFeeStore(depositFeeStore);
  }

  function test_updateDepositFeeStore_revertsOnEmptyStore() public {
    _signupDefaultResolver();

    vm.prank(resolverAddr);
    vm.expectRevert(Errors.AccountRegistry__EmptyDepositFeeStore.selector);
    registry.updateResolverDepositFeeStore(IDepositFeeStore(address(0)));
  }

  function test_updateStealthPublicKey_updatesStateAndEmits() public {
    _signupDefaultResolver();
    AccountRegistry.K1Point memory oldKey = AccountRegistry.K1Point(RESOLVER_STEALTH_X, RESOLVER_STEALTH_Y);
    AccountRegistry.K1Point memory newKey = AccountRegistry.K1Point(G_X, G_Y);

    vm.expectEmit(address(registry));
    emit AccountRegistry.ResolverStealthPublicKeyChange(resolverAddr, oldKey, newKey);
    vm.prank(resolverAddr);
    registry.updateResolverStealthPublicKey(newKey);

    assertEq(registry.getResolver(resolverAddr).stealthPublicKey.x, newKey.x);
    assertEq(registry.getResolver(resolverAddr).stealthPublicKey.y, newKey.y);
  }

  function test_updateStealthPublicKey_revertsOnOffCurveKey() public {
    _signupDefaultResolver();

    vm.prank(resolverAddr);
    vm.expectRevert(Errors.AccountRegistry__InvalidPublicKey.selector);
    registry.updateResolverStealthPublicKey(AccountRegistry.K1Point(5, G_Y));
  }

  function test_updateStealthPublicKey_revertsIfNotRegistered() public {
    vm.prank(resolverAddr);
    vm.expectRevert(abi.encodeWithSelector(Errors.AccountRegistry__ResolverNotFound.selector, resolverAddr));
    registry.updateResolverStealthPublicKey(AccountRegistry.K1Point(G_X, G_Y));
  }
}
