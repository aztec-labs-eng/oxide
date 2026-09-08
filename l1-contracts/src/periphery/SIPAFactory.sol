// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {IDepositPool} from "./interfaces/IDepositPool.sol";
import {SIPABase} from "./SIPABase.sol";
import {Errors} from "@periphery/Errors.sol";

/// @title SIPAFactory
/// @notice Deploys every SIPA, and holds the list of intent implementations allowed to move funds. Deployed once
///         per environment and never replaced: a SIPA's address commits to this contract, so money sent to an
///         address that has not been deployed yet is reachable through this contract and no other. A new intent, or
///         a new pool, is a new implementation cloned through this same factory.
/// @dev Deployment is open to anyone, because the address commits to the implementation: a clone of an
///      implementation that was never blessed simply never passes `isBlessed`.
///
///      Each SIPA is an ERC-1167 clone of `implementation`, CREATE2 with salt zero, carrying
///      `abi.encode(SIPABase.Args)` as immutable args: `intentHash`, `recoveryAddress`, `rollupVersion`,
///      `resweepable`, four words in that order. A client mirrors the address with
///      `Clones.predictDeterministicAddressWithImmutableArgs(implementation, args, bytes32(0), sipaFactory)`.
///      Change the implementation, or the order or value of any word, and every address changes with it, so a
///      client that encodes them differently hands the payer an address nothing can be deployed at. The deposit
///      pool and the sweep fee are not args: they are immutables of the implementation.
contract SIPAFactory is Ownable {
  /// @dev Offset of the implementation address within an ERC-1167 clone's runtime code, and the length of the proxy
  ///      that precedes the immutable args. Both are OpenZeppelin 5.6.1 `Clones` layout constants.
  uint256 private constant CLONE_IMPLEMENTATION_OFFSET = 10;
  uint256 private constant CLONE_RUNTIME_PREFIX = 45;

  /// @notice Intent family of each blessed implementation, and `Intent.None` for anything never blessed.
  /// @dev Add-only: a blessing is never withdrawn, so a SIPA funded before a rollup version rolls is still
  ///      sweepable after it.
  mapping(address implementation => SIPABase.Intent intent) public intentOf;

  /// @notice The implementation a new resolution against a `(pool, intent)` pair predicts against.
  /// @dev Write-once per pair: the first `bless` naming a pair sets it and nothing moves it afterwards, so an
  ///      address a payer was given keeps deriving from the same implementation and a client may memoize the
  ///      pointer. Keyed on the pool rather than the rollup version, because a generation roll deploys a new pool
  ///      while still reporting the same version. Changing a fee therefore needs a new pool.
  mapping(address pool => mapping(SIPABase.Intent intent => address implementation)) public implementationFor;

  /// @notice Emitted when an implementation is blessed.
  /// @param pool Pool it settles into, and the key of the pointer it takes.
  /// @param implementation The blessed implementation.
  /// @param rollupVersion Version `pool` bridges into. A property of the pool, carried here for indexers.
  /// @param intent Family the implementation declares.
  event ImplementationBlessed(
    address indexed pool, address indexed implementation, uint256 rollupVersion, SIPABase.Intent intent
  );

  /// @param owner Address allowed to bless implementations.
  constructor(address owner) Ownable(owner) {}

  /// @notice Bless `implementation`, and point new resolutions for its `(pool, intent)` pair at it.
  /// @dev Owner-only. The pool and the family are read off the implementation rather than passed in, so the two
  ///      halves of a blessing cannot disagree. Reverts if the pair already points somewhere: the pointer is
  ///      write-once, so the owner cannot re-aim a live pair. Nothing here removes a blessing, which is what makes
  ///      the gate safe to consult on every sweep.
  /// @param implementation Intent implementation to bless.
  function bless(address implementation) external onlyOwner {
    require(implementation != address(0), Errors.SIPAFactory__ZeroImplementation());

    SIPABase.Intent intent = SIPABase(implementation).INTENT();
    require(intent != SIPABase.Intent.None, Errors.SIPAFactory__ZeroImplementation());

    IDepositPool depositPool = SIPABase(implementation).DEPOSIT_POOL();
    address pool = address(depositPool);
    require(
      implementationFor[pool][intent] == address(0),
      Errors.SIPAFactory__PoolIntentAlreadyPointed(pool, uint8(intent), implementationFor[pool][intent])
    );

    intentOf[implementation] = intent;
    implementationFor[pool][intent] = implementation;
    emit ImplementationBlessed(pool, implementation, depositPool.rollupVersion(), intent);
  }

  /// @notice The intent family of `caller` if it is a clone this factory deployed of a blessed implementation, and
  ///         `Intent.None` for anything else.
  /// @dev The implementation is read out of the caller's own runtime code, which is no more than the caller's claim
  ///      about itself. Re-deriving the caller's address against that implementation is what checks the claim: a
  ///      clone of an implementation it was not cloned from, or one another deployer created, lands at a different
  ///      address. Reading the claim first keeps this to one lookup and one derivation, however many
  ///      implementations have been blessed.
  /// @param caller Address to check.
  /// @return The family, or `Intent.None`.
  function sipaIntentOf(address caller) public view returns (SIPABase.Intent) {
    uint256 codeLength = caller.code.length;
    if (codeLength < CLONE_RUNTIME_PREFIX || codeLength > 24_576) return SIPABase.Intent.None;

    address implementation = cloneImplementation(caller);
    SIPABase.Intent intent = intentOf[implementation];
    if (intent == SIPABase.Intent.None) return SIPABase.Intent.None;

    bool derives =
      caller
      == Clones.predictDeterministicAddressWithImmutableArgs(
        implementation, Clones.fetchCloneArgs(caller), bytes32(0), address(this)
      );
    return derives ? intent : SIPABase.Intent.None;
  }

  /// @notice Whether `caller` is a clone this factory deployed of a blessed implementation, of any family. The gate
  ///         a subsidised sweep is admitted on.
  /// @param caller Address to check.
  /// @return True if it is.
  function isBlessed(address caller) external view returns (bool) {
    return sipaIntentOf(caller) != SIPABase.Intent.None;
  }

  /// @notice The implementation an ERC-1167 clone runs, read out of the clone's own runtime code.
  /// @dev Meaningful only alongside the address re-derivation `sipaIntentOf` performs against the result: any
  ///      address with enough code returns something here. OpenZeppelin 5.6.1 lays the runtime out as
  ///      `363d3d373d3d3d363d73` (10 bytes), the implementation (20), `5af43d82803e903d91602b57fd5bf3` (15), then
  ///      the args. A layout change would return a wrong address rather than revert, so `SIPAFactory.t.sol` pins
  ///      the offset against a clone this factory deployed.
  /// @param clone Clone to read.
  /// @return implementation The address in its runtime code.
  function cloneImplementation(address clone) public view returns (address implementation) {
    bytes memory word = new bytes(20);
    assembly ("memory-safe") {
      extcodecopy(clone, add(word, 0x20), CLONE_IMPLEMENTATION_OFFSET, 20)
    }
    return address(bytes20(word));
  }

  /// @notice The address a SIPA with these values has, whether or not it is deployed. This is the address a payer
  ///         is given.
  /// @param implementation Intent implementation to clone.
  /// @param intentHash Hash of the intent data a sweep will reveal.
  /// @param recoveryAddress Signer that can pull funds out of the SIPA.
  /// @param rollupVersion Rollup version a sweep has to settle into.
  /// @param resweepable Whether the SIPA may be swept more than once.
  /// @return The SIPA address.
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

  /// @notice Deploy the SIPA for these values at the address `predictSIPA` gives for them.
  /// @dev Permissionless, and usually driven by the relayer that is about to sweep. Reverts if the SIPA already
  ///      exists.
  /// @param implementation Intent implementation to clone.
  /// @param intentHash Hash of the intent data a sweep will reveal.
  /// @param recoveryAddress Signer that can pull funds out of the SIPA.
  /// @param rollupVersion Rollup version a sweep has to settle into.
  /// @param resweepable Whether the SIPA may be swept more than once.
  /// @return The SIPA address.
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

  /// @dev The immutable-args blob appended to a clone's bytecode. `SIPABase.Args` is the layout both sides read.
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
