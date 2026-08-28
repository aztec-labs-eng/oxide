// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {SafeERC20} from "@oz/token/ERC20/utils/SafeERC20.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {IWithdrawalExecutor} from "@core/interfaces/IWithdrawalExecutor.sol";
import {Errors} from "@periphery/Errors.sol";
import {IPlainWithdrawalSubsidyManager} from "@periphery/interfaces/IPlainWithdrawalSubsidyManager.sol";

/// @notice Pays a committed recipient and relayer tip for one Portal withdrawal.
/// @dev The Portal transfers the current withdrawal amount before it calls this contract.
contract PlainWithdrawalExecutor is IWithdrawalExecutor {
  using SafeERC20 for IERC20;

  address public immutable PORTAL;
  IERC20 public immutable ASSET;

  constructor(IOxidePortal _portal) {
    require(address(_portal).code.length > 0, Errors.PlainWithdrawalExecutor__InvalidPortal());

    IERC20 asset = _portal.UNDERLYING();
    require(address(asset).code.length > 0, Errors.PlainWithdrawalExecutor__InvalidAsset());

    PORTAL = address(_portal);
    ASSET = asset;
  }

  /// @inheritdoc IWithdrawalExecutor
  function execute(IERC20 _asset, uint256 _amount, bytes calldata _userPayload, bytes calldata _relayerPayload)
    external
    override
  {
    require(msg.sender == PORTAL, Errors.PlainWithdrawalExecutor__UnauthorizedCaller(msg.sender));
    require(_asset == ASSET, Errors.PlainWithdrawalExecutor__WrongAsset(address(_asset)));
    require(_userPayload.length == 64, Errors.PlainWithdrawalExecutor__InvalidUserPayloadLength(_userPayload.length));
    require(
      _relayerPayload.length == 64, Errors.PlainWithdrawalExecutor__InvalidRelayerPayloadLength(_relayerPayload.length)
    );

    (address recipient, uint256 relayerTip) = abi.decode(_userPayload, (address, uint256));
    (address tipRecipient, address subsidyManager) = abi.decode(_relayerPayload, (address, address));

    require(recipient != address(0), Errors.PlainWithdrawalExecutor__ZeroRecipient());
    require(relayerTip <= _amount, Errors.PlainWithdrawalExecutor__TipExceedsAmount(relayerTip, _amount));
    require(
      tipRecipient != address(0) || (relayerTip == 0 && subsidyManager == address(0)),
      Errors.PlainWithdrawalExecutor__MissingTipRecipient()
    );

    if (subsidyManager != address(0)) {
      IPlainWithdrawalSubsidyManager manager = IPlainWithdrawalSubsidyManager(subsidyManager);
      require(subsidyManager.code.length > 0, Errors.PlainWithdrawalExecutor__InvalidSubsidyManager());
      require(manager.PORTAL() == PORTAL, Errors.PlainWithdrawalExecutor__SubsidyManagerWrongPortal());
      require(manager.EXECUTOR() == address(this), Errors.PlainWithdrawalExecutor__SubsidyManagerWrongExecutor());
      require(manager.TOKEN() == ASSET, Errors.PlainWithdrawalExecutor__SubsidyManagerWrongToken());
      manager.claimPlainWithdrawalSubsidy(tipRecipient);
    }

    if (relayerTip > 0) {
      ASSET.safeTransfer(tipRecipient, relayerTip);
    }
    uint256 recipientAmount = _amount - relayerTip;
    if (recipientAmount > 0) {
      ASSET.safeTransfer(recipient, recipientAmount);
    }
  }
}
