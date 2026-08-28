// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {
  IResolutionProfile,
  ResolutionSnapshot,
  USER_RECORD_MAGIC,
  OPERATOR_RECORD_MAGIC
} from "./interfaces/IResolutionProfile.sol";
import {IVerifier} from "@aztec/core/interfaces/IVerifier.sol";
import {OxideConstants} from "@generated/OxideConstants.gen.sol";
import {IDepositPool} from "./interfaces/IDepositPool.sol";
import {IDepositFeeStore} from "./interfaces/IDepositFeeStore.sol";
import {SIPAFactory} from "./SIPAFactory.sol";
import {Errors} from "@periphery/Errors.sol";

/// @notice The immutable codec, validator, proof policy, and SIPA derivation for the original circuit-based flow.
contract SIPAV1ResolutionProfile is IResolutionProfile {
  bytes32 public constant override profileId = keccak256("oxide.resolution.profile:sipa-v1:1");

  bytes4 private constant ADDR_SELECTOR = 0x3b3b57de;
  uint256 private constant SECONDS_PER_DAY = 86_400;
  uint256 private constant DAY_BOUNDARY_GRACE = 30 minutes;
  uint256 private constant PUBLIC_INPUTS_LENGTH = 12;

  uint256 private constant SECP256K1_N = (uint256(OxideConstants.K1_N_HI) << 128) | uint256(OxideConstants.K1_N_LO);
  uint256 private constant SECP256K1_P = (uint256(OxideConstants.K1_P_HI) << 128) | uint256(OxideConstants.K1_P_LO);

  struct K1Point {
    uint256 x;
    uint256 y;
  }

  struct UserRecord {
    bytes32 l2Address;
    uint256 rollupVersion;
    K1Point publicKey;
    address resolverOperator;
  }

  struct OperatorRecord {
    K1Point publicKey;
    bytes32 l2Address;
    string url;
    address oxidePortal;
    IDepositFeeStore depositFeeStore;
  }

  struct ResolutionPublicInputs {
    bytes32 recipientCommitment;
    bytes32 sharedSecretSalt;
    K1Point userPublicKey;
    bytes32 userL2Address;
    K1Point resolverPublicKey;
    uint32 day;
  }

  SIPAFactory public immutable SIPA_FACTORY;
  IVerifier public immutable VERIFIER;
  address public immutable DEPOSIT_SIPA_IMPLEMENTATION;

  constructor(SIPAFactory sipaFactory, IVerifier verifier) {
    require(address(sipaFactory) != address(0), Errors.ResolutionProfile__ZeroSIPAFactory());
    require(address(verifier) != address(0), Errors.ResolutionProfile__ZeroVerifier());
    SIPA_FACTORY = sipaFactory;
    VERIFIER = verifier;
    DEPOSIT_SIPA_IMPLEMENTATION = sipaFactory.depositSIPAImplementation();
  }

  function validateUserRecord(address, bytes calldata data) external pure override returns (bytes4 magic) {
    UserRecord memory user = abi.decode(data, (UserRecord));
    require(keccak256(data) == keccak256(abi.encode(user)), Errors.ResolutionProfile__NonCanonicalRecord());
    require(user.l2Address != bytes32(0), Errors.ResolutionProfile__EmptyUserL2Address());
    require(user.resolverOperator != address(0), Errors.ResolutionProfile__ZeroResolverOperator());
    _validatePublicKey(user.publicKey);
    return USER_RECORD_MAGIC;
  }

  function validateOperatorRecord(address, bytes calldata data) external pure override returns (bytes4 magic) {
    OperatorRecord memory operator = abi.decode(data, (OperatorRecord));
    require(keccak256(data) == keccak256(abi.encode(operator)), Errors.ResolutionProfile__NonCanonicalRecord());
    require(bytes(operator.url).length != 0, Errors.ResolutionProfile__EmptyOperatorURL());
    require(operator.oxidePortal != address(0), Errors.ResolutionProfile__EmptyOxidePortal());
    require(address(operator.depositFeeStore) != address(0), Errors.ResolutionProfile__EmptyDepositFeeStore());
    require(operator.l2Address != bytes32(0), Errors.ResolutionProfile__EmptyOperatorL2Address());
    _validatePublicKey(operator.publicKey);
    return OPERATOR_RECORD_MAGIC;
  }

  function resolverOperator(bytes calldata userData) external pure override returns (address operator) {
    return abi.decode(userData, (UserRecord)).resolverOperator;
  }

  function prepareQuery(
    ResolutionSnapshot calldata snapshot,
    bytes calldata name,
    bytes calldata resolverCall,
    bytes calldata userData,
    bytes calldata operatorData
  ) external view override returns (string[] memory urls, bytes memory request, bytes memory context) {
    _validateResolverCall(snapshot.nameHash, resolverCall);
    UserRecord memory user = abi.decode(userData, (UserRecord));
    OperatorRecord memory operator = abi.decode(operatorData, (OperatorRecord));
    uint256 operatorVersion = IDepositPool(operator.oxidePortal).rollupVersion();
    require(
      operatorVersion == user.rollupVersion, Errors.Resolver__RollupVersionMismatch(operatorVersion, user.rollupVersion)
    );

    urls = new string[](1);
    urls[0] = operator.url;
    request = abi.encode(name, resolverCall);
    context = abi.encode(snapshot.queryHash);
  }

  function resolveWithProof(
    ResolutionSnapshot calldata snapshot,
    bytes calldata response,
    bytes calldata context,
    bytes calldata userData,
    bytes calldata operatorData
  ) external view override returns (bytes memory result) {
    require(abi.decode(context, (bytes32)) == snapshot.queryHash, Errors.Resolver__QueryContextMismatch());
    UserRecord memory user = abi.decode(userData, (UserRecord));
    OperatorRecord memory operator = abi.decode(operatorData, (OperatorRecord));
    uint256 operatorVersion = IDepositPool(operator.oxidePortal).rollupVersion();
    require(
      operatorVersion == user.rollupVersion, Errors.Resolver__RollupVersionMismatch(operatorVersion, user.rollupVersion)
    );

    (bytes memory proof, bytes32[] memory publicInputs, address expectedSIPA) =
      abi.decode(response, (bytes, bytes32[], address));
    if (!VERIFIER.verify(proof, publicInputs)) revert Errors.Resolver__InvalidProof();
    ResolutionPublicInputs memory resolution = _deserializePublicInputs(publicInputs);

    uint256 earliestDay = (block.timestamp - DAY_BOUNDARY_GRACE) / SECONDS_PER_DAY;
    uint256 latestDay = (block.timestamp + DAY_BOUNDARY_GRACE) / SECONDS_PER_DAY;
    if (resolution.day < earliestDay || resolution.day > latestDay) {
      // forge-lint: disable-next-line(unsafe-typecast)
      revert Errors.Resolver__StaleProof(resolution.day, uint32(block.timestamp / SECONDS_PER_DAY));
    }

    if (!_samePoint(resolution.userPublicKey, user.publicKey) || resolution.userL2Address != user.l2Address) {
      revert Errors.Resolver__UserRecordMismatch();
    }
    if (!_samePoint(resolution.resolverPublicKey, operator.publicKey)) {
      revert Errors.Resolver__ResolverOperatorRecordMismatch();
    }

    address sipa = SIPA_FACTORY.predictSIPA(
      DEPOSIT_SIPA_IMPLEMENTATION,
      keccak256(abi.encode(resolution.recipientCommitment)),
      _deriveRecoveryAddress(user.publicKey, uint256(resolution.sharedSecretSalt)),
      user.rollupVersion,
      operator.oxidePortal,
      address(operator.depositFeeStore),
      true
    );
    if (sipa != expectedSIPA) revert Errors.Resolver__SIPAMismatch(expectedSIPA, sipa);
    return abi.encode(sipa);
  }

  function _validateResolverCall(bytes32 nameHash, bytes calldata data) internal pure {
    if (data.length != 36) revert Errors.Resolver__MalformedResolveData();
    // forge-lint: disable-next-line(unsafe-typecast)
    bytes4 selector = bytes4(data);
    if (selector != ADDR_SELECTOR) revert Errors.Resolver__UnsupportedResolverFunction(selector);
    require(bytes32(data[4:36]) == nameHash, Errors.Resolver__NameHashMismatch());
  }

  function _deserializePublicInputs(bytes32[] memory publicInputs)
    internal
    pure
    returns (ResolutionPublicInputs memory resolution)
  {
    require(publicInputs.length == PUBLIC_INPUTS_LENGTH, Errors.Resolver__InvalidPublicInputsLength());
    resolution.recipientCommitment = publicInputs[0];
    resolution.sharedSecretSalt = publicInputs[1];
    resolution.userPublicKey = _deserializeK1Point(publicInputs, 2);
    resolution.userL2Address = publicInputs[6];
    resolution.resolverPublicKey = _deserializeK1Point(publicInputs, 7);
    // forge-lint: disable-next-line(unsafe-typecast)
    resolution.day = uint32(uint256(publicInputs[11]));
  }

  function _deserializeK1Point(bytes32[] memory publicInputs, uint256 offset)
    internal
    pure
    returns (K1Point memory point)
  {
    point.x = (uint256(publicInputs[offset + 1]) << 128) | uint256(publicInputs[offset]);
    point.y = (uint256(publicInputs[offset + 3]) << 128) | uint256(publicInputs[offset + 2]);
  }

  function _samePoint(K1Point memory a, K1Point memory b) internal pure returns (bool) {
    return a.x == b.x && a.y == b.y;
  }

  function _deriveRecoveryAddress(K1Point memory publicKey, uint256 salt) internal pure returns (address) {
    uint8 v = uint8(27 + (publicKey.y & 1));
    bytes32 r = bytes32(publicKey.x);
    return ecrecover(bytes32(SECP256K1_N - mulmod(salt, publicKey.x, SECP256K1_N)), v, r, r);
  }

  function _validatePublicKey(K1Point memory publicKey) internal pure {
    if (publicKey.x == 0 || publicKey.x >= SECP256K1_N || publicKey.y >= SECP256K1_P) {
      revert Errors.ResolutionProfile__InvalidPublicKey();
    }
    uint256 xSquared = mulmod(publicKey.x, publicKey.x, SECP256K1_P);
    uint256 xCubed = mulmod(xSquared, publicKey.x, SECP256K1_P);
    uint256 ySquared = mulmod(publicKey.y, publicKey.y, SECP256K1_P);
    if (ySquared != addmod(xCubed, 7, SECP256K1_P)) revert Errors.ResolutionProfile__InvalidPublicKey();
  }
}
