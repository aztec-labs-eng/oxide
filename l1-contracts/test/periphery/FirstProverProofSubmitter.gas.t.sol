// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test} from "forge-std/Test.sol";
import {console2} from "forge-std/console2.sol";

import {FirstProverProofSubmitter} from "@periphery/FirstProverProofSubmitter.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {IFirstProverCapture} from "@core/interfaces/IFirstProverCapture.sol";
import {ProverClaimLib} from "@core/lib/ProverClaimLib.sol";
import {Errors} from "@core/lib/Errors.sol";

import {IRollup, SubmitEpochRootProofArgs, PublicInputArgs} from "@aztec/core/interfaces/IRollup.sol";
import {ProposedHeader} from "@aztec/core/libraries/rollup/ProposedHeaderLib.sol";
import {IOutbox} from "@aztec/core/interfaces/messagebridge/IOutbox.sol";
import {ChainTips} from "@aztec/core/libraries/compressed-data/Tips.sol";
import {CommitteeAttestations} from "@aztec/core/libraries/rollup/AttestationLib.sol";
import {Epoch} from "@aztec/shared/libraries/TimeMath.sol";

/// @notice Rollup stub whose `submitEpochRootProof` does no proof work — it only advances the proven
///         tip to `_args.end`, the one side effect `recordFirstProver` depends on. Subtracting this
///         stub's cost from a full submitter call isolates the capture overhead (the real proof's
///         gas is measured separately and lives in atlatl-js config as ROLLUP__SUBMIT_EPOCH_ROOT_PROOF_GAS).
///         The view getters are storage-backed so their SLOADs approximate the real Rollup's. `getTips`
///         and `getCurrentEpoch` back the wrapper's `isProofComplete` strictness check.
contract StubRollup {
  uint256 internal proven;
  ChainTips internal tips;
  Epoch internal currentEpoch;
  mapping(uint256 => uint256) internal epochs;
  mapping(uint256 => mapping(uint256 => mapping(address => bool))) internal submitted;

  function setProven(uint256 _checkpointNumber) external {
    proven = _checkpointNumber;
  }

  function setEpoch(uint256 _checkpointNumber, uint256 _epoch) external {
    epochs[_checkpointNumber] = _epoch;
  }

  function setTips(uint256 _pending) external {
    tips = ChainTips({pending: _pending, proven: 0});
  }

  function setCurrentEpoch(uint256 _epoch) external {
    currentEpoch = Epoch.wrap(_epoch);
  }

  function setHasSubmitted(uint256 _epoch, uint256 _length, address _prover) external {
    submitted[_epoch][_length][_prover] = true;
  }

  function submitEpochRootProof(SubmitEpochRootProofArgs calldata _args) external {
    proven = _args.end;
  }

  function getProvenCheckpointNumber() external view returns (uint256) {
    return proven;
  }

  function getTips() external view returns (ChainTips memory) {
    return tips;
  }

  function getCurrentEpoch() external view returns (Epoch) {
    return currentEpoch;
  }

  function getEpochForCheckpoint(uint256 _checkpointNumber) external view returns (Epoch) {
    return Epoch.wrap(epochs[_checkpointNumber]);
  }

  function getHasSubmitted(Epoch _epoch, uint256 _length, address _prover) external view returns (bool) {
    return submitted[Epoch.unwrap(_epoch)][_length][_prover];
  }

  function getOutbox() external pure returns (IOutbox) {
    return IOutbox(address(0));
  }

  function getVersion() external pure returns (uint256) {
    return 7;
  }
}

