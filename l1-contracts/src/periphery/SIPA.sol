// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IDepositPool} from "./interfaces/IDepositPool.sol";
import {ISanctionsList} from "./interfaces/ISanctionsList.sol";
import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {MessageHashUtils} from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";
import {FundingProof, FundingProofLib} from "@periphery/FundingProofLib.sol";
import {Errors} from "@periphery/Errors.sol";

/// @notice A SIPA (Segregated Incoming Payment Address) is the counterfactual L1 address a sender pays into; the
/// resolver predicts it and a relayer deploys this contract there. The SIPA contract holds the received funds until
/// it is swept into the Aztec L2 by a relayer.
///
/// Each SIPA is an ERC-1167 clone of a single implementation with `Args` embedded in the clone's bytecode as immutable
/// args (deployed by SIPAFactory), so the CREATE2 address commits to all seven values while deployment pays only for
/// the small proxy.
contract SIPA {
  using SafeERC20 for IERC20;

  /// @notice The seven per-SIPA values baked into each clone's bytecode.
  struct Args {
    bytes32 recipientCommitment;
    address recoveryAddress;
    uint256 rollupVersion;
    IDepositPool depositPool;
    address depositFeeStore;
    ISanctionsList sanctionsList;
    bool resweepable;
  }

  /// @dev Clones run this code via delegatecall, so `address(this)` only equals this on the bare implementation.
  address private immutable IMPLEMENTATION = address(this);

  /// @notice Recovery nonces already spent, so a recovery signature cannot be replayed.
  mapping(bytes32 nonce => bool used) public usedNonces;

  /// @notice Funding logs already swept, so one proven transfer cannot attribute two sweeps.
  mapping(bytes32 fundingId => bool used) public usedFundings;

  /// @notice Set on the first successful sweep of a non-resweepable SIPA; blocks further sweeps.
  bool public swept;

  /// @notice Emitted on a successful sweep so the recipient can discover the deposit from L1 logs:
  ///         `index` is the inbox leaf index and `amount` is the amount forwarded to the portal.
  event Sweep(uint256 index, uint256 amount);

  function recipientCommitment() external view returns (bytes32) {
    return _args().recipientCommitment;
  }

  function recoveryAddress() external view returns (address) {
    return _args().recoveryAddress;
  }

  function rollupVersion() external view returns (uint256) {
    return _args().rollupVersion;
  }

  function depositPool() external view returns (IDepositPool) {
    return _args().depositPool;
  }

  function depositFeeStore() external view returns (address) {
    return _args().depositFeeStore;
  }

  function sanctionsList() external view returns (ISanctionsList) {
    return _args().sanctionsList;
  }

  function resweepable() external view returns (bool) {
    return _args().resweepable;
  }

  /// @notice Deposit a proven funding into the portal via the deposit pool. `fundingProof` shows an ERC-20 transfer
  ///         of `token` to this SIPA; exactly that amount is relayed, so every relayed deposit is attributable to
  ///         its funder, who must not be flagged by the SIPA's sanctions list. The relayer is paid the per-token fee
  ///         from the sweep amount (fee amount defined in SIPA's `depositFeeStore`) plus whatever subsidy the
  ///         `subsidyManager` grants.
  function sweep(address token, address relayer, address subsidyManager, FundingProof calldata fundingProof) public {
    Args memory args = _args();
    require(args.depositPool.rollupVersion() == args.rollupVersion, Errors.SIPA__RollupVersionMismatch());
    if (!args.resweepable) {
      require(!swept, Errors.SIPA__AlreadySwept());
      swept = true;
    }

    (address funder, uint256 amount, bytes32 fundingId) = FundingProofLib.verify(fundingProof, token, address(this));
    require(amount > 0, Errors.SIPA__EmptyBalance());
    require(!usedFundings[fundingId], Errors.SIPA__FundingAlreadyUsed());
    usedFundings[fundingId] = true;
    require(!args.sanctionsList.isSanctioned(funder), Errors.SIPA__SanctionedFunder(funder));

    uint256 balance = IERC20(token).balanceOf(address(this));
    require(balance >= amount, Errors.SIPA__InsufficientBalance(balance, amount));

    IERC20(token).forceApprove(address(args.depositPool), amount);
    (, uint256 index, uint256 forwardedAmount) = args.depositPool
      .relayedDeposit(token, relayer, amount, args.recipientCommitment, subsidyManager, args.depositFeeStore);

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
    require(ECDSA.recover(digest, signature) == _args().recoveryAddress, Errors.SIPA__InvalidSignature());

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
    require(ECDSA.recover(digest, signature) == _args().recoveryAddress, Errors.SIPA__InvalidSignature());

    usedNonces[nonce] = true;
    (bool success,) = target.call{value: balance}("");
    require(success, Errors.SIPA__EthTransferFailed());
  }

  /// @dev Decode the clone's immutable args from its own bytecode. The bare implementation has none (and never
  ///      holds funds), so it reverts.
  function _args() private view returns (Args memory) {
    require(address(this) != IMPLEMENTATION, Errors.SIPA__NotClone());
    return abi.decode(Clones.fetchCloneArgs(address(this)), (Args));
  }
}
