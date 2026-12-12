// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {DataStructures} from "@aztec/core/libraries/DataStructures.sol";
import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";
import {RLP} from "@openzeppelin/contracts/utils/RLP.sol";
import {OxidePortal} from "@core/OxidePortal.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {IPolygonRootChain} from "@periphery/experiments/polymarket_bets/interfaces/IPolygonRootChain.sol";
import {PolymarketBetExecutor} from "@periphery/experiments/polymarket_bets/PolymarketBetExecutor.sol";
import {
  BetTerms,
  StakePayload,
  CheckpointedLogProof
} from "@periphery/experiments/polymarket_bets/PolymarketBetTypes.sol";
import {OxidePortalBase} from "@test/core/OxidePortalBase.t.sol";
import {MockPolygonRootChain} from "@test/periphery/experiments/polymarket_bets/mocks/MockPolygonRootChain.sol";

abstract contract PolymarketBetTestBase is OxidePortalBase {
  address internal constant CONDITIONAL_TOKENS = 0x4D97DCd97eC945f40cF65F87097ACe5EA0476045;
  address internal constant RELAYER = address(0xCAFE);
  uint256 internal constant SETTLEMENT_WINDOW = 30 days;
  string internal constant FIXTURE = "test/fixtures/polymarket_bets/olsen_vs_ferrer_perez_resolution.json";
  uint256 internal constant RESOLUTION_LOG_INDEX = 1;
  uint256 internal constant ADAPTER_LOG_INDEX = 2;
  uint256 internal constant OTHER_CONDITION_LOG_INDEX = 4;
  uint256 internal constant SYNTHETIC_HEADER = 20_000;
  uint256 internal constant SYNTHETIC_BLOCK = 90_000_000;
  uint256 internal constant RESOLUTION_TIME = 1_795_093_930;
  uint256 internal constant DEADLINE = RESOLUTION_TIME - 1 hours;
  uint256 internal constant STAKE_TIME = DEADLINE - 1 days;
  uint256 internal constant SETTLE_TIME = RESOLUTION_TIME + 2 hours;

  PolymarketBetExecutor internal executor;
  MockPolygonRootChain internal rootChain;
  uint256 internal withdrawalCount;

  function setUp() public virtual override {
    vm.warp(STAKE_TIME);
    super.setUp();
    _registerSigner();
    rootChain = new MockPolygonRootChain();
    executor = _newExecutor(rootChain);
    underlying.mint(address(portal), TX_AMOUNT_CAP);
  }

  function _newExecutor(IPolygonRootChain _rootChain) internal returns (PolymarketBetExecutor) {
    return new PolymarketBetExecutor(IOxidePortal(address(portal)), _rootChain, CONDITIONAL_TOKENS, SETTLEMENT_WINDOW);
  }

  function _terms(bytes32 _conditionId, uint256 _deadline) internal pure returns (BetTerms memory) {
    return BetTerms({conditionId: _conditionId, outcomeCount: 2, deadline: _deadline, salt: keccak256("friends")});
  }

  function _payload(BetTerms memory _betTerms, uint256 _outcome, bytes32 _commitment, uint256 _tip)
    internal
    pure
    returns (bytes memory)
  {
    return abi.encode(
      StakePayload({terms: _betTerms, outcomeIndex: _outcome, payoutCommitment: _commitment, relayerTip: _tip})
    );
  }

  function _stake(BetTerms memory _betTerms, uint256 _outcome, bytes32 _commitment, uint256 _amount) internal {
    _stakeWithTip(_betTerms, _outcome, _commitment, _amount, 0);
  }

  function _stakeWithTip(
    BetTerms memory _betTerms,
    uint256 _outcome,
    bytes32 _commitment,
    uint256 _amount,
    uint256 _tip
  ) internal {
    IOxidePortal.WithdrawArgs memory args = _withdrawArgs(
      address(executor), _amount, _payload(_betTerms, _outcome, _commitment, _tip), abi.encodePacked(RELAYER)
    );
    vm.prank(RELAYER);
    portal.withdraw(args);
  }

  function _withdrawArgs(address _executor, uint256 _amount, bytes memory _userPayload, bytes memory _relayerPayload)
    internal
    returns (IOxidePortal.WithdrawArgs memory args)
  {
    bytes32 withdrawalId = keccak256(abi.encode("polymarket-bet", withdrawalCount++));
    IOxidePortal.WithdrawContent memory content = IOxidePortal.WithdrawContent({
      executor: _executor,
      userPayloadHash: Hash.sha256ToField(_userPayload),
      amount: _amount,
      proverTip: 0,
      randomness: uint256(withdrawalId)
    });
    DataStructures.L2ToL1Msg memory message = DataStructures.L2ToL1Msg({
      sender: DataStructures.L2Actor({actor: L2_TOKEN, version: ROLLUP_VERSION}),
      recipient: DataStructures.L1Actor({actor: address(portal), chainId: block.chainid}),
      content: Hash.sha256ToField(
        abi.encodeWithSignature(
          "withdraw(address,bytes32,uint256,uint256,uint256)",
          content.executor,
          content.userPayloadHash,
          content.amount,
          content.proverTip,
          content.randomness
        )
      )
    });
    bytes32 digest = _teeWithdrawalFinalDigest(DEFAULT_ARCHIVE_ROOT, withdrawalId, Hash.sha256ToField(message));
    args = IOxidePortal.WithdrawArgs({
      content: content,
      userPayload: _userPayload,
      relayerPayload: _relayerPayload,
      epochNumber: 2,
      numCheckpointsInEpoch: 1,
      leafIndex: 0,
      path: _dummyPath(),
      checkpointNumber: DEFAULT_CHECKPOINT_NUMBER,
      withdrawalId: withdrawalId,
      teeSignature: _signTee(TEST_TEE_PK, digest)
    });
  }

  function _one(uint256 _index) internal pure returns (uint256[] memory indices) {
    indices = new uint256[](1);
    indices[0] = _index;
  }

  function _fixture() internal view returns (string memory) {
    return vm.readFile(FIXTURE);
  }

  function _fixtureConditionId() internal view returns (bytes32) {
    return vm.parseJsonBytes32(_fixture(), ".conditionId");
  }

  function _fixtureBlockTimestamp() internal view returns (uint256) {
    return vm.parseJsonUint(_fixture(), ".blockTimestamp");
  }

  function _fixtureProof(uint256 _logIndex) internal view returns (CheckpointedLogProof memory proof) {
    string memory json = _fixture();
    proof.headerNumber = vm.parseJsonUint(json, ".headerNumber");
    proof.blockNumber = vm.parseJsonUint(json, ".blockNumber");
    proof.blockTimestamp = vm.parseJsonUint(json, ".blockTimestamp");
    proof.transactionsRoot = vm.parseJsonBytes32(json, ".transactionsRoot");
    proof.receiptsRoot = vm.parseJsonBytes32(json, ".receiptsRoot");
    proof.blockProof = vm.parseJsonBytes32Array(json, ".blockProof");
    proof.transactionIndex = vm.parseJsonUint(json, ".transactionIndex");
    proof.receiptProof = vm.parseJsonBytesArray(json, ".receiptProof");
    proof.logIndex = _logIndex;
  }

  function _loadFixtureCheckpoint(MockPolygonRootChain _rootChain) internal {
    string memory json = _fixture();
    _rootChain.setHeaderBlock(
      vm.parseJsonUint(json, ".headerNumber"),
      vm.parseJsonBytes32(json, ".checkpointRoot"),
      vm.parseJsonUint(json, ".checkpointStart"),
      vm.parseJsonUint(json, ".checkpointEnd"),
      vm.parseJsonUint(json, ".checkpointCreatedAt")
    );
  }

  function _syntheticResolution(bytes32 _conditionId, uint256[] memory _payoutNumerators, uint256 _blockTimestamp)
    internal
    returns (CheckpointedLogProof memory)
  {
    bytes32[] memory topics = new bytes32[](4);
    topics[0] = executor.CONDITION_RESOLUTION_TOPIC();
    topics[1] = _conditionId;
    topics[2] = bytes32(uint256(0x0AC1E));
    topics[3] = keccak256("question");
    return
      _syntheticLog(
        CONDITIONAL_TOKENS, topics, abi.encode(_payoutNumerators.length, _payoutNumerators), _blockTimestamp
      );
  }

  function _syntheticLog(address _emitter, bytes32[] memory _topics, bytes memory _data, uint256 _blockTimestamp)
    internal
    returns (CheckpointedLogProof memory proof)
  {
    bytes[] memory encodedTopics = new bytes[](_topics.length);
    for (uint256 i = 0; i < _topics.length; ++i) {
      encodedTopics[i] = RLP.encode(_topics[i]);
    }
    bytes[] memory log = new bytes[](3);
    log[0] = RLP.encode(_emitter);
    log[1] = RLP.encode(encodedTopics);
    log[2] = RLP.encode(_data);
    bytes[] memory logs = new bytes[](1);
    logs[0] = RLP.encode(log);
    bytes[] memory fields = new bytes[](4);
    fields[0] = RLP.encode(uint256(1));
    fields[1] = RLP.encode(uint256(21_000));
    fields[2] = RLP.encode(new bytes(256));
    fields[3] = RLP.encode(logs);
    bytes memory receipt = abi.encodePacked(bytes1(0x02), RLP.encode(fields));

    bytes[] memory leaf = new bytes[](2);
    leaf[0] = RLP.encode(bytes(hex"2080"));
    leaf[1] = RLP.encode(receipt);
    bytes memory leafNode = RLP.encode(leaf);

    proof.headerNumber = SYNTHETIC_HEADER;
    proof.blockNumber = SYNTHETIC_BLOCK;
    proof.blockTimestamp = _blockTimestamp;
    proof.transactionsRoot = keccak256("transactions");
    proof.receiptsRoot = keccak256(leafNode);
    proof.blockProof = new bytes32[](0);
    proof.transactionIndex = 0;
    proof.receiptProof = new bytes[](1);
    proof.receiptProof[0] = leafNode;
    proof.logIndex = 0;

    bytes32 checkpointRoot =
      keccak256(abi.encodePacked(SYNTHETIC_BLOCK, _blockTimestamp, proof.transactionsRoot, proof.receiptsRoot));
    rootChain.setHeaderBlock(SYNTHETIC_HEADER, checkpointRoot, SYNTHETIC_BLOCK, SYNTHETIC_BLOCK, _blockTimestamp);
  }
}
