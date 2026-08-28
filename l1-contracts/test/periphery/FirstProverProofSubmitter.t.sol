// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test} from "forge-std/Test.sol";

import {FirstProverProofSubmitter} from "@periphery/FirstProverProofSubmitter.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {IFirstProverCapture} from "@core/interfaces/IFirstProverCapture.sol";
import {Errors} from "@core/lib/Errors.sol";

import {IRollup, PublicInputArgs, SubmitEpochRootProofArgs} from "@aztec/core/interfaces/IRollup.sol";
import {ProposedHeader} from "@aztec/core/libraries/rollup/ProposedHeaderLib.sol";
import {IOutbox} from "@aztec/core/interfaces/messagebridge/IOutbox.sol";
import {ChainTips} from "@aztec/core/libraries/compressed-data/Tips.sol";
import {CommitteeAttestations} from "@aztec/core/libraries/rollup/AttestationLib.sol";
import {Epoch} from "@aztec/shared/libraries/TimeMath.sol";

/// @dev Stand-in for the rollup surface the wrapper and Portal actually touch: the proof submission
///      sink, the four reads the wrapper uses to derive strictness, and the reads Portal needs to
///      construct itself and to authorize first-prover capture.
contract MockSubmittingRollup {
  bool public submitReverts;
  uint256 public advanceProvenTo;

  uint256 public submitCount;
  uint256 public lastStart;
  uint256 public lastEnd;
  address public lastProverId;

  ChainTips internal _tips;
  Epoch internal _currentEpoch;
  uint256 internal _provenCheckpointNumber;
  uint256 internal _version;
  IOutbox internal _outbox;

  mapping(uint256 checkpointNumber => Epoch) internal _epochs;
  mapping(uint256 epoch => mapping(uint256 length => mapping(address prover => bool))) internal _hasSubmitted;

  error SubmitFailed();

  function setSubmitReverts(bool _v) external {
    submitReverts = _v;
  }

  function setAdvanceProvenTo(uint256 _v) external {
    advanceProvenTo = _v;
  }

  function submitEpochRootProof(SubmitEpochRootProofArgs calldata _args) external {
    if (submitReverts) revert SubmitFailed();
    submitCount += 1;
    lastStart = _args.start;
    lastEnd = _args.end;
    lastProverId = _args.args.proverId;
    if (advanceProvenTo != 0) _provenCheckpointNumber = advanceProvenTo;
  }

  function setTips(uint256 _pending, uint256 _proven) external {
    _tips = ChainTips({pending: _pending, proven: _proven});
  }

  function getTips() external view returns (ChainTips memory) {
    return _tips;
  }

  function setEpochForCheckpoint(uint256 _checkpointNumber, uint256 _epoch) external {
    _epochs[_checkpointNumber] = Epoch.wrap(_epoch);
  }

  function getEpochForCheckpoint(uint256 _checkpointNumber) external view returns (Epoch) {
    return _epochs[_checkpointNumber];
  }

  function setCurrentEpoch(uint256 _epoch) external {
    _currentEpoch = Epoch.wrap(_epoch);
  }

  function getCurrentEpoch() external view returns (Epoch) {
    return _currentEpoch;
  }

  function setProvenCheckpointNumber(uint256 _v) external {
    _provenCheckpointNumber = _v;
  }

  function getProvenCheckpointNumber() external view returns (uint256) {
    return _provenCheckpointNumber;
  }

  function setHasSubmitted(uint256 _epoch, uint256 _length, address _prover, bool _v) external {
    _hasSubmitted[_epoch][_length][_prover] = _v;
  }

  function getHasSubmitted(Epoch _epoch, uint256 _length, address _prover) external view returns (bool) {
    return _hasSubmitted[Epoch.unwrap(_epoch)][_length][_prover];
  }

  function setVersion(uint256 _v) external {
    _version = _v;
  }

  function getVersion() external view returns (uint256) {
    return _version;
  }

  function setOutbox(IOutbox _v) external {
    _outbox = _v;
  }

  function getOutbox() external view returns (IOutbox) {
    return _outbox;
  }
}

