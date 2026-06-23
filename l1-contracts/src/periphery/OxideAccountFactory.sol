// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Create2} from "@openzeppelin/contracts/utils/Create2.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {MessageHashUtils} from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";
import {OxideAccount} from "./OxideAccount.sol";

/// @notice Deploys `OxideAccount` instances at a CREATE2 address derived solely from a seed address.
///         The address is therefore a stable, deterministic identity for that seed. Deployment
///         requires a secp256k1 signature from the seed, so no one else can bring a given identity
///         into existence.
contract OxideAccountFactory {
  /// @notice An account for `seed` was deployed at `account`.
  event AccountDeployed(address indexed seed, address account);

  error InvalidDeploySignature();

  /// @dev Binds a deploy authorization to this chain and factory so the seed signature cannot be
  ///      replayed against another factory or chain.
  bytes32 private constant DEPLOY_TYPEHASH =
    keccak256("OxideAccountDeploy(uint256 chainId,address factory,address seed)");

  /// @notice Deploys the account for `seed`, authorized by the seed's signature over `(chainId, this, seed)`.
  function deploy(address seed, bytes calldata k1Sig) external returns (address account) {
    bytes32 digest = keccak256(abi.encode(DEPLOY_TYPEHASH, block.chainid, address(this), seed));
    if (ECDSA.recover(MessageHashUtils.toEthSignedMessageHash(digest), k1Sig) != seed) {
      revert InvalidDeploySignature();
    }

    account = Create2.deploy(0, bytes32(0), _initCode(seed));
    emit AccountDeployed(seed, account);
  }

  /// @notice The deterministic account address for `seed`, whether or not it is deployed.
  function accountAddress(address seed) external view returns (address) {
    return Create2.computeAddress(bytes32(0), keccak256(_initCode(seed)));
  }

  /// @dev CREATE2 init code: account creation code with the seed appended as the constructor arg.
  ///      The seed is the sole determinant of the address — a constant salt suffices.
  function _initCode(address seed) private pure returns (bytes memory) {
    return abi.encodePacked(type(OxideAccount).creationCode, abi.encode(seed));
  }
}
