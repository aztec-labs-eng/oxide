// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;
import {Test} from "forge-std/Test.sol";
import {IVerifier} from "@aztec/core/interfaces/IVerifier.sol";
import {IInbox} from "@aztec/core/interfaces/messagebridge/IInbox.sol";
import {IRegistry} from "@aztec/governance/interfaces/IRegistry.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {VerifiedOxidePortal} from "@core/VerifiedOxidePortal.sol";
import {ITeeRegistry} from "@core/interfaces/ITeeRegistry.sol";
import {AuthorizationLib} from "@core/lib/AuthorizationLib.sol";
import {MessageRootLib} from "@core/lib/MessageRootLib.sol";
import {OutTree} from "@test/helpers/OutTree.sol";
import {RollupHarness} from "@test/helpers/RollupHarness.sol";
import {MintableToken} from "@test/mocks/MintableToken.sol";
import {TestDepositor} from "@test/mocks/TestDepositor.sol";

contract VerifiedOxidePortalRealRollupTest is Test {
  bytes32 public pendingL2Token = bytes32(uint256(0xB12D6E));

  bytes32 internal constant DEPOSIT_AUTH = bytes32(uint256(0xDA));
  bytes32 internal constant RECIPIENT = 0x0012c5a9d3e1f4b6a7988079605142333445566778899aabbccddeeff0011223;
  uint128 internal constant TX_AMOUNT_CAP = 2583 ether;
  address internal constant DEPOSITOR = address(0xA11CE);
  uint256 internal constant EPOCH_TREE_HEIGHT = 5;

  RollupHarness internal chain;
  IInbox internal inbox;
  VerifiedOxidePortal internal portal;
  MintableToken internal underlying;
  TestDepositor internal depositor;
  uint256 internal maxAmount;
  uint256 internal deadline;

  function setUp() public {
    chain = new RollupHarness();
    inbox = chain.inbox();
    underlying = new MintableToken("Test", "TST", 18);
    portal = new VerifiedOxidePortal(
      ITeeRegistry(address(0)),
      IERC20(address(underlying)),
      IRegistry(address(chain.registry())),
      chain.rollup().getVersion(),
      VerifiedOxidePortal.RefundVerifiers({
        frozenNotes: IVerifier(address(0)),
        frozenDeposits: IVerifier(address(0)),
        unprocessedDeposit: IVerifier(address(0))
      }),
      TX_AMOUNT_CAP,
      DEPOSIT_AUTH
    );
    depositor = new TestDepositor();
    maxAmount = portal.MAX_PARTS() * uint256(TX_AMOUNT_CAP);
    deadline = vm.getBlockTimestamp() + 1 days;
    underlying.mint(address(depositor), maxAmount);
  }

  function test_GivenAuthorizationInUnprovenCheckpoint_WhenAuthorizedAndDepositedTwice() external {
    uint256 amount = 100 ether;
    bytes32[] memory leaves = new bytes32[](3);
    leaves[0] = bytes32(uint256(0xA));
    leaves[1] = _leaf(address(depositor), amount);
    leaves[2] = bytes32(uint256(0xB));
    uint256 checkpointNumber = chain.propose(OutTree.root(leaves));
    (bytes32[] memory path, uint256 index) = OutTree.path(leaves, 1);
    MessageRootLib.Witness memory witness = chain.logWitness(checkpointNumber, checkpointNumber, path, index);
    assertEq(chain.rollup().getProvenCheckpointNumber(), 0);

    (bytes32 key, uint256 messageIndex) = _authorizeAndDeposit(amount, witness, amount);
    assertEq(portal.$depositMessageIndex(key), messageIndex + 1);
    assertEq(inbox.getTotalMessagesInserted(), 1);
    assertEq(underlying.balanceOf(address(portal)), amount);

    _authorizeAndDeposit(amount, witness, amount);
    assertEq(inbox.getTotalMessagesInserted(), 2);
    assertEq(underlying.balanceOf(address(portal)), 2 * amount);
  }

  /// forge-config: default.isolate = true
  function testBench_AuthorizeDeposit() external {
    bytes32 authorization = _leaf(DEPOSITOR, maxAmount);
    uint256[3] memory proven;
    uint256[3] memory unproven;
    for (uint256 i = 0; i < 3; i++) {
      proven[i] = chain.propose(OutTree.fold(authorization, 0, _siblings(12 + 4 * i)));
    }
    chain.prove(proven[0], proven[2]);
    for (uint256 i = 0; i < 3; i++) {
      unproven[i] = chain.propose(OutTree.fold(authorization, 0, _siblings(12 + 4 * i)));
    }

    for (uint256 i = 0; i < 3; i++) {
      uint256 depth = 12 + 4 * i;
      MessageRootLib.Witness memory witness = chain.logWitness(unproven[i], unproven[i], _siblings(depth), 0);
      assertEq(witness.path.length, depth);
      vm.prank(DEPOSITOR);
      portal.authorizeDeposit(RECIPIENT, maxAmount, deadline, witness);
      emit log_named_uint(string.concat("authorizeDeposit, log witness, depth ", vm.toString(depth)), _lastGas());

      witness = chain.outboxWitness(proven[i], 3, _siblings(depth), 0);
      vm.prank(DEPOSITOR);
      portal.authorizeDeposit(RECIPIENT, maxAmount, deadline, witness);
      emit log_named_uint(string.concat("authorizeDeposit, Outbox witness, depth ", vm.toString(depth)), _lastGas());
    }
  }

  /// forge-config: default.isolate = true
  function testBench_AuthorizeAndDeposit_1Part() external {
    _benchAuthorizeAndDeposit(1);
  }

  /// forge-config: default.isolate = true
  function testBench_AuthorizeAndDeposit_2Parts() external {
    _benchAuthorizeAndDeposit(2);
  }

  /// forge-config: default.isolate = true
  function testBench_AuthorizeAndDeposit_16Parts() external {
    _benchAuthorizeAndDeposit(16);
  }

  function _benchAuthorizeAndDeposit(uint256 _parts) internal {
    uint256 checkpointNumber = chain.propose(OutTree.fold(_leaf(address(depositor), maxAmount), 0, _siblings(12)));
    MessageRootLib.Witness memory witness = chain.logWitness(checkpointNumber, checkpointNumber, _siblings(12), 0);

    _authorizeAndDeposit(maxAmount, witness, _parts * uint256(TX_AMOUNT_CAP));
    emit log_named_uint(
      string.concat("authorizeAndDeposit, log witness, depth 12, parts ", vm.toString(_parts)), _lastGas()
    );
    assertEq(inbox.getTotalMessagesInserted(), _parts);
  }

  function _authorizeAndDeposit(uint256 _maxAmount, MessageRootLib.Witness memory _witness, uint256 _amount)
    internal
    returns (bytes32 key, uint256 index)
  {
    (key, index,) = depositor.authorizeAndDeposit(
      portal, IERC20(address(underlying)), RECIPIENT, _maxAmount, deadline, _witness, _amount
    );
  }

  function _leaf(address _depositor, uint256 _maxAmount) internal view returns (bytes32) {
    return AuthorizationLib.leaf(
      DEPOSIT_AUTH, chain.rollup().getVersion(), address(portal), _depositor, RECIPIENT, _maxAmount, deadline
    );
  }

  function _siblings(uint256 _depth) internal pure returns (bytes32[] memory path) {
    path = new bytes32[](_depth - EPOCH_TREE_HEIGHT);
    for (uint256 i = 0; i < path.length; i++) {
      path[i] = bytes32(uint256(keccak256(abi.encode(_depth, i))) >> 8);
    }
  }

  function _lastGas() internal view returns (uint256) {
    return vm.lastCallGas().gasTotalUsed;
  }
}
