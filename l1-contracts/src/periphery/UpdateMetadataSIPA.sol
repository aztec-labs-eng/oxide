// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {SIPABase} from "./SIPABase.sol";
import {INameRegistry} from "./interfaces/INameRegistry.sol";
import {IAccountMetadataController, MetadataUpdateIntent} from "./interfaces/IAccountMetadataController.sol";
import {ThreePoolLib} from "./ThreePoolLib.sol";
import {Errors} from "./Errors.sol";

contract UpdateMetadataSIPA is SIPABase {
  INameRegistry public immutable NAME_REGISTRY;

  constructor(INameRegistry nameRegistry) {
    require(address(nameRegistry) != address(0), Errors.RegistrationSIPA__ZeroNameRegistry());
    NAME_REGISTRY = nameRegistry;
  }

  function INTENT() public pure override returns (Intent) {
    return Intent.UpdateMetadata;
  }

  function _execute(address token, bytes calldata intentData, bytes calldata proofs)
    internal
    override
    returns (Routing memory)
  {
    Args memory args = _args();
    require(!args.resweepable, Errors.MetadataUpdate__Resweepable());
    address settledToken = ThreePoolLib.swapToDai(token);
    MetadataUpdateIntent memory intent = abi.decode(intentData, (MetadataUpdateIntent));
    require(intent.rollupVersion == args.rollupVersion, Errors.SIPA__RollupVersionMismatch());
    IAccountMetadataController(NAME_REGISTRY.registrationController())
      .updateUser(intentData, abi.decode(proofs, (bytes)));
    return Routing(settledToken, address(0), 0, intent.recipientCommitment);
  }
}
