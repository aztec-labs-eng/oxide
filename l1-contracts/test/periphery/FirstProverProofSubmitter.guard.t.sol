// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {FirstProverProofSubmitter} from "@periphery/FirstProverProofSubmitter.sol";
import {IRollup} from "@aztec/core/interfaces/IRollup.sol";
import {SubmitEpochRootProofArgs, PublicInputArgs} from "@aztec/core/interfaces/IRollup.sol";
import {ProposedHeader} from "@aztec/core/libraries/rollup/ProposedHeaderLib.sol";
import {CommitteeAttestations} from "@aztec/core/libraries/rollup/AttestationLib.sol";
import {ChainTips} from "@aztec/core/libraries/compressed-data/Tips.sol";
import {Epoch} from "@aztec/shared/libraries/TimeMath.sol";
import {MockRollup} from "@test/fixtures/MockRollup.sol";
import {Test} from "forge-std/Test.sol";

/// @dev Adds the submission surface `FirstProverProofSubmitter` forwards to on top of the shared
///      `MockRollup` fixture, which already implements `IRollupFirstProver`.
contract MockSubmittingRollup is MockRollup {
  ChainTips internal tips;
  Epoch internal currentEpoch;
  uint256 internal advanceProvenTo;
  uint256 internal submitCount;
  uint256 internal lastStart;
  uint256 internal lastEnd;
  address internal lastProver;
  bool internal submitReverts;

  error SubmitFailed();

  function setTips(uint256 _pending, uint256 _proven) external {
    tips = ChainTips({pending: _pending, proven: _proven});
  }

  function setCurrentEpoch(uint256 _epoch) external {
    currentEpoch = Epoch.wrap(_epoch);
  }

  function setAdvanceProvenTo(uint256 _checkpointNumber) external {
    advanceProvenTo = _checkpointNumber;
  }

  function setSubmitReverts(bool _submitReverts) external {
    submitReverts = _submitReverts;
  }

  function getTips() external view returns (ChainTips memory) {
    return tips;
  }

  function getCurrentEpoch() external view returns (Epoch) {
    return currentEpoch;
  }

  function submitEpochRootProof(SubmitEpochRootProofArgs calldata _args) external {
    if (submitReverts) revert SubmitFailed();
    submitCount++;
    lastStart = _args.start;
    lastEnd = _args.end;
    lastProver = _args.args.proverId;
    if (advanceProvenTo != 0) provenCheckpointNumber = advanceProvenTo;
  }

  function getSubmitCount() external view returns (uint256) {
    return submitCount;
  }

  function getLastStart() external view returns (uint256) {
    return lastStart;
  }

  function getLastEnd() external view returns (uint256) {
    return lastEnd;
  }

  function getLastProver() external view returns (address) {
    return lastProver;
  }
}

