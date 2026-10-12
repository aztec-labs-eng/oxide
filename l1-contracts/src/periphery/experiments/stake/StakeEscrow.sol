// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {IERC4626} from "@oz/interfaces/IERC4626.sol";
import {SafeERC20} from "@oz/token/ERC20/utils/SafeERC20.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {EscrowBase} from "@periphery/EscrowBase.sol";
import {IStakeSwapper} from "@periphery/experiments/stake/interfaces/IStakeSwapper.sol";
import {StakeRoute, STAKE_ROUTE_STAKE, STAKE_ROUTE_UNSTAKE} from "@periphery/experiments/stake/StakeTypes.sol";
import {StakeErrors} from "@periphery/experiments/stake/StakeErrors.sol";

contract StakeEscrow is EscrowBase {
  using SafeERC20 for IERC20;

  struct Args {
    uint8 route;
    address receiver;
    bytes32 recipientCommitment;
    uint256 minOut;
    bytes32 recoveryCommitment;
    uint256 relayerTip;
    bytes32 nonce;
  }

  uint8 public constant ROUTE_STAKE = STAKE_ROUTE_STAKE;
  uint8 public constant ROUTE_UNSTAKE = STAKE_ROUTE_UNSTAKE;

  IERC20 public immutable DAI;
  IERC20 public immutable ASSET;
  IERC4626 public immutable VAULT;
  IStakeSwapper public immutable BUY_SWAPPER;
  IStakeSwapper public immutable SELL_SWAPPER;
  IOxidePortal public immutable DAI_PORTAL;

  event StakeEscrowStaked(address indexed receiver, address indexed tipRecipient, uint256 daiAmount, uint256 shares);
  event StakeEscrowUnstaked(bytes32 indexed recipientCommitment, address indexed tipRecipient, uint256 daiAmount);

  constructor(StakeRoute memory _route) {
    require(address(_route.dai) != address(0), StakeErrors.StakeEscrow__ZeroStakeRoute());
    require(address(_route.vault) != address(0), StakeErrors.StakeEscrow__ZeroStakeRoute());
    require(address(_route.buySwapper) != address(0), StakeErrors.StakeEscrow__ZeroStakeRoute());
    require(address(_route.sellSwapper) != address(0), StakeErrors.StakeEscrow__ZeroStakeRoute());
    require(address(_route.daiPortal) != address(0), StakeErrors.StakeEscrow__ZeroStakeRoute());

    address asset = _route.vault.asset();
    require(
      address(_route.daiPortal.UNDERLYING()) == address(_route.dai), StakeErrors.StakeEscrow__PortalUnderlyingMismatch()
    );
    require(
      _route.buySwapper.TOKEN_IN() == _route.dai && address(_route.buySwapper.TOKEN_OUT()) == asset,
      StakeErrors.StakeEscrow__BuySwapperMismatch()
    );
    require(
      address(_route.sellSwapper.TOKEN_IN()) == asset && _route.sellSwapper.TOKEN_OUT() == _route.dai,
      StakeErrors.StakeEscrow__SellSwapperMismatch()
    );

    DAI = _route.dai;
    ASSET = IERC20(asset);
    VAULT = _route.vault;
    BUY_SWAPPER = _route.buySwapper;
    SELL_SWAPPER = _route.sellSwapper;
    DAI_PORTAL = _route.daiPortal;
  }

  function route() external view returns (uint8) {
    return _args().route;
  }

  function receiver() external view returns (address) {
    return _args().receiver;
  }

  function recipientCommitment() external view returns (bytes32) {
    return _args().recipientCommitment;
  }

  function minOut() external view returns (uint256) {
    return _args().minOut;
  }

  function relayerTip() external view returns (uint256) {
    return _args().relayerTip;
  }

  function nonce() external view returns (bytes32) {
    return _args().nonce;
  }

  function execute(address _tipRecipient) external override onlyFactory {
    Args memory args = _args();
    if (args.route == ROUTE_STAKE) {
      _stake(args, _tipRecipient);
    } else if (args.route == ROUTE_UNSTAKE) {
      _unstake(args, _tipRecipient);
    } else {
      revert StakeErrors.StakeEscrow__UnknownRoute(args.route);
    }
  }

  function _stake(Args memory _escrowArgs, address _tipRecipient) private {
    uint256 daiAmount = _payTip(_escrowArgs.relayerTip, _tipRecipient);

    DAI.safeTransfer(address(BUY_SWAPPER), daiAmount);
    uint256 assets = BUY_SWAPPER.swap(daiAmount, 0, address(this));

    ASSET.forceApprove(address(VAULT), assets);
    uint256 shares = VAULT.deposit(assets, _escrowArgs.receiver);
    require(shares >= _escrowArgs.minOut, StakeErrors.StakeEscrow__InsufficientSharesOut(shares, _escrowArgs.minOut));

    emit StakeEscrowStaked(_escrowArgs.receiver, _tipRecipient, daiAmount, shares);
  }

  function _unstake(Args memory _escrowArgs, address _tipRecipient) private {
    uint256 shares = IERC20(address(VAULT)).balanceOf(address(this));
    if (shares > 0) {
      VAULT.redeem(shares, address(this), address(this));
    }

    uint256 assets = ASSET.balanceOf(address(this));
    if (assets > 0) {
      ASSET.safeTransfer(address(SELL_SWAPPER), assets);
      SELL_SWAPPER.swap(assets, 0, address(this));
    }

    uint256 daiAmount = _payTip(_escrowArgs.relayerTip, _tipRecipient);
    require(daiAmount >= _escrowArgs.minOut, StakeErrors.StakeEscrow__InsufficientDaiOut(daiAmount, _escrowArgs.minOut));

    DAI.forceApprove(address(DAI_PORTAL), daiAmount);
    DAI_PORTAL.deposit(_escrowArgs.recipientCommitment, daiAmount);

    emit StakeEscrowUnstaked(_escrowArgs.recipientCommitment, _tipRecipient, daiAmount);
  }

  function _payTip(uint256 _relayerTip, address _tipRecipient) private returns (uint256 remaining) {
    uint256 balance = DAI.balanceOf(address(this));
    require(balance > _relayerTip, StakeErrors.StakeEscrow__NothingToMove());
    remaining = balance - _relayerTip;
    if (_relayerTip > 0) {
      DAI.safeTransfer(_tipRecipient, _relayerTip);
    }
  }

  function _recoveryCommitment() internal view override returns (bytes32) {
    return _args().recoveryCommitment;
  }

  function _args() private view returns (Args memory) {
    return abi.decode(_cloneArgs(), (Args));
  }
}
