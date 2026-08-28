// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {
  IResolutionProfile,
  ResolutionSnapshot,
  USER_RECORD_MAGIC,
  OPERATOR_RECORD_MAGIC
} from "@periphery/interfaces/IResolutionProfile.sol";

contract MockResolutionProfile is IResolutionProfile {
  bytes32 public constant override profileId = keccak256("oxide.resolution.profile:mock:1");

  bool public returnWrongMagic;
  bool public revertValidation;

  function setReturnWrongMagic(bool value) external {
    returnWrongMagic = value;
  }

  function setRevertValidation(bool value) external {
    revertValidation = value;
  }

  function validateUserRecord(address, bytes calldata data) external view returns (bytes4) {
    require(!revertValidation, "validation reverted");
    abi.decode(data, (address));
    return returnWrongMagic ? bytes4(0xdeadbeef) : USER_RECORD_MAGIC;
  }

  function validateOperatorRecord(address, bytes calldata) external view returns (bytes4) {
    require(!revertValidation, "validation reverted");
    return returnWrongMagic ? bytes4(0xdeadbeef) : OPERATOR_RECORD_MAGIC;
  }

  function resolverOperator(bytes calldata userData) external pure returns (address) {
    return abi.decode(userData, (address));
  }

  function prepareQuery(ResolutionSnapshot calldata, bytes calldata, bytes calldata, bytes calldata, bytes calldata)
    external
    pure
    returns (string[] memory urls, bytes memory request, bytes memory context)
  {
    urls = new string[](1);
    urls[0] = "https://mock.example.com";
    request = hex"1234";
    context = hex"5678";
  }

  function resolveWithProof(
    ResolutionSnapshot calldata,
    bytes calldata response,
    bytes calldata,
    bytes calldata,
    bytes calldata
  ) external pure returns (bytes memory) {
    return response;
  }
}
