// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Vm} from "forge-std/Vm.sol";

import {FundingProof} from "@periphery/FundingProofLib.sol";
import {RLPWriter} from "@periphery/lib/RLPWriter.sol";

/// @dev Builds synthetic funding proofs: a small block of hand-rolled receipts whose trie contains an ERC-20
///      Transfer log, and a minimal header committing to that trie, registered via `vm.setBlockhash` so
///      `FundingProofLib.verify` accepts the proof without a real chain behind it.
library FundingProofFixture {
  Vm internal constant VM = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

  bytes32 internal constant TRANSFER_TOPIC = keccak256("Transfer(address,address,uint256)");

  /// @dev Proof of `Transfer(from, to, amount)` emitted by `token`, as the only log of the only receipt in
  ///      `blockNumber`.
  function register(uint256 blockNumber, address token, address from, address to, uint256 amount)
    internal
    returns (FundingProof memory)
  {
    bytes[] memory logs = new bytes[](1);
    logs[0] = encodeTransferLog(token, from, to, amount);
    return registerLogs(blockNumber, logs, 0);
  }

  /// @dev Proof pointing at `logIndex` among `encodedLogs`, all in the only receipt of `blockNumber`.
  function registerLogs(uint256 blockNumber, bytes[] memory encodedLogs, uint256 logIndex)
    internal
    returns (FundingProof memory)
  {
    (bytes32 root, bytes[] memory nodes) = _singleLeafTrie(encodeReceipt(encodedLogs));
    return _register(blockNumber, root, nodes, 0, logIndex);
  }

  /// @dev Proof for the first log of `receipt0` or `receipt1` (per `txIndex`), the two receipts of `blockNumber`.
  ///      Exercises a multi-node (branch + leaf) trie walk and the non-trivial rlp(1) trie key.
  function registerTwoReceipts(uint256 blockNumber, bytes memory receipt0, bytes memory receipt1, uint256 txIndex)
    internal
    returns (FundingProof memory)
  {
    // Keys rlp(0) = 0x80 (nibbles [8,0]) and rlp(1) = 0x01 (nibbles [0,1]) split at the first nibble, so the trie
    // is one branch with a single-nibble leaf under slot 8 (receipt 0) and slot 0 (receipt 1). Receipts exceed 32
    // bytes (the bloom alone is 256), so branch slots hold keccak hashes.
    bytes memory leaf0 = _leaf(hex"30", receipt0);
    bytes memory leaf1 = _leaf(hex"31", receipt1);

    bytes[] memory slots = new bytes[](17);
    for (uint256 i = 0; i < 17; i++) {
      slots[i] = RLPWriter.writeBytes("");
    }
    slots[8] = RLPWriter.writeBytes(abi.encodePacked(keccak256(leaf0)));
    slots[0] = RLPWriter.writeBytes(abi.encodePacked(keccak256(leaf1)));
    bytes memory branch = RLPWriter.writeList(slots);

    bytes[] memory nodes = new bytes[](2);
    nodes[0] = branch;
    nodes[1] = txIndex == 0 ? leaf0 : leaf1;
    return _register(blockNumber, keccak256(branch), nodes, txIndex, 0);
  }

  function encodeTransferLog(address token, address from, address to, uint256 amount)
    internal
    pure
    returns (bytes memory)
  {
    bytes32[] memory topics = new bytes32[](3);
    topics[0] = TRANSFER_TOPIC;
    topics[1] = bytes32(uint256(uint160(from)));
    topics[2] = bytes32(uint256(uint160(to)));
    return encodeLog(token, topics, abi.encode(amount));
  }

  function encodeLog(address emitter, bytes32[] memory topics, bytes memory data) internal pure returns (bytes memory) {
    bytes[] memory topicItems = new bytes[](topics.length);
    for (uint256 i = 0; i < topics.length; i++) {
      topicItems[i] = RLPWriter.writeBytes(abi.encodePacked(topics[i]));
    }
    bytes[] memory fields = new bytes[](3);
    fields[0] = RLPWriter.writeAddress(emitter);
    fields[1] = RLPWriter.writeList(topicItems);
    fields[2] = RLPWriter.writeBytes(data);
    return RLPWriter.writeList(fields);
  }

  /// @dev An EIP-1559-typed receipt: type byte 0x02 followed by rlp([status, cumulativeGasUsed, bloom, logs]).
  function encodeReceipt(bytes[] memory encodedLogs) internal pure returns (bytes memory) {
    bytes[] memory fields = new bytes[](4);
    fields[0] = RLPWriter.writeUint(1);
    fields[1] = RLPWriter.writeUint(21_000);
    fields[2] = RLPWriter.writeBytes(new bytes(256));
    fields[3] = RLPWriter.writeList(encodedLogs);
    return abi.encodePacked(bytes1(0x02), RLPWriter.writeList(fields));
  }

  function _register(uint256 blockNumber, bytes32 root, bytes[] memory nodes, uint256 txIndex, uint256 logIndex)
    private
    returns (FundingProof memory)
  {
    bytes memory header = _header(blockNumber, root);
    VM.setBlockhash(blockNumber, keccak256(header));
    return
      FundingProof({
        blockNumber: blockNumber, header: header, txIndex: txIndex, receiptProof: nodes, logIndex: logIndex
      });
  }

  /// @dev Trie holding only key rlp(0) = 0x80 (nibbles [8,0]): a single leaf with even-length leaf HP path 0x2080.
  function _singleLeafTrie(bytes memory receipt) private pure returns (bytes32 root, bytes[] memory nodes) {
    bytes memory leaf = _leaf(hex"2080", receipt);
    nodes = new bytes[](1);
    nodes[0] = leaf;
    root = keccak256(leaf);
  }

  /// @dev A leaf node: rlp([hexPrefixedPath, value]).
  function _leaf(bytes memory hpPath, bytes memory value) private pure returns (bytes memory) {
    bytes[] memory fields = new bytes[](2);
    fields[0] = RLPWriter.writeBytes(hpPath);
    fields[1] = RLPWriter.writeBytes(value);
    return RLPWriter.writeList(fields);
  }

  /// @dev A minimal header: only receiptsRoot (field 5) and number (field 8) carry meaning to the verifier and to
  ///      readers of the fixture.
  function _header(uint256 blockNumber, bytes32 receiptsRoot) private pure returns (bytes memory) {
    bytes[] memory fields = new bytes[](9);
    fields[0] = RLPWriter.writeBytes(abi.encodePacked(bytes32(0))); // parentHash
    fields[1] = RLPWriter.writeBytes(abi.encodePacked(bytes32(0))); // ommersHash
    fields[2] = RLPWriter.writeAddress(address(0)); // coinbase
    fields[3] = RLPWriter.writeBytes(abi.encodePacked(bytes32(0))); // stateRoot
    fields[4] = RLPWriter.writeBytes(abi.encodePacked(bytes32(0))); // transactionsRoot
    fields[5] = RLPWriter.writeBytes(abi.encodePacked(receiptsRoot));
    fields[6] = RLPWriter.writeBytes(new bytes(256)); // logsBloom
    fields[7] = RLPWriter.writeUint(0); // difficulty
    fields[8] = RLPWriter.writeUint(blockNumber);
    return RLPWriter.writeList(fields);
  }
}
