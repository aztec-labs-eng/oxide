// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Create2} from "@openzeppelin/contracts/utils/Create2.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {MessageHashUtils} from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";
import {OxideAccount} from "./OxideAccount.sol";

/// @notice Deploys `OxideAccount` instances at a CREATE2 address derived solely from a bootstrap address.
///         The address is therefore a stable, deterministic identity for that bootstrap key. Deployment
///         requires a secp256k1 signature from the bootstrap key, so no one else can bring a given identity
///         into existence.
contract OxideAccountFactory {
  /// @notice An account for `bootstrap` was deployed at `account`.
  event AccountDeployed(address indexed bootstrap, address account);

  error InvalidDeploySignature();

  /// @dev Binds a deploy authorization to this chain and factory so the bootstrap signature cannot be
  ///      replayed against another factory or chain.
  bytes32 private constant DEPLOY_TYPEHASH =
    keccak256("OxideAccountDeploy(uint256 chainId,address factory,address bootstrap)");

  /// @notice Deploys the account for `bootstrap`, authorized by its signature over `(chainId, this, bootstrap)`.
  function deploy(address bootstrap, bytes calldata k1Sig) external returns (address account) {
    bytes32 digest = keccak256(abi.encode(DEPLOY_TYPEHASH, block.chainid, address(this), bootstrap));
    if (ECDSA.recover(MessageHashUtils.toEthSignedMessageHash(digest), k1Sig) != bootstrap) {
      revert InvalidDeploySignature();
    }

    account = Create2.deploy(0, bytes32(0), _initCode(bootstrap));
    emit AccountDeployed(bootstrap, account);
  }

  /// @notice The deterministic account address for `bootstrap`, whether or not it is deployed.
  function accountAddress(address bootstrap) external view returns (address) {
    return Create2.computeAddress(bytes32(0), keccak256(_initCode(bootstrap)));
  }

  /// @dev CREATE2 init code: account creation code with the bootstrap key appended as the constructor arg.
  ///      The bootstrap key is the sole determinant of the address — a constant salt suffices.
  function _initCode(address bootstrap) private pure returns (bytes memory) {
    return abi.encodePacked(type(OxideAccount).creationCode, abi.encode(bootstrap));
  }
}
