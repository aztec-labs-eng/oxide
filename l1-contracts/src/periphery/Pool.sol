// SPDX-License-Identifier: Apache-2.0
// Copyright 2025 Aztec Labs.
pragma solidity >=0.8.27;

import {IRollup} from "@aztec/core/interfaces/IRollup.sol";
import {IOutbox} from "@aztec/core/interfaces/messagebridge/IOutbox.sol";
import {Ownable} from "@oz/access/Ownable.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {SafeERC20} from "@oz/token/ERC20/utils/SafeERC20.sol";
import {IDepositPool} from "./interfaces/IDepositPool.sol";
import {IDepositFeeStore} from "./interfaces/IDepositFeeStore.sol";
import {ICurve3Pool} from "./interfaces/ICurve3Pool.sol";
import {ITippedPortal} from "@core/interfaces/ITippedPortal.sol";
import {IOxidePortalDeposit} from "@core/interfaces/IOxidePortalDeposit.sol";
import {Errors} from "@periphery/Errors.sol";
import {AccountRegistry} from "@periphery/AccountRegistry.sol";
import {IResolver} from "./interfaces/IResolver.sol";

// Tokens of the mainnet swap route (also priced by `DepositSubsidyManager`): USDC and USDT each swap to DAI in a
// single hop through the Curve 3pool, which holds all three tokens.
IERC20 constant DAI = IERC20(0x6B175474E89094C44Da98b954EedeAC495271d0F);
IERC20 constant USDC = IERC20(0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48);
IERC20 constant USDT = IERC20(0xdAC17F958D2ee523a2206206994597C13D831ec7);

