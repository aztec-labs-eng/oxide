// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Aztec Labs.
pragma solidity >=0.8.27;

import {Ownable} from "@oz/access/Ownable.sol";
import {ReentrancyGuard} from "@oz/utils/ReentrancyGuard.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {SafeERC20} from "@oz/token/ERC20/utils/SafeERC20.sol";
import {Math} from "@oz/utils/math/Math.sol";
import {IFeeJuicePortal} from "@aztec/core/interfaces/IFeeJuicePortal.sol";
import {OxideConstants} from "@generated/OxideConstants.gen.sol";
import {IFPCFunder} from "./interfaces/IFPCFunder.sol";
import {
  Actions,
  COMMAND_V4_SWAP,
  Currency,
  ExactInputParams,
  IUniversalRouter,
  PathKey
} from "./interfaces/uniswap/V4Types.sol";
import {Errors} from "@periphery/Errors.sol";

/**
 * @title FPCFunder
 * @notice Accumulates the FPC funding fees the OxidePortal skims from deposits and withdrawals, and lets anyone
 *         convert the accumulated portal-token balance into Fee Juice for the L2 FPC. The caller of
 *         `swapToFeeJuiceAndDeposit` earns a bounty that ramps linearly from `BOUNTY_FLOOR_BPS` to `BOUNTY_CAP_BPS`
 *         of the balance over `BOUNTY_RAMP_SECONDS` since the last successful call, creating a permissionless race
 *         to fund the FPC as soon as the call is profitable.
 *
 *         The swap runs through the Uniswap v4 UniversalRouter over a caller-supplied multi-hop route (there is no
 *         direct BOLD/AZTEC pool). Callers never supply raw router commands: the contract builds the command stream
 *         itself, so the only caller-controlled swap inputs are the route and the output floor. The output floor is
 *         additionally anchored on-chain by the owner-set `$minAztecPerBold` rate, bounding what a sandwiching
 *         caller can extract. The owner holds exactly that one knob: no pause, no sweep, no recipient change.
 *
 *         The Fee Juice deposit uses the Oxide constant-secret pattern, so the resulting L1 -> L2 message is
 *         claimable by anyone but only to the immutable L2 FPC recipient. See engineering-design-docs/fpc_funding.md.
 */
