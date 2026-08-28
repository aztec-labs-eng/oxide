// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {TestERC20} from "@aztec/mock/TestERC20.sol";
import {Ownable} from "@oz/access/Ownable.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {IRollup} from "@aztec/core/interfaces/IRollup.sol";
import {IRegistry} from "@aztec/governance/interfaces/IRegistry.sol";
import {IVerifier} from "@aztec/core/interfaces/IVerifier.sol";
import {IOutbox} from "@aztec/core/interfaces/messagebridge/IOutbox.sol";

import {Pool} from "@periphery/Pool.sol";
import {ITippedPortal} from "@core/interfaces/ITippedPortal.sol";
import {OxidePortal} from "@core/OxidePortal.sol";

import {OxidePortalBase} from "@test/core/OxidePortalBase.t.sol";
import {Errors} from "@periphery/Errors.sol";

/// @notice Tests the one-time binding between a Pool and its Portal.
contract PoolBindPortalTest is OxidePortalBase {
  Pool internal unregisteredPool;
  TestERC20 internal poolToken;

  function setUp() public virtual override {
    super.setUp();
    poolToken = new TestERC20("Pool", "POOL", OWNER);
    unregisteredPool = new Pool(IRollup(address(rollup)), poolToken, OWNER, address(accountRegistry));
  }

  function test_GivenOwnerCallsBind_WhenPortalMatches_ThenBinds() external {
    OxidePortal targetPortal = _buildPortal(address(unregisteredPool), address(poolToken));

    vm.prank(OWNER);
    unregisteredPool.bindPortal(ITippedPortal(address(targetPortal)));

    assertEq(address(unregisteredPool.$portal()), address(targetPortal));
    assertEq(address(unregisteredPool.TOKEN()), address(poolToken));
  }

  function test_GivenNonOwner_WhenBindPortalIsCalled_ThenReverts() external {
    vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, address(this)));
    unregisteredPool.bindPortal(ITippedPortal(address(portal)));
  }

  function test_GivenZeroPortal_WhenBindPortalIsCalled_ThenReverts() external {
    vm.expectRevert(Errors.Pool__InvalidPortal.selector);
    vm.prank(OWNER);
    unregisteredPool.bindPortal(ITippedPortal(address(0)));
  }

  function test_GivenPortalPointsAtOtherPool_WhenBindPortalIsCalled_ThenReverts() external {
    vm.expectRevert(Errors.Pool__WrongRewardPool.selector);
    vm.prank(OWNER);
    unregisteredPool.bindPortal(ITippedPortal(address(portal)));
  }

  function test_GivenPortalUsesOtherToken_WhenBindPortalIsCalled_ThenReverts() external {
    OxidePortal targetPortal = _buildPortal(address(unregisteredPool), address(new TestERC20("Other", "OTHER", OWNER)));

    vm.expectRevert(Errors.Pool__WrongToken.selector);
    vm.prank(OWNER);
    unregisteredPool.bindPortal(ITippedPortal(address(targetPortal)));
  }

  function test_GivenPortalUsesOtherRollup_WhenBindPortalIsCalled_ThenReverts() external {
    MockTippedPortal targetPortal = _mockPortal(
      address(unregisteredPool),
      poolToken,
      IRollup(makeAddr("other-rollup")),
      IOutbox(address(wiredOutbox)),
      ROLLUP_VERSION
    );

    vm.expectRevert(Errors.Pool__WrongRollup.selector);
    vm.prank(OWNER);
    unregisteredPool.bindPortal(targetPortal);
  }

  function test_GivenPortalUsesOtherOutbox_WhenBindPortalIsCalled_ThenReverts() external {
    MockTippedPortal targetPortal = _mockPortal(
      address(unregisteredPool), poolToken, IRollup(address(rollup)), IOutbox(makeAddr("other-outbox")), ROLLUP_VERSION
    );

    vm.expectRevert(Errors.Pool__WrongOutbox.selector);
    vm.prank(OWNER);
    unregisteredPool.bindPortal(targetPortal);
  }

  function test_GivenPortalUsesOtherRollupVersion_WhenBindPortalIsCalled_ThenReverts() external {
    MockTippedPortal targetPortal = _mockPortal(
      address(unregisteredPool), poolToken, IRollup(address(rollup)), IOutbox(address(wiredOutbox)), ROLLUP_VERSION + 1
    );

    vm.expectRevert(Errors.Pool__WrongRollupVersion.selector);
    vm.prank(OWNER);
    unregisteredPool.bindPortal(targetPortal);
  }

  function test_GivenPortalAlreadyBound_WhenBindPortalIsCalledAgain_ThenReverts() external {
    OxidePortal first = _buildPortal(address(unregisteredPool), address(poolToken));
    OxidePortal second = _buildPortal(address(unregisteredPool), address(poolToken));

    vm.prank(OWNER);
    unregisteredPool.bindPortal(ITippedPortal(address(first)));

    vm.expectRevert(Errors.Pool__PortalAlreadyBound.selector);
    vm.prank(OWNER);
    unregisteredPool.bindPortal(ITippedPortal(address(second)));
  }

  function _buildPortal(address _pool, address _underlying) internal returns (OxidePortal) {
    return new OxidePortal(
      OWNER,
      _pool,
      OxidePortal.FpcFunding({funder: FPC_FUNDER, cut: fpcFundingCut}),
      certManager,
      nitroValidator,
      IERC20(_underlying),
      IRegistry(address(registry)),
      ROLLUP_VERSION,
      OxidePortal.RefundVerifiers({
        frozenNotes: IVerifier(address(frozenNotesRefundVerifier)),
        frozenDeposit: IVerifier(address(frozenDepositRefundVerifier)),
        unprocessedDeposit: IVerifier(address(unprocessedDepositRefundVerifier))
      }),
      RATE,
      GLOBAL_LIMIT
    );
  }

  function _mockPortal(address _pool, IERC20 _token, IRollup _rollup, IOutbox _outbox, uint256 _version)
    internal
    returns (MockTippedPortal)
  {
    return new MockTippedPortal(_pool, _token, _rollup, _outbox, _version);
  }
}