contract FirstProverProofSubmitterGuardTest is Test {
  address internal constant PROVER = address(0xBEEF);
  address internal constant OTHER_PROVER = address(0xDEAD);

  function _args() internal pure returns (SubmitEpochRootProofArgs memory) {
    return SubmitEpochRootProofArgs({
      start: 9,
      end: 11,
      args: PublicInputArgs({
        previousArchive: bytes32(0), endArchive: bytes32(0), outHash: bytes32(0), proverId: PROVER
      }),
      headers: new ProposedHeader[](0),
      attestations: CommitteeAttestations({signatureIndices: new bytes(0), signaturesOrAddresses: new bytes(0)}),
      blobInputs: new bytes(0),
      proof: new bytes(0)
    });
  }

  function _buildRollup(uint256 _nextEpoch) internal returns (MockSubmittingRollup) {
    MockSubmittingRollup proofRollup = new MockSubmittingRollup();
    proofRollup.setCheckpoint(8, bytes32(0), 2);
    proofRollup.setCheckpoint(9, bytes32(0), 3);
    proofRollup.setCheckpoint(10, bytes32(0), 3);
    proofRollup.setCheckpoint(11, bytes32(0), 3);
    proofRollup.setCheckpoint(12, bytes32(0), _nextEpoch);
    proofRollup.setTips(12, 0);
    proofRollup.setCurrentEpoch(_nextEpoch);
    proofRollup.setHasSubmitted(3, 3, PROVER, true);
    return proofRollup;
  }

  function testPinsRollup() external {
    MockSubmittingRollup proofRollup = _buildRollup(3);
    FirstProverProofSubmitter submitter = new FirstProverProofSubmitter(IRollup(address(proofRollup)));
    assertEq(address(submitter.ROLLUP()), address(proofRollup));
  }

  /// @dev Partial proof, and the rollup already recorded `PROVER` first for the checkpoint: passes.
  function testPartialProofPassesWhenSelfIsFirst() external {
    MockSubmittingRollup proofRollup = _buildRollup(3);
    proofRollup.setFirstProvenBy(11, PROVER);
    FirstProverProofSubmitter submitter = new FirstProverProofSubmitter(IRollup(address(proofRollup)));
    submitter.submitEpochRootProof(_args());
    assertEq(proofRollup.getSubmitCount(), 1);
    assertEq(proofRollup.getLastStart(), 9);
    assertEq(proofRollup.getLastEnd(), 11);
    assertEq(proofRollup.getLastProver(), PROVER);
  }

  /// @dev Partial proof, but another prover's tx landed first for the checkpoint: reverts, so a
  ///      losing prover submitting privately (Flashbots Protect) never pays for the submission.
  function testPartialProofRevertsWhenAnotherProverIsFirst() external {
    MockSubmittingRollup proofRollup = _buildRollup(3);
    proofRollup.setFirstProvenBy(11, OTHER_PROVER);
    FirstProverProofSubmitter submitter = new FirstProverProofSubmitter(IRollup(address(proofRollup)));
    vm.expectRevert(
      abi.encodeWithSelector(
        FirstProverProofSubmitter.FirstProverProofSubmitter__NotFirstProver.selector, 11, PROVER, OTHER_PROVER
      )
    );
    submitter.submitEpochRootProof(_args());
    // The guard's revert unwinds the whole transaction, including the forwarded submission.
    assertEq(proofRollup.getSubmitCount(), 0);
  }

  /// @dev Partial proof, and the rollup never recorded a first prover (zero address): reverts.
  function testPartialProofRevertsWhenNoFirstProverRecorded() external {
    MockSubmittingRollup proofRollup = _buildRollup(3);
    FirstProverProofSubmitter submitter = new FirstProverProofSubmitter(IRollup(address(proofRollup)));
    vm.expectRevert(
      abi.encodeWithSelector(
        FirstProverProofSubmitter.FirstProverProofSubmitter__NotFirstProver.selector, 11, PROVER, address(0)
      )
    );
    submitter.submitEpochRootProof(_args());
  }

  /// @dev Complete proof (covers every checkpoint in its epoch): lands even though another prover
  ///      was recorded first, since the tip is incidental to a complete-epoch proof.
  function testCompleteProofLandsWhenAnotherProverIsFirst() external {
    MockSubmittingRollup proofRollup = _buildRollup(4);
    proofRollup.setFirstProvenBy(11, OTHER_PROVER);
    FirstProverProofSubmitter submitter = new FirstProverProofSubmitter(IRollup(address(proofRollup)));
    submitter.submitEpochRootProof(_args());
    assertEq(proofRollup.getSubmitCount(), 1);
    assertEq(proofRollup.getLastProver(), PROVER);
  }

  /// @dev Complete proof, no first prover recorded at all: still lands.
  function testCompleteProofLandsWhenNoFirstProverRecorded() external {
    MockSubmittingRollup proofRollup = _buildRollup(4);
    FirstProverProofSubmitter submitter = new FirstProverProofSubmitter(IRollup(address(proofRollup)));
    submitter.submitEpochRootProof(_args());
    assertEq(proofRollup.getSubmitCount(), 1);
  }

  /// @dev A pending-end partial proof (checkpoint 11 is still the pending tip) is still partial:
  ///      reverts when another prover was recorded first.
  function testPendingEndPartialProofRevertsWhenAnotherProverIsFirst() external {
    MockSubmittingRollup proofRollup = _buildRollup(3);
    proofRollup.setTips(11, 0);
    proofRollup.setFirstProvenBy(11, OTHER_PROVER);
    FirstProverProofSubmitter submitter = new FirstProverProofSubmitter(IRollup(address(proofRollup)));
    vm.expectRevert(
      abi.encodeWithSelector(
        FirstProverProofSubmitter.FirstProverProofSubmitter__NotFirstProver.selector, 11, PROVER, OTHER_PROVER
      )
    );
    submitter.submitEpochRootProof(_args());
  }

  /// @dev A pending-end proof past the epoch boundary is complete: lands regardless.
  function testPendingEndCompleteProofLandsWhenAnotherProverIsFirst() external {
    MockSubmittingRollup proofRollup = _buildRollup(4);
    proofRollup.setTips(11, 0);
    proofRollup.setFirstProvenBy(11, OTHER_PROVER);
    FirstProverProofSubmitter submitter = new FirstProverProofSubmitter(IRollup(address(proofRollup)));
    submitter.submitEpochRootProof(_args());
    assertEq(proofRollup.getSubmitCount(), 1);
  }

  /// @dev The rollup's own revert propagates unchanged; the guard never runs.
  function testRollupRevertPropagates() external {
    MockSubmittingRollup proofRollup = _buildRollup(3);
    proofRollup.setSubmitReverts(true);
    FirstProverProofSubmitter submitter = new FirstProverProofSubmitter(IRollup(address(proofRollup)));
    vm.expectRevert(MockSubmittingRollup.SubmitFailed.selector);
    submitter.submitEpochRootProof(_args());
    assertEq(proofRollup.getSubmitCount(), 0);
  }
}
