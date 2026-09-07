// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {IDepositPool} from "./interfaces/IDepositPool.sol";
import {SIPABase} from "./SIPABase.sol";
import {Errors} from "@periphery/Errors.sol";

/// @notice Permanent, permissionless CREATE2 deployer of SIPA contracts, and the register of which intent
/// implementations are blessed. Every SIPA address commits to this contract as its deployer and to the intent
/// `implementation` it clones, so funds sent to a resolved-but-not-yet-deployed SIPA are only reachable through this
/// exact contract. Deployed once per environment, never again — a new intent, or a new pool, is a new implementation
/// cloned through this same factory, never a factory migration.
///
/// Deployment stays ungated: the address commits to the implementation, so a clone of an unblessed implementation
/// simply never passes `isBlessed`.
///
/// This contract is also the admission gate. The deposit subsidy manager and the registration controller ask it
/// directly rather than through the swappable resolution module. Admission and resolution are different jobs — one
/// decides what may move funds, the other answers a name — and routing admission through a pointer the registry
/// owner can re-aim made the resolver an authority over every sweep in the system. It no longer is, so a resolver
/// update cannot strand a funded SIPA, and adding an intent is still a registration here with no Pool change.
///
/// @dev Deploys each SIPA as an ERC-1167 clone of `implementation` with the per-SIPA values embedded in the proxy
/// bytecode as immutable args. The args are part of the CREATE2 init code (salt 0), so the address commits to
/// `(implementation, args)` exactly as constructor args would, while deployment pays only for the small proxy. The
/// implementation is the half that separates a deposit clone from a registration clone: the same bytes hash to one
/// `intentHash` under either reading, and it is the differing init code that puts the two at different addresses.
///
/// The immutable-args blob is `abi.encode(SIPABase.Args)` — four 32-byte words in this order:
/// `intentHash, recoveryAddress, rollupVersion, resweepable`. A client mirrors the address as
/// `predictDeterministicAddressWithImmutableArgs(implementation, blob, bytes32(0), sipaFactory)`. The deposit pool
/// and the fee store are not among them and never were a caller's to choose: they are immutables of the
/// implementation, so they follow from the implementation the address already commits to.
contract SIPAFactory is Ownable {
  /// @dev Byte offset of the implementation inside an ERC-1167-with-immutable-args clone's runtime code, and the
  ///      length of the proxy that precedes the args. Both are OpenZeppelin 5.6.1 `Clones` layout constants.
  uint256 private constant CLONE_IMPLEMENTATION_OFFSET = 10;
  uint256 private constant CLONE_RUNTIME_PREFIX = 45;

  /// @notice The blessed set. **Add-only**: an implementation is never unblessed, which is what keeps a SIPA funded
  ///         before a rollup version rolls sweepable after it. One mapping rather than one per family because
  ///         `DepositSubsidyManager.sweepForSubsidy` reads it on every sweep, and a registration reads it again from
  ///         `RegistrationController.register` inside that sweep's measurement window, so it costs a single cold slot
  ///         however many implementations the set holds.
  mapping(address implementation => SIPABase.Intent intent) public intentOf;

  /// @notice The implementation a new resolution against a deposit pool predicts against, one per intent family.
  ///         **Write-once per pool**: a pool's pointer is set by the first `bless` that names it and can never be
  ///         moved, so an address a payer was sent to derives from the same implementation for as long as the pool
  ///         lives, and a reader may memoize it. Keying on the pool rather than the rollup version is what makes
  ///         that possible: a generation roll deploys a new pool and gets a fresh pair of slots, while the version
  ///         it reports stays the same and would have collided.
  ///
  ///         Consequence: a fee change now requires a new pool, i.e. a generation roll. The fee is an
  ///         implementation immutable, and a second implementation over the same pool can never become its pointer.
  ///         That is the price of the pointer being immovable, and it is deliberate.
  mapping(address pool => address implementation) public depositImplementationFor;
  mapping(address pool => address implementation) public registrationImplementationFor;

  /// @dev `rollupVersion` is a property of `pool` and carried unindexed for off-chain indexers; `pool` is the key.
  event ImplementationBlessed(
    address indexed pool, address indexed implementation, uint256 rollupVersion, SIPABase.Intent intent
  );

  constructor(address owner) Ownable(owner) {}

  /// @notice Bless `implementation`, and point new resolutions against its pool at it.
  ///
  /// @dev    **Add-only**: this records a blessing and never removes one, so a SIPA funded against an earlier
  ///         pool's implementation stays admissible after a roll. Nothing here can take a funded SIPA's ability
  ///         to settle away, which is the property that makes the gate safe to consult on every sweep.
  ///
  ///         The pointer half is **write-once**: the pool's slot must be empty. The owner therefore cannot re-aim a
  ///         live pool at an implementation of its own choosing, and a reader that memoized the pointer cannot go
  ///         stale against one that reads it live — the mismatch that made every resolution revert until both
  ///         resolver processes restarted.
  ///
  ///         Owner-gated. The owner is the deploy key that already controls `NameRegistry`'s pointers, so this is
  ///         a relocation of an authority it held rather than a new one — and a narrower one, because it only adds.
  ///
  ///         The implementation is asked which family and pool it carries. That is self-description, but it is
  ///         validation of an address the owner has already chosen rather than a trust decision: a caller cannot
  ///         reach this function at all.
  function bless(address implementation) external onlyOwner {
    require(implementation != address(0), Errors.SIPAFactory__ZeroImplementation());

    SIPABase.Intent intent = SIPABase(implementation).INTENT();
    require(intent != SIPABase.Intent.None, Errors.SIPAFactory__ZeroImplementation());

    IDepositPool depositPool = SIPABase(implementation).DEPOSIT_POOL();
    address pool = address(depositPool);
    mapping(address => address) storage pointer =
      intent == SIPABase.Intent.Deposit ? depositImplementationFor : registrationImplementationFor;
    require(pointer[pool] == address(0), Errors.SIPAFactory__PoolAlreadyPointed(pool, pointer[pool]));

    intentOf[implementation] = intent;
    pointer[pool] = implementation;
    emit ImplementationBlessed(pool, implementation, depositPool.rollupVersion(), intent);
  }

  /// @notice Whether `caller` is a clone this factory deployed of a blessed implementation, and of which intent
  ///         family. `Intent.None` for anything else.
  ///
  /// @dev    Two steps, and neither trusts the caller alone. The implementation is read out of the caller's own
  ///         runtime code, which is the caller's claim about itself; re-deriving the caller's address against that
  ///         implementation is what makes the claim worth something, because a clone naming an implementation it was
  ///         not cloned from — or one a different deployer created — lands at a different address.
  ///
  ///         Reading the claim first is what makes this O(1): one lookup and one derivation however many versions
  ///         have shipped. `RegistrationController.register` runs it inside the deposit subsidy's measurement window,
  ///         so a scan over the blessed set would put a growing cost there.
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

  /// @notice Whether `caller` is a blessed SIPA of either intent family. The gate
  ///         `DepositSubsidyManager.sweepForSubsidy` admits a sweep on.
  function isBlessed(address caller) external view returns (bool) {
    return sipaIntentOf(caller) != SIPABase.Intent.None;
  }

  /// @notice The implementation an ERC-1167 clone runs, read out of the clone's own runtime code. Only meaningful
  ///         alongside the re-derivation `sipaIntentOf` does against it.
  ///
  /// @dev    OpenZeppelin 5.6.1 `Clones._cloneCodeWithImmutableArgs` lays the runtime out as
  ///         `363d3d373d3d3d363d73` (10 bytes) ++ implementation (20) ++ `5af43d82803e903d91602b57fd5bf3` (15) ++
  ///         args — the 45 bytes `fetchCloneArgs` skips. A layout change would silently return the wrong address
  ///         rather than revert, so `SIPAFactory.t.sol` pins the offset against a clone this factory deployed.
  function cloneImplementation(address clone) public view returns (address implementation) {
    bytes memory word = new bytes(20);
    assembly ("memory-safe") {
      extcodecopy(clone, add(word, 0x20), CLONE_IMPLEMENTATION_OFFSET, 20)
    }
    return address(bytes20(word));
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
