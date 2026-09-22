// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;
import {AccountMetadataRegistry} from "@periphery/AccountMetadataRegistry.sol";
import {MockPortal} from "@test/mocks/MockPortal.sol";
import {RegistriesTestBase} from "@test/periphery/registries/RegistriesTestBase.sol";
import {Errors} from "@periphery/Errors.sol";

contract ResolverOperatorsTest is RegistriesTestBase {
  function test_storesEntryKeyedBySender() public {
    _registerDefaultResolverOperator();

    AccountMetadataRegistry.ResolverOperator memory stored = metadataRegistry.getResolverOperator(resolverOperatorAddr);
    assertEq(stored.url, RESOLVER_OPERATOR_URL);
    assertEq(stored.oxidePortal, address(mockPortal));
    assertEq(stored.publicKey.x, RESOLVER_OPERATOR_PUBLIC_KEY_X);
    assertEq(stored.publicKey.y, RESOLVER_OPERATOR_PUBLIC_KEY_Y);
    assertEq(stored.bn254KeyG1.x, OPERATOR_BN254_G1_X);
    assertEq(stored.bn254KeyG1.y, OPERATOR_BN254_G1_Y);
    assertEq(stored.bn254KeyG2.xIm, OPERATOR_BN254_G2_X_IM);
    assertEq(stored.bn254KeyG2.xRe, OPERATOR_BN254_G2_X_RE);
    assertEq(stored.bn254KeyG2.yIm, OPERATOR_BN254_G2_Y_IM);
    assertEq(stored.bn254KeyG2.yRe, OPERATOR_BN254_G2_Y_RE);
    assertEq(stored.l2Address, RESOLVER_OPERATOR_L2_ADDRESS);

    address other = makeAddr("other");
    vm.expectRevert(abi.encodeWithSelector(Errors.AccountMetadataRegistry__ResolverOperatorNotFound.selector, other));
    metadataRegistry.getResolverOperator(other);
  }

  function test_emitsSnapshotEvent() public {
    AccountMetadataRegistry.ResolverOperator memory entry = _resolverOperatorFixture();
    vm.expectEmit(address(metadataRegistry));
    emit AccountMetadataRegistry.ResolverOperatorUpdated(resolverOperatorAddr, entry);
    vm.prank(resolverOperatorAddr);
    metadataRegistry.setResolverOperator(entry);
  }

  function test_twoSendersDoNotCollide() public {
    _registerDefaultResolverOperator();

    address second = makeAddr("secondResolverOperator");
    AccountMetadataRegistry.ResolverOperator memory entry = _resolverOperatorFixture();
    entry.url = "https://second.example.com";
    vm.prank(second);
    metadataRegistry.setResolverOperator(entry);

    assertEq(metadataRegistry.getResolverOperator(resolverOperatorAddr).url, RESOLVER_OPERATOR_URL);
    assertEq(metadataRegistry.getResolverOperator(second).url, "https://second.example.com");
  }

  function test_replacesAllFields() public {
    _registerDefaultResolverOperator();

    AccountMetadataRegistry.ResolverOperator memory updated = _resolverOperatorFixture();
    updated.url = "https://new.example.com";
    updated.l2Address = keccak256("resolverOperator-l2-address-2");
    updated.oxidePortal = address(new MockPortal(mockUnderlying, ROLLUP_VERSION + 1));
    updated.publicKey = AccountMetadataRegistry.K1Point(G_X, G_Y);
    updated.bn254KeyG1 = AccountMetadataRegistry.G1Point(1, 2);
    updated.bn254KeyG2 = _g2Generator();

    vm.expectEmit(address(metadataRegistry));
    emit AccountMetadataRegistry.ResolverOperatorUpdated(resolverOperatorAddr, updated);
    vm.prank(resolverOperatorAddr);
    metadataRegistry.setResolverOperator(updated);

    AccountMetadataRegistry.ResolverOperator memory stored = metadataRegistry.getResolverOperator(resolverOperatorAddr);
    assertEq(stored.url, updated.url);
    assertEq(stored.l2Address, updated.l2Address);
    assertEq(stored.oxidePortal, updated.oxidePortal);
    assertEq(stored.publicKey.x, updated.publicKey.x);
    assertEq(stored.publicKey.y, updated.publicKey.y);
    assertEq(stored.bn254KeyG1.x, updated.bn254KeyG1.x);
    assertEq(stored.bn254KeyG1.y, updated.bn254KeyG1.y);
    assertEq(stored.bn254KeyG2.xIm, updated.bn254KeyG2.xIm);
    assertEq(stored.bn254KeyG2.yRe, updated.bn254KeyG2.yRe);
  }

  function test_revertsOnEmptyURL() public {
    AccountMetadataRegistry.ResolverOperator memory entry = _resolverOperatorFixture();
    entry.url = "";
    vm.prank(resolverOperatorAddr);
    vm.expectRevert(Errors.AccountMetadataRegistry__EmptyResolverOperatorURL.selector);
    metadataRegistry.setResolverOperator(entry);
  }

  function test_revertsOnOffCurvePublicKey() public {
    AccountMetadataRegistry.ResolverOperator memory entry = _resolverOperatorFixture();
    entry.publicKey = AccountMetadataRegistry.K1Point(5, G_Y);
    vm.prank(resolverOperatorAddr);
    vm.expectRevert(Errors.AccountMetadataRegistry__InvalidPublicKey.selector);
    metadataRegistry.setResolverOperator(entry);
  }

  function _expectInvalidBn254(AccountMetadataRegistry.ResolverOperator memory entry, bytes4 err) internal {
    vm.prank(resolverOperatorAddr);
    vm.expectRevert(err);
    metadataRegistry.setResolverOperator(entry);
  }

  function test_revertsOnInfinityG1Key() public {
    AccountMetadataRegistry.ResolverOperator memory entry = _resolverOperatorFixture();
    entry.bn254KeyG1 = AccountMetadataRegistry.G1Point(0, 0);
    _expectInvalidBn254(entry, Errors.AccountMetadataRegistry__InvalidBn254Key.selector);
  }

  function test_revertsOnInfinityG2Key() public {
    AccountMetadataRegistry.ResolverOperator memory entry = _resolverOperatorFixture();
    entry.bn254KeyG2 = AccountMetadataRegistry.G2Point(0, 0, 0, 0);
    _expectInvalidBn254(entry, Errors.AccountMetadataRegistry__InvalidBn254Key.selector);
  }

  function test_revertsOnBothKeysAtInfinity() public {
    AccountMetadataRegistry.ResolverOperator memory entry = _resolverOperatorFixture();
    entry.bn254KeyG1 = AccountMetadataRegistry.G1Point(0, 0);
    entry.bn254KeyG2 = AccountMetadataRegistry.G2Point(0, 0, 0, 0);
    _expectInvalidBn254(entry, Errors.AccountMetadataRegistry__InvalidBn254Key.selector);
  }

  function test_revertsOnOffCurveG1Key() public {
    AccountMetadataRegistry.ResolverOperator memory entry = _resolverOperatorFixture();
    entry.bn254KeyG1 = AccountMetadataRegistry.G1Point(1, 3);
    _expectInvalidBn254(entry, Errors.AccountMetadataRegistry__InvalidBn254Key.selector);
  }

  function test_revertsOnNonCanonicalG2Coordinate() public {
    AccountMetadataRegistry.ResolverOperator memory entry = _resolverOperatorFixture();
    entry.bn254KeyG2.xRe += BN254_P;
    _expectInvalidBn254(entry, Errors.AccountMetadataRegistry__InvalidBn254Key.selector);
  }

  function test_revertsOnSwappedG2Coefficients() public {
    AccountMetadataRegistry.ResolverOperator memory entry = _resolverOperatorFixture();
    entry.bn254KeyG2 = AccountMetadataRegistry.G2Point(
      OPERATOR_BN254_G2_X_RE, OPERATOR_BN254_G2_X_IM, OPERATOR_BN254_G2_Y_RE, OPERATOR_BN254_G2_Y_IM
    );
    _expectInvalidBn254(entry, Errors.AccountMetadataRegistry__InvalidBn254Key.selector);
  }

  function test_revertsOnWrongSubgroupG2Key() public {
    AccountMetadataRegistry.ResolverOperator memory entry = _resolverOperatorFixture();
    entry.bn254KeyG2 = AccountMetadataRegistry.G2Point(
      WRONG_SUBGROUP_X_IM, WRONG_SUBGROUP_X_RE, WRONG_SUBGROUP_Y_IM, WRONG_SUBGROUP_Y_RE
    );
    _expectInvalidBn254(entry, Errors.AccountMetadataRegistry__InvalidBn254Key.selector);
  }

  function test_revertsOnKeyScalarMismatch() public {
    AccountMetadataRegistry.ResolverOperator memory entry = _resolverOperatorFixture();
    entry.bn254KeyG2 = _g2Generator();
    _expectInvalidBn254(entry, Errors.AccountMetadataRegistry__Bn254KeyMismatch.selector);
  }

  function test_revertsOnEmptyOxidePortal() public {
    AccountMetadataRegistry.ResolverOperator memory entry = _resolverOperatorFixture();
    entry.oxidePortal = address(0);
    vm.prank(resolverOperatorAddr);
    vm.expectRevert(Errors.AccountMetadataRegistry__EmptyOxidePortal.selector);
    metadataRegistry.setResolverOperator(entry);
  }

  function test_revertsOnEmptyL2Address() public {
    AccountMetadataRegistry.ResolverOperator memory entry = _resolverOperatorFixture();
    entry.l2Address = bytes32(0);
    vm.prank(resolverOperatorAddr);
    vm.expectRevert(Errors.AccountMetadataRegistry__EmptyResolverOperatorL2Address.selector);
    metadataRegistry.setResolverOperator(entry);
  }
}
