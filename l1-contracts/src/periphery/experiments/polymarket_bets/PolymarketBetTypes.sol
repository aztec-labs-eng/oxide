// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

struct BetTerms {
  bytes32 conditionId;
  uint256 outcomeCount;
  uint256 deadline;
  bytes32 salt;
}

struct StakePayload {
  BetTerms terms;
  uint256 outcomeIndex;
  bytes32 payoutCommitment;
  uint256 relayerTip;
}

struct CheckpointedLogProof {
  uint256 headerNumber;
  uint256 blockNumber;
  uint256 blockTimestamp;
  bytes32 transactionsRoot;
  bytes32 receiptsRoot;
  bytes32[] blockProof;
  uint256 transactionIndex;
  bytes[] receiptProof;
  uint256 logIndex;
}

struct PolygonLog {
  address emitter;
  bytes32[] topics;
  bytes data;
}