contract FPCFunder is IFPCFunder, Ownable, ReentrancyGuard {
  using SafeERC20 for IERC20;

  /// @notice Bounty percentage immediately after a successful call (1%).
  uint256 public constant BOUNTY_FLOOR_BPS = 100;
  /// @notice Bounty percentage ceiling (20%); bounds what a single delayed sweep can take from the pool.
  uint256 public constant BOUNTY_CAP_BPS = 2000;
  /// @notice Seconds for the bounty to ramp linearly from floor to cap (2 hours).
  uint256 public constant BOUNTY_RAMP_SECONDS = 7200;
  /// @notice Deadline slack for the router call; the swap executes in this same transaction.
  uint256 internal constant DEADLINE_WINDOW_SECONDS = 60;

  /// @notice The portal token the OxidePortal skims into this contract (BOLD).
  IERC20 public immutable BOLD;
  /// @notice The token the Fee Juice Portal accepts (AZTEC).
  IERC20 public immutable AZTEC;
  /// @notice The Uniswap v4 UniversalRouter this contract swaps through.
  IUniversalRouter public immutable ROUTER;
  /// @notice The canonical Fee Juice Portal the swapped AZTEC is deposited into.
  IFeeJuicePortal public immutable FEE_JUICE_PORTAL;
  /// @notice The L2 FPC that receives every Fee Juice deposit. Immutable: a rollup migration redeploys the funder.
  bytes32 public immutable L2_FPC;

  /// @notice Timestamp of the last successful `swapToFeeJuiceAndDeposit`; anchors the bounty ramp.
  uint256 public $lastCallTimestamp;
  /// @notice Owner-set slippage anchor: minimum AZTEC out per 1e18 portal-token in. Zero disables the floor.
  uint256 public $minAztecPerBold;

  constructor(
    address _owner,
    IERC20 _bold,
    IERC20 _aztec,
    IUniversalRouter _router,
    IFeeJuicePortal _feeJuicePortal,
    bytes32 _l2Fpc
  ) Ownable(_owner) {
    require(_l2Fpc != bytes32(0), Errors.FPCFunder__ZeroL2Fpc());
    require(address(_bold) != address(0), Errors.FPCFunder__ZeroAddress());
    require(address(_aztec) != address(0), Errors.FPCFunder__ZeroAddress());
    require(address(_router) != address(0), Errors.FPCFunder__ZeroAddress());
    require(address(_feeJuicePortal) != address(0), Errors.FPCFunder__ZeroAddress());
    BOLD = _bold;
    AZTEC = _aztec;
    ROUTER = _router;
    FEE_JUICE_PORTAL = _feeJuicePortal;
    L2_FPC = _l2Fpc;
    $lastCallTimestamp = block.timestamp;
    // Approvals are granted per call for exactly the amount in flight (see swapToFeeJuiceAndDeposit), never
    // standing, so a compromised router can pull at most one in-flight swap's input rather than the whole balance.
  }

  /// @inheritdoc IFPCFunder
  function setMinAztecPerBold(uint256 _rate) external override(IFPCFunder) onlyOwner {
    $minAztecPerBold = _rate;
    emit MinAztecPerBoldSet(_rate);
  }

  /// @inheritdoc IFPCFunder
  function currentBountyBps() public view override(IFPCFunder) returns (uint256) {
    uint256 dt = block.timestamp - $lastCallTimestamp;
    uint256 ramped = BOUNTY_FLOOR_BPS + ((BOUNTY_CAP_BPS - BOUNTY_FLOOR_BPS) * dt) / BOUNTY_RAMP_SECONDS;
    return Math.min(ramped, BOUNTY_CAP_BPS);
  }

  /// @inheritdoc IFPCFunder
  function getBounty() public view override(IFPCFunder) returns (uint256) {
    return (BOLD.balanceOf(address(this)) * currentBountyBps()) / 10_000;
  }

  /// @inheritdoc IFPCFunder
  function swapToFeeJuiceAndDeposit(SwapArgs calldata _args)
    external
    override(IFPCFunder)
    nonReentrant
    returns (uint256 bounty, uint256 aztecOut)
  {
    // The route is caller-supplied and each PathKey carries an arbitrary `hooks` address, so untrusted code can
    // run inside `ROUTER.execute`. `nonReentrant` plus per-call (never standing) approvals bound that surface;
    // the owner rate floor below bounds the value a hostile route can extract. Effects precede interactions.
    require($minAztecPerBold > 0, Errors.FPCFunder__RateUnset());

    // Fail-fast checks first: a front-run caller reverts here for a few thousand gas, before any expensive work.
    require(_args.path.length > 0, Errors.FPCFunder__EmptyPath());
    uint256 balance = BOLD.balanceOf(address(this));
    require(balance > 0, Errors.FPCFunder__EmptyPool());
    bounty = (balance * currentBountyBps()) / 10_000;
    require(bounty >= _args.minBounty, Errors.FPCFunder__BountyBelowMin(bounty, _args.minBounty));

    uint256 swappedIn = balance - bounty;
    // The caller picks the output floor, but a sandwiching caller must still clear the owner-anchored rate.
    // `$minAztecPerBold` is AZTEC base units out per 1e18 BOLD in; the owner must scale it to AZTEC's decimals.
    uint256 floor = (swappedIn * $minAztecPerBold) / 1e18;
    require(_args.amountOutMinimum >= floor, Errors.FPCFunder__OutputBelowFloor(_args.amountOutMinimum, floor));
    require(swappedIn <= type(uint128).max, Errors.FPCFunder__BalanceTooLarge());

    // Effects before interactions: reset the ramp, then pay the caller.
    $lastCallTimestamp = block.timestamp;
    BOLD.safeTransfer(msg.sender, bounty);

    // Per-call approval for exactly the input; SETTLE_ALL pulls `swappedIn`, leaving the allowance back at zero.
    BOLD.forceApprove(address(ROUTER), swappedIn);
    uint256 aztecBefore = AZTEC.balanceOf(address(this));
    ROUTER.execute(
      abi.encodePacked(COMMAND_V4_SWAP),
      _buildSwapInputs(uint128(swappedIn), _args),
      block.timestamp + DEADLINE_WINDOW_SECONDS
    );
    aztecOut = AZTEC.balanceOf(address(this)) - aztecBefore;

    AZTEC.forceApprove(address(FEE_JUICE_PORTAL), aztecOut);
    (, uint256 messageIndex) =
      FEE_JUICE_PORTAL.depositToAztecPublic(L2_FPC, aztecOut, OxideConstants.PORTAL_CONSTANT_SECRET_HASH);

    emit SwapAndDeposit(msg.sender, bounty, swappedIn, aztecOut, messageIndex);
  }

  /// @dev Build the UniversalRouter `inputs` for a single V4_SWAP command from the caller's route. The action
  ///      stream is fixed (`SWAP_EXACT_IN`, `SETTLE_ALL`, `TAKE_ALL`), so callers cannot inject router actions.
  ///      `TAKE_ALL` pays the router's locker, which is this contract. Per-hop price limits are disabled (zeros);
  ///      protection is the overall `amountOutMinimum`, anchored by `$minAztecPerBold`.
  function _buildSwapInputs(uint128 _amountIn, SwapArgs calldata _args) internal view returns (bytes[] memory inputs) {
    ExactInputParams memory swapParams = ExactInputParams({
      currencyIn: Currency.wrap(address(BOLD)),
      path: _args.path,
      minHopPriceX36: new uint256[](_args.path.length),
      amountIn: _amountIn,
      amountOutMinimum: _args.amountOutMinimum
    });

    bytes memory actions = abi.encodePacked(Actions.SWAP_EXACT_IN, Actions.SETTLE_ALL, Actions.TAKE_ALL);
    bytes[] memory params = new bytes[](3);
    params[0] = abi.encode(swapParams);
    params[1] = abi.encode(Currency.wrap(address(BOLD)), uint256(_amountIn));
    params[2] = abi.encode(Currency.wrap(address(AZTEC)), uint256(_args.amountOutMinimum));

    inputs = new bytes[](1);
    inputs[0] = abi.encode(actions, params);
  }
}
