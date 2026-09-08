// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IDepositPool} from "./interfaces/IDepositPool.sol";
import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {MessageHashUtils} from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";
import {Errors} from "@periphery/Errors.sol";

/// @title SIPABase
/// @notice A SIPA is a Segregated Incoming Payment Address: an L1 address a sender pays into for one purpose and
///         one recipient. It is worked out before it exists, so a payer can be given it while nothing is deployed
///         there, and funds sent to it wait until anyone sweeps them into Aztec.
///
///         This is the custody half every SIPA shares: it holds the funds, checks the sweep against what the
///         address committed to, and is the only code that moves tokens.
/// @dev Each SIPA is an ERC-1167 clone of an intent implementation, deployed by `SIPAFactory` with `Args` appended
///      to the clone's bytecode as immutable args. The address commits to the implementation and to those args, so
///      a client predicting one has to use the same implementation and the same four words in declaration order:
///      `intentHash`, `recoveryAddress`, `rollupVersion`, `resweepable`. Differ in any of them and the prediction
///      names an address no clone will ever land at, where a payment can never be swept or recovered.
///
///      The pool and the fee are not args: they are immutables of the implementation, so no caller names either and
///      neither can move under a payer who has already funded an address. A new pool or fee is a new
///      implementation.
abstract contract SIPABase {
  using SafeERC20 for IERC20;

  /// @notice What a SIPA is for. An implementation declares its own, so the factory records the family without
  ///         being told it and a caller can refuse a clone of the wrong one.
  enum Intent {
    None,
    Deposit,
    Registration
  }

  /// @notice The family this implementation belongs to.
  function INTENT() external pure virtual returns (Intent);

  /// @notice The per-SIPA values baked into a clone's bytecode. This is the order the address commits to.
  struct Args {
    /// @notice Hash of the intent data a sweep has to reveal.
    bytes32 intentHash;
    /// @notice Signer that can pull funds out when a sweep cannot move them.
    address recoveryAddress;
    /// @notice Rollup version a sweep has to settle into.
    uint256 rollupVersion;
    /// @notice Whether the SIPA may be swept more than once.
    bool resweepable;
  }

  /// @notice How a sweep splits the balance, decided by the intent and applied by the base.
  struct Routing {
    /// @notice Who takes what is left of `fee` after the relayer's cut.
    address feeRecipient;
    /// @notice The whole fee the sweep charges, out of which the relayer is paid `DEPOSIT_FEE`. Zero charges the
    ///         payer nothing beyond that relayer cut, and skips the `feeRecipient` leg.
    uint256 fee;
    /// @notice L2 recipient the rest of the balance bridges to.
    bytes32 remainderRecipient;
  }

  /// @dev Clones run this code by delegatecall, so `address(this)` equals this only on the bare implementation.
  address private immutable IMPLEMENTATION = address(this);

  /// @notice The pool every clone of this implementation settles into.
  IDepositPool public immutable DEPOSIT_POOL;

  /// @notice The fee a sweep of any clone of this implementation pays its relayer, funded by the sender out of the
  ///         deposit.
  /// @dev A subsidy manager reads it back off a clone to size its quote, so the fee a deposit pays and the fee a
  ///      subsidy prices cannot drift apart. Each intent sets its own: a registration costs more to sweep than a
  ///      plain bridge.
  uint256 public immutable DEPOSIT_FEE;

  /// @param pool Pool every clone of this implementation settles into.
  /// @param fee Fee a sweep pays its relayer.
  constructor(IDepositPool pool, uint256 fee) {
    require(address(pool) != address(0), Errors.SIPA__ZeroDepositPool());
    require(fee > 0, Errors.SIPA__ZeroDepositFee());
    DEPOSIT_POOL = pool;
    DEPOSIT_FEE = fee;
  }

  /// @notice Recovery nonces already spent, so a recovery signature works once.
  mapping(bytes32 nonce => bool used) public usedNonces;

  /// @notice Set by the first sweep of a SIPA that is not resweepable, blocking any later one.
  bool public swept;

  /// @notice Emitted by a successful sweep, so the recipient can find the deposit in L1 logs.
  /// @param index Inbox leaf index of the deposit.
  /// @param amount Amount credited on L2.
  event Sweep(uint256 index, uint256 amount);

  /// @notice Hash of the intent data this SIPA's address commits to.
  function intentHash() external view returns (bytes32) {
    return _args().intentHash;
  }

  /// @notice Signer that can pull funds out through `recoverERC20` and `recoverETH`.
  function recoveryAddress() external view returns (address) {
    return _args().recoveryAddress;
  }

  /// @notice Rollup version a sweep has to settle into.
  function rollupVersion() external view returns (uint256) {
    return _args().rollupVersion;
  }

  /// @notice Pool a sweep settles into.
  function depositPool() external view returns (IDepositPool) {
    return DEPOSIT_POOL;
  }

  /// @notice Fee a sweep pays its relayer.
  function depositFee() external view returns (uint256) {
    return DEPOSIT_FEE;
  }

  /// @notice Whether this SIPA may be swept more than once.
  function resweepable() external view returns (bool) {
    return _args().resweepable;
  }

  /// @notice Sweep this SIPA's whole `token` balance into Aztec, paying `relayer` out of it.
  /// @dev Permissionless. Reverts unless `intentData` hashes to the committed `intentHash`, the pool still reports
  ///      the rollup version the address commits to, and the SIPA is resweepable or has not been swept. The intent
  ///      hook runs first and decides the split; the base then moves every token.
  /// @param token Token to sweep.
  /// @param relayer Account paid `DEPOSIT_FEE`.
  /// @param intentData The committed intent, revealed here.
  /// @param proofs Extra data the intent consumes and the address does not commit to; empty for a plain deposit.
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

  /// @dev Move the balance per `routing`. `routing.fee` is the whole fee the payer is charged: the relayer's
  ///      `DEPOSIT_FEE` comes out of it and `feeRecipient` takes the rest, so exactly `balance - fee` bridges
  ///      however those two shares divide. A fee below the relayer's cut is refused here rather than trusted from
  ///      `_execute`, where it would underflow. Split out of `sweep` to keep its stack shallow.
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

  /// @dev The intent hook: do whatever the intent is for besides moving money, then say how the base should split
  ///      the balance. Implementations never transfer tokens; custody stays here.
  /// @param token Token being swept.
  /// @param intentData The committed intent, already checked against `intentHash`.
  /// @param proofs Extra data the intent consumes.
  /// @return How the sweep splits the balance.
  function _execute(address token, bytes calldata intentData, bytes calldata proofs)
    internal
    virtual
    returns (Routing memory);

  /// @notice Send this SIPA's whole `token` balance to `target` on the recovery signer's authority. The escape
  ///         hatch for funds a sweep cannot move, such as a token the deposit pool does not accept.
  /// @dev Permissionless to call: the signature is the authority. The recovery signer signs
  ///      `(address(this), block.chainid, target, token, nonce)` as an EIP-191 message, and `nonce` is spent, so
  ///      the signature works once. There is no deadline.
  /// @param signature The recovery signer's signature.
  /// @param target Recipient of the balance.
  /// @param token Token to send.
  /// @param nonce Single-use nonce, spent by this call.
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

  /// @notice Send this SIPA's whole ETH balance to `target` on the recovery signer's authority.
  /// @dev As `recoverERC20`, over `(address(this), block.chainid, target, nonce)`. The two share one nonce set.
  /// @param signature The recovery signer's signature.
  /// @param target Recipient of the balance.
  /// @param nonce Single-use nonce, spent by this call.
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

  /// @dev Decode the clone's immutable args out of its own bytecode. Reverts on the bare implementation, which has
  ///      none and holds no funds.
  function _args() internal view returns (Args memory) {
    require(address(this) != IMPLEMENTATION, Errors.SIPA__NotClone());
    return abi.decode(Clones.fetchCloneArgs(address(this)), (Args));
  }
}
