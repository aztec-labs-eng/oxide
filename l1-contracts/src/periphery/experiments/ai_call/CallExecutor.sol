// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {SafeERC20} from "@oz/token/ERC20/utils/SafeERC20.sol";
import {SafeCast} from "@oz/utils/math/SafeCast.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {IExecutor} from "@core/interfaces/IExecutor.sol";

interface IPermit2Allowance {
  function approve(address _token, address _spender, uint160 _amount, uint48 _expiration) external;
}

contract CallExecutor is IExecutor {
  using SafeERC20 for IERC20;

  struct OutputCheck {
    address token;
    address account;
    uint256 minDelta;
    bytes query;
  }

  struct UserPayload {
    address target;
    bytes callData;
    uint256 maxSpend;
    address permit2;
    uint256 relayerTip;
    uint256 fallbackRelayerTip;
    bytes32 fallbackRecipientCommitment;
    address postFreezeFallbackRecipient;
    uint256 deadline;
    uint256 minGas;
    OutputCheck[] outputChecks;
  }

  enum FallbackReason {
    InvalidPayload,
    NotWithdrawal,
    DeadlinePassed,
    CallFailed
  }

  error CallExecutor__InvalidPortal();
  error CallExecutor__UnauthorizedCaller();
  error CallExecutor__OnlySelf();
  error CallExecutor__InvalidRelayerPayload();
  error CallExecutor__ZeroTipRecipient();
  error CallExecutor__FallbackTipExceedsAmount(uint256 fallbackRelayerTip, uint256 amount);
  error CallExecutor__InsufficientGas(uint256 available, uint256 required);
  error CallExecutor__TargetReverted(bytes reason);
  error CallExecutor__SpendExceeded(uint256 spent, uint256 maxSpend);
  error CallExecutor__OutputBelowMin(uint256 index, uint256 delta, uint256 minDelta);
  error CallExecutor__OutputLeftInExecutor(address token);
  error CallExecutor__QueryFailed(uint256 index);

  event CallSettled(address indexed target, uint256 spent, uint256 relayerTip, uint256 leftover);
  event FellBack(FallbackReason indexed reason, uint256 relayerTip, uint256 amount, bytes revertData);

  uint256 public constant MAX_OUTPUT_CHECKS = 8;
  uint256 public constant CHECK_GAS_BASE = 120_000;
  uint256 public constant CHECK_GAS_PER_OUTPUT = 30_000;
  uint256 internal constant RELAYER_PAYLOAD_BYTES = 20;

  address public immutable PORTAL;
  IERC20 public immutable ASSET;

  constructor(IOxidePortal _portal) {
    require(address(_portal).code.length > 0, CallExecutor__InvalidPortal());
    PORTAL = address(_portal);
    ASSET = _portal.UNDERLYING();
  }

  function execute(IExecutor.Flow _flow, uint256 _amount, bytes calldata _userPayload, bytes calldata _relayerPayload)
    external
  {
    require(msg.sender == PORTAL, CallExecutor__UnauthorizedCaller());
    UserPayload memory payload = abi.decode(_userPayload, (UserPayload));
    address tipRecipient = _decodeRelayerPayload(_relayerPayload);
    require(
      payload.fallbackRelayerTip <= _amount, CallExecutor__FallbackTipExceedsAmount(payload.fallbackRelayerTip, _amount)
    );

    if (!_isRunnable(payload, _amount)) {
      _fallBack(payload, tipRecipient, _amount, FallbackReason.InvalidPayload, "");
      return;
    }
    if (_flow != IExecutor.Flow.Withdrawal) {
      _fallBack(payload, tipRecipient, _amount, FallbackReason.NotWithdrawal, "");
      return;
    }
    if (block.timestamp > payload.deadline) {
      _fallBack(payload, tipRecipient, _amount, FallbackReason.DeadlinePassed, "");
      return;
    }

    uint256 required =
      payload.minGas + payload.minGas / 63 + CHECK_GAS_BASE + CHECK_GAS_PER_OUTPUT * payload.outputChecks.length;
    uint256 available = gasleft() * 63 / 64;
    require(available >= required, CallExecutor__InsufficientGas(available, required));

    try this.runCall(payload) returns (uint256 spent) {
      uint256 leftover = _amount - payload.relayerTip - spent;
      _payTip(tipRecipient, payload.relayerTip);
      _settleFallback(payload, leftover);
      emit CallSettled(payload.target, spent, payload.relayerTip, leftover);
    } catch (bytes memory reason) {
      _fallBack(payload, tipRecipient, _amount, FallbackReason.CallFailed, reason);
    }
  }

  function runCall(UserPayload calldata _payload) external returns (uint256 spent) {
    require(msg.sender == address(this), CallExecutor__OnlySelf());

    uint256 checks = _payload.outputChecks.length;
    uint256[] memory before = new uint256[](checks);
    uint256[] memory heldBefore = new uint256[](checks);
    for (uint256 i = 0; i < checks; i++) {
      before[i] = _read(_payload.outputChecks[i], i);
      heldBefore[i] =
        _payload.outputChecks[i].query.length > 0 ? 0 : _balanceOf(_payload.outputChecks[i].token, address(this));
    }
    uint256 assetBefore = ASSET.balanceOf(address(this));

    _approve(_payload, _payload.maxSpend);
    (bool success, bytes memory result) = _payload.target.call{gas: _payload.minGas}(_payload.callData);
    require(success, CallExecutor__TargetReverted(result));
    _approve(_payload, 0);

    uint256 assetAfter = ASSET.balanceOf(address(this));
    spent = assetAfter < assetBefore ? assetBefore - assetAfter : 0;
    require(spent <= _payload.maxSpend, CallExecutor__SpendExceeded(spent, _payload.maxSpend));

    for (uint256 i = 0; i < checks; i++) {
      OutputCheck calldata check = _payload.outputChecks[i];
      uint256 value = _read(check, i);
      uint256 delta = value > before[i] ? value - before[i] : 0;
      require(delta >= check.minDelta, CallExecutor__OutputBelowMin(i, delta, check.minDelta));
      require(
        check.query.length > 0 || check.token == address(ASSET)
          || _balanceOf(check.token, address(this)) <= heldBefore[i],
        CallExecutor__OutputLeftInExecutor(check.token)
      );
    }
  }

  function _isRunnable(UserPayload memory _payload, uint256 _amount) private view returns (bool) {
    return _payload.target != address(0) && _payload.target != address(this) && _payload.target.code.length > 0
      && _payload.relayerTip <= _amount && _payload.maxSpend <= _amount - _payload.relayerTip
      && _payload.outputChecks.length > 0 && _payload.outputChecks.length <= MAX_OUTPUT_CHECKS
      && (_payload.permit2 == address(0) || _payload.permit2.code.length > 0);
  }

  function _approve(UserPayload calldata _payload, uint256 _amount) private {
    if (_payload.permit2 == address(0)) {
      ASSET.forceApprove(_payload.target, _amount);
      return;
    }
    ASSET.forceApprove(_payload.permit2, _amount);
    IPermit2Allowance(_payload.permit2)
      .approve(
        address(ASSET),
        _payload.target,
        SafeCast.toUint160(_amount),
        _amount == 0 ? 0 : SafeCast.toUint48(block.timestamp)
      );
  }

  function _read(OutputCheck calldata _check, uint256 _index) private view returns (uint256) {
    if (_check.query.length == 0) {
      return _balanceOf(_check.token, _check.account);
    }
    (bool success, bytes memory result) = _check.token.staticcall(_check.query);
    require(success && result.length >= 32, CallExecutor__QueryFailed(_index));
    return abi.decode(result, (uint256));
  }

  function _fallBack(
    UserPayload memory _payload,
    address _tipRecipient,
    uint256 _amount,
    FallbackReason _reason,
    bytes memory _revertData
  ) private {
    _payTip(_tipRecipient, _payload.fallbackRelayerTip);
    uint256 rest = _amount - _payload.fallbackRelayerTip;
    _settleFallback(_payload, rest);
    emit FellBack(_reason, _payload.fallbackRelayerTip, rest, _revertData);
  }

  function _settleFallback(UserPayload memory _payload, uint256 _amount) private {
    if (_amount == 0) {
      return;
    }
    if (IOxidePortal(PORTAL).$frozen()) {
      ASSET.safeTransfer(_payload.postFreezeFallbackRecipient, _amount);
      return;
    }
    ASSET.forceApprove(PORTAL, _amount);
    IOxidePortal(PORTAL).deposit(_payload.fallbackRecipientCommitment, _amount);
  }

  function _payTip(address _tipRecipient, uint256 _tip) private {
    if (_tip == 0) {
      return;
    }
    require(_tipRecipient != address(0), CallExecutor__ZeroTipRecipient());
    ASSET.safeTransfer(_tipRecipient, _tip);
  }

  function _balanceOf(address _token, address _account) private view returns (uint256) {
    if (_token == address(0)) {
      return _account.balance;
    }
    return IERC20(_token).balanceOf(_account);
  }

  function _decodeRelayerPayload(bytes calldata _payload) private pure returns (address) {
    require(_payload.length == RELAYER_PAYLOAD_BYTES, CallExecutor__InvalidRelayerPayload());
    return address(bytes20(_payload));
  }
}
