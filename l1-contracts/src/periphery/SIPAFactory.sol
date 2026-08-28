// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {IDepositPool} from "./interfaces/IDepositPool.sol";
import {DepositSIPA} from "./DepositSIPA.sol";
import {RegistrationSIPA} from "./RegistrationSIPA.sol";
import {SIPABase} from "./SIPABase.sol";

/// @notice Permanent, permissionless CREATE2 deployer of SIPA contracts. Every SIPA address commits to this contract
/// as its deployer and to the intent `implementation` it clones, so funds sent to a resolved-but-not-yet-deployed
/// SIPA are only reachable through this exact contract. Deployed once per environment, never again — a new intent is
/// a new implementation cloned through this same factory, never a factory migration. Deployment is ungated: the
/// address commits to the implementation, so a clone of a non-blessed implementation simply never passes this
/// factory's `isSIPA` gate.
/// @dev Deploys each SIPA as an ERC-1167 clone of `implementation` with the per-SIPA values embedded in the proxy
/// bytecode as immutable args. The args are part of the CREATE2 init code (salt 0), so the address commits to
/// `(implementation, args)` exactly as constructor args would, while deployment pays only for the small proxy.
///
/// The immutable-args blob is `abi.encode(SIPABase.Args)` — six 32-byte words in this order:
/// `intentHash, recoveryAddress, rollupVersion, depositPool, depositFeeStore, resweepable`. A client mirrors the
/// address as `predictDeterministicAddressWithImmutableArgs(implementation, blob, bytes32(0), sipaFactory)`.
contract SIPAFactory {
  /// @notice The deposit-intent logic contract; a CCIP-resolved plain deposit clones this.
  address public immutable depositSIPAImplementation;
  /// @notice The registration-intent logic contract; a registration SIPA clones this and settles against
  ///         `RegistrationController`, which re-derives the clone address against this implementation to
  ///         authenticate it.
  address public immutable registrationSIPAImplementation;

  constructor() {
    depositSIPAImplementation = address(new DepositSIPA());
    registrationSIPAImplementation = address(new RegistrationSIPA());
  }

  /// @notice True when `caller` is a clone this factory deployed of one of its two intent implementations. The Pool
  ///         gates `relayedDeposit` on this so only a genuine SIPA can trigger a deposit subsidy.
  /// @dev Re-derives the caller's address from its own code and args against the pinned implementations: a
  ///      byte-identical clone from another deployer or of another implementation lands elsewhere, so the caller
  ///      cannot fake it. The blessed set is this factory's deployment constants, so a new intent implementation
  ///      lands with the next Pool (pools roll with rollup versions), never through a re-point.
  function isSIPA(address caller) external view returns (bool) {
    uint256 codeLength = caller.code.length;
    if (codeLength < 45 || codeLength > 24_576) return false;
    bytes memory cloneArgs = Clones.fetchCloneArgs(caller);
    return caller
        == Clones.predictDeterministicAddressWithImmutableArgs(depositSIPAImplementation, cloneArgs, bytes32(0))
      || caller
        == Clones.predictDeterministicAddressWithImmutableArgs(registrationSIPAImplementation, cloneArgs, bytes32(0));
  }

  function predictSIPA(
    address implementation,
    bytes32 intentHash,
    address recoveryAddress,
    uint256 rollupVersion,
    address depositPool,
    address depositFeeStore,
    bool resweepable
  ) external view returns (address) {
    return Clones.predictDeterministicAddressWithImmutableArgs(
      implementation,
      _args(intentHash, recoveryAddress, rollupVersion, depositPool, depositFeeStore, resweepable),
      bytes32(0)
    );
  }

  function deploySIPA(
    address implementation,
    bytes32 intentHash,
    address recoveryAddress,
    uint256 rollupVersion,
    address depositPool,
    address depositFeeStore,
    bool resweepable
  ) external returns (address) {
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