/// @notice Relays registry-deployed SIPA deposits into one registered Portal.
contract Pool is Ownable, IDepositPool {
  using SafeERC20 for IERC20;

  IRollup public immutable ROLLUP;
  IOutbox public immutable OUTBOX;

  /// @notice Version of the `ROLLUP` from above.
  uint256 public immutable ROLLUP_VERSION;

  /// @notice The registry whose latest resolution module authenticates SIPA clones; the Pool asks that
  ///         module whether a `relayedDeposit` caller is one.
  address public immutable ACCOUNT_REGISTRY;

  // ##### SWAP RELATED CONSTANTS #####
  ICurve3Pool public constant THREE_POOL = ICurve3Pool(0xbEbc44782C7dB0a1A60Cb6fe97d0b483032FF1C7);

  int128 internal constant POOL3_DAI_IDX = 0;
  int128 internal constant POOL3_USDC_IDX = 1;
  int128 internal constant POOL3_USDT_IDX = 2;

  uint256 internal constant MAINNET_CHAIN_ID = 1;
  // ##################################

  /// @notice The single Portal this Pool serves, set once via `registerPortal`.
  ITippedPortal public $portal;
  /// @notice Underlying ERC20 of `$portal`.
  IERC20 public $token;

  constructor(IRollup _rollup, address _owner, address _accountRegistry) Ownable(_owner) {
    require(_accountRegistry != address(0), Errors.Pool__MissingAccountRegistry());
    ROLLUP = _rollup;
    OUTBOX = _rollup.getOutbox();
    ROLLUP_VERSION = _rollup.getVersion();
    ACCOUNT_REGISTRY = _accountRegistry;

    if (block.chainid == MAINNET_CHAIN_ID) {
      USDC.forceApprove(address(THREE_POOL), type(uint256).max);
      USDT.forceApprove(address(THREE_POOL), type(uint256).max);
    }
  }

  // ─── registration ───

  /**
   * @notice Bind the Pool's single Portal so processors and provers can target it. One-shot:
   *         reverts if a Portal is already registered, if the Portal points at a different Pool,
   *         or if it claims the zero token.
   */
  function registerPortal(ITippedPortal _portal) external onlyOwner {
    IERC20 token = _portal.UNDERLYING();
    require(address(token) != address(0), Errors.Pool__InvalidToken());
    require(address($portal) == address(0), Errors.Pool__PortalAlreadyRegistered());
    require(_portal.POOL() == address(this), Errors.Pool__WrongRewardPool());

    $portal = _portal;
    $token = token;

    // Portal pulls deposits from the Pool via transferFrom; approve once here instead of per deposit.
    token.forceApprove(address(_portal), type(uint256).max);
  }

  // ─── deposit flow ───

  /// @inheritdoc IDepositPool
  function rollupVersion() external view override returns (uint256) {
    return ROLLUP_VERSION;
  }

  /// @inheritdoc IDepositPool
  function relayedDeposit(
    address sentToken,
    address relayer,
    uint256 amount,
    bytes32 recipientCommitment,
    address depositFeeStore
  ) external override returns (bytes32 key, uint256 index, uint256 creditedAmount) {
    _requireSIPACaller();
    require(depositFeeStore != address(0), Errors.Pool__MissingDepositFeeStore());

    (IOxidePortalDeposit portal, IERC20 depositToken, uint256 depositAmount) =
      _pullDepositAndResolvePortal(IERC20(sentToken), amount);

    uint256 fee = IDepositFeeStore(depositFeeStore).depositFee(depositToken);
    require(depositAmount > fee, Errors.Pool__DepositBelowFee(depositAmount, fee));

    (key, index, creditedAmount) = portal.deposit(recipientCommitment, depositAmount - fee);

    if (fee > 0) {
      depositToken.safeTransfer(relayer, fee);
    }
  }

  /**
   * Rejects any caller other than a factory-deployed SIPA clone of a blessed intent implementation. The registry's
   * latest resolution module owns the re-derivation over its blessed set, so a new intent is a new module
   * plus a registry re-point — no Pool change.
   */
  function _requireSIPACaller() private view {
    IResolver resolver = IResolver(AccountRegistry(ACCOUNT_REGISTRY).latestResolver());
    require(resolver.isSIPA(msg.sender), Errors.Pool__CallerNotSIPA(msg.sender));
  }

  /**
   * @notice Pull `_amount` of `_tokenIn` from the caller and resolve the deposit into the Pool's Portal. The
   *         Portal's own token is held here for the Portal to pull; on mainnet, USDC/USDT is swapped into DAI
   *         when the Portal's token is DAI.
   */
  function _pullDepositAndResolvePortal(IERC20 _tokenIn, uint256 _amount)
    internal
    returns (IOxidePortalDeposit portal, IERC20 depositToken, uint256 depositAmount)
  {
    portal = IOxidePortalDeposit(address($portal));
    require(address(portal) != address(0), Errors.Pool__PortalNotRegistered());
    if (_tokenIn == $token) {
      _tokenIn.safeTransferFrom(msg.sender, address(this), _amount);
      return (portal, _tokenIn, _amount);
    }

    // The Portal does not take _tokenIn directly, so we check if we are dealing with USDC or USDT on mainnet with
    // a DAI Portal and if yes we swap to DAI.
    require(
      block.chainid == MAINNET_CHAIN_ID && (address(_tokenIn) == address(USDC) || address(_tokenIn) == address(USDT))
        && $token == DAI,
      Errors.Pool__NoPortalForToken(address(_tokenIn))
    );
    depositToken = DAI;
    _tokenIn.safeTransferFrom(msg.sender, address(this), _amount);
    depositAmount = _swapToDai(_tokenIn, _amount);
  }

  /**
   * @notice Swap this contract's `_amountIn` of USDC/USDT into DAI through the pinned Curve 3pool.
   *
   * @dev    The swap carries no min-out: sandwiching is not much of a concern here as we have low deposit caps and
   *         when the deposit caps are to be removed it is expected that the swap here will be dropped as we will
   *         support more than 1 underlying asset.
   *         The 3pool returns nothing so the output is read as a balance delta. Reading the whole balance instead
   *         would let anyone brick the route by donating DAI: the donation would ride along into every swap and push
   *         the deposit over the cap.
   */
  function _swapToDai(IERC20 _tokenIn, uint256 _amountIn) internal returns (uint256) {
    int128 idxIn = address(_tokenIn) == address(USDC) ? POOL3_USDC_IDX : POOL3_USDT_IDX;
    uint256 daiBefore = DAI.balanceOf(address(this));
    THREE_POOL.exchange(idxIn, POOL3_DAI_IDX, _amountIn, 0);
    return DAI.balanceOf(address(this)) - daiBefore;
  }
}
