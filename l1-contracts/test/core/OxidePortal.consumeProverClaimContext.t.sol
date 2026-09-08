// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {OxidePortal} from "@core/OxidePortal.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {ITippedPortal} from "@core/interfaces/ITippedPortal.sol";
import {OxidePortalBase} from "@test/core/OxidePortalBase.t.sol";
import {Errors as CoreErrors} from "@core/lib/Errors.sol";

contract OxidePortalConsumeProverClaimContextTest is OxidePortalBase {
  function _claimData(WithdrawParams memory _p, bytes memory _sig) internal pure returns (bytes memory) {
    return abi.encodePacked(
      IOxidePortal.withdraw.selector,
      abi.encode(
        IOxidePortal.ProverClaimArgs({
          content: _content(_p),
          checkpointNumber: _p.checkpointNumber,
          withdrawalId: _p.withdrawalId,
          teeSignature: _sig
        })
      )
    );
  }

  function _ctx(WithdrawParams memory _p) internal pure returns (ITippedPortal.RewardContext memory) {
    return ITippedPortal.RewardContext({
      operationSelector: IOxidePortal.withdraw.selector,
      epochNumber: _p.epochNumber,
      messageLeafIndex: _p.leafIndex,
      pathLength: 0,
      tip: _p.proverTip,
      policyData: ""
    });
  }

  function _callAsPool(bytes memory _data, ITippedPortal.RewardContext memory _context, uint256 _proofLength)
    internal
    returns (bytes32 messageContent, bytes4 operationSelector, uint256 tip, bytes memory policyData)
  {
    vm.prank(address(pool));
    return portal.consumeProverClaimContext(_data, _context.epochNumber, _proofLength);
  }

  function _freezeAtEpoch(uint256 _epoch, uint256 _checkpointCount) internal {
    _setCheckpoint(_epoch);
    outbox.setRoot(_epoch, _checkpointCount, bytes32(uint256(0xF11B)));
    vm.prank(OWNER);
    portal.freeze();
  }

  function test_GivenValidClaim_WhenConsumeProverClaimContext()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-withdraw-happy")
  {
    WithdrawParams memory p = _defaultWithdrawParams();
    p.proverTip = 4 ether;
    bytes memory sig = _signTee(teePk, _finalDigest(p));

    (bytes32 messageContent, bytes4 operationSelector, uint256 tip, bytes memory policyData) =
      _callAsPool(_claimData(p, sig), _ctx(p), 1);

    assertEq(messageContent, _contentHash(p));
    assertEq(operationSelector, IOxidePortal.withdraw.selector);
    assertEq(abi.decode(policyData, (IOxidePortal.OxidePortalProverClaimPolicyData)).recipient, p.recipient);
    assertEq(tip, p.proverTip);
  }

  function test_GivenUnknownCheckpoint_WhenConsumeProverClaimContext_ThenReverts()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-withdraw-unknown-checkpoint")
  {
    WithdrawParams memory p = _defaultWithdrawParams();
    p.proverTip = 1 ether;
    p.checkpointNumber = p.checkpointNumber + 100;
    bytes memory sig = _signTee(teePk, _finalDigest(p));

    vm.expectRevert(CoreErrors.OxidePortal__UnknownCheckpoint.selector);
    _callAsPool(_claimData(p, sig), _ctx(p), 1);
  }

  function test_GivenUnprovenCheckpoint_WhenConsumeProverClaimContext_ThenReverts()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-withdraw-unproven-checkpoint")
  {
    WithdrawParams memory p = _defaultWithdrawParams();
    p.proverTip = 1 ether;
    p.checkpointNumber = rollup.getProvenCheckpointNumber() + 1;
    rollup.setArchive(p.checkpointNumber, p.archiveRoot);
    bytes memory sig = _signTee(teePk, _finalDigest(p));

    vm.expectRevert(CoreErrors.OxidePortal__UnprovenCheckpoint.selector);
    _callAsPool(_claimData(p, sig), _ctx(p), 1);
  }

  function test_GivenUnregisteredTee_WhenConsumeProverClaimContext_ThenReverts() external givenPortalIsInitialized {
    WithdrawParams memory p = _defaultWithdrawParams();
    (, uint256 unregisteredPk) = makeAddrAndKey("tee-unreg");
    bytes memory sig = _signTee(unregisteredPk, _finalDigest(p));

    vm.expectRevert(CoreErrors.OxidePortal__UnregisteredTEE.selector);
    _callAsPool(_claimData(p, sig), _ctx(p), 1);
  }

  function test_GivenFrozenAndEpochBeforeFreeze_WhenConsumeProverClaimContext()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-withdraw-pre-freeze")
    givenPortalIsFrozen
  {
    WithdrawParams memory p = _defaultWithdrawParams();
    p.epochNumber = portal.$freezeEpochNumber() - 1;
    bytes memory sig = _signTee(teePk, _finalDigest(p));

    (,,, bytes memory policyData) = _callAsPool(_claimData(p, sig), _ctx(p), 1);
    assertEq(abi.decode(policyData, (IOxidePortal.OxidePortalProverClaimPolicyData)).recipient, p.recipient);
  }

  function test_GivenFrozenAndFreezeEpochProofWithinFreezeDepth_WhenConsumeProverClaimContext()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-refund-freeze-epoch-ok")
  {
    WithdrawParams memory p = _defaultWithdrawParams();
    _freezeAtEpoch(p.epochNumber, 3);

    bytes memory sig = _signTee(teePk, _finalDigest(p));

    (, bytes4 operationSelector,, bytes memory policyData) = _callAsPool(_claimData(p, sig), _ctx(p), 3);
    assertEq(operationSelector, IOxidePortal.withdraw.selector);
    IOxidePortal.OxidePortalProverClaimPolicyData memory policy =
      abi.decode(policyData, (IOxidePortal.OxidePortalProverClaimPolicyData));
    assertEq(policy.recipient, p.recipient);
  }

  function test_GivenFrozenAndFreezeEpochProofDepthPastFreeze_WhenConsumeProverClaimContext_ThenReverts()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-refund-freeze-epoch-deep")
  {
    WithdrawParams memory p = _defaultWithdrawParams();
    _freezeAtEpoch(p.epochNumber, 3);

    bytes memory sig = _signTee(teePk, _finalDigest(p));

    vm.expectRevert(CoreErrors.OxidePortal__ProofDepthPastFreeze.selector);
    _callAsPool(_claimData(p, sig), _ctx(p), 4);
  }

  function test_GivenFrozenAndEpochAfterFreeze_WhenConsumeProverClaimContext_ThenReverts()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-refund-after-freeze")
    givenPortalIsFrozen
  {
    WithdrawParams memory p = _defaultWithdrawParams();
    p.epochNumber = portal.$freezeEpochNumber() + 1;
    bytes memory sig = _signTee(teePk, _finalDigest(p));

    vm.expectRevert(CoreErrors.OxidePortal__EpochPastFreeze.selector);
    _callAsPool(_claimData(p, sig), _ctx(p), 1);
  }

  function test_GivenFrozenAndCheckpointAfterFreeze_WhenConsumeProverClaimContext_ThenReverts()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-refund-checkpoint-past-freeze")
    givenPortalIsFrozen
  {
    WithdrawParams memory p = _defaultWithdrawParams();
    p.epochNumber = portal.$freezeEpochNumber() - 1;
    p.checkpointNumber = portal.$freezeCheckpointNumber() + 1;
    bytes memory sig = _signTee(teePk, _finalDigest(p));

    vm.expectRevert(CoreErrors.OxidePortal__CheckpointPastFreeze.selector);
    _callAsPool(_claimData(p, sig), _ctx(p), 1);
  }

  function test_GivenUnknownSelector_WhenConsumeProverClaimContext_ThenReverts() external givenPortalIsInitialized {
    bytes4 fake = bytes4(0xDEADBEEF);
    bytes memory data = abi.encodePacked(fake);
    vm.expectRevert(abi.encodeWithSelector(CoreErrors.OxidePortal__UnsupportedOperation.selector, fake));
    _callAsPool(data, _ctx(_defaultWithdrawParams()), 0);
  }

  function test_GivenNonPoolCaller_WhenConsumeProverClaimContext_ThenReverts() external givenPortalIsInitialized {
    bytes memory data = abi.encodePacked(IOxidePortal.withdraw.selector);
    vm.expectRevert(CoreErrors.OxidePortal__NotPool.selector);
    portal.consumeProverClaimContext(data, _ctx(_defaultWithdrawParams()).epochNumber, 0);
  }

  function test_GivenSameWithdrawalIdReused_WhenConsumeProverClaimContext_ThenReverts()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-withdraw-replay")
  {
    WithdrawParams memory p = _defaultWithdrawParams();
    p.proverTip = 1 ether;
    bytes memory sig = _signTee(teePk, _finalDigest(p));

    _callAsPool(_claimData(p, sig), _ctx(p), 1);

    vm.expectRevert(
      abi.encodeWithSelector(CoreErrors.OxidePortal__WithdrawalProverClaimAlreadyMade.selector, p.withdrawalId)
    );
    _callAsPool(_claimData(p, sig), _ctx(p), 1);
  }

  function test_GivenSameWithdrawalIdDifferentLeaf_WhenConsumeProverClaimContext_ThenReverts()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-withdraw-replay-different-leaf")
  {
    WithdrawParams memory p = _defaultWithdrawParams();
    p.leafIndex = 10;
    p.proverTip = 1 ether;
    bytes memory sig = _signTee(teePk, _finalDigest(p));

    _callAsPool(_claimData(p, sig), _ctx(p), 1);

    p.leafIndex = 11;
    vm.expectRevert(
      abi.encodeWithSelector(CoreErrors.OxidePortal__WithdrawalProverClaimAlreadyMade.selector, p.withdrawalId)
    );
    _callAsPool(_claimData(p, sig), _ctx(p), 1);
  }

  function test_L2PortalReturnsInitializedAddress() external givenPortalIsInitialized {
    assertEq(portal.L2_PORTAL(), L2_PORTAL);
  }
}

contract OxidePortalConsumeProverClaimContextFpcCutTest is OxidePortalConsumeProverClaimContextTest {
  uint256 internal constant CUT = 25e16;

  function setUp() public override {
    fpcFundingCut = CUT;
    super.setUp();
  }

  function test_GivenFpcCut_WhenConsumeProverClaimContext()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-claim-cut")
  {
    WithdrawParams memory p = _defaultWithdrawParams();
    p.proverTip = 4 ether;
    p.processorTip = 1 ether;
    bytes memory sig = _signTee(teePk, _finalDigest(p));

    (,,, bytes memory policyData) = _callAsPool(_claimData(p, sig), _ctx(p), 1);

    IOxidePortal.OxidePortalProverClaimPolicyData memory policy =
      abi.decode(policyData, (IOxidePortal.OxidePortalProverClaimPolicyData));
    assertEq(policy.recipientAmount, p.amount - p.processorTip - p.proverTip);
  }
}
