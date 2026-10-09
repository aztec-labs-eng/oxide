// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {TableSIPABase} from "./TableSIPABase.sol";
import {INameRegistry} from "./interfaces/INameRegistry.sol";
import {IAccountMetadataController, MetadataUpdateIntent} from "./interfaces/IAccountMetadataController.sol";
import {Errors} from "./Errors.sol";

contract UpdateMetadataSIPA is TableSIPABase {
  INameRegistry public immutable NAME_REGISTRY;

  constructor(INameRegistry nameRegistry) {
    require(address(nameRegistry) != address(0), Errors.RegistrationSIPA__ZeroNameRegistry());
    NAME_REGISTRY = nameRegistry;
  }

  function INTENT() external pure override returns (Intent) {
    return Intent.UpdateMetadata;
  }

  function _execute(address, bytes calldata intentData, bytes calldata proofs) internal override returns (bytes32) {
    TableArgs memory args = _tableArgs();
    require(!args.resweepable, Errors.MetadataUpdate__Resweepable());
    MetadataUpdateIntent memory intent = abi.decode(intentData, (MetadataUpdateIntent));
    require(intent.rollupVersion == args.rollupVersion, Errors.SIPA__RollupVersionMismatch());
    IAccountMetadataController(NAME_REGISTRY.registrationController())
      .updateUser(intentData, abi.decode(proofs, (bytes)));
    return intent.recipientCommitment;
  }
}
