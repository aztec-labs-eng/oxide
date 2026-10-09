// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {IERC1271} from "@openzeppelin/contracts/interfaces/IERC1271.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Errors} from "@periphery/Errors.sol";
import {RecoveryCommitmentLib} from "@periphery/RecoveryCommitmentLib.sol";

abstract contract SIPACore {
  using SafeERC20 for IERC20;

  enum Intent {
    None,
    Deposit,
    Registration,
    UpdateMetadata
  }

  struct Args {
    bytes32 intentHash;
    bytes32 recoveryCommitment;
    uint256 rollupVersion;
    bool resweepable;
  }

  address private immutable IMPLEMENTATION = address(this);

  mapping(bytes32 nonce => bool used) public usedNonces;

  bool public swept;

  event Recovered(address indexed token, address indexed target, uint256 amount);

  function INTENT() external pure virtual returns (Intent);

  function isTableBased() external pure virtual returns (bool);

  function intentHash() external view returns (bytes32) {
    return _args().intentHash;
  }

  function recoveryCommitment() external view returns (bytes32) {
    return _args().recoveryCommitment;
  }

  function rollupVersion() external view returns (uint256) {
    return _args().rollupVersion;
  }

  function resweepable() external view returns (bool) {
    return _args().resweepable;
  }

  function recoverERC20(
    bytes32 sharedSecretSalt,
    address account,
    bytes calldata signature,
    address target,
    address token,
    bytes32 nonce
  ) public {
    uint256 balance = IERC20(token).balanceOf(address(this));
    require(balance > 0, Errors.SIPA__EmptyBalance());
    bytes32 digest = keccak256(abi.encode(address(this), block.chainid, target, token, nonce));
    _authorizeRecovery(sharedSecretSalt, account, signature, digest, nonce);
    IERC20(token).safeTransfer(target, balance);
    emit Recovered(token, target, balance);
  }

  function recoverETH(
    bytes32 sharedSecretSalt,
    address account,
    bytes calldata signature,
    address target,
    bytes32 nonce
  ) public {
    uint256 balance = address(this).balance;
    require(balance > 0, Errors.SIPA__EmptyBalance());
    bytes32 digest = keccak256(abi.encode(address(this), block.chainid, target, nonce));
    _authorizeRecovery(sharedSecretSalt, account, signature, digest, nonce);
    (bool success,) = target.call{value: balance}("");
    require(success, Errors.SIPA__EthTransferFailed());
    emit Recovered(address(0), target, balance);
  }

  function _markSwept(bool _resweepable) internal {
    if (!_resweepable) {
      require(!swept, Errors.SIPA__AlreadySwept());
      swept = true;
    }
  }

  function _args() internal view returns (Args memory) {
    return abi.decode(_cloneArgs(), (Args));
  }

  function _cloneArgs() internal view returns (bytes memory) {
    require(address(this) != IMPLEMENTATION, Errors.SIPA__NotClone());
    return Clones.fetchCloneArgs(address(this));
  }

  function _authorizeRecovery(
    bytes32 sharedSecretSalt,
    address account,
    bytes calldata signature,
    bytes32 digest,
    bytes32 nonce
  ) private {
    require(!usedNonces[nonce], Errors.SIPA__NonceAlreadyUsed());
    require(
      RecoveryCommitmentLib.deriveRecoveryCommitment(sharedSecretSalt, account) == _args().recoveryCommitment,
      Errors.SIPA__RecoveryCommitmentMismatch()
    );
    require(
      IERC1271(account).isValidSignature(digest, signature) == IERC1271.isValidSignature.selector,
      Errors.SIPA__InvalidSignature()
    );

    usedNonces[nonce] = true;
  }
}
