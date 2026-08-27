// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {DepositFeeStore} from "@periphery/DepositFeeStore.sol";
import {IDepositFeeStore} from "@periphery/interfaces/IDepositFeeStore.sol";
import {IDepositPool} from "@periphery/interfaces/IDepositPool.sol";
import {AccountRegistry} from "@periphery/AccountRegistry.sol";
import {MockDepositPool} from "./mocks/MockDepositPool.sol";
import {AccountRegistryTestBase} from "./AccountRegistryTestBase.sol";
import {Errors} from "@periphery/Errors.sol";

contract ResolverOperatorManagementTest is AccountRegistryTestBase {
  // ---------------------------------------------------------------------------
  // resolverOperatorSignup
  // ---------------------------------------------------------------------------

  function test_resolverOperatorSignup_storesRecordKeyedBySender() public {
    _signupDefaultResolverOperator();

    AccountRegistry.ResolverOperator memory stored = registry.getResolverOperator(resolverOperatorAddr);
    assertEq(stored.url, RESOLVER_OPERATOR_URL);
    assertEq(address(stored.depositPool), address(depositPool));
    assertEq(address(stored.depositFeeStore), address(depositFeeStore));
    assertEq(stored.publicKey.x, RESOLVER_OPERATOR_PUBLIC_KEY_X);
    assertEq(stored.publicKey.y, RESOLVER_OPERATOR_PUBLIC_KEY_Y);
    assertEq(stored.l2Address, RESOLVER_OPERATOR_L2_ADDRESS);

    // Records are keyed strictly by msg.sender; other addresses are untouched.
    assertEq(bytes(registry.getResolverOperator(makeAddr("other")).url).length, 0);
  }

  function test_resolverOperatorSignup_emitsAllCreationEvents() public {
    AccountRegistry.ResolverOperator memory resolverOperator = _resolverOperatorFixture();

    vm.expectEmit(address(registry));
    emit AccountRegistry.ResolverOperatorSignup(resolverOperatorAddr);
    vm.expectEmit(address(registry));
    emit AccountRegistry.ResolverOperatorL2AddressChange(resolverOperatorAddr, 0, RESOLVER_OPERATOR_L2_ADDRESS);
    vm.expectEmit(address(registry));
    emit AccountRegistry.ResolverOperatorURLChange(resolverOperatorAddr, "", RESOLVER_OPERATOR_URL);
    vm.expectEmit(address(registry));
    emit AccountRegistry.ResolverOperatorDepositPoolChange(resolverOperatorAddr, IDepositPool(address(0)), depositPool);
    vm.expectEmit(address(registry));
    emit AccountRegistry.ResolverOperatorDepositFeeStoreChange(
      resolverOperatorAddr, IDepositFeeStore(address(0)), depositFeeStore
    );
    vm.expectEmit(address(registry));
    emit AccountRegistry.ResolverOperatorPublicKeyChange(
      resolverOperatorAddr, AccountRegistry.K1Point(0, 0), resolverOperator.publicKey
    );

    vm.prank(resolverOperatorAddr);
    registry.resolverOperatorSignup(resolverOperator);
  }

  function test_resolverOperatorSignup_twoSendersDoNotCollide() public {
    _signupDefaultResolverOperator();

    address second = makeAddr("secondResolverOperator");
    AccountRegistry.ResolverOperator memory resolverOperator = _resolverOperatorFixture();
    resolverOperator.url = "https://second.example.com";
    vm.prank(second);
    registry.resolverOperatorSignup(resolverOperator);

    assertEq(registry.getResolverOperator(resolverOperatorAddr).url, RESOLVER_OPERATOR_URL);
    assertEq(registry.getResolverOperator(second).url, "https://second.example.com");
  }

  function test_getResolverOperators_returnsRegisteredResolverOperatorsInSignupOrder() public {
    address[] memory empty = registry.getResolverOperators();
    assertEq(empty.length, 0);

    _signupDefaultResolverOperator();

    address second = makeAddr("secondResolverOperator");
    AccountRegistry.ResolverOperator memory resolverOperator = _resolverOperatorFixture();
    resolverOperator.url = "https://second.example.com";
    vm.prank(second);
    registry.resolverOperatorSignup(resolverOperator);

    address[] memory registered = registry.getResolverOperators();
    assertEq(registered.length, 2);
    assertEq(registered[0], resolverOperatorAddr);
    assertEq(registered[1], second);
  }

  function test_resolverOperatorSignup_revertsOnEmptyURL() public {
    AccountRegistry.ResolverOperator memory resolverOperator = _resolverOperatorFixture();
    resolverOperator.url = "";

    vm.prank(resolverOperatorAddr);
    vm.expectRevert(Errors.AccountRegistry__EmptyResolverOperatorURL.selector);
    registry.resolverOperatorSignup(resolverOperator);
  }

  function test_resolverOperatorSignup_revertsIfAlreadyRegistered() public {
    _signupDefaultResolverOperator();

    vm.prank(resolverOperatorAddr);
    vm.expectRevert(
      abi.encodeWithSelector(Errors.AccountRegistry__ResolverOperatorAlreadyExists.selector, resolverOperatorAddr)
    );
    registry.resolverOperatorSignup(_resolverOperatorFixture());
  }

  // Full coverage of the public-key constraint lives in UserUpdates.t.sol; resolver-operator records share the same
  // validator.
  function test_resolverOperatorSignup_revertsOnOffCurvePublicKey() public {
    AccountRegistry.ResolverOperator memory resolverOperator = _resolverOperatorFixture();
    resolverOperator.publicKey = AccountRegistry.K1Point(5, G_Y);

    vm.prank(resolverOperatorAddr);
    vm.expectRevert(Errors.AccountRegistry__InvalidPublicKey.selector);
    registry.resolverOperatorSignup(resolverOperator);
  }

  function test_resolverOperatorSignup_revertsOnEmptyDepositPool() public {
    AccountRegistry.ResolverOperator memory resolverOperator = _resolverOperatorFixture();
    resolverOperator.depositPool = IDepositPool(address(0));

    vm.prank(resolverOperatorAddr);
    vm.expectRevert(Errors.AccountRegistry__EmptyDepositPool.selector);
    registry.resolverOperatorSignup(resolverOperator);
  }

  function test_resolverOperatorSignup_revertsOnEmptyDepositFeeStore() public {
    AccountRegistry.ResolverOperator memory resolverOperator = _resolverOperatorFixture();
    resolverOperator.depositFeeStore = IDepositFeeStore(address(0));

    vm.prank(resolverOperatorAddr);
    vm.expectRevert(Errors.AccountRegistry__EmptyDepositFeeStore.selector);
    registry.resolverOperatorSignup(resolverOperator);
  }

  function test_resolverOperatorSignup_revertsOnEmptyL2Address() public {
    AccountRegistry.ResolverOperator memory resolverOperator = _resolverOperatorFixture();
    resolverOperator.l2Address = bytes32(0);

    vm.prank(resolverOperatorAddr);
    vm.expectRevert(Errors.AccountRegistry__EmptyResolverOperatorL2Address.selector);
    registry.resolverOperatorSignup(resolverOperator);
  }

  // ---------------------------------------------------------------------------
  // Updates (all gated by onlyRegisteredResolverOperator on msg.sender)
  // ---------------------------------------------------------------------------

  function test_updateURL_updatesStateAndEmits() public {
    _signupDefaultResolverOperator();

    vm.expectEmit(address(registry));
    emit AccountRegistry.ResolverOperatorURLChange(
      resolverOperatorAddr, RESOLVER_OPERATOR_URL, "https://new.example.com"
    );
    vm.prank(resolverOperatorAddr);
    registry.updateResolverOperatorURL("https://new.example.com");

    assertEq(registry.getResolverOperator(resolverOperatorAddr).url, "https://new.example.com");
  }

  function test_updateURL_revertsIfNotRegistered() public {
    vm.prank(resolverOperatorAddr);
    vm.expectRevert(
      abi.encodeWithSelector(Errors.AccountRegistry__ResolverOperatorNotFound.selector, resolverOperatorAddr)
    );
    registry.updateResolverOperatorURL("https://new.example.com");
  }

  function test_updateURL_revertsOnEmptyURL() public {
    _signupDefaultResolverOperator();

    vm.prank(resolverOperatorAddr);
    vm.expectRevert(Errors.AccountRegistry__EmptyResolverOperatorURL.selector);
    registry.updateResolverOperatorURL("");
  }

  function test_updateL2Address_updatesStateAndEmits() public {
    _signupDefaultResolverOperator();
    bytes32 newL2Address = keccak256("resolverOperator-l2-address-2");

    vm.expectEmit(address(registry));
    emit AccountRegistry.ResolverOperatorL2AddressChange(
      resolverOperatorAddr, RESOLVER_OPERATOR_L2_ADDRESS, newL2Address
    );
    vm.prank(resolverOperatorAddr);
    registry.updateResolverOperatorL2Address(newL2Address);

    assertEq(registry.getResolverOperator(resolverOperatorAddr).l2Address, newL2Address);
  }

  function test_updateL2Address_revertsIfNotRegistered() public {
    vm.prank(resolverOperatorAddr);
    vm.expectRevert(
      abi.encodeWithSelector(Errors.AccountRegistry__ResolverOperatorNotFound.selector, resolverOperatorAddr)
    );
    registry.updateResolverOperatorL2Address(RESOLVER_OPERATOR_L2_ADDRESS);
  }

  function test_updateL2Address_revertsOnEmptyL2Address() public {
    _signupDefaultResolverOperator();

    vm.prank(resolverOperatorAddr);
    vm.expectRevert(Errors.AccountRegistry__EmptyResolverOperatorL2Address.selector);
    registry.updateResolverOperatorL2Address(bytes32(0));
  }

  function test_updateDepositPool_updatesStateAndEmits() public {
    _signupDefaultResolverOperator();
    MockDepositPool newPool = new MockDepositPool(ROLLUP_VERSION + 1);

    vm.expectEmit(address(registry));
    emit AccountRegistry.ResolverOperatorDepositPoolChange(resolverOperatorAddr, depositPool, newPool);
    vm.prank(resolverOperatorAddr);
    registry.updateResolverOperatorDepositPool(newPool);

    assertEq(address(registry.getResolverOperator(resolverOperatorAddr).depositPool), address(newPool));
  }

  function test_updateDepositPool_revertsIfNotRegistered() public {
    vm.prank(resolverOperatorAddr);
    vm.expectRevert(
      abi.encodeWithSelector(Errors.AccountRegistry__ResolverOperatorNotFound.selector, resolverOperatorAddr)
    );
    registry.updateResolverOperatorDepositPool(depositPool);
  }

  function test_updateDepositPool_revertsOnEmptyPool() public {
    _signupDefaultResolverOperator();

    vm.prank(resolverOperatorAddr);
    vm.expectRevert(Errors.AccountRegistry__EmptyDepositPool.selector);
    registry.updateResolverOperatorDepositPool(IDepositPool(address(0)));
  }

  function test_updateDepositFeeStore_updatesStateAndEmits() public {
    _signupDefaultResolverOperator();
    DepositFeeStore newStore = new DepositFeeStore();

    vm.expectEmit(address(registry));
    emit AccountRegistry.ResolverOperatorDepositFeeStoreChange(resolverOperatorAddr, depositFeeStore, newStore);
    vm.prank(resolverOperatorAddr);
    registry.updateResolverOperatorDepositFeeStore(newStore);

    assertEq(address(registry.getResolverOperator(resolverOperatorAddr).depositFeeStore), address(newStore));
  }

  function test_updateDepositFeeStore_revertsIfNotRegistered() public {
    vm.prank(resolverOperatorAddr);
    vm.expectRevert(
      abi.encodeWithSelector(Errors.AccountRegistry__ResolverOperatorNotFound.selector, resolverOperatorAddr)
    );
    registry.updateResolverOperatorDepositFeeStore(depositFeeStore);
  }

  function test_updateDepositFeeStore_revertsOnEmptyStore() public {
    _signupDefaultResolverOperator();

    vm.prank(resolverOperatorAddr);
    vm.expectRevert(Errors.AccountRegistry__EmptyDepositFeeStore.selector);
    registry.updateResolverOperatorDepositFeeStore(IDepositFeeStore(address(0)));
  }

  function test_updatePublicKey_updatesStateAndEmits() public {
    _signupDefaultResolverOperator();
    AccountRegistry.K1Point memory oldKey =
      AccountRegistry.K1Point(RESOLVER_OPERATOR_PUBLIC_KEY_X, RESOLVER_OPERATOR_PUBLIC_KEY_Y);
    AccountRegistry.K1Point memory newKey = AccountRegistry.K1Point(G_X, G_Y);

    vm.expectEmit(address(registry));
    emit AccountRegistry.ResolverOperatorPublicKeyChange(resolverOperatorAddr, oldKey, newKey);
    vm.prank(resolverOperatorAddr);
    registry.updateResolverOperatorPublicKey(newKey);

    assertEq(registry.getResolverOperator(resolverOperatorAddr).publicKey.x, newKey.x);
    assertEq(registry.getResolverOperator(resolverOperatorAddr).publicKey.y, newKey.y);
  }

  function test_updatePublicKey_revertsOnOffCurveKey() public {
    _signupDefaultResolverOperator();

    vm.prank(resolverOperatorAddr);
    vm.expectRevert(Errors.AccountRegistry__InvalidPublicKey.selector);
    registry.updateResolverOperatorPublicKey(AccountRegistry.K1Point(5, G_Y));
  }

  function test_updatePublicKey_revertsIfNotRegistered() public {
    vm.prank(resolverOperatorAddr);
    vm.expectRevert(
      abi.encodeWithSelector(Errors.AccountRegistry__ResolverOperatorNotFound.selector, resolverOperatorAddr)
    );
    registry.updateResolverOperatorPublicKey(AccountRegistry.K1Point(G_X, G_Y));
  }
}
