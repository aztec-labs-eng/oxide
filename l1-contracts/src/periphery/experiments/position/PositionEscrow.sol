// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {IERC4626} from "@oz/interfaces/IERC4626.sol";
import {SafeERC20} from "@oz/token/ERC20/utils/SafeERC20.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {EscrowBase} from "@periphery/EscrowBase.sol";
import {IDaiUsds} from "@periphery/interfaces/IDaiUsds.sol";
import {Conversion, Direction, PositionRoute} from "@periphery/experiments/position/PositionTypes.sol";
import {PositionErrors} from "@periphery/experiments/position/PositionErrors.sol";

contract PositionEscrow is EscrowBase {
  using SafeERC20 for IERC20;

  struct Args {
    Direction direction;
    bytes32 recipientCommitment;
    bytes32 recoveryCommitment;
    uint256 relayerTip;
    bytes32 nonce;
  }

  IERC20 public immutable MAIN_ASSET;
  IERC4626 public immutable VAULT;
  IERC20 public immutable VAULT_ASSET;
  Conversion public immutable CONVERSION;
  address public immutable CONVERTER;

  IOxidePortal public immutable MAIN_PORTAL;
  IOxidePortal public immutable POSITION_PORTAL;

  event PositionEscrowExecuted(
    Direction indexed direction, address indexed tipRecipient, uint256 amount, uint256 deposited
  );

  constructor(PositionRoute memory _route, IOxidePortal _mainPortal, IOxidePortal _positionPortal) {
    require(address(_route.mainAsset) != address(0), PositionErrors.PositionEscrow__ZeroRoute());
    require(address(_route.vault) != address(0), PositionErrors.PositionEscrow__ZeroRoute());
    require(
      address(_mainPortal.UNDERLYING()) == address(_route.mainAsset),
      PositionErrors.PositionEscrow__MainPortalUnderlyingMismatch()
    );
    require(
      address(_positionPortal.UNDERLYING()) == address(_route.vault),
      PositionErrors.PositionEscrow__PositionPortalUnderlyingMismatch()
    );

    IERC20 vaultAsset = IERC20(_route.vault.asset());
    if (_route.conversion == Conversion.None) {
      require(_route.converter == address(0), PositionErrors.PositionEscrow__ConverterMismatch());
      require(vaultAsset == _route.mainAsset, PositionErrors.PositionEscrow__VaultAssetMismatch());
    } else if (_route.conversion == Conversion.DaiUsds) {
      require(_route.converter != address(0), PositionErrors.PositionEscrow__ConverterMismatch());
      IDaiUsds daiUsds = IDaiUsds(_route.converter);
      require(daiUsds.dai() == address(_route.mainAsset), PositionErrors.PositionEscrow__ConverterMismatch());
      require(daiUsds.usds() == address(vaultAsset), PositionErrors.PositionEscrow__VaultAssetMismatch());
    } else {
      revert PositionErrors.PositionEscrow__UnsupportedConversion(_route.conversion);
    }

    MAIN_ASSET = _route.mainAsset;
    VAULT = _route.vault;
    VAULT_ASSET = vaultAsset;
    CONVERSION = _route.conversion;
    CONVERTER = _route.converter;
    MAIN_PORTAL = _mainPortal;
    POSITION_PORTAL = _positionPortal;
  }

  function direction() external view returns (Direction) {
    return _args().direction;
  }

  function recipientCommitment() external view returns (bytes32) {
    return _args().recipientCommitment;
  }

  function relayerTip() external view returns (uint256) {
    return _args().relayerTip;
  }

  function nonce() external view returns (bytes32) {
    return _args().nonce;
  }

  function execute(address _tipRecipient) external override onlyFactory {
    Args memory args = _args();
    if (args.direction == Direction.In) {
      _moveIn(args, _tipRecipient);
    } else {
      _moveOut(args, _tipRecipient);
    }
  }

  function _moveIn(Args memory _escrowArgs, address _tipRecipient) private {
    uint256 amount = _payTip(MAIN_ASSET, _escrowArgs.relayerTip, _tipRecipient);
    uint256 assets = _toVaultAsset(amount);

    VAULT_ASSET.forceApprove(address(VAULT), assets);
    uint256 shares = VAULT.deposit(assets, address(this));
    IERC20(address(VAULT)).forceApprove(address(POSITION_PORTAL), shares);
    POSITION_PORTAL.deposit(_escrowArgs.recipientCommitment, shares);

    emit PositionEscrowExecuted(Direction.In, _tipRecipient, amount, shares);
  }

  function _moveOut(Args memory _escrowArgs, address _tipRecipient) private {
    uint256 shares = _payTip(IERC20(address(VAULT)), _escrowArgs.relayerTip, _tipRecipient);
    uint256 assets = VAULT.redeem(shares, address(this), address(this));
    uint256 amount = _toMainAsset(assets);
    MAIN_ASSET.forceApprove(address(MAIN_PORTAL), amount);
    MAIN_PORTAL.deposit(_escrowArgs.recipientCommitment, amount);

    emit PositionEscrowExecuted(Direction.Out, _tipRecipient, shares, amount);
  }

  function _payTip(IERC20 _token, uint256 _tip, address _tipRecipient) private returns (uint256 rest) {
    uint256 balance = _token.balanceOf(address(this));
    require(balance > _tip, PositionErrors.PositionEscrow__NothingToMove());
    if (_tip > 0) {
      _token.safeTransfer(_tipRecipient, _tip);
    }
    return balance - _tip;
  }

  function _toVaultAsset(uint256 _amount) private returns (uint256) {
    if (CONVERSION == Conversion.None) {
      return _amount;
    }
    if (CONVERSION == Conversion.DaiUsds) {
      MAIN_ASSET.forceApprove(CONVERTER, _amount);
      IDaiUsds(CONVERTER).daiToUsds(address(this), _amount);
      return _amount;
    }
    revert PositionErrors.PositionEscrow__UnsupportedConversion(CONVERSION);
  }

  function _toMainAsset(uint256 _assets) private returns (uint256) {
    if (CONVERSION == Conversion.None) {
      return _assets;
    }
    if (CONVERSION == Conversion.DaiUsds) {
      VAULT_ASSET.forceApprove(CONVERTER, _assets);
      IDaiUsds(CONVERTER).usdsToDai(address(this), _assets);
      return _assets;
    }
    revert PositionErrors.PositionEscrow__UnsupportedConversion(CONVERSION);
  }

  function _recoveryCommitment() internal view override returns (bytes32) {
    return _args().recoveryCommitment;
  }

  function _args() private view returns (Args memory) {
    return abi.decode(_cloneArgs(), (Args));
  }
}
