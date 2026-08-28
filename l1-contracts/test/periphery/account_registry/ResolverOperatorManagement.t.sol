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
    assertEq(stored.bn254KeyG1.x, OPERATOR_BN254_G1_X);
    assertEq(stored.bn254KeyG1.y, OPERATOR_BN254_G1_Y);
    assertEq(stored.bn254KeyG2.xIm, OPERATOR_BN254_G2_X_IM);
    assertEq(stored.bn254KeyG2.xRe, OPERATOR_BN254_G2_X_RE);
    assertEq(stored.bn254KeyG2.yIm, OPERATOR_BN254_G2_Y_IM);
    assertEq(stored.bn254KeyG2.yRe, OPERATOR_BN254_G2_Y_RE);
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
    // The scalar-1 key pair: A1 = g1 = (1, 2), A2 = g2.
    updated.bn254KeyG1 = AccountRegistry.G1Point(1, 2);
    updated.bn254KeyG2 = _g2Generator();

    vm.expectEmit(address(registry));
    emit AccountRegistry.ResolverOperatorUpdated(resolverOperatorAddr, updated);

    vm.prank(resolverOperatorAddr);
    registry.updateResolverOperator(updated);

    AccountRegistry.ResolverOperator memory stored = registry.getResolverOperator(resolverOperatorAddr);
    assertEq(stored.url, updated.url);
    assertEq(stored.l2Address, updated.l2Address);
    assertEq(stored.oxidePortal, updated.oxidePortal);
    assertEq(address(stored.depositFeeStore), address(updated.depositFeeStore));
    assertEq(stored.bn254KeyG1.x, updated.bn254KeyG1.x);
    assertEq(stored.bn254KeyG1.y, updated.bn254KeyG1.y);
    assertEq(stored.bn254KeyG2.xIm, updated.bn254KeyG2.xIm);
    assertEq(stored.bn254KeyG2.yRe, updated.bn254KeyG2.yRe);
  }

  function test_updateResolverOperator_revertsOnEmptyURL() public {
    AccountRegistry.ResolverOperator memory resolverOperator = _resolverOperatorFixture();
    resolverOperator.url = "";

    vm.prank(resolverOperatorAddr);
    vm.expectRevert(Errors.AccountRegistry__EmptyResolverOperatorURL.selector);
    registry.updateResolverOperator(resolverOperator);
  }

  // ---------------------------------------------------------------------------
  // BN254 key-pair validation
  // ---------------------------------------------------------------------------

  function _expectInvalidBn254(AccountRegistry.ResolverOperator memory resolverOperator, bytes4 err) internal {
    vm.prank(resolverOperatorAddr);
    vm.expectRevert(err);
    registry.updateResolverOperator(resolverOperator);
  }

  function test_updateResolverOperator_revertsOnInfinityG1Key() public {
    AccountRegistry.ResolverOperator memory resolverOperator = _resolverOperatorFixture();
    resolverOperator.bn254KeyG1 = AccountRegistry.G1Point(0, 0);
    _expectInvalidBn254(resolverOperator, Errors.AccountRegistry__InvalidBn254Key.selector);
  }

  function test_updateResolverOperator_revertsOnInfinityG2Key() public {
    AccountRegistry.ResolverOperator memory resolverOperator = _resolverOperatorFixture();
    resolverOperator.bn254KeyG2 = AccountRegistry.G2Point(0, 0, 0, 0);
    _expectInvalidBn254(resolverOperator, Errors.AccountRegistry__InvalidBn254Key.selector);
  }

  // A double infinity would pass the pairing product check (1 * 1 = 1); the explicit infinity check must catch it.
  function test_updateResolverOperator_revertsOnBothKeysAtInfinity() public {
    AccountRegistry.ResolverOperator memory resolverOperator = _resolverOperatorFixture();
    resolverOperator.bn254KeyG1 = AccountRegistry.G1Point(0, 0);
    resolverOperator.bn254KeyG2 = AccountRegistry.G2Point(0, 0, 0, 0);
    _expectInvalidBn254(resolverOperator, Errors.AccountRegistry__InvalidBn254Key.selector);
  }

  function test_updateResolverOperator_revertsOnOffCurveG1Key() public {
    AccountRegistry.ResolverOperator memory resolverOperator = _resolverOperatorFixture();
    resolverOperator.bn254KeyG1 = AccountRegistry.G1Point(1, 3);
    _expectInvalidBn254(resolverOperator, Errors.AccountRegistry__InvalidBn254Key.selector);
  }

  function test_updateResolverOperator_revertsOnNonCanonicalG2Coordinate() public {
    AccountRegistry.ResolverOperator memory resolverOperator = _resolverOperatorFixture();
    resolverOperator.bn254KeyG2.xRe += BN254_P;
    _expectInvalidBn254(resolverOperator, Errors.AccountRegistry__InvalidBn254Key.selector);
  }

  // The G2 coefficients in swapped (real-first) order do not name a point on the twist.
  function test_updateResolverOperator_revertsOnSwappedG2Coefficients() public {
    AccountRegistry.ResolverOperator memory resolverOperator = _resolverOperatorFixture();
    resolverOperator.bn254KeyG2 = AccountRegistry.G2Point(
      OPERATOR_BN254_G2_X_RE, OPERATOR_BN254_G2_X_IM, OPERATOR_BN254_G2_Y_RE, OPERATOR_BN254_G2_Y_IM
    );
    _expectInvalidBn254(resolverOperator, Errors.AccountRegistry__InvalidBn254Key.selector);
  }

  function test_updateResolverOperator_revertsOnWrongSubgroupG2Key() public {
    AccountRegistry.ResolverOperator memory resolverOperator = _resolverOperatorFixture();
    resolverOperator.bn254KeyG2 =
      AccountRegistry.G2Point(WRONG_SUBGROUP_X_IM, WRONG_SUBGROUP_X_RE, WRONG_SUBGROUP_Y_IM, WRONG_SUBGROUP_Y_RE);
    _expectInvalidBn254(resolverOperator, Errors.AccountRegistry__InvalidBn254Key.selector);
  }

  // Valid points, different scalars: A1 = [42]g1 with A2 = [1]g2.
  function test_updateResolverOperator_revertsOnKeyScalarMismatch() public {
    AccountRegistry.ResolverOperator memory resolverOperator = _resolverOperatorFixture();
    resolverOperator.bn254KeyG2 = _g2Generator();
    _expectInvalidBn254(resolverOperator, Errors.AccountRegistry__Bn254KeyMismatch.selector);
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
