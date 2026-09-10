// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {SIPABase} from "./SIPABase.sol";
import {INameRegistry} from "./interfaces/INameRegistry.sol";
import {INamePortal} from "./interfaces/INamePortal.sol";
import {IAccountMetadataController, MetadataUpdateIntent} from "./interfaces/IAccountMetadataController.sol";
import {IDepositPool} from "./interfaces/IDepositPool.sol";
import {IPoolRegistry} from "./interfaces/IPoolRegistry.sol";
import {ThreePoolLib} from "./ThreePoolLib.sol";
import {Errors} from "./Errors.sol";

uint256 constant METADATA_UPDATE_SWEEP_FEE = 5e17;

contract UpdateMetadataSIPA is SIPABase {
  constructor(IDepositPool pool, uint256 fee) SIPABase(pool, fee) {}

  function INTENT() external pure override returns (Intent) {
    return Intent.UpdateMetadata;
  }

  function _execute(address token, bytes calldata intentData, bytes calldata proofs)
    internal
    override
    returns (Routing memory)
  {
    require(!_args().resweepable, Errors.MetadataUpdate__Resweepable());
    address settledToken = ThreePoolLib.swapToDai(token);
    MetadataUpdateIntent memory intent = abi.decode(intentData, (MetadataUpdateIntent));
    require(intent.rollupVersion == DEPOSIT_POOL.rollupVersion(), Errors.SIPA__RollupVersionMismatch());
    INameRegistry registry = INameRegistry(IPoolRegistry(address(DEPOSIT_POOL)).NAME_REGISTRY());
    IAccountMetadataController(registry.registrationController()).updateUser(intentData, abi.decode(proofs, (bytes)));
    if (intent.namePortalRecipient != bytes32(0)) {
      INamePortal(intent.namePortal).notify(intent.owner, intent.namePortalRecipient, intent.rollupVersion);
    }
    return Routing(settledToken, address(0), 0, intent.recipientCommitment);
  }
}
