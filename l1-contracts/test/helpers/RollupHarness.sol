// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;
import {Test} from "forge-std/Test.sol";
import {BlobLib} from "@aztec-blob-lib/BlobLib.sol";
import {EscapeHatch} from "@aztec/core/EscapeHatch.sol";
import {Rollup} from "@aztec/core/Rollup.sol";
import {
  GenesisState,
  ProvenCheckpointFees,
  PublicInputArgs,
  RollupConfigInput,
  SubmitEpochRootProofArgs
} from "@aztec/core/interfaces/IRollup.sol";
import {IInbox} from "@aztec/core/interfaces/messagebridge/IInbox.sol";
import {IOutbox} from "@aztec/core/interfaces/messagebridge/IOutbox.sol";
import {EthPerFeeAssetE12, EthValue} from "@aztec/core/libraries/compressed-data/fees/FeeConfig.sol";
import {StakingQueueConfig} from "@aztec/core/libraries/compressed-data/StakingQueueConfig.sol";
import {Constants} from "@aztec/core/libraries/ConstantsGen.sol";
import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";
import {CommitteeAttestations} from "@aztec/core/libraries/rollup/AttestationLib.sol";
import {GasFees, ProposedHeader} from "@aztec/core/libraries/rollup/ProposedHeaderLib.sol";
import {OracleInput, ProposeArgs} from "@aztec/core/libraries/rollup/ProposeLib.sol";
import {Bps, RewardConfig} from "@aztec/core/libraries/rollup/RewardLib.sol";
import {IBoosterCore, RewardBoostConfig} from "@aztec/core/reward-boost/RewardBooster.sol";
import {GSE} from "@aztec/governance/GSE.sol";
import {Registry} from "@aztec/governance/Registry.sol";
import {IHaveVersion} from "@aztec/governance/interfaces/IRegistry.sol";
import {MockVerifier} from "@aztec/mock/MockVerifier.sol";
import {TestERC20} from "@aztec/mock/TestERC20.sol";
import {Signature} from "@aztec/shared/libraries/SignatureLib.sol";
import {Epoch, Slot, Timestamp} from "@aztec/shared/libraries/TimeMath.sol";
import {SafeCast} from "@oz/utils/math/SafeCast.sol";
import {MessageRootLib} from "@core/lib/MessageRootLib.sol";
import {OutTree} from "@test/helpers/OutTree.sol";

