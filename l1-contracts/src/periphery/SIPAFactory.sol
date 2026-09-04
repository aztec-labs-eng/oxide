// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {INameRegistry} from "./interfaces/INameRegistry.sol";
import {DepositSIPA} from "./DepositSIPA.sol";
import {RegistrationSIPA} from "./RegistrationSIPA.sol";
import {SIPABase} from "./SIPABase.sol";

/// @notice Permanent, permissionless CREATE2 deployer of SIPA contracts. Every SIPA address commits to this contract
/// as its deployer and to the intent `implementation` it clones, so funds sent to a resolved-but-not-yet-deployed
/// SIPA are only reachable through this exact contract. Deployed once per environment, never again — a new intent is
/// a new implementation cloned through this same factory, never a factory migration. Deployment is ungated: the
/// address commits to the implementation, so a clone of a non-blessed implementation simply never passes the
/// resolution module's `isSIPA` gate.
/// @dev Deploys each SIPA as an ERC-1167 clone of `implementation` with the per-SIPA values embedded in the proxy
/// bytecode as immutable args. The args are part of the CREATE2 init code (salt 0), so the address commits to
/// `(implementation, args)` exactly as constructor args would, while deployment pays only for the small proxy. The
/// implementation is the half that separates a deposit clone from a registration clone: the same bytes hash to one
/// `intentHash` under either reading, and it is the differing init code that puts the two at different addresses.
///
/// The immutable-args blob is `abi.encode(SIPABase.Args)` — four 32-byte words in this order:
/// `intentHash, recoveryAddress, rollupVersion, resweepable`. A client mirrors the address as
/// `predictDeterministicAddressWithImmutableArgs(implementation, blob, bytes32(0), sipaFactory)`. The deposit pool
/// and the fee store are not among them: both are deployment constants the implementations read from the name
/// registry, so no SIPA address carries either and no caller chooses either.
contract SIPAFactory {
  /// @notice The deposit-intent logic contract; a CCIP-resolved plain deposit clones this.
  address public immutable depositSIPAImplementation;
  /// @notice The registration-intent logic contract; a registration SIPA clones this and settles against
  ///         `RegistrationController`, which re-derives the clone address against this implementation to
  ///         authenticate it.
  address public immutable registrationSIPAImplementation;

  constructor(INameRegistry nameRegistry) {
    depositSIPAImplementation = address(new DepositSIPA(nameRegistry));
    registrationSIPAImplementation = address(new RegistrationSIPA(nameRegistry));
  }

  function predictSIPA(
    address implementation,
    bytes32 intentHash,
    address recoveryAddress,
    uint256 rollupVersion,
    bool resweepable
  ) external view returns (address) {
    return Clones.predictDeterministicAddressWithImmutableArgs(
      implementation, _args(intentHash, recoveryAddress, rollupVersion, resweepable), bytes32(0)
    );
  }

  function deploySIPA(
    address implementation,
    bytes32 intentHash,
    address recoveryAddress,
    uint256 rollupVersion,
    bool resweepable
  ) external returns (address) {
    return Clones.cloneDeterministicWithImmutableArgs(
      implementation, _args(intentHash, recoveryAddress, rollupVersion, resweepable), bytes32(0)
    );
  }

  /// @dev Immutable-args blob appended to each clone's bytecode; `SIPABase.Args` is the layout both sides share.
  function _args(bytes32 intentHash, address recoveryAddress, uint256 rollupVersion, bool resweepable)
    private
    pure
    returns (bytes memory)
  {
    return abi.encode(
      SIPABase.Args({
        intentHash: intentHash, recoveryAddress: recoveryAddress, rollupVersion: rollupVersion, resweepable: resweepable
      })
    );
  }
}
