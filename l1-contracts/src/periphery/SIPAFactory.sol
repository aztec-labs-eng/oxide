// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {IDepositPool} from "./interfaces/IDepositPool.sol";
import {ISanctionsList} from "./interfaces/ISanctionsList.sol";
import {SIPA} from "./SIPA.sol";

/// @dev Deploys each SIPA as an ERC-1167 clone of `implementation` with the seven per-SIPA values embedded in the
/// proxy bytecode as immutable args. The args are part of the CREATE2 init code (salt 0), so the address commits to
/// them exactly as constructor args would, while deployment pays only for the small proxy. Kept as a linked library
/// out of AccountRegistry to preserve AccountRegistry bytecode headroom under EIP-170.
library SIPAFactory {
  function computeSIPA(
    address implementation,
    bytes32 recipientCommitment,
    address recoveryAddress,
    uint256 rollupVersion,
    address depositPool,
    address depositFeeStore,
    address sanctionsList,
    bool resweepable
  ) public view returns (address) {
    return Clones.predictDeterministicAddressWithImmutableArgs(
      implementation,
      _args(
        recipientCommitment, recoveryAddress, rollupVersion, depositPool, depositFeeStore, sanctionsList, resweepable
      ),
      bytes32(0)
    );
  }

  function deploy(
    address implementation,
    bytes32 recipientCommitment,
    address recoveryAddress,
    uint256 rollupVersion,
    address depositPool,
    address depositFeeStore,
    address sanctionsList,
    bool resweepable
  ) public returns (address) {
    return Clones.cloneDeterministicWithImmutableArgs(
      implementation,
      _args(
        recipientCommitment, recoveryAddress, rollupVersion, depositPool, depositFeeStore, sanctionsList, resweepable
      ),
      bytes32(0)
    );
  }

  /// @dev Immutable-args blob appended to each clone's bytecode; `SIPA.Args` is the layout both sides share.
  function _args(
    bytes32 recipientCommitment,
    address recoveryAddress,
    uint256 rollupVersion,
    address depositPool,
    address depositFeeStore,
    address sanctionsList,
    bool resweepable
  ) private pure returns (bytes memory) {
    return abi.encode(
      SIPA.Args({
        recipientCommitment: recipientCommitment,
        recoveryAddress: recoveryAddress,
        rollupVersion: rollupVersion,
        depositPool: IDepositPool(depositPool),
        depositFeeStore: depositFeeStore,
        sanctionsList: ISanctionsList(sanctionsList),
        resweepable: resweepable
      })
    );
  }
}
