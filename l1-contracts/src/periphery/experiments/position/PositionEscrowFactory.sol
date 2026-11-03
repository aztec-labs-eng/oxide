// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {IERC4626} from "@oz/interfaces/IERC4626.sol";
import {IERC20 as EscrowToken} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {EscrowFactoryBase} from "@periphery/EscrowFactoryBase.sol";
import {Conversion, Direction, PositionRoute} from "@periphery/experiments/position/PositionTypes.sol";
import {PositionEscrow} from "@periphery/experiments/position/PositionEscrow.sol";

contract PositionEscrowFactory is EscrowFactoryBase {
  IERC20 public immutable MAIN_ASSET;
  IERC4626 public immutable VAULT;
  Conversion public immutable CONVERSION;
  IOxidePortal public immutable MAIN_PORTAL;
  IOxidePortal public immutable POSITION_PORTAL;

  constructor(PositionRoute memory _route, IOxidePortal _mainPortal, IOxidePortal _positionPortal)
    EscrowFactoryBase(address(new PositionEscrow(_route, _mainPortal, _positionPortal)))
  {
    MAIN_ASSET = _route.mainAsset;
    VAULT = _route.vault;
    CONVERSION = _route.conversion;
    MAIN_PORTAL = _mainPortal;
    POSITION_PORTAL = _positionPortal;
  }

  function deployAndExecute(PositionEscrow.Args calldata _args) external returns (address escrow) {
    return _deployAndExecute(abi.encode(_args), EscrowToken(address(fundingAsset(_args.direction))), _args.relayerTip);
  }

  function deploy(PositionEscrow.Args calldata _args) external returns (address escrow) {
    return _deploy(abi.encode(_args));
  }

  function predictEscrowAddress(PositionEscrow.Args calldata _args) external view returns (address) {
    return _predictEscrowAddress(abi.encode(_args));
  }

  function fundingAsset(Direction _direction) public view returns (IERC20) {
    return _direction == Direction.In ? MAIN_ASSET : IERC20(address(VAULT));
  }
}
