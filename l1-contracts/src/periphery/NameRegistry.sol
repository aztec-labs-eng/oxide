// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {INameRegistry, DomainAuth} from "./interfaces/INameRegistry.sol";
import {IDepositPool} from "./interfaces/IDepositPool.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Errors} from "@periphery/Errors.sol";

/// @notice Permanent `nameHash <-> owner` store, NameClaim gate, and the mutable pointers to the replaceable contracts.
contract NameRegistry is INameRegistry, EIP712, Ownable {
  event NameClaimed(address indexed owner, bytes32 indexed nameHash, uint256 nonce, uint256 deadline, bytes signature);
  event NameChanged(address indexed owner, bytes32 indexed oldNameHash, bytes32 indexed newNameHash);
  event DomainOwnerUpdated(address oldDomainOwner, address newDomainOwner);
  event AccountMetadataRegistryUpdated(address oldRegistry, address newRegistry);
  event ResolverUpdated(address oldResolver, address newResolver);
  event RegistrationControllerUpdated(address indexed oldController, address indexed newController);
  event DepositFeeStoreUpdated(address oldFeeStore, address newFeeStore);
  event DepositPoolUpdated(uint256 indexed rollupVersion, address oldPool, address newPool);

  bytes32 private constant NAME_CLAIM_TYPEHASH =
    keccak256("NameClaim(bytes32 nameHash,address userAddress,uint256 nonce,uint256 deadline)");

  mapping(bytes32 => address) public override ownerOf;
  mapping(address => bytes32) public override nameOf;
  mapping(uint256 => bool) public usedDomainOwnerNonces;

  /// @notice Signs NameClaims. Zero disables the NameClaim requirement.
  address public override domainOwner;
  address public override accountMetadataRegistry;
  address public override resolver;
  address public override registrationController;

  /// @notice The deposit plumbing every SIPA settles through. These are deployment constants, so they live here
  ///         rather than in each SIPA's immutable args: an address a payer's SIPA commits to is an address the payer
  ///         has no way to check, and every contract downstream then has to remember to validate it. Reading them
  ///         from the registry the whole system already trusts removes that obligation instead of adding a check for
  ///         it. `depositPoolFor` is keyed by rollup version because a pool serves exactly one.
  address public override depositFeeStore;
  mapping(uint256 rollupVersion => address pool) public override depositPoolFor;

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

  function updateDomainOwner(address newDomainOwner) external onlyOwner {
    emit DomainOwnerUpdated(domainOwner, newDomainOwner);
    domainOwner = newDomainOwner;
  }

  function updateAccountMetadataRegistry(address registry) external onlyOwner {
    require(registry != address(0), Errors.NameRegistry__ZeroAccountMetadataRegistry());
    emit AccountMetadataRegistryUpdated(accountMetadataRegistry, registry);
    accountMetadataRegistry = registry;
  }

  function updateResolver(address newResolver) external onlyOwner {
    require(newResolver != address(0), Errors.NameRegistry__ZeroResolver());
    emit ResolverUpdated(resolver, newResolver);
    resolver = newResolver;
  }

  /// @notice Point every SIPA at `feeStore` for the sender-funded deposit fee.
  function updateDepositFeeStore(address feeStore) external onlyOwner {
    require(feeStore != address(0), Errors.NameRegistry__ZeroDepositFeeStore());
    emit DepositFeeStoreUpdated(depositFeeStore, feeStore);
    depositFeeStore = feeStore;
  }

  /// @notice Register the deposit pool serving `rollupVersion`. The pool is asked its own version only to catch an
  ///         operator registering it under the wrong key; the authority is the owner's choice of address, not the
  ///         pool's account of itself.
  function updateDepositPool(uint256 rollupVersion, address pool) external onlyOwner {
    require(pool != address(0), Errors.NameRegistry__ZeroDepositPool());
    uint256 poolVersion = IDepositPool(pool).rollupVersion();
    require(poolVersion == rollupVersion, Errors.NameRegistry__DepositPoolVersionMismatch(poolVersion, rollupVersion));
    emit DepositPoolUpdated(rollupVersion, depositPoolFor[rollupVersion], pool);
    depositPoolFor[rollupVersion] = pool;
  }

  function updateRegistrationController(address controller) external onlyOwner {
    require(controller != address(0), Errors.NameRegistry__ZeroRegistrationController());
    emit RegistrationControllerUpdated(registrationController, controller);
    registrationController = controller;
  }

  // ---------------------------------------------------------------------------
  // Names
  // ---------------------------------------------------------------------------

  /// @inheritdoc INameRegistry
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

  /// @dev Verifies and burns the NameClaim unless the domain owner is unset. Always emits `NameClaimed`.
  function _consumeDomainAuth(bytes32 nameHash, address owner, DomainAuth calldata domainAuth) internal {
    // domainAuth signature check can be deactivated by setting to zero.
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