contract RollupHarness is Test {
  uint256 internal constant GENESIS_TIME = 1_800_000_000;
  uint256 internal constant ACTIVATION_THRESHOLD = 100e18;
  uint256 internal constant EJECTION_THRESHOLD = 50e18;
  uint32 internal constant VERSION = 0x6f786964;
  address internal constant COINBASE = address(0xC01BA5E);
  address internal constant PROVER = address(0x9120FE12);

  uint96 internal constant HATCH_BOND_SIZE = 332_000_000e18;
  uint96 internal constant HATCH_WITHDRAWAL_TAX = 1_660_000e18;
  uint96 internal constant HATCH_FAILED_PUNISHMENT = 9_600_000e18;
  uint256 internal constant HATCH_FREQUENCY = 112;
  uint256 internal constant HATCH_ACTIVE_DURATION = 2;
  uint256 internal constant HATCH_LAG_IN_HATCHES = 1;
  uint256 internal constant HATCH_PROPOSING_EXIT_DELAY = 30 days;

  bytes internal constant BLOB_COMMITMENT =
    hex"871f167a832165991177ece19a0850ef9db96a25670fc57d9f1c8b10388f349572a0be2221bc16a235a38c5aeb9307f1";
  bytes internal constant BATCHED_BLOB_INPUTS =
    hex"01276ead6f2b4c3e47cc3fe6d1851762466f31f0f65c20751040130b4fb5a21c11833d9a42fe1330e0e4bc17fa2edd12dc17d71fbb4d33bf700964630b514c18473a4c536c377afbfebf76da3c98c930e096f1add5fceb4d1604b2cd4b0452d7871f167a832165991177ece19a0850ef9db96a25670fc57d9f1c8b10388f349572a0be2221bc16a235a38c5aeb9307f1b90c70edcedf464c33969adfbcb17c9f2c3fb90214829cd47c9fc19c0cb06eab6b5ec524ba186937a6fea91350d3048d";

  Rollup public rollup;
  IInbox public inbox;
  IOutbox public outbox;
  Registry public registry;
  EscapeHatch public escapeHatch;

  TestERC20 internal feeAsset;
  TestERC20 internal stakingAsset;
  GSE internal gse;

  mapping(uint256 checkpointNumber => ProposedHeader header) internal $headers;
  mapping(uint256 checkpointNumber => bytes32 checkpointRoot) internal $checkpointRoots;
  uint256 internal $proposals;

  constructor() {
    vm.warp(GENESIS_TIME);
    feeAsset = new TestERC20("Fee", "FEE", address(this));
    stakingAsset = new TestERC20("Stake", "STK", address(this));
    registry = new Registry(address(this), feeAsset);
    gse = new GSE(address(this), stakingAsset, ACTIVATION_THRESHOLD, EJECTION_THRESHOLD);
    rollup = new Rollup(
      feeAsset,
      stakingAsset,
      gse,
      new MockVerifier(),
      address(this),
      GenesisState({
        vkTreeRoot: bytes32(0),
        protocolContractsHash: bytes32(0),
        genesisArchiveRoot: bytes32(Constants.GENESIS_ARCHIVE_ROOT)
      }),
      _config()
    );
    registry.addRollup(IHaveVersion(address(rollup)));
    gse.addRollup(address(rollup));
    inbox = rollup.getInbox();
    outbox = rollup.getOutbox();
  }

  function propose(bytes32 _checkpointRoot) public returns (uint256 checkpointNumber) {
    Slot slot = _freshSlot();
    Timestamp nowTs = Timestamp.wrap(vm.getBlockTimestamp());
    uint256 tip =
      rollup.canPruneAtTime(nowTs) ? rollup.getProvenCheckpointNumber() : rollup.getPendingCheckpointNumber();
    checkpointNumber = tip + 1;

    bytes32[] memory blobHashes = new bytes32[](1);
    blobHashes[0] = BlobLib.calculateBlobHash(BLOB_COMMITMENT);
    uint256 bucketHint = inbox.getCurrentBucketSeq();

    $checkpointRoots[checkpointNumber] = _checkpointRoot;
    ProposedHeader storage header = $headers[checkpointNumber];
    header.lastArchiveRoot = rollup.archiveAt(tip);
    header.blobsHash = Hash.sha256ToField(abi.encodePacked(blobHashes));
    header.inboxRollingHash = inbox.getBucket(bucketHint).rollingHash;
    header.slotNumber = slot;
    header.timestamp = rollup.getTimestampForSlot(slot);
    header.coinbase = COINBASE;
    header.gasFees = GasFees({feePerDaGas: 0, feePerL2Gas: SafeCast.toUint128(rollup.getManaMinFeeAt(nowTs, true))});
    header.outHash = OutTree.epochRoot(_epochRoots(_firstInEpoch(checkpointNumber), checkpointNumber));

    vm.blobhashes(blobHashes);
    rollup.propose(
      ProposeArgs({
        archive: bytes32(uint256(keccak256(abi.encode(++$proposals))) >> 8),
        oracleInput: OracleInput({feeAssetPriceModifier: 0}),
        header: header,
        bucketHint: bucketHint
      }),
      _noAttestations(),
      new address[](0),
      Signature({v: 0, r: bytes32(0), s: bytes32(0)}),
      abi.encodePacked(uint8(1), BLOB_COMMITMENT)
    );
  }

  function prove(uint256 _start, uint256 _end) public {
    ProposedHeader[] memory headers = new ProposedHeader[](_end - _start + 1);
    for (uint256 i = 0; i < headers.length; i++) {
      headers[i] = $headers[_start + i];
    }
    rollup.submitEpochRootProof(
      SubmitEpochRootProofArgs({
        start: _start,
        end: _end,
        args: PublicInputArgs({
          previousArchive: rollup.archiveAt(_start - 1),
          endArchive: rollup.archiveAt(_end),
          outHash: $headers[_end].outHash,
          previousInboxRollingHash: $headers[_start - 1].inboxRollingHash,
          endInboxRollingHash: $headers[_end].inboxRollingHash,
          proverId: PROVER
        }),
        provenCheckpointFees: new ProvenCheckpointFees[](0),
        headers: headers,
        attestations: _noAttestations(),
        blobInputs: BATCHED_BLOB_INPUTS,
        proof: ""
      })
    );
  }

  function proposeProven(uint256 _count) external {
    for (uint256 i = 0; i < _count; i++) {
      uint256 checkpointNumber = propose(bytes32(0));
      Slot nextSlot = $headers[checkpointNumber].slotNumber + Slot.wrap(1);
      if (i == _count - 1 || rollup.getEpochAtSlot(nextSlot) != _epochOf(checkpointNumber)) {
        prove(_firstInEpoch(checkpointNumber), checkpointNumber);
      }
    }
  }

  function warpToPruneDue() external {
    Epoch oldest = rollup.getEpochForCheckpoint(rollup.getProvenCheckpointNumber() + 1);
    _warpToEpoch(Epoch.unwrap(oldest) + rollup.getProofSubmissionEpochs() + 1);
  }

  function invalidate(uint256 _checkpointNumber) external {
    rollup.invalidateInsufficientAttestations(_checkpointNumber, _noAttestations(), new address[](0));
  }

  function openEscapeHatch() external {
    escapeHatch = new EscapeHatch(
      address(rollup),
      address(stakingAsset),
      HATCH_BOND_SIZE,
      HATCH_WITHDRAWAL_TAX,
      HATCH_FAILED_PUNISHMENT,
      HATCH_FREQUENCY,
      HATCH_ACTIVE_DURATION,
      HATCH_LAG_IN_HATCHES,
      HATCH_PROPOSING_EXIT_DELAY
    );
    rollup.setEscapeHatch(address(escapeHatch));

    uint256 joinHatch = Epoch.unwrap(rollup.getCurrentEpoch()) / HATCH_FREQUENCY + 1;
    _warpToEpoch(joinHatch * HATCH_FREQUENCY);
    stakingAsset.mint(address(this), HATCH_BOND_SIZE);
    stakingAsset.approve(address(escapeHatch), HATCH_BOND_SIZE);
    escapeHatch.joinCandidateSet();

    _warpToEpoch((joinHatch + 1) * HATCH_FREQUENCY);
    escapeHatch.selectCandidates();

    _warpToEpoch((joinHatch + 2) * HATCH_FREQUENCY);
  }

  function ringSize() external view returns (uint256) {
    return rollup.getEpochDuration() * (rollup.getProofSubmissionEpochs() + 1) + 1;
  }

  function logWitness(uint256 _checkpointNumber, uint256 _through, bytes32[] memory _path, uint256 _index)
    external
    view
    returns (MessageRootLib.Witness memory witness)
  {
    witness.checkpointNumber = _through;
    (witness.path, witness.leafIndex) = _epochWitness(_checkpointNumber, _through, _path, _index);
  }

  function outboxWitness(
    uint256 _checkpointNumber,
    uint256 _numCheckpointsInEpoch,
    bytes32[] memory _path,
    uint256 _index
  ) external view returns (MessageRootLib.Witness memory witness) {
    witness.fromOutbox = true;
    witness.epoch = Epoch.unwrap(_epochOf(_checkpointNumber));
    witness.numCheckpointsInEpoch = _numCheckpointsInEpoch;
    uint256 through = _firstInEpoch(_checkpointNumber) + _numCheckpointsInEpoch - 1;
    (witness.path, witness.leafIndex) = _epochWitness(_checkpointNumber, through, _path, _index);
  }

  function _freshSlot() internal returns (Slot slot) {
    slot = rollup.getCurrentSlot();
    Slot last = $headers[rollup.getPendingCheckpointNumber()].slotNumber;
    if (slot <= last) {
      slot = last + Slot.wrap(1);
      vm.warp(Timestamp.unwrap(rollup.getTimestampForSlot(slot)));
    }
  }

  function _warpToEpoch(uint256 _epoch) internal {
    vm.warp(Timestamp.unwrap(rollup.getTimestampForEpoch(Epoch.wrap(_epoch))));
  }

  function _epochWitness(uint256 _checkpointNumber, uint256 _through, bytes32[] memory _path, uint256 _index)
    internal
    view
    returns (bytes32[] memory, uint256)
  {
    uint256 first = _firstInEpoch(_checkpointNumber);
    uint256 checkpointIndex = _checkpointNumber - first;
    bytes32[] memory epochPath = OutTree.epochPath(_epochRoots(first, _through), checkpointIndex);
    return OutTree.join(_path, _index, epochPath, checkpointIndex);
  }

  function _epochRoots(uint256 _first, uint256 _through) internal view returns (bytes32[] memory roots) {
    roots = new bytes32[](_through - _first + 1);
    for (uint256 i = 0; i < roots.length; i++) {
      roots[i] = $checkpointRoots[_first + i];
    }
  }

  function _epochOf(uint256 _checkpointNumber) internal view returns (Epoch) {
    return rollup.getEpochAtSlot($headers[_checkpointNumber].slotNumber);
  }

  function _firstInEpoch(uint256 _checkpointNumber) internal view returns (uint256 first) {
    first = _checkpointNumber;
    while (first > 1 && _epochOf(first - 1) == _epochOf(_checkpointNumber)) {
      first--;
    }
  }

  function _noAttestations() internal pure returns (CommitteeAttestations memory) {
    return CommitteeAttestations({signatureIndices: "", signaturesOrAddresses: ""});
  }

  function _config() internal view returns (RollupConfigInput memory config) {
    config.aztecSlotDuration = 72;
    config.aztecEpochDuration = 32;
    config.aztecProofSubmissionEpochs = 1;
    config.targetCommitteeSize = 0;
    config.lagInEpochsForValidatorSet = 2;
    config.lagInEpochsForRandao = 1;
    config.ethereumSlotDuration = 12;
    config.slasherEnabled = false;
    config.manaTarget = 75_000_000;
    config.exitDelaySeconds = 2 days;
    config.version = VERSION;
    config.provingCostPerMana = EthValue.wrap(100);
    config.initialEthPerFeeAsset = EthPerFeeAssetE12.wrap(1e7);
    config.rewardConfig = RewardConfig({
      rewardDistributor: registry.getRewardDistributor(),
      sequencerBps: Bps.wrap(5000),
      booster: IBoosterCore(address(0)),
      checkpointReward: 0
    });
    config.rewardBoostConfig =
      RewardBoostConfig({increment: 200_000, maxScore: 5_000_000, a: 5000, k: 1_000_000, minimum: 100_000});
    config.stakingQueueConfig = StakingQueueConfig({
      bootstrapValidatorSetSize: 0,
      bootstrapFlushSize: 0,
      normalFlushSizeMin: 4,
      normalFlushSizeQuotient: 2,
      maxQueueFlushSize: 480
    });
  }
}
