// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {IDepositPool} from "./interfaces/IDepositPool.sol";
import {SIPABase} from "./SIPABase.sol";

/// @dev Deploys each SIPA as an ERC-1167 clone of an intent `implementation` with the per-SIPA values embedded in the
/// proxy bytecode as immutable args. The args are part of the CREATE2 init code (salt 0), so the address commits to
/// `(implementation, args)` exactly as constructor args would, while deployment pays only for the small proxy. Kept as
/// a linked library out of AccountRegistry to preserve AccountRegistry bytecode headroom under EIP-170.
///
/// The immutable-args blob is `abi.encode(SIPABase.Args)` — six 32-byte words in this order:
/// `intentHash, recoveryAddress, rollupVersion, depositPool, depositFeeStore, resweepable`. A client mirrors the
/// address as `predictDeterministicAddressWithImmutableArgs(implementation, blob, bytes32(0), accountRegistry)`.
library SIPAFactory {
  function computeSIPA(
    address implementation,
    bytes32 intentHash,
    address recoveryAddress,
    uint256 rollupVersion,
    address depositPool,
    address depositFeeStore,
    bool resweepable
  ) public view returns (address) {
    return Clones.predictDeterministicAddressWithImmutableArgs(
      implementation,
      _args(intentHash, recoveryAddress, rollupVersion, depositPool, depositFeeStore, resweepable),
      bytes32(0)
    );
  }

  function deploy(
    address implementation,
    bytes32 intentHash,
    address recoveryAddress,
    uint256 rollupVersion,
    address depositPool,
    address depositFeeStore,
    bool resweepable
  ) public returns (address) {
    return Clones.cloneDeterministicWithImmutableArgs(
      implementation,
      _args(intentHash, recoveryAddress, rollupVersion, depositPool, depositFeeStore, resweepable),
      bytes32(0)
    );
  }

  /// @dev Immutable-args blob appended to each clone's bytecode; `SIPABase.Args` is the layout both sides share.
  function _args(
    bytes32 intentHash,
    address recoveryAddress,
    uint256 rollupVersion,
    address depositPool,
    address depositFeeStore,
    bool resweepable
  ) private pure returns (bytes memory) {
    return abi.encode(
      SIPABase.Args({
        intentHash: intentHash,
        recoveryAddress: recoveryAddress,
        rollupVersion: rollupVersion,
        depositPool: IDepositPool(depositPool),
        depositFeeStore: depositFeeStore,
        resweepable: resweepable
      })
    );
  }
}
