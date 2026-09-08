// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test} from "forge-std/Test.sol";

import {FirstProverProofSubmitter} from "@periphery/FirstProverProofSubmitter.sol";
import {Pool} from "@periphery/Pool.sol";
import {SIPAFactory} from "@periphery/SIPAFactory.sol";
import {deployTestNameRegistry} from "@test/helpers/TestNameRegistry.sol";
import {Errors} from "@periphery/Errors.sol";

import {IRollup, PublicInputArgs, SubmitEpochRootProofArgs} from "@aztec/core/interfaces/IRollup.sol";
import {ProposedHeader} from "@aztec/core/libraries/rollup/ProposedHeaderLib.sol";
import {IOutbox} from "@aztec/core/interfaces/messagebridge/IOutbox.sol";
import {ChainTips} from "@aztec/core/libraries/compressed-data/Tips.sol";
import {CommitteeAttestations} from "@aztec/core/libraries/rollup/AttestationLib.sol";
import {Epoch} from "@aztec/shared/libraries/TimeMath.sol";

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

contract FirstProverProofSubmitterTest is Test {
  MockSubmittingRollup internal rollup;
  Pool internal pool;
  FirstProverProofSubmitter internal submitter;

  address internal constant OWNER = address(0xC0FFEE);
  address internal constant PROVER = address(0xBEEF);

  uint256 internal constant EPOCH = 3;
  uint256 internal constant LATER_EPOCH = EPOCH + 1;
  uint256 internal constant START = 9;
  uint256 internal constant END = 11;
  uint256 internal constant PROOF_LENGTH = END - START + 1;

  function setUp() public {
    rollup = new MockSubmittingRollup();
    rollup.setVersion(7);

    pool = new Pool(IRollup(address(rollup)), OWNER, address(deployTestNameRegistry(OWNER)));
    submitter = new FirstProverProofSubmitter(IRollup(address(rollup)), pool);

    rollup.setEpochForCheckpoint(END, EPOCH);
    rollup.setEpochForCheckpoint(START, EPOCH);
    rollup.setEpochForCheckpoint(START - 1, EPOCH - 1);
    rollup.setHasSubmitted(EPOCH, PROOF_LENGTH, PROVER, true);
  }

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

  function _wireCompleteCaseA() internal {
    rollup.setTips({_pending: END + 1, _proven: 0});
    rollup.setEpochForCheckpoint(END + 1, LATER_EPOCH);
  }

  function _wirePartialCaseA() internal {
    rollup.setTips({_pending: END + 1, _proven: 0});
    rollup.setEpochForCheckpoint(END + 1, EPOCH);
  }

  function _wireCompleteCaseB() internal {
    rollup.setTips({_pending: END, _proven: 0});
    rollup.setCurrentEpoch(LATER_EPOCH);
  }

  function _wirePartialCaseB() internal {
    rollup.setTips({_pending: END, _proven: 0});
    rollup.setCurrentEpoch(EPOCH);
  }

  function test_WhenCaptureSucceeds_ThenWritesFirstProverToPool() external {
    _wirePartialCaseB();
    rollup.setProvenCheckpointNumber(END - 1);
    rollup.setAdvanceProvenTo(END);

    submitter.submitEpochRootProof(_buildArgs());

    assertEq(rollup.submitCount(), 1);
    assertEq(rollup.lastStart(), START, "start forwarded unchanged");
    assertEq(rollup.lastEnd(), END, "end forwarded unchanged");
    assertEq(rollup.lastProverId(), PROVER, "proverId forwarded unchanged");
    assertEq(pool.$firstProver(END), PROVER, "Pool bound PROVER as first-prover for END");
  }

  function test_GivenPartialProof_AndPoolPrepareReverts_ThenWrapperReverts() external {
    _wirePartialCaseB();
    rollup.setProvenCheckpointNumber(END);

    vm.expectRevert(abi.encodeWithSelector(Errors.Pool__CheckpointAlreadyProven.selector, END, END));
    submitter.submitEpochRootProof(_buildArgs());
  }

  function test_GivenCompleteProof_CaseA_AndPoolPrepareReverts_ThenProofStillLands() external {
    _wireCompleteCaseA();
    rollup.setProvenCheckpointNumber(END);

    submitter.submitEpochRootProof(_buildArgs());

    assertEq(rollup.submitCount(), 1, "complete-epoch proof must reach the rollup");
    assertEq(pool.$firstProver(END), address(0), "capture failed; no first-prover bound");
  }

  function test_GivenCompleteProof_CaseB_AndPoolPrepareReverts_ThenProofStillLands() external {
    _wireCompleteCaseB();
    rollup.setProvenCheckpointNumber(END);

    submitter.submitEpochRootProof(_buildArgs());

    assertEq(rollup.submitCount(), 1);
    assertEq(pool.$firstProver(END), address(0));
  }

  function test_GivenPartialProof_CaseA_AndPoolPrepareReverts_ThenWrapperReverts() external {
    _wirePartialCaseA();
    rollup.setProvenCheckpointNumber(END);

    vm.expectRevert(abi.encodeWithSelector(Errors.Pool__CheckpointAlreadyProven.selector, END, END));
    submitter.submitEpochRootProof(_buildArgs());
  }

  function test_GivenPartialProof_AndPoolRecordReverts_ThenWrapperReverts() external {
    _wirePartialCaseB();
    rollup.setProvenCheckpointNumber(END - 1);

    vm.expectRevert(abi.encodeWithSelector(Errors.Pool__CheckpointNotJustProven.selector, END, END - 1));
    submitter.submitEpochRootProof(_buildArgs());
  }

  function test_GivenCompleteProof_AndPoolRecordReverts_ThenProofStillLands() external {
    _wireCompleteCaseB();
    rollup.setProvenCheckpointNumber(END - 1);

    submitter.submitEpochRootProof(_buildArgs());

    assertEq(rollup.submitCount(), 1);
    assertEq(pool.$firstProver(END), address(0), "record failed; no first-prover bound");
  }

  function test_WhenRollupReverts_ThenRecordIsNotAttempted() external {
    _wirePartialCaseB();
    rollup.setProvenCheckpointNumber(END - 1);
    rollup.setSubmitReverts(true);

    vm.expectRevert(MockSubmittingRollup.SubmitFailed.selector);
    submitter.submitEpochRootProof(_buildArgs());
  }
}