contract MockTippedPortal is ITippedPortal {
  address internal immutable POOL_ADDRESS;
  IERC20 internal immutable TOKEN;
  IRollup internal immutable ROLLUP_ADDRESS;
  IOutbox internal immutable OUTBOX_ADDRESS;
  uint256 internal immutable VERSION;

  constructor(address _pool, IERC20 _token, IRollup _rollup, IOutbox _outbox, uint256 _version) {
    POOL_ADDRESS = _pool;
    TOKEN = _token;
    ROLLUP_ADDRESS = _rollup;
    OUTBOX_ADDRESS = _outbox;
    VERSION = _version;
  }

  function UNDERLYING() external view returns (IERC20) {
    return TOKEN;
  }

  function POOL() external view returns (address) {
    return POOL_ADDRESS;
  }

  function ROLLUP() external view returns (IRollup) {
    return ROLLUP_ADDRESS;
  }

  function OUTBOX() external view returns (IOutbox) {
    return OUTBOX_ADDRESS;
  }

  function ROLLUP_VERSION() external view returns (uint256) {
    return VERSION;
  }

  function L2_PORTAL() external pure returns (bytes32) {
    return bytes32(0);
  }

  function $frozen() external pure returns (bool) {
    return false;
  }

  function processWithdrawal(bytes calldata) external pure returns (RewardContext memory) {
    revert();
  }

  function consumeProverClaimContext(bytes calldata, uint256, uint256)
    external
    pure
    returns (bytes32, bytes4, uint256, bytes memory)
  {
    revert();
  }

  function release(uint256, address) external pure {}
}
