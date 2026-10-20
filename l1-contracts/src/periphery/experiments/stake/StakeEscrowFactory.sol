// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {IERC20 as EscrowToken} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IEntryPoint, PackedUserOperation} from "@openzeppelin/contracts/interfaces/draft-IERC4337.sol";
import {ERC4337Utils} from "@openzeppelin/contracts/account/utils/draft-ERC4337Utils.sol";
import {EscrowFactoryBase} from "@periphery/EscrowFactoryBase.sol";
import {
  StakeRoute,
  STAKE_ROUTE_UNSTAKE,
  STAKE_ROUTE_FINISH,
  STAKE_ROUTE_PAID_CALL
} from "@periphery/experiments/stake/StakeTypes.sol";
import {StakeErrors} from "@periphery/experiments/stake/StakeErrors.sol";
import {StakeEscrow} from "@periphery/experiments/stake/StakeEscrow.sol";

contract StakeEscrowFactory is EscrowFactoryBase {
  IERC20 public immutable ASSET;
  IERC20 public immutable SHARES;
  IEntryPoint public immutable ENTRY_POINT;

  address private transient $currentLeg;
  address private transient $currentAccount;
  bool private transient $legConfirmed;

  event FinishRegistered(address indexed escrow, StakeEscrow.Args args);
  event LegRun(address indexed escrow, address indexed account, address tipRecipient);

  constructor(StakeRoute memory _route)
    EscrowFactoryBase(EscrowToken(address(_route.dai)), address(new StakeEscrow(_route)))
  {
    ASSET = IERC20(_route.vault.asset());
    SHARES = IERC20(address(_route.vault));
    ENTRY_POINT = ERC4337Utils.ENTRYPOINT_V08;
  }

  receive() external payable {}

  function deployAndExecute(StakeEscrow.Args calldata _args) external returns (address escrow) {
    require(_args.route != STAKE_ROUTE_PAID_CALL, StakeErrors.StakeEscrowFactory__RouteNeedsUserOp(_args.route));
    bytes memory encodedArgs = abi.encode(_args);
    escrow = _predictEscrowAddress(encodedArgs);
    if (!_holdsSomethingToMove(_args, escrow)) {
      return escrow;
    }

    _deploy(encodedArgs);
    StakeEscrow(escrow).execute(msg.sender);
    emit EscrowExecuted(escrow, msg.sender);
  }

  function runWithUserOp(PackedUserOperation calldata _op, StakeEscrow.Args calldata _args)
    external
    returns (address escrow)
  {
    require(
      _args.route == STAKE_ROUTE_UNSTAKE || _args.route == STAKE_ROUTE_PAID_CALL,
      StakeErrors.StakeEscrowFactory__RouteTakesNoUserOp(_args.route)
    );
    require(_op.sender == _args.receiver, StakeErrors.StakeEscrowFactory__WrongAccount(_op.sender, _args.receiver));
    require($currentLeg == address(0), StakeErrors.StakeEscrowFactory__LegInProgress());

    bytes memory encodedArgs = abi.encode(_args);
    escrow = _predictEscrowAddress(encodedArgs);

    $currentLeg = escrow;
    $currentAccount = _op.sender;
    PackedUserOperation[] memory ops = new PackedUserOperation[](1);
    ops[0] = _op;
    ENTRY_POINT.handleOps(ops, payable(address(this)));
    require($legConfirmed, StakeErrors.StakeEscrowFactory__LegNotConfirmed(escrow));
    $currentLeg = address(0);
    $currentAccount = address(0);
    $legConfirmed = false;

    _deploy(encodedArgs);
    StakeEscrow(escrow).execute(msg.sender);
    emit LegRun(escrow, _op.sender, msg.sender);
  }

  function confirmLeg(address _escrow) external {
    require(
      _escrow == $currentLeg && _escrow != address(0) && msg.sender == $currentAccount,
      StakeErrors.StakeEscrowFactory__NotCurrentLeg(_escrow, msg.sender)
    );
    $legConfirmed = true;
  }

  function registerFinish(StakeEscrow.Args calldata _args) external returns (address escrow) {
    require(_args.route == STAKE_ROUTE_FINISH, StakeErrors.StakeEscrowFactory__NotAFinishRoute(_args.route));
    escrow = _predictEscrowAddress(abi.encode(_args));
    emit FinishRegistered(escrow, _args);
  }

  function deploy(StakeEscrow.Args calldata _args) external returns (address escrow) {
    return _deploy(abi.encode(_args));
  }

  function predictEscrowAddress(StakeEscrow.Args calldata _args) external view returns (address) {
    return _predictEscrowAddress(abi.encode(_args));
  }

  function _holdsSomethingToMove(StakeEscrow.Args calldata _args, address _escrow) private view returns (bool) {
    if (_args.route == STAKE_ROUTE_FINISH) {
      return ASSET.balanceOf(_escrow) > 0;
    }
    if (DAI.balanceOf(_escrow) > _args.relayerTip) {
      return true;
    }
    return _args.route == STAKE_ROUTE_UNSTAKE && (SHARES.balanceOf(_escrow) > 0 || ASSET.balanceOf(_escrow) > 0);
  }
}
