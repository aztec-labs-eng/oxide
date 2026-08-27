// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IDepositRouter} from "./interfaces/IDepositRouter.sol";
import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {SafeERC20} from "@oz/token/ERC20/utils/SafeERC20.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {MessageHashUtils} from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";
import {Errors} from "@periphery/Errors.sol";
import {Curve3PoolDepositSwapHelper} from "@periphery/Curve3PoolDepositSwapHelper.sol";
import {IDepositSwapHelper} from "@periphery/interfaces/IDepositSwapHelper.sol";
import {IDepositSubsidyManager} from "@periphery/interfaces/IDepositSubsidyManager.sol";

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
  ///         is recovery and router/version plumbing. No recipient word and no per-intent field: the recipient and
  ///         everything else the intent needs live inside `intentData`, revealed at sweep.
  struct Args {
    bytes32 intentHash;
    address recoveryAddress;
    uint256 rollupVersion;
    IDepositRouter depositRouter;
    bool resweepable;
  }

  /// @notice The fund-movement plan `_execute` returns. The base transfers `fee` of the swept token to `feeRecipient`
  ///         (skipped when `fee` is zero) and bridges the remainder to the L2 `remainderRecipient` commitment through
  ///         the deposit router's `relayedDeposit`.
  struct Routing {
    address feeRecipient;
    uint256 fee;
    bytes32 remainderRecipient;
  }

  struct HelperSweep {
    address token;
    address relayer;
    address helper;
    address subsidyManager;
  }

  struct RouteContext {
    Args args;
    address depositToken;
    address sentToken;
    address relayer;
    address subsidyManager;
    uint256 balance;
  }

  /// @dev Clones run this code via delegatecall, so `address(this)` only equals this on the bare implementation.
  address private immutable IMPLEMENTATION = address(this);
  bytes32 private immutable DEPOSIT_SWAP_HELPER_CODEHASH;

  constructor() {
    DEPOSIT_SWAP_HELPER_CODEHASH = keccak256(type(Curve3PoolDepositSwapHelper).runtimeCode);
  }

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

  function depositRouter() external view returns (IDepositRouter) {
    return _args().depositRouter;
  }

  function resweepable() external view returns (bool) {
    return _args().resweepable;
  }

  /// @notice Sweep the SIPA into the L2. Verifies the version and the single-sweep gate, checks `intentData` against
  ///         the committed `intentHash`, runs the intent's `_execute` hook, then moves the funds per the `Routing` it
  ///         returns: the fee to its recipient, the remainder into the portal via the deposit router. The relayer is
  ///         paid the protocol deposit fee.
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
    Args memory args = _prepareSweep(intentData);
    uint256 balance = IERC20(token).balanceOf(address(this));
    require(balance > 0, Errors.SIPA__EmptyBalance());
    _executeAndRoute(
      RouteContext({
        args: args,
        depositToken: token,
        sentToken: token,
        relayer: relayer,
        subsidyManager: subsidyManager,
        balance: balance
      }),
      intentData,
      proofs
    );
  }

  /// @notice Swap the full token balance through the approved helper before executing and routing the intent.
  function sweepWithHelper(
    address token,
    address relayer,
    address helper,
    address subsidyManager,
    bytes calldata intentData,
    bytes calldata proofs
  ) external {
    require(helper.codehash == DEPOSIT_SWAP_HELPER_CODEHASH, Errors.SIPA__InvalidSwapHelper(helper));
    _sweepWithHelper(
      HelperSweep({token: token, relayer: relayer, helper: helper, subsidyManager: subsidyManager}), intentData, proofs
    );
  }

  function _sweepWithHelper(HelperSweep memory sweepArgs, bytes calldata intentData, bytes calldata proofs) private {
    Args memory args = _prepareSweep(intentData);
    (address outputToken, uint256 amountOut) = _swap(sweepArgs.token, sweepArgs.helper);
    _executeAndRoute(
      RouteContext({
        args: args,
        depositToken: outputToken,
        sentToken: sweepArgs.token,
        relayer: sweepArgs.relayer,
        subsidyManager: sweepArgs.subsidyManager,
        balance: amountOut
      }),
      intentData,
      proofs
    );
  }

  function _swap(address token, address helper) private returns (address outputTokenAddress, uint256 amountOut) {
    IERC20 inputToken = IERC20(token);
    uint256 balance = inputToken.balanceOf(address(this));
    require(balance > 0, Errors.SIPA__EmptyBalance());

    IDepositSwapHelper swapHelper = IDepositSwapHelper(helper);
    IERC20 outputToken = swapHelper.outputToken();
    uint256 outputBalanceBefore = outputToken.balanceOf(address(this));
    inputToken.forceApprove(helper, balance);
    swapHelper.swap(inputToken, balance, address(this));

    outputTokenAddress = address(outputToken);
    amountOut = outputToken.balanceOf(address(this)) - outputBalanceBefore;
    require(amountOut > 0, Errors.SIPA__EmptyBalance());
  }

  function _prepareSweep(bytes calldata intentData) private returns (Args memory args) {
    args = _args();
    require(args.depositRouter.rollupVersion() == args.rollupVersion, Errors.SIPA__RollupVersionMismatch());
    if (!args.resweepable) {
      require(!swept, Errors.SIPA__AlreadySwept());
      swept = true;
    }
    require(keccak256(intentData) == args.intentHash, Errors.SIPA__IntentDataMismatch());
  }

  function _executeAndRoute(RouteContext memory context, bytes calldata intentData, bytes calldata proofs) private {
    Routing memory routing = _execute(context.depositToken, context.balance, intentData, proofs);
    _route(context, routing);
  }

  /// @dev Move the funds per `routing`: transfer the fee (when nonzero), then bridge the remainder to its L2 recipient
  ///      through the deposit router. A private frame keeps `sweep` off the stack-too-deep edge.
  function _route(RouteContext memory context, Routing memory routing) private {
    if (routing.fee > 0) {
      IERC20(context.depositToken).safeTransfer(routing.feeRecipient, routing.fee);
    }

    context.balance -= routing.fee;
    IERC20(context.depositToken).forceApprove(address(context.args.depositRouter), context.balance);
    (, uint256 index, uint256 creditedAmount) = context.args.depositRouter
      .relayedDeposit(context.depositToken, context.relayer, context.balance, routing.remainderRecipient);

    if (context.subsidyManager != address(0)) {
      IDepositSubsidyManager(context.subsidyManager).claimDepositSubsidy(IERC20(context.sentToken), context.relayer);
    }

    emit Sweep(index, creditedAmount);
  }

  /// @notice The intent hook: does the intent's non-fund action (verification, registry writes, ...) and returns how
  ///         the base should route the swept funds. Impls never move tokens; custody stays in the base.
  function _execute(address token, uint256 balance, bytes calldata intentData, bytes calldata proofs)
    internal
    virtual
    returns (Routing memory);

  /// @notice Escape hatch for ERC20 funds that the deposit router cannot accept.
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
  ///      deposit router to reach the registry).
  function _args() internal view returns (Args memory) {
    require(address(this) != IMPLEMENTATION, Errors.SIPA__NotClone());
    return abi.decode(Clones.fetchCloneArgs(address(this)), (Args));
  }
}
