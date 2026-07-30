// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Bytes} from "@periphery/lib/Bytes.sol";
import {MerkleTrie} from "@periphery/lib/MerkleTrie.sol";
import {RLPReader} from "@periphery/lib/RLPReader.sol";
import {RLPWriter} from "@periphery/lib/RLPWriter.sol";
import {Errors} from "@periphery/Errors.sol";

/// @notice Proof that a specific ERC-20 `Transfer` landed on the canonical chain: an RLP block header whose hash the
///         EVM can still look up, a Merkle-Patricia inclusion proof of one receipt under that header's receiptsRoot,
///         and the position of the `Transfer` log inside that receipt.
struct FundingProof {
  uint256 blockNumber;
  bytes header;
  uint256 txIndex;
  bytes[] receiptProof;
  uint256 logIndex;
}

/// @notice Verifies a `FundingProof` and extracts who funded a SIPA and with how much, so the funder can be screened
///         before their deposit is relayed.
library FundingProofLib {
  using RLPReader for RLPReader.RLPItem;

  /// @dev EIP-2935 history contract: serves the last 8191 block hashes, extending the 256-block BLOCKHASH window.
  ///      Fundings older than that window cannot be proven and must go through the recovery flow.
  address internal constant HISTORY_STORAGE = 0x0000F90827F1C53a10cb7A02335B175320002935;

  /// @dev keccak256("Transfer(address,address,uint256)")
  bytes32 internal constant TRANSFER_TOPIC = 0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef;

  /// @dev Position of receiptsRoot in the RLP block header.
  uint256 internal constant RECEIPTS_ROOT_INDEX = 5;

  /// @notice Verifies that `proof` shows an ERC-20 `Transfer(funder, recipient, amount)` emitted by `token` on the
  ///         canonical chain. Returns the funder, the transferred amount, and an id unique to the proven log
  ///         (blockhash ‖ txIndex ‖ logIndex) for replay protection.
  function verify(FundingProof calldata proof, address token, address recipient)
    internal
    view
    returns (address funder, uint256 amount, bytes32 fundingId)
  {
    bytes32 expectedHash = _blockHash(proof.blockNumber);
    if (keccak256(proof.header) != expectedHash) {
      revert Errors.FundingProofLib__HeaderMismatch(expectedHash, keccak256(proof.header));
    }
    fundingId = keccak256(abi.encodePacked(expectedHash, proof.txIndex, proof.logIndex));

    bytes memory receipt =
      MerkleTrie.get(RLPWriter.writeUint(proof.txIndex), proof.receiptProof, _receiptsRoot(proof.header));
    (funder, amount) = _extractTransfer(receipt, proof.logIndex, token, recipient);
  }

  function _receiptsRoot(bytes calldata header) private pure returns (bytes32) {
    return _toBytes32(RLPReader.toRLPItem(header).readListItem(RECEIPTS_ROOT_INDEX).readBytes());
  }

  /// @dev Pulls the `Transfer` log at `logIndex` out of an RLP-encoded receipt and checks it is an ERC-20 transfer
  ///      of `token` to `recipient`.
  function _extractTransfer(bytes memory receipt, uint256 logIndex, address token, address recipient)
    private
    pure
    returns (address funder, uint256 amount)
  {
    // An EIP-2718 typed receipt prefixes the RLP payload with its type byte; a legacy receipt starts directly with
    // the RLP list prefix (>= 0xc0).
    if (uint8(receipt[0]) < 0xc0) {
      receipt = Bytes.slice(receipt, 1);
    }

    // receipt = [status, cumulativeGasUsed, logsBloom, logs]; log = [emitter, topics, data].
    RLPReader.RLPItem[] memory log = RLPReader.readList(RLPReader.readList(receipt)[3].readListItem(logIndex));

    address emitter = _toAddress(log[0].readBytes());
    if (emitter != token) revert Errors.FundingProofLib__WrongToken(token, emitter);

    // Exactly three topics excludes same-signature lookalikes such as the ERC-721 Transfer (four topics).
    RLPReader.RLPItem[] memory topics = RLPReader.readList(log[1]);
    bytes memory data = log[2].readBytes();
    if (topics.length != 3 || _toBytes32(topics[0].readBytes()) != TRANSFER_TOPIC || data.length != 32) {
      revert Errors.FundingProofLib__NotAnERC20Transfer();
    }

    address to = _toAddress(topics[2].readBytes());
    if (to != recipient) revert Errors.FundingProofLib__WrongRecipient(recipient, to);

    funder = _toAddress(topics[1].readBytes());
    amount = abi.decode(data, (uint256));
  }

  /// @dev Canonical hash of `blockNumber`: BLOCKHASH for the last 256 blocks, the EIP-2935 history contract beyond
  ///      that. Reverts once the block has left both windows (or on chains without the history contract).
  function _blockHash(uint256 blockNumber) private view returns (bytes32) {
    bytes32 h = blockhash(blockNumber);
    if (h != bytes32(0)) return h;

    (bool ok, bytes memory out) = HISTORY_STORAGE.staticcall(abi.encode(blockNumber));
    if (!ok || out.length != 32) revert Errors.FundingProofLib__UnknownBlockHash(blockNumber);
    return abi.decode(out, (bytes32));
  }

  /// @dev A log's emitter is a 20-byte RLP string; an indexed address topic is that address left-padded to 32 bytes.
  function _toAddress(bytes memory value) private pure returns (address) {
    if (value.length == 20) {
      // casting is safe: the 20-byte string is exactly an address.
      // forge-lint: disable-next-line(unsafe-typecast)
      return address(bytes20(value));
    }
    // casting is safe: EVM log topics encode indexed address parameters zero-padded into 32 bytes.
    // forge-lint: disable-next-line(unsafe-typecast)
    return address(uint160(uint256(_toBytes32(value))));
  }

  function _toBytes32(bytes memory value) private pure returns (bytes32) {
    if (value.length != 32) revert Errors.FundingProofLib__NotAnERC20Transfer();
    return bytes32(value);
  }
}
