// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {SIPABase} from "./SIPABase.sol";
import {SIPACore} from "./SIPACore.sol";
import {TableSIPABase} from "./TableSIPABase.sol";
import {RecoveryCommitmentLib} from "./RecoveryCommitmentLib.sol";
import {IForwardingTable} from "./interfaces/IForwardingTable.sol";
import {Errors} from "@periphery/Errors.sol";

contract SIPAFactory is Ownable {
  uint256 private constant CLONE_IMPLEMENTATION_OFFSET = 10;
  uint256 private constant CLONE_RUNTIME_PREFIX = 45;

  mapping(address implementation => SIPACore.Intent intent) public intentOf;

  mapping(address portal => mapping(SIPACore.Intent intent => address implementation)) public implementationFor;

  mapping(SIPACore.Intent intent => address implementation) public tableImplementationFor;

  event ImplementationBlessed(
    address indexed portal, address indexed implementation, uint256 rollupVersion, SIPACore.Intent intent
  );

  event TableImplementationBlessed(address indexed implementation, SIPACore.Intent intent);

  constructor(address owner) Ownable(owner) {}

  function bless(address implementation) external onlyOwner {
    require(implementation != address(0), Errors.SIPAFactory__ZeroImplementation());

    SIPACore.Intent intent = SIPACore(implementation).INTENT();
    require(intent != SIPACore.Intent.None, Errors.SIPAFactory__ZeroImplementation());

    if (SIPACore(implementation).isTableBased()) {
      _blessTableImplementation(implementation, intent);
    } else {
      _blessPortalImplementation(implementation, intent);
    }
  }

  function sipaIntentOf(address caller) public view returns (SIPACore.Intent) {
    uint256 codeLength = caller.code.length;
    if (codeLength < CLONE_RUNTIME_PREFIX || codeLength > 24_576) return SIPACore.Intent.None;

    address implementation = cloneImplementation(caller);
    SIPACore.Intent intent = intentOf[implementation];
    if (intent == SIPACore.Intent.None) return SIPACore.Intent.None;

    bool derives =
      caller
      == Clones.predictDeterministicAddressWithImmutableArgs(
        implementation, Clones.fetchCloneArgs(caller), bytes32(0), address(this)
      );
    return derives ? intent : SIPACore.Intent.None;
  }

  function isBlessed(address caller) external view returns (bool) {
    return sipaIntentOf(caller) != SIPACore.Intent.None;
  }

  function cloneImplementation(address clone) public view returns (address implementation) {
    bytes memory word = new bytes(20);
    assembly ("memory-safe") {
      extcodecopy(clone, add(word, 0x20), CLONE_IMPLEMENTATION_OFFSET, 20)
    }
    return address(bytes20(word));
  }

  function predictSIPA(
    address implementation,
    IForwardingTable table,
    bytes32 intentHash,
    bytes32 recoveryCommitment,
    uint256 rollupVersion,
    bool resweepable
  ) external view returns (address) {
    return Clones.predictDeterministicAddressWithImmutableArgs(
      implementation,
      _args(implementation, table, intentHash, recoveryCommitment, rollupVersion, resweepable),
      bytes32(0)
    );
  }

  function deploySIPA(
    address implementation,
    IForwardingTable table,
    bytes32 intentHash,
    bytes32 recoveryCommitment,
    uint256 rollupVersion,
    bool resweepable
  ) external returns (address) {
    return Clones.cloneDeterministicWithImmutableArgs(
      implementation,
      _args(implementation, table, intentHash, recoveryCommitment, rollupVersion, resweepable),
      bytes32(0)
    );
  }

  function _blessPortalImplementation(address implementation, SIPACore.Intent intent) private {
    IOxidePortal portal = SIPABase(implementation).PORTAL();
    address portalAddress = address(portal);
    require(
      implementationFor[portalAddress][intent] == address(0),
      Errors.SIPAFactory__PortalIntentAlreadyPointed(
        portalAddress, uint8(intent), implementationFor[portalAddress][intent]
      )
    );

    intentOf[implementation] = intent;
    implementationFor[portalAddress][intent] = implementation;
    emit ImplementationBlessed(portalAddress, implementation, portal.ROLLUP_VERSION(), intent);
  }

  function _blessTableImplementation(address implementation, SIPACore.Intent intent) private {
    require(
      tableImplementationFor[intent] == address(0),
      Errors.SIPAFactory__TableIntentAlreadyPointed(uint8(intent), tableImplementationFor[intent])
    );

    intentOf[implementation] = intent;
    tableImplementationFor[intent] = implementation;
    emit TableImplementationBlessed(implementation, intent);
  }

  function _args(
    address implementation,
    IForwardingTable table,
    bytes32 intentHash,
    bytes32 recoveryCommitment,
    uint256 rollupVersion,
    bool resweepable
  ) private view returns (bytes memory) {
    require(
      RecoveryCommitmentLib.fitsL2Field(recoveryCommitment),
      Errors.SIPAFactory__RecoveryCommitmentTooLarge(recoveryCommitment)
    );
    bool tableBased = SIPACore(implementation).isTableBased();
    require(
      tableBased == (address(table) != address(0)), Errors.SIPAFactory__TableMismatch(implementation, address(table))
    );
    if (tableBased) {
      return abi.encode(
        TableSIPABase.TableArgs({
          intentHash: intentHash,
          recoveryCommitment: recoveryCommitment,
          rollupVersion: rollupVersion,
          resweepable: resweepable,
          table: table
        })
      );
    }
    return abi.encode(
      SIPACore.Args({
        intentHash: intentHash,
        recoveryCommitment: recoveryCommitment,
        rollupVersion: rollupVersion,
        resweepable: resweepable
      })
    );
  }
}
