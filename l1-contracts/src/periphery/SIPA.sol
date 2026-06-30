// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IDepositPool} from "./interfaces/IDepositPool.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {MessageHashUtils} from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";
import {Errors} from "@periphery/Errors.sol";

/// @notice A SIPA (Segregated Incoming Payment Address) is the counterfactual L1 address a sender pays into; the
/// resolver predicts it and a relayer deploys this contract there. The SIPA contract holds the received funds until
/// it is swept into the Aztec L2 by a relayer.
contract SIPA {
  using SafeERC20 for IERC20;

  bytes32 public immutable recipientHash;
  address public immutable recoveryAddress;
  uint256 public immutable rollupVersion;
  IDepositPool public immutable depositPool;
  address public immutable depositFeeStore;

  /// @notice Recovery nonces already spent, so a recovery signature cannot be replayed.
  mapping(bytes32 nonce => bool used) public usedNonces;

  /// @notice Emitted on a successful sweep so the recipient can discover the deposit from L1 logs:
  ///         `index` is the inbox leaf index and `amount` is the amount forwarded to the portal.
  event Sweep(uint256 index, uint256 amount);

  constructor(
    bytes32 _recipientHash,
    address _recoveryAddress,
    uint256 _rollupVersion,
    address _depositPool,
    address _depositFeeStore
  ) {
    recipientHash = _recipientHash;
    rollupVersion = _rollupVersion;
    recoveryAddress = _recoveryAddress;
    depositPool = IDepositPool(_depositPool);
    depositFeeStore = _depositFeeStore;
  }

  /// @notice Deposit the entire `token` balance into the portal via the deposit pool. The relayer is paid the
  ///         per-token fee from the sweep amount (fee amount defined in SIPA's `depositFeeStore`) plus
  ///.        whatever subsidy the `subsidyManager` grants.
  function sweep(address token, address relayer, address subsidyManager) public {
    require(depositPool.rollupVersion() == rollupVersion, Errors.SIPA__RollupVersionMismatch());

    uint256 balance = IERC20(token).balanceOf(address(this));
    require(balance > 0, Errors.SIPA__EmptyBalance());

    IERC20(token).forceApprove(address(depositPool), balance);
    (, uint256 index, uint256 forwardedAmount) =
      depositPool.tippedDeposit(token, relayer, balance, recipientHash, subsidyManager, depositFeeStore);

    emit Sweep(index, forwardedAmount);
  }

  /// @notice Escape hatch for ERC20 funds that cannot be swept (e.g. deposit pool might not accept that fund type).
  ///
  ///         The holder of the stealth recovery key signs (`target`, `token`, `nonce`) and the contract's entire
  ///         `token` balance is sent to `target`. `nonce` is stored in storage and prevents signature replay.
  function recoverERC20(bytes calldata signature, address target, address token, bytes32 nonce) public {
    uint256 balance = IERC20(token).balanceOf(address(this));
    require(balance > 0, Errors.SIPA__EmptyBalance());
    require(!usedNonces[nonce], Errors.SIPA__NonceAlreadyUsed());

    bytes32 digest = MessageHashUtils.toEthSignedMessageHash(
      keccak256(abi.encode(address(this), block.chainid, target, token, nonce))
    );
    require(ECDSA.recover(digest, signature) == recoveryAddress, Errors.SIPA__InvalidSignature());

    usedNonces[nonce] = true;
    IERC20(token).safeTransfer(target, balance);
  }

  /// @notice Just like recoverERC20 but for ETH.
  function recoverETH(bytes calldata signature, address target, bytes32 nonce) public {
    uint256 balance = address(this).balance;
    require(balance > 0, Errors.SIPA__EmptyBalance());
    require(!usedNonces[nonce], Errors.SIPA__NonceAlreadyUsed());

    bytes32 digest =
      MessageHashUtils.toEthSignedMessageHash(keccak256(abi.encode(address(this), block.chainid, target, nonce)));
    require(ECDSA.recover(digest, signature) == recoveryAddress, Errors.SIPA__InvalidSignature());

    usedNonces[nonce] = true;
    (bool success,) = target.call{value: balance}("");
    require(success, Errors.SIPA__EthTransferFailed());
  }
}
