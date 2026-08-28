// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {IDepositPool} from "./interfaces/IDepositPool.sol";
import {DepositSIPA} from "./DepositSIPA.sol";
import {RegistrationSIPA} from "./RegistrationSIPA.sol";
import {SIPABase} from "./SIPABase.sol";
import {Errors} from "@periphery/Errors.sol";

/// @notice Permanent, permissionless CREATE2 deployer of SIPA contracts, and the authority on which contracts are
/// SIPAs. Every SIPA address commits to this contract as its deployer and to the intent `implementation` it clones,
/// so funds sent to a resolved-but-not-yet-deployed SIPA are only reachable through this exact contract. Deployed
/// once per environment, never again — a new intent is a new implementation blessed on this same factory, never a
/// factory migration. Deployment is ungated: the address commits to the implementation, so a clone of an unblessed
/// implementation simply never passes `isSIPA`.
/// @dev Deploys each SIPA as an ERC-1167 clone of `implementation` with the per-SIPA values embedded in the proxy
/// bytecode as immutable args. The args are part of the CREATE2 init code (salt 0), so the address commits to
/// `(implementation, args)` exactly as constructor args would, while deployment pays only for the small proxy.
///
/// The immutable-args blob is `abi.encode(SIPABase.Args)` — six 32-byte words in this order:
/// `intentHash, recoveryAddress, rollupVersion, depositPool, depositFeeStore, resweepable`. A client mirrors the
/// address as `predictDeterministicAddressWithImmutableArgs(implementation, blob, bytes32(0), sipaFactory)`.
contract SIPAFactory is Ownable {
  /// @notice The deposit-intent logic contract; a CCIP-resolved plain deposit clones this.
  address public immutable depositSIPAImplementation;
  /// @notice The registration-intent logic contract; a registration SIPA clones this and settles against
  ///         `RegistrationController`, which re-derives the clone address against this implementation to
  ///         authenticate it.
  address public immutable registrationSIPAImplementation;

  /// @notice The intent implementations a clone may authenticate as. Append-only: no path clears an entry, so an
  ///         address this factory has already handed out stays sweepable forever and a new intent can never strand
  ///         an in-flight SIPA.
  mapping(address implementation => bool blessed) public isSIPAImplementation;

  event SIPAImplementationAdded(address indexed implementation);

  constructor(address _owner) Ownable(_owner) {
    depositSIPAImplementation = address(new DepositSIPA());
    registrationSIPAImplementation = address(new RegistrationSIPA());
    _addSIPAImplementation(depositSIPAImplementation);
    _addSIPAImplementation(registrationSIPAImplementation);
  }

  /// @notice Add an intent implementation to the blessed set, so clones of it authenticate as SIPAs.
  /// @dev The key that calls this cannot brick or redirect an existing SIPA, but it can add an implementation that
  ///      sweeps cheaply and farms the deposit subsidy, so it belongs in cold storage.
  function addSIPAImplementation(address implementation) external onlyOwner {
    _addSIPAImplementation(implementation);
  }

  function _addSIPAImplementation(address implementation) private {
    require(implementation != address(0), Errors.SIPAFactory__ZeroImplementation());
    require(!isSIPAImplementation[implementation], Errors.SIPAFactory__ImplementationAlreadyAdded(implementation));
    isSIPAImplementation[implementation] = true;
    emit SIPAImplementationAdded(implementation);
  }

  /// @notice True when `caller` is a clone this factory deployed of a blessed intent implementation. The Pool gates
  ///         `relayedDeposit` on this so only a genuine SIPA can trigger a deposit subsidy.
  function isSIPA(address caller) external view returns (bool) {
    uint256 codeLength = caller.code.length;
    if (codeLength < 45 || codeLength > 24_576) return false;

    // The implementation read out of the caller's own code is only a lookup key for the blessed set; the CREATE2
    // re-derivation below is what authenticates. A forged clone-shaped prefix naming a blessed implementation still
    // fails it, because that address is not the one this factory would have produced.
    address implementation = _cloneImplementation(caller);
    if (!isSIPAImplementation[implementation]) return false;

    return caller
      == Clones.predictDeterministicAddressWithImmutableArgs(implementation, Clones.fetchCloneArgs(caller), bytes32(0));
  }

  /// @dev The implementation an ERC-1167 clone delegates to, at a fixed offset in its runtime code: `Clones` lays
  ///      out `<10-byte prefix><20-byte implementation><15-byte suffix><args>`.
  function _cloneImplementation(address instance) private view returns (address implementation) {
    assembly ("memory-safe") {
      extcodecopy(instance, 0x00, 0x0a, 0x20)
      implementation := shr(96, mload(0x00))
    }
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
