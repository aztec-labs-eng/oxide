// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IVerifier} from "@aztec/core/interfaces/IVerifier.sol";

contract MockProofVerifier is IVerifier {
  bytes32 public expectedProofHash;
  bytes32 public expectedPublicInputsHash;
  bool public shouldVerify = true;
  /// @notice Skip the expected-pair check and accept every proof. For batch tests whose operations carry
  ///         different public inputs, which one expected pair cannot cover.
  bool public acceptAll;

  function setExpected(bytes calldata _proof, bytes32[] calldata _publicInputs) external {
    expectedProofHash = keccak256(_proof);
    expectedPublicInputsHash = keccak256(abi.encode(_publicInputs));
  }

  function setShouldVerify(bool _shouldVerify) external {
    shouldVerify = _shouldVerify;
  }

  function setAcceptAll(bool _acceptAll) external {
    acceptAll = _acceptAll;
  }

  function verify(bytes calldata _proof, bytes32[] calldata _publicInputs) external view returns (bool) {
    if (!shouldVerify) {
      return false;
    }
    return acceptAll
      || (keccak256(_proof) == expectedProofHash && keccak256(abi.encode(_publicInputs)) == expectedPublicInputsHash);
  }
}
