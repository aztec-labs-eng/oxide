// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IDepositPool} from "./interfaces/IDepositPool.sol";
import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {MessageHashUtils} from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";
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
/// deployment pays only for the small proxy. The implementation is what separates one intent family from another:
/// it sits inside the init code, so a deposit clone and a registration clone over the same bytes land at different
/// addresses. `intentHash` does not do that job — a byte string can hash-commit to a `bytes32` recipient and to a
/// registration payload at the same time — it only binds the revealed `intentData` to the address.
///
/// The deposit plumbing is not in `Args`. The pool a sweep settles into and the fee it charges are immutables of the
/// intent implementation, set when it is deployed, so every clone of a blessed implementation shares them by
/// construction. No caller names either, nothing downstream has to check them, and — because they are implementation
/// immutables rather than a pointer someone owns — nobody can move them once a payer has funded an address. A new
/// pool, or a new fee, is a new implementation cloned through the same permanent factory.
abstract contract SIPABase {
  using SafeERC20 for IERC20;

  /// @notice Intent families. An implementation declares its own, so the factory can record which family it
  ///         belongs to without being told and the registration controller can refuse a deposit clone.
  enum Intent {
    None,
    Deposit,
    Registration
  }

  /// @notice The family this implementation belongs to.
  function INTENT() external pure virtual returns (Intent);

  /// @notice The per-SIPA values baked into each clone's bytecode. `intentHash` is the single committed word; the
  ///         rest is recovery, the rollup the deposit is bound to, and the single-sweep flag. No recipient word and
  ///         no per-intent field: the recipient and everything else the intent needs live inside `intentData`,
  ///         revealed at sweep.
  struct Args {
    bytes32 intentHash;
    address recoveryAddress;
    uint256 rollupVersion;
    bool resweepable;
  }

  /// @notice The fund-movement plan `_execute` returns. `fee` is the whole fee the sweep charges, out of which the
  ///         relayer's `DEPOSIT_FEE` is paid and `feeRecipient` takes the rest; `balance - fee` bridges to the L2
  ///         `remainderRecipient` commitment. A zero `fee` is a plain deposit: no `feeRecipient` leg, and the pool
  ///         takes the relayer's cut out of the whole balance.
  struct Routing {
    address feeRecipient;
    uint256 fee;
    bytes32 remainderRecipient;
  }

  /// @dev Clones run this code via delegatecall, so `address(this)` only equals this on the bare implementation.
  address private immutable IMPLEMENTATION = address(this);

  /// @notice The deposit pool every clone of this implementation settles into, and the sender-funded fee its sweeps
  ///         pay the relayer. Both are pinned when the implementation is deployed, so every clone carries the same
  ///         pair and a payer who funded an address cannot have either moved under them.
  ///
  ///         The fee is a number rather than a pointer to one. `_route` hands it to the pool, which charges exactly
  ///         it, and the subsidy manager reads it back off the clone to size its quote — one value, so the figure
  ///         the deposit paid and the figure the subsidy prices cannot diverge.
  ///
  ///         Each intent implementation sets its own: a plain bridge is cheap to sweep, a registration is not.
  IDepositPool public immutable DEPOSIT_POOL;
  uint256 public immutable DEPOSIT_FEE;

  constructor(IDepositPool pool, uint256 fee) {
    require(address(pool) != address(0), Errors.SIPA__ZeroDepositPool());
    require(fee > 0, Errors.SIPA__ZeroDepositFee());
    DEPOSIT_POOL = pool;
    DEPOSIT_FEE = fee;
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

  function depositPool() external view returns (IDepositPool) {
    return DEPOSIT_POOL;
  }

  function depositFee() external view returns (uint256) {
    return DEPOSIT_FEE;
  }

  function resweepable() external view returns (bool) {
    return _args().resweepable;
  }

  /// @notice Sweep the SIPA into the L2. Verifies the version and the single-sweep gate, checks `intentData` against
  ///         the committed `intentHash`, runs the intent's `_execute` hook, then moves the funds per the `Routing` it
  ///         returns: the fee split between the relayer and the routing's fee recipient, the remainder into the
  ///         portal via the deposit pool.
  ///
  ///         `intentData` is the abi-encoded intent record and MUST hash to `intentHash`. `proofs` is any extra,
  ///         non-committed data the intent's `_execute` consumes (empty for a plain deposit).
  function sweep(address token, address relayer, bytes calldata intentData, bytes calldata proofs) external {
    Args memory args = _args();

    require(DEPOSIT_POOL.rollupVersion() == args.rollupVersion, Errors.SIPA__RollupVersionMismatch());
    if (!args.resweepable) {
      require(!swept, Errors.SIPA__AlreadySwept());
      swept = true;
    }

    require(keccak256(intentData) == args.intentHash, Errors.SIPA__IntentDataMismatch());

    Routing memory routing = _execute(token, intentData, proofs);
    _route(token, relayer, routing);
  }

  /// @dev Move the funds per `routing`. `routing.fee` is the single fee the payer is charged: the relayer's
  ///      `DEPOSIT_FEE` comes out of it and `feeRecipient` takes the remainder of it, so exactly `balance - fee`
  ///      bridges however the two shares divide. One path serves both intents — a plain deposit routes a zero fee,
  ///      the `feeRecipient` leg does not fire, and the pool takes `DEPOSIT_FEE` out of the whole balance.
  ///
  ///      A fee below the relayer's cut would underflow, so it is refused here rather than trusted from `_execute`.
  ///      A private frame keeps `sweep` off the stack-too-deep edge.
  function _route(address token, address relayer, Routing memory routing) private {
    uint256 balance = IERC20(token).balanceOf(address(this));
    require(balance > 0, Errors.SIPA__EmptyBalance());

    if (routing.fee > 0) {
      require(routing.fee >= DEPOSIT_FEE, Errors.SIPA__FeeBelowDepositFee(routing.fee, DEPOSIT_FEE));
      uint256 feeRecipientCut = routing.fee - DEPOSIT_FEE;
      if (feeRecipientCut > 0) {
        IERC20(token).safeTransfer(routing.feeRecipient, feeRecipientCut);
        balance -= feeRecipientCut;
      }
    }

    IERC20(token).forceApprove(address(DEPOSIT_POOL), balance);
    (, uint256 index, uint256 creditedAmount) =
      DEPOSIT_POOL.relayedDeposit(token, relayer, balance, routing.remainderRecipient, DEPOSIT_FEE);

    emit Sweep(index, creditedAmount);
  }

  /// @notice The intent hook: does the intent's non-fund action (verification, registry writes, ...) and returns how
  ///         the base should route the swept funds. Impls never move tokens; custody stays in the base.
  function _execute(address token, bytes calldata intentData, bytes calldata proofs)
    internal
    virtual
    returns (Routing memory);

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
  ///      holds funds), so it reverts.
  function _args() internal view returns (Args memory) {
    require(address(this) != IMPLEMENTATION, Errors.SIPA__NotClone());
    return abi.decode(Clones.fetchCloneArgs(address(this)), (Args));
  }
}
