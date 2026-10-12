// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {IERC20 as EscrowToken} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {EscrowFactoryBase} from "@periphery/EscrowFactoryBase.sol";
import {StakeRoute, STAKE_ROUTE_UNSTAKE} from "@periphery/experiments/stake/StakeTypes.sol";
import {StakeEscrow} from "@periphery/experiments/stake/StakeEscrow.sol";

contract StakeEscrowFactory is EscrowFactoryBase {
  IERC20 public immutable ASSET;
  IERC20 public immutable SHARES;

  constructor(StakeRoute memory _route)
    EscrowFactoryBase(EscrowToken(address(_route.dai)), address(new StakeEscrow(_route)))
  {
    ASSET = IERC20(_route.vault.asset());
    SHARES = IERC20(address(_route.vault));
  }

  function deployAndExecute(StakeEscrow.Args calldata _args) external returns (address escrow) {
    bytes memory encodedArgs = abi.encode(_args);
    escrow = _predictEscrowAddress(encodedArgs);
    if (!_holdsSomethingToMove(_args, escrow)) {
      return escrow;
    }

    _deploy(encodedArgs);
    StakeEscrow(escrow).execute(msg.sender);
    emit EscrowExecuted(escrow, msg.sender);
  }

  function deploy(StakeEscrow.Args calldata _args) external returns (address escrow) {
    return _deploy(abi.encode(_args));
  }

  function predictEscrowAddress(StakeEscrow.Args calldata _args) external view returns (address) {
    return _predictEscrowAddress(abi.encode(_args));
  }

  function _holdsSomethingToMove(StakeEscrow.Args calldata _args, address _escrow) private view returns (bool) {
    if (DAI.balanceOf(_escrow) > _args.relayerTip) {
      return true;
    }
    return _args.route == STAKE_ROUTE_UNSTAKE && (SHARES.balanceOf(_escrow) > 0 || ASSET.balanceOf(_escrow) > 0);
  }
}