contract FirstProverCaptureGasHarness is IFirstProverCapture {
  IRollup internal immutable ROLLUP;
  mapping(uint256 checkpointNumber => address prover) public $firstProver;

  constructor(IRollup _rollup) {
    ROLLUP = _rollup;
  }

  function prepareFirstProver(uint256 _checkpointNumber, address _prover) external {
    require(_prover != address(0), Errors.OxidePortal__InvalidProver());
    uint256 proven = ROLLUP.getProvenCheckpointNumber();
    require(proven < _checkpointNumber, Errors.OxidePortal__CheckpointAlreadyProven(_checkpointNumber, proven));
    bytes32 slot = _computeFirstProverSlot(_checkpointNumber, _prover);
    assembly {
      tstore(slot, 1)
    }
  }

  function recordFirstProver(uint256 _checkpointNumber, uint256 _proofLength, address _prover) external {
    bytes32 slot = _computeFirstProverSlot(_checkpointNumber, _prover);
    uint256 prepared;
    assembly {
      prepared := tload(slot)
    }
    require(prepared == 1, Errors.OxidePortal__FirstProverNotPrepared(_checkpointNumber, _prover));
    uint256 proven = ROLLUP.getProvenCheckpointNumber();
    require(proven == _checkpointNumber, Errors.OxidePortal__CheckpointNotJustProven(_checkpointNumber, proven));
    address existing = $firstProver[_checkpointNumber];
    require(existing == address(0), Errors.OxidePortal__FirstProverAlreadyRecorded(_checkpointNumber, existing));
    require(
      _proofLength > 0 && _proofLength <= _checkpointNumber,
      Errors.OxidePortal__InvalidProofLengthForCheckpoint(_checkpointNumber, _proofLength)
    );
    uint256 epochNumber = Epoch.unwrap(ROLLUP.getEpochForCheckpoint(_checkpointNumber));
    uint256 firstCheckpointInEpoch = _checkpointNumber - _proofLength + 1;
    ProverClaimLib.assertFirstCheckpointInEpoch(ROLLUP, _checkpointNumber, epochNumber, firstCheckpointInEpoch);
    require(
      ROLLUP.getHasSubmitted(Epoch.wrap(epochNumber), _proofLength, _prover),
      Errors.OxidePortal__ProverDidNotSubmit(_prover, epochNumber, _proofLength)
    );
    $firstProver[_checkpointNumber] = _prover;
  }

  function _computeFirstProverSlot(uint256 _checkpointNumber, address _prover) internal pure returns (bytes32) {
    return keccak256(abi.encode("OxidePortal.firstProverSlot", _checkpointNumber, _prover));
  }
}

