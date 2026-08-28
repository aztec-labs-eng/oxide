// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {DepositFeeStore} from "@periphery/DepositFeeStore.sol";
import {IDepositFeeStore} from "@periphery/interfaces/IDepositFeeStore.sol";
import {AccountRegistry} from "@periphery/AccountRegistry.sol";
import {MockDepositPool} from "./mocks/MockDepositPool.sol";
import {AccountRegistryTestBase} from "./AccountRegistryTestBase.sol";
import {Errors} from "@periphery/Errors.sol";

contract ResolverOperatorManagementTest is AccountRegistryTestBase {
  // `updateResolverOperator` is an upsert keyed by msg.sender: the first call creates the record, later calls
  // replace it. Discovery is off-chain via `ResolverOperatorUpdated` events; there is no on-chain enumeration.

  function test_updateResolverOperator_storesRecordKeyedBySender() public {
    _registerDefaultResolverOperator();

    AccountRegistry.ResolverOperator memory stored = registry.getResolverOperator(resolverOperatorAddr);
    assertEq(stored.url, RESOLVER_OPERATOR_URL);
    assertEq(stored.oxidePortal, address(depositPool));
    assertEq(address(stored.depositFeeStore), address(depositFeeStore));
    assertEq(stored.publicKey.x, RESOLVER_OPERATOR_PUBLIC_KEY_X);
    assertEq(stored.publicKey.y, RESOLVER_OPERATOR_PUBLIC_KEY_Y);
    assertEq(stored.l2Address, RESOLVER_OPERATOR_L2_ADDRESS);

    // Records are keyed strictly by msg.sender; other addresses are untouched.
    assertEq(bytes(registry.getResolverOperator(makeAddr("other")).url).length, 0);
  }

  function test_updateResolverOperator_emitsSnapshotEvent() public {
    AccountRegistry.ResolverOperator memory resolverOperator = _resolverOperatorFixture();

    vm.expectEmit(address(registry));
    emit AccountRegistry.ResolverOperatorUpdated(resolverOperatorAddr, resolverOperator);

    vm.prank(resolverOperatorAddr);
    registry.updateResolverOperator(resolverOperator);
  }

  function test_updateResolverOperator_twoSendersDoNotCollide() public {
    _registerDefaultResolverOperator();

    address second = makeAddr("secondResolverOperator");
    AccountRegistry.ResolverOperator memory resolverOperator = _resolverOperatorFixture();
    resolverOperator.url = "https://second.example.com";
    vm.prank(second);
    registry.updateResolverOperator(resolverOperator);

    assertEq(registry.getResolverOperator(resolverOperatorAddr).url, RESOLVER_OPERATOR_URL);
    assertEq(registry.getResolverOperator(second).url, "https://second.example.com");
  }

  function test_updateResolverOperator_replacesAllFieldsAndEmitsSnapshotEvent() public {
    _registerDefaultResolverOperator();

    AccountRegistry.ResolverOperator memory updated = _resolverOperatorFixture();
    updated.url = "https://new.example.com";
    updated.l2Address = keccak256("resolverOperator-l2-address-2");
    updated.oxidePortal = address(new MockDepositPool(ROLLUP_VERSION + 1));
    updated.depositFeeStore = new DepositFeeStore();
    updated.publicKey = AccountRegistry.K1Point(G_X, G_Y);

    vm.expectEmit(address(registry));
    emit AccountRegistry.ResolverOperatorUpdated(resolverOperatorAddr, updated);

    vm.prank(resolverOperatorAddr);
    registry.updateResolverOperator(updated);

    AccountRegistry.ResolverOperator memory stored = registry.getResolverOperator(resolverOperatorAddr);
    assertEq(stored.url, updated.url);
    assertEq(stored.l2Address, updated.l2Address);
    assertEq(stored.oxidePortal, updated.oxidePortal);
    assertEq(address(stored.depositFeeStore), address(updated.depositFeeStore));
    assertEq(stored.publicKey.x, updated.publicKey.x);
    assertEq(stored.publicKey.y, updated.publicKey.y);
  }

  function test_updateResolverOperator_revertsOnEmptyURL() public {
    AccountRegistry.ResolverOperator memory resolverOperator = _resolverOperatorFixture();
    resolverOperator.url = "";

    vm.prank(resolverOperatorAddr);
    vm.expectRevert(Errors.AccountRegistry__EmptyResolverOperatorURL.selector);
    registry.updateResolverOperator(resolverOperator);
  }

  // Full coverage of the public-key constraint lives in UserUpdates.t.sol; resolver-operator records share the same
  // validator.
  function test_updateResolverOperator_revertsOnOffCurvePublicKey() public {
    AccountRegistry.ResolverOperator memory resolverOperator = _resolverOperatorFixture();
    resolverOperator.publicKey = AccountRegistry.K1Point(5, G_Y);

    vm.prank(resolverOperatorAddr);
    vm.expectRevert(Errors.AccountRegistry__InvalidPublicKey.selector);
    registry.updateResolverOperator(resolverOperator);
  }

  function test_updateResolverOperator_revertsOnEmptyOxidePortal() public {
    AccountRegistry.ResolverOperator memory resolverOperator = _resolverOperatorFixture();
    resolverOperator.oxidePortal = address(0);

    vm.prank(resolverOperatorAddr);
    vm.expectRevert(Errors.AccountRegistry__EmptyOxidePortal.selector);
    registry.updateResolverOperator(resolverOperator);
  }

  function test_updateResolverOperator_revertsOnEmptyDepositFeeStore() public {
    AccountRegistry.ResolverOperator memory resolverOperator = _resolverOperatorFixture();
    resolverOperator.depositFeeStore = IDepositFeeStore(address(0));

    vm.prank(resolverOperatorAddr);
    vm.expectRevert(Errors.AccountRegistry__EmptyDepositFeeStore.selector);
    registry.updateResolverOperator(resolverOperator);
  }

  function test_updateResolverOperator_revertsOnEmptyL2Address() public {
    AccountRegistry.ResolverOperator memory resolverOperator = _resolverOperatorFixture();
    resolverOperator.l2Address = bytes32(0);

    vm.prank(resolverOperatorAddr);
    vm.expectRevert(Errors.AccountRegistry__EmptyResolverOperatorL2Address.selector);
    registry.updateResolverOperator(resolverOperator);
  }
}
