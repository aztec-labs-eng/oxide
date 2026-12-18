// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;
import {IRollup} from "@aztec/core/interfaces/IRollup.sol";
import {IOutbox} from "@aztec/core/interfaces/messagebridge/IOutbox.sol";
import {MessageRootLib} from "@core/lib/MessageRootLib.sol";

contract MessageRootHarness {
  IRollup internal immutable ROLLUP;
  IOutbox internal immutable OUTBOX;

  constructor(IRollup _rollup, IOutbox _outbox) {
    ROLLUP = _rollup;
    OUTBOX = _outbox;
  }

  function root(MessageRootLib.Witness calldata _witness) external view returns (bytes32) {
    return MessageRootLib.root(ROLLUP, OUTBOX, _witness);
  }

  function verify(bytes32 _leaf, MessageRootLib.Witness calldata _witness) external view {
    MessageRootLib.verify(ROLLUP, OUTBOX, _leaf, _witness);
  }
}
