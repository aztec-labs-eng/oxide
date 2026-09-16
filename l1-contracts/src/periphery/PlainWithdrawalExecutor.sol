// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {SafeERC20} from "@oz/token/ERC20/utils/SafeERC20.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {IWithdrawalExecutor} from "@core/interfaces/IWithdrawalExecutor.sol";
import {IWithdrawalSubsidy} from "@periphery/interfaces/IWithdrawalSubsidy.sol";
import {Errors} from "@periphery/Errors.sol";

contract PlainWithdrawalExecutor is IWithdrawalExecutor {
  using SafeERC20 for IERC20;

  uint256 internal constant USER_PAYLOAD_BYTES = 2 * 32;
  uint256 internal constant RELAYER_PAYLOAD_BYTES = 2 * 32;

  address public immutable PORTAL;
  IERC20 public immutable ASSET;

  constructor(address _portal) {
    require(_portal.code.length > 0, Errors.PlainWithdrawalExecutor__InvalidPortal());
    PORTAL = _portal;
    ASSET = IOxidePortal(_portal).UNDERLYING();
  }

  function execute(
    IWithdrawalExecutor.Flow _flow,
    uint256 _amount,
    bytes calldata _userPayload,
    bytes calldata _relayerPayload
  ) external {
    require(msg.sender == PORTAL, Errors.PlainWithdrawalExecutor__UnauthorizedCaller());
    require(_userPayload.length == USER_PAYLOAD_BYTES, Errors.PlainWithdrawalExecutor__InvalidUserPayload());
    require(_relayerPayload.length == RELAYER_PAYLOAD_BYTES, Errors.PlainWithdrawalExecutor__InvalidRelayerPayload());

    (address recipient, uint256 relayerTip) = _decodeUserPayload(_userPayload);
    (address tipRecipient, address subsidyManager) = _decodeRelayerPayload(_relayerPayload);
    require(recipient != address(0), Errors.PlainWithdrawalExecutor__ZeroRecipient());
    require(relayerTip <= _amount, Errors.PlainWithdrawalExecutor__RelayerTipExceedsAmount());
    require(
      tipRecipient != address(0) || (relayerTip == 0 && subsidyManager == address(0)),
      Errors.PlainWithdrawalExecutor__InvalidTipRecipient()
    );

    uint256 balanceBefore = ASSET.balanceOf(address(this));
    ASSET.safeTransfer(recipient, _amount - relayerTip);
    if (relayerTip > 0) {
      ASSET.safeTransfer(tipRecipient, relayerTip);
    }
    require(ASSET.balanceOf(address(this)) == balanceBefore - _amount, Errors.PlainWithdrawalExecutor__InvalidPayout());

    if (subsidyManager != address(0)) {
      IWithdrawalSubsidy(subsidyManager).paySubsidy(_flow, tipRecipient);
    }
  }

  function _decodeUserPayload(bytes calldata _payload) private pure returns (address recipient, uint256 relayerTip) {
    uint256 recipientWord;
    assembly {
      recipientWord := calldataload(_payload.offset)
      relayerTip := calldataload(add(_payload.offset, 32))
    }
    require(recipientWord == uint160(recipientWord), Errors.PlainWithdrawalExecutor__InvalidUserPayload());
    recipient = address(uint160(recipientWord));
  }

  function _decodeRelayerPayload(bytes calldata _payload)
    private
    pure
    returns (address tipRecipient, address subsidyManager)
  {
    uint256 tipRecipientWord;
    uint256 subsidyManagerWord;
    assembly {
      tipRecipientWord := calldataload(_payload.offset)
      subsidyManagerWord := calldataload(add(_payload.offset, 32))
    }
    require(
      tipRecipientWord == uint160(tipRecipientWord) && subsidyManagerWord == uint160(subsidyManagerWord),
      Errors.PlainWithdrawalExecutor__InvalidRelayerPayload()
    );
    tipRecipient = address(uint160(tipRecipientWord));
    subsidyManager = address(uint160(subsidyManagerWord));
  }
}
