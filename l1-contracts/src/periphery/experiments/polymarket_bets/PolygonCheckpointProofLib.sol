// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Memory} from "@openzeppelin/contracts/utils/Memory.sol";
import {RLP} from "@openzeppelin/contracts/utils/RLP.sol";
import {TrieProof} from "@openzeppelin/contracts/utils/cryptography/TrieProof.sol";
import {IPolygonRootChain} from "@periphery/experiments/polymarket_bets/interfaces/IPolygonRootChain.sol";
import {CheckpointedLogProof, PolygonLog} from "@periphery/experiments/polymarket_bets/PolymarketBetTypes.sol";
import {PolymarketBetErrors} from "@periphery/experiments/polymarket_bets/PolymarketBetErrors.sol";

library PolygonCheckpointProofLib {
  using Memory for bytes;
  using Memory for Memory.Slice;
  using RLP for Memory.Slice;

  uint256 internal constant RECEIPT_FIELDS = 4;
  uint256 internal constant RECEIPT_LOGS_FIELD = 3;
  uint256 internal constant LOG_FIELDS = 3;

  function verifyLog(IPolygonRootChain _rootChain, CheckpointedLogProof memory _proof)
    internal
    view
    returns (PolygonLog memory)
  {
    (bytes32 root, uint256 start, uint256 end,,) = _rootChain.headerBlocks(_proof.headerNumber);
    require(root != bytes32(0), PolymarketBetErrors.PolygonCheckpointProof__UnknownCheckpoint());
    require(
      _proof.blockNumber >= start && _proof.blockNumber <= end,
      PolymarketBetErrors.PolygonCheckpointProof__BlockNotInCheckpoint()
    );
    require(
      _proof.blockProof.length == _treeDepth(end - start + 1),
      PolymarketBetErrors.PolygonCheckpointProof__InvalidBlockProof()
    );

    bytes32 leaf = keccak256(
      abi.encodePacked(_proof.blockNumber, _proof.blockTimestamp, _proof.transactionsRoot, _proof.receiptsRoot)
    );
    require(
      _merkleRoot(leaf, _proof.blockNumber - start, _proof.blockProof) == root,
      PolymarketBetErrors.PolygonCheckpointProof__InvalidBlockProof()
    );

    bytes memory receipt =
      TrieProof.traverse(_proof.receiptsRoot, RLP.encode(_proof.transactionIndex), _proof.receiptProof);
    return _readLog(receipt, _proof.logIndex);
  }

  function _readLog(bytes memory _receipt, uint256 _logIndex) private pure returns (PolygonLog memory log) {
    Memory.Slice body = _receipt.asSlice();
    if (uint8(_receipt[0]) < 0x80) {
      body = body.slice(1);
    }
    Memory.Slice[] memory fields = body.readList();
    require(fields.length == RECEIPT_FIELDS, PolymarketBetErrors.PolygonCheckpointProof__InvalidReceipt());

    Memory.Slice[] memory logs = fields[RECEIPT_LOGS_FIELD].readList();
    require(_logIndex < logs.length, PolymarketBetErrors.PolygonCheckpointProof__LogIndexOutOfRange());

    Memory.Slice[] memory logFields = logs[_logIndex].readList();
    require(logFields.length == LOG_FIELDS, PolymarketBetErrors.PolygonCheckpointProof__InvalidReceipt());

    Memory.Slice[] memory topics = logFields[1].readList();
    log.emitter = logFields[0].readAddress();
    log.topics = new bytes32[](topics.length);
    for (uint256 i = 0; i < topics.length; ++i) {
      log.topics[i] = topics[i].readBytes32();
    }
    log.data = logFields[2].readBytes();
  }

  function _merkleRoot(bytes32 _leaf, uint256 _index, bytes32[] memory _siblings) private pure returns (bytes32 node) {
    node = _leaf;
    for (uint256 i = 0; i < _siblings.length; ++i) {
      node = _index & 1 == 0
        ? keccak256(abi.encodePacked(node, _siblings[i]))
        : keccak256(abi.encodePacked(_siblings[i], node));
      _index >>= 1;
    }
  }

  function _treeDepth(uint256 _leaves) private pure returns (uint256 depth) {
    while ((uint256(1) << depth) < _leaves) {
      ++depth;
    }
  }
}
