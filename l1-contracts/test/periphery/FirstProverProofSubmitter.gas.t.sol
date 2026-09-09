// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test} from "forge-std/Test.sol";
import {console2} from "forge-std/console2.sol";

import {Pool} from "@periphery/Pool.sol";
import {SIPAFactory} from "@periphery/SIPAFactory.sol";
import {deployTestNameRegistry} from "@test/helpers/TestNameRegistry.sol";
import {FirstProverProofSubmitter} from "@periphery/FirstProverProofSubmitter.sol";
import {IFirstProverCapture} from "@periphery/interfaces/IFirstProverCapture.sol";

import {IRollup, SubmitEpochRootProofArgs, PublicInputArgs} from "@aztec/core/interfaces/IRollup.sol";
import {ProposedHeader} from "@aztec/core/libraries/rollup/ProposedHeaderLib.sol";
import {IOutbox} from "@aztec/core/interfaces/messagebridge/IOutbox.sol";
import {ChainTips} from "@aztec/core/libraries/compressed-data/Tips.sol";
import {CommitteeAttestations} from "@aztec/core/libraries/rollup/AttestationLib.sol";
import {Epoch} from "@aztec/shared/libraries/TimeMath.sol";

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

contract FirstProverProofSubmitterGasTest is Test {
  address internal constant OWNER = address(0xA11CE);
  address internal constant PROVER = address(0xBEEF);

  uint256 internal constant START_A = 21;
  uint256 internal constant START_S = 31;
  uint256 internal constant START_E = 41;
  uint256 internal constant START_P = 51;
  uint256 internal constant LEN = 5;

  StubRollup internal rollup;
  Pool internal pool;
  FirstProverProofSubmitter internal submitter;

  function setUp() external {
    rollup = new StubRollup();
    pool = new Pool(IRollup(address(rollup)), OWNER, address(deployTestNameRegistry(OWNER)));
    submitter = new FirstProverProofSubmitter(IRollup(address(rollup)), IFirstProverCapture(address(pool)));

    _configRange(START_A);
    _configRange(START_S);
    _configRange(START_E);
    _configRange(START_P);

    rollup.setTips(START_P + LEN);
  }

  function _configRange(uint256 _start) internal {
    uint256 end = _start + LEN - 1;
    uint256 epoch = _start;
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

  function _measureSubmitter(uint256 _start, bytes memory _proof) internal returns (uint256) {
    rollup.setProven(_start - 1);
    submitter.submitEpochRootProof(_args(_start, _proof));
    return vm.lastCallGas().gasTotalUsed;
  }

  function test_MeasureCaptureOverhead() external {
    rollup.setProven(START_A - 1);
    rollup.submitEpochRootProof(_args(START_A));
    uint256 stubGas = vm.lastCallGas().gasTotalUsed;

    uint256 submitterGas = _measureSubmitter(START_A, "");
    uint256 overhead = submitterGas - stubGas;

    rollup.setProven(START_S - 1);
    pool.prepareFirstProver(START_S + LEN - 1, PROVER);
    uint256 prepareGas = vm.lastCallGas().gasTotalUsed;
    rollup.setProven(START_S + LEN - 1);
    pool.recordFirstProver(START_S + LEN - 1, LEN, PROVER);
    uint256 recordGas = vm.lastCallGas().gasTotalUsed;

    uint256 emptyWarm = _measureSubmitter(START_E, "");
    uint256 proofWarm = _measureSubmitter(START_P, new bytes(8 * 1024));
    uint256 forwarding = proofWarm - emptyWarm;

    uint256 total = overhead + forwarding;

    console2.log("=== FirstProverProofSubmitter gas (strict capture) ===");
    console2.log("bare submitEpochRootProof stub:", stubGas);
    console2.log("full submitter.submitEpochRootProof (cold Pool):", submitterGas);
    console2.log("  prepareFirstProver (standalone):", prepareGas);
    console2.log("  recordFirstProver  (standalone):", recordGas);
    console2.log("fixed capture overhead (submitter - stub):", overhead);
    console2.log("proof-forwarding term (8KiB, warm):", forwarding);
    console2.log("total overhead to add (fixed + forwarding):", total);
    console2.log("=> ROLLUP__SUBMIT_EPOCH_PROOF_GAS = ROLLUP__SUBMIT_EPOCH_ROOT_PROOF_GAS +", total);
  }
}