contract MockFirstProverCapture is IFirstProverCapture {
  MockSubmittingRollup internal immutable ROLLUP;
  mapping(uint256 checkpointNumber => address prover) public $firstProver;
  mapping(bytes32 slot => bool prepared) internal $prepared;

  constructor(MockSubmittingRollup _rollup) {
    ROLLUP = _rollup;
  }

  function prepareFirstProver(uint256 _checkpointNumber, address _prover) external {
    uint256 proven = ROLLUP.getProvenCheckpointNumber();
    require(proven < _checkpointNumber, Errors.OxidePortal__CheckpointAlreadyProven(_checkpointNumber, proven));
    $prepared[keccak256(abi.encode(_checkpointNumber, _prover))] = true;
  }

  function recordFirstProver(uint256 _checkpointNumber, uint256, address _prover) external {
    require($prepared[keccak256(abi.encode(_checkpointNumber, _prover))]);
    uint256 proven = ROLLUP.getProvenCheckpointNumber();
    require(proven == _checkpointNumber, Errors.OxidePortal__CheckpointNotJustProven(_checkpointNumber, proven));
    $firstProver[_checkpointNumber] = _prover;
  }
}

contract FirstProverProofSubmitterTest is Test {
  MockSubmittingRollup internal rollup;
  MockFirstProverCapture internal portal;
  FirstProverProofSubmitter internal submitter;

  address internal constant PROVER = address(0xBEEF);

  uint256 internal constant EPOCH = 3;
  uint256 internal constant LATER_EPOCH = EPOCH + 1;
  uint256 internal constant START = 9;
  uint256 internal constant END = 11;
  uint256 internal constant PROOF_LENGTH = END - START + 1;

  function setUp() public {
    rollup = new MockSubmittingRollup();
    rollup.setVersion(7);

    portal = new MockFirstProverCapture(rollup);
    submitter = new FirstProverProofSubmitter(IRollup(address(rollup)), IOxidePortal(address(portal)));

    // Wire the rollup so a successful capture is reachable: END sits in EPOCH, its predecessor
    // sits in an earlier epoch (so the boundary check in `assertFirstCheckpointInEpoch` passes),
    // and PROVER is in the submitter set at `(EPOCH, PROOF_LENGTH)`. Individual tests then layer
    // on what they need (proven tip, advance-on-submit, isProofComplete branch).
    rollup.setEpochForCheckpoint(END, EPOCH);
    rollup.setEpochForCheckpoint(START, EPOCH);
    rollup.setEpochForCheckpoint(START - 1, EPOCH - 1);
    rollup.setHasSubmitted(EPOCH, PROOF_LENGTH, PROVER, true);
  }

  /// @dev Minimal SubmitEpochRootProofArgs. The wrapper reads `start`, `end`, and `args.proverId`;
  ///      everything else is forwarded into the rollup mock which records but doesn't validate it.
  function _buildArgs() internal pure returns (SubmitEpochRootProofArgs memory) {
    return SubmitEpochRootProofArgs({
      start: START,
      end: END,
      args: PublicInputArgs({
        previousArchive: bytes32(0), endArchive: bytes32(0), outHash: bytes32(0), proverId: PROVER
      }),
      headers: new ProposedHeader[](0),
      attestations: CommitteeAttestations({signatureIndices: new bytes(0), signaturesOrAddresses: new bytes(0)}),
      blobInputs: new bytes(0),
      proof: new bytes(0)
    });
  }

  /// @dev Case A: a later checkpoint already exists in a later epoch → proof is complete.
  function _wireCompleteCaseA() internal {
    rollup.setTips({_pending: END + 1, _proven: 0});
    rollup.setEpochForCheckpoint(END + 1, LATER_EPOCH);
  }

  /// @dev Case A: a later checkpoint already exists in the same epoch → proof is partial.
  function _wirePartialCaseA() internal {
    rollup.setTips({_pending: END + 1, _proven: 0});
    rollup.setEpochForCheckpoint(END + 1, EPOCH);
  }

  /// @dev Case B: no later checkpoint, L1 time past the epoch boundary → proof is complete.
  function _wireCompleteCaseB() internal {
    rollup.setTips({_pending: END, _proven: 0});
    rollup.setCurrentEpoch(LATER_EPOCH);
  }

  /// @dev Case B: no later checkpoint, still inside END's epoch → proof is partial.
  function _wirePartialCaseB() internal {
    rollup.setTips({_pending: END, _proven: 0});
    rollup.setCurrentEpoch(EPOCH);
  }

  // ─── happy path: capture succeeds, $firstProver is bound ───

  function test_WhenCaptureSucceeds_ThenWritesFirstProverToPortal() external {
    _wirePartialCaseB();
    rollup.setProvenCheckpointNumber(END - 1); // prepare's `proven < end` check passes
    rollup.setAdvanceProvenTo(END); // submitEpochRootProof advances proven to END for record

    submitter.submitEpochRootProof(_buildArgs());

    assertEq(rollup.submitCount(), 1);
    assertEq(rollup.lastStart(), START, "start forwarded unchanged");
    assertEq(rollup.lastEnd(), END, "end forwarded unchanged");
    assertEq(rollup.lastProverId(), PROVER, "proverId forwarded unchanged");
    assertEq(portal.$firstProver(END), PROVER, "Portal bound PROVER as first-prover for END");
  }

  // ─── strictness on prepareFirstProver: triggered by checkpoint already proven ───

  function test_GivenPartialProof_AndPortalPrepareReverts_ThenWrapperReverts() external {
    // Proven tip is already at END → Portal.prepareFirstProver reverts with CheckpointAlreadyProven.
    // Partial proof → wrapper is strict → revert propagates.
    _wirePartialCaseB();
    rollup.setProvenCheckpointNumber(END);

    vm.expectRevert(abi.encodeWithSelector(Errors.OxidePortal__CheckpointAlreadyProven.selector, END, END));
    submitter.submitEpochRootProof(_buildArgs());
  }

  function test_GivenCompleteProof_CaseA_AndPortalPrepareReverts_ThenProofStillLands() external {
    // Complete proof via Case A → wrapper swallows Portal.prepareFirstProver revert and the proof
    // still reaches the rollup. No capture state is written.
    _wireCompleteCaseA();
    rollup.setProvenCheckpointNumber(END);

    submitter.submitEpochRootProof(_buildArgs());

    assertEq(rollup.submitCount(), 1, "complete-epoch proof must reach the rollup");
    assertEq(portal.$firstProver(END), address(0), "capture failed; no first-prover bound");
  }

  function test_GivenCompleteProof_CaseB_AndPortalPrepareReverts_ThenProofStillLands() external {
    _wireCompleteCaseB();
    rollup.setProvenCheckpointNumber(END);

    submitter.submitEpochRootProof(_buildArgs());

    assertEq(rollup.submitCount(), 1);
    assertEq(portal.$firstProver(END), address(0));
  }

  // ─── isProofComplete Case A partial branch (covered via prepare-revert path) ───

  function test_GivenPartialProof_CaseA_AndPortalPrepareReverts_ThenWrapperReverts() external {
    // Sibling to the Case B partial test, exercising the `nextEpoch == endEpoch` branch.
    _wirePartialCaseA();
    rollup.setProvenCheckpointNumber(END);

    vm.expectRevert(abi.encodeWithSelector(Errors.OxidePortal__CheckpointAlreadyProven.selector, END, END));
    submitter.submitEpochRootProof(_buildArgs());
  }

  // ─── strictness on recordFirstProver: triggered by proven tip not advancing ───

  function test_GivenPartialProof_AndPortalRecordReverts_ThenWrapperReverts() external {
    // Prepare succeeds (proven < END), but the rollup mock doesn't advance the proven tip when
    // submitEpochRootProof runs. recordFirstProver's `proven == end` check fails. Partial proof →
    // strict → revert propagates.
    _wirePartialCaseB();
    rollup.setProvenCheckpointNumber(END - 1);

    vm.expectRevert(abi.encodeWithSelector(Errors.OxidePortal__CheckpointNotJustProven.selector, END, END - 1));
    submitter.submitEpochRootProof(_buildArgs());
  }

  function test_GivenCompleteProof_AndPortalRecordReverts_ThenProofStillLands() external {
    _wireCompleteCaseB();
    rollup.setProvenCheckpointNumber(END - 1);

    submitter.submitEpochRootProof(_buildArgs());

    assertEq(rollup.submitCount(), 1);
    assertEq(portal.$firstProver(END), address(0), "record failed; no first-prover bound");
  }

  // ─── rollup-side revert short-circuits record ───

  function test_WhenRollupReverts_ThenRecordIsNotAttempted() external {
    // If the wrapper ever reached `_recordCapture` after a failed `submitEpochRootProof`, Portal's
    // `recordFirstProver` would revert with `CheckpointNotJustProven` (proven didn't advance).
    // Seeing the rollup's `SubmitFailed` propagate instead is direct evidence that control never
    // crossed the proof submission point.
    _wirePartialCaseB();
    rollup.setProvenCheckpointNumber(END - 1);
    rollup.setSubmitReverts(true);

    vm.expectRevert(MockSubmittingRollup.SubmitFailed.selector);
    submitter.submitEpochRootProof(_buildArgs());
  }
}
