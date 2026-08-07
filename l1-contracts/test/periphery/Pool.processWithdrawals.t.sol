// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IRollup} from "@aztec/core/interfaces/IRollup.sol";

import {Pool} from "@periphery/Pool.sol";
import {ITippedPortal} from "@core/interfaces/ITippedPortal.sol";
import {OxidePortal} from "@core/OxidePortal.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";

import {IWithdrawalSubsidyManager} from "@periphery/interfaces/IWithdrawalSubsidyManager.sol";
import {OxidePortalBase} from "@test/core/OxidePortalBase.t.sol";
import {Errors as PeripheryErrors} from "@periphery/Errors.sol";

/// @notice Coverage for `Pool.processWithdrawals`. Each test stages 1-3 withdrawals, signs the finalisation
///         digests, calls the Pool from a processor address, and checks the recipient + escrow + processor
///         balances after.
contract PoolProcessWithdrawalsTest is OxidePortalBase {
  address internal constant PROCESSOR = address(0xC0FFEE);
  address internal constant RECIPIENT_A = address(0xA1);
  address internal constant RECIPIENT_B = address(0xB2);
  address internal constant RECIPIENT_C = address(0xC3);

  function test_GivenAllSucceed_WhenProcess_ThenRecipientsNetTipsAndProcessorPaid()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-pool-ok")
  {
    // Two withdrawals through the Pool: processor receives the sum of tips, each recipient
    // receives the net.
    Pool.ProcessWithdrawalRequest memory wA =
      _buildWithdrawal(RECIPIENT_A, 100 ether, 5 ether, 0, bytes32(uint256(0xA1A)), 1);
    Pool.ProcessWithdrawalRequest memory wB =
      _buildWithdrawal(RECIPIENT_B, 200 ether, 10 ether, 3 ether, bytes32(uint256(0xB1B)), 2);
    underlying.mint(address(portal), 300 ether);

    Pool.ProcessWithdrawalRequest[] memory batch = new Pool.ProcessWithdrawalRequest[](2);
    batch[0] = wA;
    batch[1] = wB;

    vm.prank(PROCESSOR);
    Pool.ProcessResult[] memory results = pool.processWithdrawals(address(portal), withdrawalSubsidyManager, batch);

    assertEq(results.length, 2);
    assertTrue(results[0].success);
    assertTrue(results[1].success);

    assertEq(underlying.balanceOf(RECIPIENT_A), 100 ether - 5 ether);
    assertEq(underlying.balanceOf(RECIPIENT_B), 200 ether - 10 ether - 3 ether);
    // Processor tips drained; prover tip of B remains in escrow (A has zero prover tip).
    assertEq(underlying.balanceOf(PROCESSOR), 15 ether);
    assertEq(underlying.balanceOf(address(portal)), 3 ether);
  }

  function test_GivenUnregisteredPortal_WhenProcess_ThenReverts()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-pool-unreg")
  {
    // Build a sibling Pool that never registered the default portal. Calling its
    // processWithdrawals must reject.
    Pool fresh = new Pool(IRollup(address(rollup)), OWNER, address(accountRegistry));
    Pool.ProcessWithdrawalRequest[] memory batch = new Pool.ProcessWithdrawalRequest[](0);

    vm.expectRevert(PeripheryErrors.Pool__PortalNotRegistered.selector);
    vm.prank(PROCESSOR);
    fresh.processWithdrawals(address(portal), withdrawalSubsidyManager, batch);
  }

  function test_GivenMissingSubsidyManager_WhenProcess_ThenReverts()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-pool-nosm")
  {
    Pool.ProcessWithdrawalRequest[] memory batch = new Pool.ProcessWithdrawalRequest[](0);

    vm.expectRevert(PeripheryErrors.Pool__MissingSubsidyManager.selector);
    vm.prank(PROCESSOR);
    pool.processWithdrawals(address(portal), IWithdrawalSubsidyManager(address(0)), batch);
  }

  function test_GivenEmptyBatch_WhenProcess_ThenNoopAndNoSettlement()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-pool-empty")
  {
    // No withdrawals → no portal/subsidy-manager release calls and no balance changes.
    underlying.mint(address(portal), 1 ether);
    Pool.ProcessWithdrawalRequest[] memory batch = new Pool.ProcessWithdrawalRequest[](0);

    uint256 portalBefore = underlying.balanceOf(address(portal));
    uint256 processorBefore = underlying.balanceOf(PROCESSOR);

    vm.prank(PROCESSOR);
    Pool.ProcessResult[] memory results = pool.processWithdrawals(address(portal), withdrawalSubsidyManager, batch);

    assertEq(results.length, 0);
    assertEq(underlying.balanceOf(address(portal)), portalBefore);
    assertEq(underlying.balanceOf(PROCESSOR), processorBefore);
  }

  function test_GivenOneWithdrawalFails_WhenProcess_ThenOnlySuccessfulSettled()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-pool-skip")
  {
    // A passes; B reuses A's withdrawalId, so once A finalises B reverts at the Portal with
    // `WithdrawalAlreadyClaimed`. B is skipped and A still settles.
    Pool.ProcessWithdrawalRequest memory wA =
      _buildWithdrawal(RECIPIENT_A, 100 ether, 5 ether, 0, bytes32(uint256(0xA1A)), 1);
    Pool.ProcessWithdrawalRequest memory wB =
      _buildWithdrawal(RECIPIENT_B, 100 ether, 5 ether, 0, bytes32(uint256(0xA1A)), 2);

    underlying.mint(address(portal), 200 ether);

    Pool.ProcessWithdrawalRequest[] memory batch = new Pool.ProcessWithdrawalRequest[](2);
    batch[0] = wA;
    batch[1] = wB;

    vm.prank(PROCESSOR);
    Pool.ProcessResult[] memory results = pool.processWithdrawals(address(portal), withdrawalSubsidyManager, batch);

    assertEq(results.length, 2);
    assertTrue(results[0].success);
    assertFalse(results[1].success);

    assertEq(underlying.balanceOf(RECIPIENT_A), 100 ether - 5 ether);
    assertEq(underlying.balanceOf(RECIPIENT_B), 0);
    // Only A's tip drained to the processor.
    assertEq(underlying.balanceOf(PROCESSOR), 5 ether);
  }

  function test_GivenEveryWithdrawalFails_WhenProcess_ThenNoSettlement()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-pool-allfail")
  {
    // The escrow cannot cover either withdrawal, so every Portal call reverts: the batch settles nothing
    // and skips the batch subsidy quote.
    underlying.mint(address(portal), 1 ether);
    uint256 portalBefore = underlying.balanceOf(address(portal));

    Pool.ProcessWithdrawalRequest[] memory batch = new Pool.ProcessWithdrawalRequest[](2);
    batch[0] = _buildWithdrawal(RECIPIENT_A, 100 ether, 5 ether, 0, bytes32(uint256(0xA1A)), 1);
    batch[1] = _buildWithdrawal(RECIPIENT_B, 100 ether, 5 ether, 0, bytes32(uint256(0xB1B)), 2);

    vm.prank(PROCESSOR);
    Pool.ProcessResult[] memory results = pool.processWithdrawals(address(portal), withdrawalSubsidyManager, batch);

    assertEq(results.length, 2);
    assertFalse(results[0].success);
    assertFalse(results[1].success);

    assertEq(underlying.balanceOf(RECIPIENT_A), 0);
    assertEq(underlying.balanceOf(RECIPIENT_B), 0);
    assertEq(underlying.balanceOf(PROCESSOR), 0);
    assertEq(underlying.balanceOf(address(portal)), portalBefore);
  }

  function test_GivenContextMismatch_WhenProcess_ThenWholeBatchReverts()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-pool-mismatch")
  {
    // A's advertised tip disagrees with what the Portal reports. That is a structural error, not a
    // per-withdrawal failure: the whole batch reverts and B — which would have succeeded — never lands.
    Pool.ProcessWithdrawalRequest memory wA =
      _buildWithdrawal(RECIPIENT_A, 100 ether, 5 ether, 0, bytes32(uint256(0xA1A)), 1);
    Pool.ProcessWithdrawalRequest memory wB =
      _buildWithdrawal(RECIPIENT_B, 100 ether, 5 ether, 0, bytes32(uint256(0xB1B)), 2);
    wA.subsidyContext.tip = 4 ether;

    underlying.mint(address(portal), 200 ether);
    uint256 portalBefore = underlying.balanceOf(address(portal));

    Pool.ProcessWithdrawalRequest[] memory batch = new Pool.ProcessWithdrawalRequest[](2);
    batch[0] = wA;
    batch[1] = wB;

    vm.expectRevert(PeripheryErrors.Pool__ContextMismatch.selector);
    vm.prank(PROCESSOR);
    pool.processWithdrawals(address(portal), withdrawalSubsidyManager, batch);

    assertEq(underlying.balanceOf(RECIPIENT_A), 0);
    assertEq(underlying.balanceOf(RECIPIENT_B), 0);
    assertEq(underlying.balanceOf(PROCESSOR), 0);
    assertEq(underlying.balanceOf(address(portal)), portalBefore);
  }

  /// Build a `Pool.ProcessWithdrawalRequest` for the default test portal: encodes a `withdraw`
  /// `processData` blob the Pool will forward to `OxidePortal.processWithdrawal`, and a matching
  /// `RewardContext` so the Pool's context-match check passes.
  function _buildWithdrawal(
    address _recipient,
    uint256 _amount,
    uint256 _processorTip,
    uint256 _proverTip,
    bytes32 _withdrawalId,
    uint256 _seed
  ) internal view returns (Pool.ProcessWithdrawalRequest memory request) {
    WithdrawParams memory p = _defaultWithdrawParams();
    p.recipient = _recipient;
    p.amount = _amount;
    p.processorTip = _processorTip;
    p.proverTip = _proverTip;
    p.withdrawalId = _withdrawalId;
    p.randomness = _seed;

    bytes32[] memory path = _dummyPath();
    IOxidePortal.WithdrawArgs memory args = IOxidePortal.WithdrawArgs({
      content: _content(p),
      epochNumber: p.epochNumber,
      numCheckpointsInEpoch: 1,
      leafIndex: p.leafIndex,
      path: path,
      checkpointNumber: p.checkpointNumber,
      withdrawalId: p.withdrawalId,
      teeSignature: _signTee(teePk, _finalDigest(p))
    });

    request = Pool.ProcessWithdrawalRequest({
      processData: abi.encodePacked(IOxidePortal.withdraw.selector, abi.encode(args)),
      subsidyContext: ITippedPortal.RewardContext({
        operationSelector: IOxidePortal.withdraw.selector,
        epochNumber: p.epochNumber,
        messageLeafIndex: p.leafIndex,
        pathLength: path.length,
        tip: p.processorTip,
        policyData: abi.encode(
          IOxidePortal.OxidePortalWithdrawPolicyData({
            recipient: p.recipient, recipientAmount: p.amount - p.processorTip - p.proverTip
          })
        )
      })
    });
  }
}
