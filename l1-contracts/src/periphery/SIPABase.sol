// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IDepositPool} from "./interfaces/IDepositPool.sol";
import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {MessageHashUtils} from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";
import {SIPAIntent} from "./interfaces/ISIPAIntent.sol";
import {Errors} from "@periphery/Errors.sol";

/// @notice A SIPA (Segregated Incoming Payment Address) is the counterfactual L1 address a sender pays into; the
/// resolver predicts it and a relayer deploys a clone there. The clone holds the received funds until a relayer sweeps
/// them into the Aztec L2.
///
/// `SIPABase` is the shared, audited custody contract every intent clones. Each SIPA commits to a single
/// `intentHash = keccak256(intentData)`; the data is revealed at sweep and verified against it. The base owns all fund
/// movement — an intent contributes only `_execute`, which does the intent's non-fund action and returns a `Routing`
/// plan, so a new intent adds no fund-handling audit surface.
///
/// Each SIPA is an ERC-1167 clone of an intent `implementation` with `Args` embedded in the clone's bytecode as
/// immutable args (deployed by the SIPAFactory). The CREATE2 address commits to `(implementation, Args)` while
/// deployment pays only for the small proxy.
abstract contract SIPABase {
  using SafeERC20 for IERC20;

  /// @notice The per-SIPA values baked into each clone's bytecode. `intentHash` is the single committed word; the rest
  ///         is recovery and pool/version plumbing. No recipient word and no per-intent field: the recipient and
  ///         everything else the intent needs live inside `intentData`, revealed at sweep.
  struct Args {
    bytes32 intentHash;
    address recoveryAddress;
    uint256 rollupVersion;
    IDepositPool depositPool;
    address depositFeeStore;
    bool resweepable;
  }

  /// @notice The fund-movement plan `_execute` returns. The base transfers `fee` of the swept token to `feeRecipient`
  ///         (skipped when `fee` is zero) and bridges the remainder to the L2 `remainderRecipient` commitment through
  ///         the pool's `relayedDeposit`.
  struct Routing {
    address feeRecipient;
    uint256 fee;
    bytes32 remainderRecipient;
  }

  /// @dev Clones run this code via delegatecall, so `address(this)` only equals this on the bare implementation.
  address private immutable IMPLEMENTATION = address(this);

  /// @notice Recovery nonces already spent, so a recovery signature cannot be replayed.
  mapping(bytes32 nonce => bool used) public usedNonces;

  /// @notice Set on the first successful sweep of a non-resweepable SIPA; blocks further sweeps.
  bool public swept;

  /// @notice Emitted on a successful sweep so the recipient can discover the deposit from L1 logs:
  ///         `index` is the inbox leaf index and `amount` is the L2-credited amount the portal reports.
  event Sweep(uint256 index, uint256 amount);

  function intentHash() external view returns (bytes32) {
    return _args().intentHash;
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

  function resweepable() external view returns (bool) {
    return _args().resweepable;
  }

  /// @notice Sweep the SIPA into the L2. Verifies the version and the single-sweep gate, checks `intentData` against
  ///         the committed `intentHash`, runs the intent's `_execute` hook, then moves the funds per the `Routing` it
  ///         returns: the fee to its recipient, the remainder into the portal via the deposit pool. The relayer is
  ///         paid the per-token fee from `depositFeeStore` plus whatever `subsidyManager` grants.
  ///
  ///         `intentData` is the abi-encoded intent record and MUST hash to `intentHash`. `proofs` is any extra,
  ///         non-committed data the intent's `_execute` consumes (empty for a plain deposit).
  function sweep(
    address token,
    address relayer,
    address subsidyManager,
    bytes calldata intentData,
    bytes calldata proofs
  ) external {
    Args memory args = _args();

    require(args.depositPool.rollupVersion() == args.rollupVersion, Errors.SIPA__RollupVersionMismatch());
    if (!args.resweepable) {
      require(!swept, Errors.SIPA__AlreadySwept());
      swept = true;
    }

    require(keccak256(intentData) == args.intentHash, Errors.SIPA__IntentDataMismatch());

    Routing memory routing = _execute(token, intentData, proofs);
    _route(args, token, relayer, subsidyManager, routing);
  }

  /// @dev Move the funds per `routing`: transfer the fee (when nonzero), then bridge the remainder to its L2 recipient
  ///      through the deposit pool. A private frame keeps `sweep` off the stack-too-deep edge.
  function _route(Args memory args, address token, address relayer, address subsidyManager, Routing memory routing)
    private
  {
    uint256 balance = IERC20(token).balanceOf(address(this));
    require(balance > 0, Errors.SIPA__EmptyBalance());

    if (routing.fee > 0) {
      IERC20(token).safeTransfer(routing.feeRecipient, routing.fee);
    }

    balance -= routing.fee;
    IERC20(token).forceApprove(address(args.depositPool), balance);
    (, uint256 index, uint256 creditedAmount) = args.depositPool
      .relayedDeposit(
        token, relayer, balance, routing.remainderRecipient, subsidyManager, args.depositFeeStore, _intent()
      );

    emit Sweep(index, creditedAmount);
  }

  /// @notice The intent hook: does the intent's non-fund action (verification, registry writes, ...) and returns how
  ///         the base should route the swept funds. Impls never move tokens; custody stays in the base.
  function _execute(address token, bytes calldata intentData, bytes calldata proofs)
    internal
    virtual
    returns (Routing memory);

  /// @notice What this intent does beyond bridging. The deposit subsidy prices a sweep against it, so an
  ///         implementation whose `_execute` costs more than a plain bridge must declare itself.
  function _intent() internal pure virtual returns (SIPAIntent);

  /// @notice Escape hatch for ERC20 funds that cannot be swept (e.g. deposit pool might not accept that fund type).
  ///
  ///         The holder of the recovery key signs (`target`, `token`, `nonce`) and the contract's entire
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
  ///      holds funds), so it reverts. Exposed to intent impls so they can read the plumbing they need (e.g. the
  ///      deposit pool to reach the registry).
  function _args() internal view returns (Args memory) {
    require(address(this) != IMPLEMENTATION, Errors.SIPA__NotClone());
    return abi.decode(Clones.fetchCloneArgs(address(this)), (Args));
  }
}
