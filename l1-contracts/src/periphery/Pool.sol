// SPDX-License-Identifier: Apache-2.0
// Copyright 2025 Aztec Labs.
pragma solidity >=0.8.27;

import {IRollup} from "@aztec/core/interfaces/IRollup.sol";
import {IOutbox} from "@aztec/core/interfaces/messagebridge/IOutbox.sol";
import {Ownable} from "@oz/access/Ownable.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {SafeERC20} from "@oz/token/ERC20/utils/SafeERC20.sol";
import {IDepositSubsidyManager} from "./interfaces/IDepositSubsidyManager.sol";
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

/**
 * @title Pool
 * @notice Atlatl deposit Pool. Permissionless entry point that forwards a relayed deposit into the
 *         Portal that escrows the deposited token.
 *
 *         One Portal per underlying ERC20 — governance registers each Portal before deposits can
 *         target it, and the Pool refuses double-registration so two Portals can't claim the same
 *         token's escrow.
 *
 *         On Ethereum mainnet `relayedDeposit` also accepts USDC and USDT, swapping them into DAI through
 *         the hardcoded Curve 3pool before depositing. On every other chain only tokens with a registered Portal
 *         can deposit.
 *
 * @dev    Transitional: the Portal owns prover claims and first-prover capture now. A later change
 *         replaces this multi-portal registry with a single-portal deposit gateway.
 */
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

  /// @notice At most one Portal per token.
  mapping(IERC20 token => ITippedPortal portal) public $portalFor;
  mapping(ITippedPortal portal => IERC20 token) public $tokenOf;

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
   * @notice Bind `_portal` to its underlying ERC20 so processors and provers can target it
   *         through this Pool. Reverts if the Portal claims the zero token or shares a token with
   *         an already-registered Portal.
   */
  function registerPortal(ITippedPortal _portal) external onlyOwner {
    IERC20 token = _portal.UNDERLYING();
    require(address(token) != address(0), Errors.Pool__InvalidToken());
    require(address($portalFor[token]) == address(0), Errors.Pool__PortalAlreadyRegisteredForToken());

    $portalFor[token] = _portal;
    $tokenOf[_portal] = token;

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
    address subsidyManager,
    address depositFeeStore
  ) external override returns (bytes32 key, uint256 index, uint256 creditedAmount) {
    // Require the caller to be a SIPA contract to prevent farm attack on the DepositSubsidy (see DepositSubsidy.sol
    // for more details).
    _requireSIPACaller();
    require(subsidyManager != address(0), Errors.Pool__MissingSubsidyManager());
    require(depositFeeStore != address(0), Errors.Pool__MissingDepositFeeStore());

    IERC20 depositToken;
    uint256 fee;
    {
      IOxidePortalDeposit portal;
      uint256 depositAmount;
      (portal, depositToken, depositAmount) = _pullDepositAndResolvePortal(IERC20(sentToken), amount);

      fee = IDepositFeeStore(depositFeeStore).depositFee(depositToken);
      require(depositAmount > fee, Errors.Pool__DepositBelowFee(depositAmount, fee));

      (key, index, creditedAmount) = portal.deposit(recipientCommitment, depositAmount - fee);
    }

    _rewardRelayer(subsidyManager, IERC20(sentToken), depositToken, fee, relayer);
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
   * @notice Pull `_amount` of `_tokenIn` from the caller and resolve the Portal it lands in. A token with its own
   *         Portal is held here for the Portal to pull; on mainnet USDC/USDT without one is swapped into DAI.
   */
  function _pullDepositAndResolvePortal(IERC20 _tokenIn, uint256 _amount)
    internal
    returns (IOxidePortalDeposit portal, IERC20 depositToken, uint256 depositAmount)
  {
    portal = IOxidePortalDeposit(address($portalFor[_tokenIn]));
    if (address(portal) != address(0)) {
      _tokenIn.safeTransferFrom(msg.sender, address(this), _amount);
      return (portal, _tokenIn, _amount);
    }

    // There is no supported portal for the _tokenIn so we check if we are dealing with USDC or USDT on mainnet and
    // if yes we swap to DAI.
    require(
      block.chainid == MAINNET_CHAIN_ID && (address(_tokenIn) == address(USDC) || address(_tokenIn) == address(USDT)),
      Errors.Pool__NoPortalForToken(address(_tokenIn))
    );
    depositToken = DAI;
    portal = IOxidePortalDeposit(address($portalFor[DAI]));
    require(address(portal) != address(0), Errors.Pool__NoPortalForToken(address(DAI)));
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

  /**
   * @notice Pay the relayer the sender-funded fee plus the manager's subsidy, both in the portal token. The subsidy
   *         is quoted on the sent token so the manager can price the swap gas a route carries.
   */
  function _rewardRelayer(
    address _subsidyManager,
    IERC20 _sentToken,
    IERC20 _depositToken,
    uint256 _fee,
    address _relayer
  ) internal {
    uint256 subsidy = IDepositSubsidyManager(_subsidyManager)
      .depositSubsidy(address($portalFor[_depositToken]), _sentToken, _fee);
    if (_fee > 0) {
      _depositToken.safeTransfer(_relayer, _fee);
    }
    if (subsidy > 0) {
      IDepositSubsidyManager(_subsidyManager).release(_depositToken, subsidy, _relayer);
    }
  }
}
