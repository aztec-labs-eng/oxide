// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {
  IAccountRegistry,
  DomainAuth,
  UserIdentity,
  OpaqueRecord,
  ProfileDefinition,
  SIPAImplementation
} from "./interfaces/IAccountRegistry.sol";
import {IResolutionProfile, USER_RECORD_MAGIC, OPERATOR_RECORD_MAGIC} from "./interfaces/IResolutionProfile.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Errors} from "@periphery/Errors.sol";

/// @notice The durable, curve-neutral source of Oxide name ownership and validated resolution profile records.
contract AccountRegistry is IAccountRegistry, EIP712, Ownable {
  uint256 public constant MAX_RECORD_BYTES = 4096;

  bytes32 private constant NAME_CLAIM_TYPEHASH =
    keccak256("NameClaim(bytes32 nameHash,address userAddress,uint256 nonce,uint256 deadline)");

  mapping(address user => UserIdentity) private $users;
  mapping(bytes32 nameHash => address user) public userByNameHash;
  mapping(address user => mapping(bytes32 profileId => OpaqueRecord)) private $userProfileRecords;
  mapping(address operator => mapping(bytes32 profileId => OpaqueRecord)) private $operatorProfileRecords;
  mapping(bytes32 profileId => ProfileDefinition) private $profiles;
  mapping(address implementation => SIPAImplementation) private $sipaImplementations;
  mapping(uint256 nonce => bool used) public usedDomainOwnerNonces;

  address public override domainOwner;
  address public override registrationController;
  address public override resolverRouter;
  bytes32 public recommendedProfileId;

  event NameClaimed(
    address indexed userAddress, bytes32 indexed nameHash, uint256 nonce, uint256 deadline, bytes signature
  );
  event DomainOwnerUpdated(address indexed oldDomainOwner, address indexed newDomainOwner);
  event RegistrationControllerUpdated(address indexed oldController, address indexed newController);
  event ResolverRouterUpdated(address indexed oldRouter, address indexed newRouter);
  event ProfileRegistered(bytes32 indexed profileId, ProfileDefinition profile);
  event ProfileResolutionEnabled(bytes32 indexed profileId, bool enabled);
  event RecommendedProfileUpdated(bytes32 indexed oldProfileId, bytes32 indexed newProfileId);
  event UserNameUpdated(address indexed user, bytes32 indexed oldNameHash, bytes32 indexed newNameHash);
  event UserProfileUpdated(address indexed user, bytes32 indexed profileId, uint64 revision, bytes data);
  event UserActiveProfileUpdated(address indexed user, bytes32 indexed oldProfileId, bytes32 indexed newProfileId);
  event OperatorProfileUpdated(address indexed operator, bytes32 indexed profileId, uint64 revision, bytes data);
  event SIPAImplementationRegistered(
    address indexed implementation, address indexed factory, bytes32 implementationCodeHash
  );
  event SIPAImplementationEnabled(address indexed implementation, bool enabled);

  constructor(address owner, address initialDomainOwner) EIP712("Oxide AccountRegistry", "1") Ownable(owner) {
    require(initialDomainOwner != address(0), Errors.AccountRegistry__ZeroDomainOwner());
    domainOwner = initialDomainOwner;
  }

  function updateDomainOwner(address newDomainOwner) external onlyOwner {
    require(newDomainOwner != address(0), Errors.AccountRegistry__ZeroDomainOwner());
    emit DomainOwnerUpdated(domainOwner, newDomainOwner);
    domainOwner = newDomainOwner;
  }

  function updateRegistrationController(address controller) external onlyOwner {
    require(controller != address(0), Errors.AccountRegistry__ZeroRegistrationController());
    emit RegistrationControllerUpdated(registrationController, controller);
    registrationController = controller;
  }

  function updateResolverRouter(address router) external onlyOwner {
    require(router != address(0), Errors.AccountRegistry__ZeroResolverRouter());
    emit ResolverRouterUpdated(resolverRouter, router);
    resolverRouter = router;
  }

  function registerProfile(bytes32 profileId_, ProfileDefinition calldata profile) external onlyOwner {
    require(profileId_ != bytes32(0), Errors.AccountRegistry__ZeroProfileId());
    require($profiles[profileId_].module == address(0), Errors.AccountRegistry__ProfileAlreadyRegistered(profileId_));
    require(profile.module != address(0), Errors.AccountRegistry__ZeroProfileModule());
    require(profile.module.code.length != 0, Errors.AccountRegistry__ProfileModuleHasNoCode(profile.module));
    require(profile.module.codehash == profile.moduleCodeHash, Errors.AccountRegistry__ProfileModuleCodeHashMismatch());
    require(
      profile.maxUserRecordBytes > 0 && profile.maxUserRecordBytes <= MAX_RECORD_BYTES
        && profile.maxOperatorRecordBytes > 0 && profile.maxOperatorRecordBytes <= MAX_RECORD_BYTES,
      Errors.AccountRegistry__InvalidProfileRecordLimit()
    );
    require(
      profile.validationGasLimit > 0 && profile.resolutionGasLimit > 0, Errors.AccountRegistry__InvalidProfileGasLimit()
    );

    (bool success, bytes memory result) = profile.module.staticcall(abi.encodeCall(IResolutionProfile.profileId, ()));
    require(
      success && result.length == 32 && abi.decode(result, (bytes32)) == profileId_,
      Errors.AccountRegistry__ProfileIdMismatch()
    );

    $profiles[profileId_] = profile;
    emit ProfileRegistered(profileId_, profile);
  }

  function setProfileResolutionEnabled(bytes32 profileId_, bool enabled) external onlyOwner {
    ProfileDefinition storage profile = _profile(profileId_);
    profile.resolutionEnabled = enabled;
    emit ProfileResolutionEnabled(profileId_, enabled);
  }

  function setRecommendedProfile(bytes32 profileId_) external onlyOwner {
    ProfileDefinition storage profile = _profile(profileId_);
    require(profile.resolutionEnabled, Errors.AccountRegistry__ProfileResolutionDisabled(profileId_));
    emit RecommendedProfileUpdated(recommendedProfileId, profileId_);
    recommendedProfileId = profileId_;
  }

  function registerSIPAImplementation(address implementation, address factory) external onlyOwner {
    require(implementation != address(0), Errors.AccountRegistry__ZeroSIPAImplementation());
    require(factory != address(0), Errors.AccountRegistry__ZeroSIPAFactory());
    require(implementation.code.length != 0, Errors.AccountRegistry__SIPAImplementationHasNoCode(implementation));
    require(factory.code.length != 0, Errors.AccountRegistry__SIPAFactoryHasNoCode(factory));
    require(
      $sipaImplementations[implementation].factory == address(0),
      Errors.AccountRegistry__SIPAImplementationAlreadyRegistered(implementation)
    );

    bytes32 codeHash = implementation.codehash;
    $sipaImplementations[implementation] =
      SIPAImplementation({factory: factory, implementationCodeHash: codeHash, enabled: true});
    emit SIPAImplementationRegistered(implementation, factory, codeHash);
  }

  function setSIPAImplementationEnabled(address implementation, bool enabled) external onlyOwner {
    SIPAImplementation storage entry = $sipaImplementations[implementation];
    require(entry.factory != address(0), Errors.AccountRegistry__SIPAImplementationNotRegistered(implementation));
    entry.enabled = enabled;
    emit SIPAImplementationEnabled(implementation, enabled);
  }

  function registerUser(bytes calldata recordData, DomainAuth calldata domainAuth_) external override {
    require(msg.sender == registrationController, Errors.AccountRegistry__CallerNotRegistrationController(msg.sender));
    (address owner, bytes32 nameHash, bytes32 profileId_, bytes memory profileData) =
      abi.decode(recordData, (address, bytes32, bytes32, bytes));

    require(owner != address(0), Errors.AccountRegistry__ZeroUser());
    require(nameHash != bytes32(0), Errors.AccountRegistry__EmptyNameHash());
    require(userByNameHash[nameHash] == address(0), Errors.AccountRegistry__NameHashAlreadyRegistered());
    require($users[owner].nameHash == bytes32(0), Errors.AccountRegistry__UserAlreadyExists());
    ProfileDefinition storage profile = _profile(profileId_);
    require(profile.resolutionEnabled, Errors.AccountRegistry__ProfileResolutionDisabled(profileId_));

    _validateUserRecord(profile, owner, profileData);
    address operator = _resolverOperator(profile, profileData);
    require(
      $operatorProfileRecords[operator][profileId_].revision != 0,
      Errors.AccountRegistry__OperatorProfileNotFound(operator, profileId_)
    );
    _consumeDomainAuth(nameHash, owner, domainAuth_);

    $users[owner] = UserIdentity({nameHash: nameHash, activeProfileId: profileId_});
    userByNameHash[nameHash] = owner;
    _writeUserProfile(owner, profileId_, profileData);
    emit UserNameUpdated(owner, bytes32(0), nameHash);
    emit UserActiveProfileUpdated(owner, bytes32(0), profileId_);
  }

  function setUserProfile(bytes32 profileId_, bytes calldata data) external {
    UserIdentity storage identity = _requireUser(msg.sender);
    ProfileDefinition storage profile = _profile(profileId_);
    _validateUserRecord(profile, msg.sender, data);
    if (identity.activeProfileId == profileId_) _requireOperatorProfile(profile, profileId_, data);
    _writeUserProfile(msg.sender, profileId_, data);
  }

  function activateUserProfile(bytes32 profileId_) external {
    _requireUser(msg.sender);
    _activateUserProfile(msg.sender, profileId_);
  }

  function setAndActivateUserProfile(bytes32 profileId_, bytes calldata data) external {
    _requireUser(msg.sender);
    ProfileDefinition storage profile = _profile(profileId_);
    _validateUserRecord(profile, msg.sender, data);
    _writeUserProfile(msg.sender, profileId_, data);
    _activateUserProfile(msg.sender, profileId_);
  }

  function setOperatorProfile(bytes32 profileId_, bytes calldata data) external {
    ProfileDefinition storage profile = _profile(profileId_);
    _validateOperatorRecord(profile, msg.sender, data);
    OpaqueRecord storage record = $operatorProfileRecords[msg.sender][profileId_];
    record.revision = _nextRevision(record.revision);
    record.data = data;
    emit OperatorProfileUpdated(msg.sender, profileId_, record.revision, data);
  }

  function updateUserNameHash(bytes32 nameHash, DomainAuth calldata domainAuth_) external {
    require(nameHash != bytes32(0), Errors.AccountRegistry__EmptyNameHash());
    require(userByNameHash[nameHash] == address(0), Errors.AccountRegistry__NameHashAlreadyRegistered());
    UserIdentity storage identity = _requireUser(msg.sender);
    bytes32 oldNameHash = identity.nameHash;
    _consumeDomainAuth(nameHash, msg.sender, domainAuth_);
    delete userByNameHash[oldNameHash];
    userByNameHash[nameHash] = msg.sender;
    identity.nameHash = nameHash;
    emit UserNameUpdated(msg.sender, oldNameHash, nameHash);
  }

  function getUser(address userAddress) external view override returns (UserIdentity memory) {
    return $users[userAddress];
  }

  function getUserByNameHash(bytes32 nameHash)
    external
    view
    override
    returns (address userAddress, UserIdentity memory identity)
  {
    userAddress = userByNameHash[nameHash];
    identity = $users[userAddress];
  }

  function getUserProfileRecord(address user, bytes32 profileId_) external view override returns (OpaqueRecord memory) {
    return $userProfileRecords[user][profileId_];
  }

  function getOperatorProfileRecord(address operator, bytes32 profileId_)
    external
    view
    override
    returns (OpaqueRecord memory)
  {
    return $operatorProfileRecords[operator][profileId_];
  }

  function getProfile(bytes32 profileId_) external view override returns (ProfileDefinition memory) {
    return $profiles[profileId_];
  }

  function getSIPAImplementation(address implementation) external view override returns (SIPAImplementation memory) {
    return $sipaImplementations[implementation];
  }

  function _activateUserProfile(address user, bytes32 profileId_) internal {
    ProfileDefinition storage profile = _profile(profileId_);
    require(profile.resolutionEnabled, Errors.AccountRegistry__ProfileResolutionDisabled(profileId_));
    OpaqueRecord storage userRecord = $userProfileRecords[user][profileId_];
    require(userRecord.revision != 0, Errors.AccountRegistry__UserProfileNotFound(user, profileId_));
    _requireOperatorProfile(profile, profileId_, userRecord.data);
    bytes32 oldProfileId = $users[user].activeProfileId;
    $users[user].activeProfileId = profileId_;
    emit UserActiveProfileUpdated(user, oldProfileId, profileId_);
  }

  function _writeUserProfile(address user, bytes32 profileId_, bytes memory data) internal {
    OpaqueRecord storage record = $userProfileRecords[user][profileId_];
    record.revision = _nextRevision(record.revision);
    record.data = data;
    emit UserProfileUpdated(user, profileId_, record.revision, data);
  }

  function _requireOperatorProfile(ProfileDefinition storage profile, bytes32 profileId_, bytes memory userData)
    internal
    view
  {
    address operator = _resolverOperator(profile, userData);
    require(
      $operatorProfileRecords[operator][profileId_].revision != 0,
      Errors.AccountRegistry__OperatorProfileNotFound(operator, profileId_)
    );
  }

  function _validateUserRecord(ProfileDefinition storage profile, address user, bytes memory data) internal view {
    require(data.length <= profile.maxUserRecordBytes, Errors.AccountRegistry__ProfileRecordTooLarge());
    bytes memory result = _profileStaticcall(
      profile, profile.validationGasLimit, abi.encodeCall(IResolutionProfile.validateUserRecord, (user, data))
    );
    require(
      result.length == 32 && abi.decode(result, (bytes4)) == USER_RECORD_MAGIC,
      Errors.AccountRegistry__InvalidUserProfileRecord()
    );
  }

  function _validateOperatorRecord(ProfileDefinition storage profile, address operator, bytes memory data)
    internal
    view
  {
    require(data.length <= profile.maxOperatorRecordBytes, Errors.AccountRegistry__ProfileRecordTooLarge());
    bytes memory result = _profileStaticcall(
      profile, profile.validationGasLimit, abi.encodeCall(IResolutionProfile.validateOperatorRecord, (operator, data))
    );
    require(
      result.length == 32 && abi.decode(result, (bytes4)) == OPERATOR_RECORD_MAGIC,
      Errors.AccountRegistry__InvalidOperatorProfileRecord()
    );
  }

  function _resolverOperator(ProfileDefinition storage profile, bytes memory userData)
    internal
    view
    returns (address operator)
  {
    bytes memory result = _profileStaticcall(
      profile, profile.validationGasLimit, abi.encodeCall(IResolutionProfile.resolverOperator, (userData))
    );
    require(result.length == 32, Errors.AccountRegistry__InvalidUserProfileRecord());
    operator = abi.decode(result, (address));
    require(operator != address(0), Errors.AccountRegistry__ZeroResolverOperator());
  }

  function _profileStaticcall(ProfileDefinition storage profile, uint256 gasLimit, bytes memory callData)
    internal
    view
    returns (bytes memory result)
  {
    require(profile.module.codehash == profile.moduleCodeHash, Errors.AccountRegistry__ProfileModuleCodeHashMismatch());
    (bool success, bytes memory returnData) = profile.module.staticcall{gas: gasLimit}(callData);
    require(success, Errors.AccountRegistry__ProfileCallFailed());
    return returnData;
  }

  function _profile(bytes32 profileId_) internal view returns (ProfileDefinition storage profile) {
    profile = $profiles[profileId_];
    require(profile.module != address(0), Errors.AccountRegistry__ProfileNotFound(profileId_));
  }

  function _requireUser(address user) internal view returns (UserIdentity storage identity) {
    identity = $users[user];
    require(identity.nameHash != bytes32(0), Errors.AccountRegistry__UserNotFound());
  }

  function _nextRevision(uint64 revision) internal pure returns (uint64) {
    require(revision != type(uint64).max, Errors.AccountRegistry__ProfileRevisionOverflow());
    return revision + 1;
  }

  function _consumeDomainAuth(bytes32 nameHash, address userAddress, DomainAuth calldata domainAuth_) internal {
    if (block.timestamp > domainAuth_.deadline) revert Errors.AccountRegistry__DomainAuthExpired();
    if (usedDomainOwnerNonces[domainAuth_.nonce]) revert Errors.AccountRegistry__DomainNonceAlreadyUsed();

    bytes32 structHash =
      keccak256(abi.encode(NAME_CLAIM_TYPEHASH, nameHash, userAddress, domainAuth_.nonce, domainAuth_.deadline));
    if (ECDSA.recover(_hashTypedDataV4(structHash), domainAuth_.signature) != domainOwner) {
      revert Errors.AccountRegistry__InvalidDomainSignature();
    }

    usedDomainOwnerNonces[domainAuth_.nonce] = true;
    emit NameClaimed(userAddress, nameHash, domainAuth_.nonce, domainAuth_.deadline, domainAuth_.signature);
  }
}
