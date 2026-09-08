// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {INameRegistry, DomainAuth} from "./interfaces/INameRegistry.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Errors} from "@periphery/Errors.sol";

/// @title NameRegistry
/// @notice The record of who owns which name. A name maps to exactly one address and an address holds at most one
///         name. Names are handed out by the registration controller, against an authorization signed by the
///         domain owner, and this contract also holds the addresses of the controller, resolver, and metadata
///         registry that work off the record.
/// @dev Names are stored as hashes; the plaintext never reaches L1.
contract NameRegistry is INameRegistry, EIP712, Ownable {
  /// @notice A name was bound to an owner, by `claimName` or by `changeName`. Publishes the domain owner's
  ///         authorization so it can be audited off chain.
  event NameClaimed(address indexed owner, bytes32 indexed nameHash, uint256 nonce, uint256 deadline, bytes signature);
  event NameChanged(address indexed owner, bytes32 indexed oldNameHash, bytes32 indexed newNameHash);
  event DomainOwnerUpdated(address oldDomainOwner, address newDomainOwner);
  event AccountMetadataRegistryUpdated(address oldRegistry, address newRegistry);
  event ResolverUpdated(address oldResolver, address newResolver);
  event RegistrationControllerUpdated(address indexed oldController, address indexed newController);

  bytes32 private constant NAME_CLAIM_TYPEHASH =
    keccak256("NameClaim(bytes32 nameHash,address userAddress,uint256 nonce,uint256 deadline)");

  /// @notice The address holding `nameHash`, or zero if the name is free.
  mapping(bytes32 => address) public override ownerOf;

  /// @notice The name held by an address, or zero if it holds none.
  mapping(address => bytes32) public override nameOf;

  /// @notice NameClaim nonces already spent, so an authorization is good for one name only.
  mapping(uint256 => bool) public usedDomainOwnerNonces;

  /// @notice Signs the NameClaim that lets a name be taken. Setting it to zero opens registration to anyone the
  ///         controller admits.
  address public override domainOwner;
  address public override accountMetadataRegistry;
  address public override resolver;

  /// @notice The only contract allowed to claim or change names here.
  address public override registrationController;

  /// @param _owner Owner of this contract, which may repoint every address below.
  /// @param _domainOwner Initial NameClaim signer; zero to start with the gate open.
  constructor(address _owner, address _domainOwner) EIP712("Oxide NameRegistry", "1") Ownable(_owner) {
    domainOwner = _domainOwner;
  }

  modifier onlyRegistrationController() {
    require(msg.sender == registrationController, Errors.NameRegistry__CallerNotRegistrationController(msg.sender));
    _;
  }

  // ---------------------------------------------------------------------------
  // Owner configuration
  // ---------------------------------------------------------------------------

  /// @notice Sets the NameClaim signer. Owner only.
  /// @dev Passing zero stops NameClaims from being checked at all; names already held are unaffected.
  function updateDomainOwner(address newDomainOwner) external onlyOwner {
    emit DomainOwnerUpdated(domainOwner, newDomainOwner);
    domainOwner = newDomainOwner;
  }

  /// @notice Points at the account metadata registry. Owner only.
  function updateAccountMetadataRegistry(address registry) external onlyOwner {
    require(registry != address(0), Errors.NameRegistry__ZeroAccountMetadataRegistry());
    emit AccountMetadataRegistryUpdated(accountMetadataRegistry, registry);
    accountMetadataRegistry = registry;
  }

  /// @notice Points at the resolver. Owner only.
  function updateResolver(address newResolver) external onlyOwner {
    require(newResolver != address(0), Errors.NameRegistry__ZeroResolver());
    emit ResolverUpdated(resolver, newResolver);
    resolver = newResolver;
  }

  /// @notice Points at the registration controller. Owner only.
  /// @dev Takes the naming rights from the previous controller and gives them to `controller`.
  function updateRegistrationController(address controller) external onlyOwner {
    require(controller != address(0), Errors.NameRegistry__ZeroRegistrationController());
    emit RegistrationControllerUpdated(registrationController, controller);
    registrationController = controller;
  }

  // ---------------------------------------------------------------------------
  // Names
  // ---------------------------------------------------------------------------

  /// @inheritdoc INameRegistry
  /// @dev Reverts if the name is taken, if `owner` already holds a name, or on a NameClaim that is expired,
  ///      already spent, or not signed by `domainOwner`.
  /// @param nameHash Hash of the name being claimed.
  /// @param owner Address the name is bound to.
  /// @param domainAuth The domain owner's authorization, ignored while `domainOwner` is zero.
  function claimName(bytes32 nameHash, address owner, DomainAuth calldata domainAuth)
    external
    override
    onlyRegistrationController
  {
    require(nameHash != bytes32(0), Errors.NameRegistry__EmptyNameHash());
    require(owner != address(0), Errors.NameRegistry__ZeroOwner());
    require(ownerOf[nameHash] == address(0), Errors.NameRegistry__NameAlreadyRegistered());
    require(nameOf[owner] == bytes32(0), Errors.NameRegistry__OwnerAlreadyHasName());

    _consumeDomainAuth(nameHash, owner, domainAuth);

    ownerOf[nameHash] = owner;
    nameOf[owner] = nameHash;
  }

  /// @inheritdoc INameRegistry
  /// @dev Frees the owner's current name for anyone else to take. Reverts if the new name is taken, if `owner`
  ///      holds no name, or on a NameClaim that is expired, already spent, or not signed by `domainOwner`.
  /// @param owner Address whose name is moving.
  /// @param newNameHash Hash of the name to move to.
  /// @param domainAuth The domain owner's authorization, ignored while `domainOwner` is zero.
  function changeName(address owner, bytes32 newNameHash, DomainAuth calldata domainAuth)
    external
    override
    onlyRegistrationController
  {
    require(newNameHash != bytes32(0), Errors.NameRegistry__EmptyNameHash());
    require(ownerOf[newNameHash] == address(0), Errors.NameRegistry__NameAlreadyRegistered());
    bytes32 oldNameHash = nameOf[owner];
    require(oldNameHash != bytes32(0), Errors.NameRegistry__NameNotFound());

    _consumeDomainAuth(newNameHash, owner, domainAuth);

    delete ownerOf[oldNameHash];
    ownerOf[newNameHash] = owner;
    nameOf[owner] = newNameHash;
    emit NameChanged(owner, oldNameHash, newNameHash);
  }

  /// @dev Checks the EIP-712 NameClaim over `(nameHash, owner, nonce, deadline)` and burns its nonce. Skipped
  ///      while `domainOwner` is zero. `NameClaimed` is emitted either way.
  function _consumeDomainAuth(bytes32 nameHash, address owner, DomainAuth calldata domainAuth) internal {
    if (domainOwner != address(0)) {
      if (block.timestamp > domainAuth.deadline) revert Errors.NameRegistry__DomainAuthExpired();
      if (usedDomainOwnerNonces[domainAuth.nonce]) revert Errors.NameRegistry__DomainNonceAlreadyUsed();

      bytes32 structHash =
        keccak256(abi.encode(NAME_CLAIM_TYPEHASH, nameHash, owner, domainAuth.nonce, domainAuth.deadline));
      if (ECDSA.recover(_hashTypedDataV4(structHash), domainAuth.signature) != domainOwner) {
        revert Errors.NameRegistry__InvalidDomainSignature();
      }
      usedDomainOwnerNonces[domainAuth.nonce] = true;
    }
    emit NameClaimed(owner, nameHash, domainAuth.nonce, domainAuth.deadline, domainAuth.signature);
  }
}