/// @notice Measures the gas the `FirstProverProofSubmitter` adds on top of a bare `submitEpochRootProof`
///         in strict mode (the partial-proof path used for prover-claim early submission). The
///         reported `capture overhead` is what gets added to ROLLUP__SUBMIT_EPOCH_ROOT_PROOF_GAS to
///         get ROLLUP__SUBMIT_EPOCH_PROOF_GAS in atlatl-js profitable_partial_epoch_policy/config.ts.
contract FirstProverProofSubmitterGasTest is Test {
  address internal constant PROVER = address(0xBEEF);

  // Each measurement uses a distinct (start, end) in its own epoch so its `$firstProver` write and
  // transient prepare flag don't collide with the others inside the single test transaction. Every
  // range is 5 checkpoints long (proofLength 5) so the per-range work is identical.
  // A: cold headline, S: standalone prepare/record, E/P: warm empty vs proof (forwarding term).
  uint256 internal constant START_A = 21;
  uint256 internal constant START_S = 31;
  uint256 internal constant START_E = 41;
  uint256 internal constant START_P = 51;
  uint256 internal constant LEN = 5;

  StubRollup internal rollup;
  FirstProverCaptureGasHarness internal portal;
  FirstProverProofSubmitter internal submitter;

  function setUp() external {
    rollup = new StubRollup();
    portal = new FirstProverCaptureGasHarness(IRollup(address(rollup)));
    submitter = new FirstProverProofSubmitter(IRollup(address(rollup)), IOxidePortal(address(portal)));

    _configRange(START_A);
    _configRange(START_S);
    _configRange(START_E);
    _configRange(START_P);

    // Partial-proof scenario: the pending tip sits past every range, so `isProofComplete` takes the
    // "a later checkpoint exists" branch and finds it in the same epoch (`end + 1` wired below) →
    // partial → strict capture, the path measured here.
    rollup.setTips(START_P + LEN);
  }

  /// @dev State that lets a capture for `(end, PROVER)` succeed and reads as a partial proof: `start`
  ///      is the epoch boundary, `start - 1` sits in an earlier epoch, `end + 1` stays in the same
  ///      epoch (more checkpoints remain), and PROVER is in the submitter set. One epoch per range,
  ///      derived from `start` so they never overlap.
  function _configRange(uint256 _start) internal {
    uint256 end = _start + LEN - 1;
    uint256 epoch = _start; // unique, nonzero, and > the epoch of `_start - 1`
    rollup.setEpoch(end, epoch);
    rollup.setEpoch(end + 1, epoch);
    rollup.setEpoch(_start, epoch);
    rollup.setEpoch(_start - 1, epoch - 1);
    rollup.setHasSubmitted(epoch, LEN, PROVER);
  }

  function _args(uint256 _start) internal pure returns (SubmitEpochRootProofArgs memory) {
    return _args(_start, "");
  }

  function _args(uint256 _start, bytes memory _proof) internal pure returns (SubmitEpochRootProofArgs memory) {
    return SubmitEpochRootProofArgs({
      start: _start,
      end: _start + LEN - 1,
      args: PublicInputArgs({previousArchive: 0, endArchive: 0, outHash: 0, proverId: PROVER}),
      headers: new ProposedHeader[](0),
      attestations: CommitteeAttestations({signatureIndices: "", signaturesOrAddresses: ""}),
      blobInputs: "",
      proof: _proof
    });
  }

  /// @dev Full strict submitter flow over `_start`'s range against an unproven tip, so prepare and
  ///      record both run for real. Returns the gas of the submitter call frame.
  function _measureSubmitter(uint256 _start, bytes memory _proof) internal returns (uint256) {
    rollup.setProven(_start - 1);
    submitter.submitEpochRootProof(_args(_start, _proof));
    return vm.lastCallGas().gasTotalUsed;
  }

  function test_MeasureCaptureOverhead() external {
    // Bare proof stub over A's range: proven < end before, advances to end. The wiring it touches
    // (the rollup account) is warmed for the headline measurement that follows, matching how the
    // real proof submission warms the rollup before `recordFirstProver` reads it.
    rollup.setProven(START_A - 1);
    rollup.submitEpochRootProof(_args(START_A));
    uint256 stubGas = vm.lastCallGas().gasTotalUsed;

    // Headline: first full submitter flow, so the Portal account is cold on first touch — matching a
    // real standalone submission tx. This empty-proof figure is the fixed capture overhead.
    uint256 submitterGas = _measureSubmitter(START_A, "");
    uint256 overhead = submitterGas - stubGas;

    // Capture entry points in isolation, for the breakdown.
    rollup.setProven(START_S - 1);
    portal.prepareFirstProver(START_S + LEN - 1, PROVER);
    uint256 prepareGas = vm.lastCallGas().gasTotalUsed;
    rollup.setProven(START_S + LEN - 1);
    portal.recordFirstProver(START_S + LEN - 1, LEN, PROVER);
    uint256 recordGas = vm.lastCallGas().gasTotalUsed;

    // Proof-forwarding term, warmth-controlled: the wrapper re-encodes `_args` into memory to forward
    // to the rollup, so a non-empty proof adds a memory-expansion + copy term. Both arms run with the
    // Portal already warm, so their difference isolates that term from account-access noise. 8 KiB is
    // comfortably above a real epoch proof — its tx-level calldata cost (paid once, wrapper or not)
    // bounds the proof well below that.
    uint256 emptyWarm = _measureSubmitter(START_E, "");
    uint256 proofWarm = _measureSubmitter(START_P, new bytes(8 * 1024));
    uint256 forwarding = proofWarm - emptyWarm;

    uint256 total = overhead + forwarding;

    console2.log("=== FirstProverProofSubmitter gas (strict capture) ===");
    console2.log("bare submitEpochRootProof stub:", stubGas);
    console2.log("full submitter.submitEpochRootProof (cold Portal):", submitterGas);
    console2.log("  prepareFirstProver (standalone):", prepareGas);
    console2.log("  recordFirstProver  (standalone):", recordGas);
    console2.log("fixed capture overhead (submitter - stub):", overhead);
    console2.log("proof-forwarding term (8KiB, warm):", forwarding);
    console2.log("total overhead to add (fixed + forwarding):", total);
    console2.log("=> ROLLUP__SUBMIT_EPOCH_PROOF_GAS = ROLLUP__SUBMIT_EPOCH_ROOT_PROOF_GAS +", total);
  }
}
