// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IERC1271} from "@openzeppelin/contracts/interfaces/IERC1271.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {MessageHashUtils} from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";

library RecoverySignatureLib {
  function isValidSignature(address _account, bytes32 _digest, bytes calldata _signature) internal view returns (bool) {
    if (_account.code.length == 0) {
      (address recovered, ECDSA.RecoverError err,) =
        ECDSA.tryRecoverCalldata(MessageHashUtils.toEthSignedMessageHash(_digest), _signature);
      return err == ECDSA.RecoverError.NoError && recovered == _account;
    }
    return IERC1271(_account).isValidSignature(_digest, _signature) == IERC1271.isValidSignature.selector;
  }
}
