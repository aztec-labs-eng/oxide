// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";
import {DataStructures} from "@aztec/core/libraries/DataStructures.sol";

library AuthorizationLib {
  function contentHash(address _depositor, bytes32 _recipientCommitment, uint256 _maxAmount, uint256 _deadline)
    internal
    pure
    returns (bytes32)
  {
    return Hash.sha256ToField(
      abi.encodeWithSignature(
        "authorize(address,bytes32,uint256,uint256)", _depositor, _recipientCommitment, _maxAmount, _deadline
      )
    );
  }

  function leaf(
    bytes32 _depositAuth,
    uint256 _rollupVersion,
    address _portal,
    address _depositor,
    bytes32 _recipientCommitment,
    uint256 _maxAmount,
    uint256 _deadline
  ) internal view returns (bytes32) {
    return Hash.sha256ToField(
      DataStructures.L2ToL1Msg({
        sender: DataStructures.L2Actor({actor: _depositAuth, version: _rollupVersion}),
        recipient: DataStructures.L1Actor({actor: _portal, chainId: block.chainid}),
        content: contentHash(_depositor, _recipientCommitment, _maxAmount, _deadline)
      })
    );
  }
}
