// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;
import {console2} from "forge-std/console2.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import {Epoch} from "@aztec/shared/libraries/TimeMath.sol";
import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";
import {SafeCast} from "@oz/utils/math/SafeCast.sol";

import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {OperationExecutor} from "@periphery/OperationExecutor.sol";

import {OxidePortalBase} from "@test/core/OxidePortalBase.t.sol";
import {RelayerTransaction} from "@test/periphery/RelayerTransaction.sol";

interface VmCoolAccount {
  function cool(address) external;
}

abstract contract RelayedWithdrawal is OxidePortalBase {
  uint256 internal constant EXIT_PRICING_TOLERANCE = 2000;
  uint256 internal constant RELAY_PORTAL_FLOAT = 1_000_000 ether;

  uint256 internal constant RELAY_GAS_PRICE = 4 gwei;
  uint256 internal constant RELAYED_WITHDRAWAL_EPOCH = 3;
  uint256 internal constant RELAYED_WITHDRAWAL_CHECKPOINTS = 3;
  uint256 internal constant RELAYED_WITHDRAWAL_PATH_DEPTH = 5;
  uint256 internal constant RELAYED_WITHDRAWAL_AMOUNT = 1000 ether;
  uint256 internal constant RELAYED_WITHDRAWAL_TIP = 0.1 ether;
  uint256 internal constant RELAYED_WITHDRAWAL_PROVER_TIP = 70 ether;
  address internal constant WITHDRAWAL_RELAYER = address(0x9E15);
  bytes32 internal constant RELAYED_WITHDRAWAL_ID = keccak256("relayedWithdrawal");

  uint256 internal lastRelayRefund;

  function _fund(address _to, uint256 _amount) internal virtual;

  uint8 internal constant RELAY_ROUTE_DAI = 2;

  function _relayExecutor() internal view virtual returns (address) {
    return address(stablecoinWithdrawalExecutor);
  }

  function _relaySubsidy() internal view virtual returns (address) {
    return address(stablecoinWithdrawalSubsidy);
  }

  function _relayUserPayload(WithdrawParams memory p) internal view virtual returns (bytes memory) {
    return abi.encodePacked(
      RELAY_ROUTE_DAI, p.recipient, uint128(0), uint128(0), bytes32(0), SafeCast.toUint128(p.processorTip)
    );
  }

  function _relayedWithdrawalAmount() internal view virtual returns (uint256) {
    return RELAYED_WITHDRAWAL_AMOUNT;
  }

  function _payoutRouteAccounts() internal view virtual returns (address[] memory accounts) {}

  function _payoutToken() internal view virtual returns (IERC20);

  function _feedAccounts() internal view virtual returns (address[] memory accounts) {
    accounts = new address[](1);
    accounts[0] = address(ethUsdFeed);
  }

  function _fundRelayAccounts() internal {
    _fund(address(portal), RELAY_PORTAL_FLOAT);
    _fund(WITHDRAWAL_FEE_BENEFICIARY, 1);
    if (_relayerHoldsToken()) {
      _fund(WITHDRAWAL_RELAYER, 1);
    }
  }

  function _relayerHoldsToken() internal view virtual returns (bool) {
    return true;
  }

  function _relayWithdrawalAtDepth(uint256 _depth) internal returns (uint256 txGas, uint256 priced) {
    address recipient = makeAddr("relayedWithdrawalRecipient");
    return _relayExit(_relayedWithdrawalCall(recipient, _depth), recipient);
  }

  function _relayExit(bytes memory _inner, address _recipient) internal returns (uint256 txGas, uint256 priced) {
    uint256 subsidy;
    (txGas, subsidy) = _sendRelay(_inner, _recipient);
    priced = (subsidy * 1e18) / (RELAY_GAS_PRICE * _feedTokenWeiPerEth());
  }

  function _sendRelay(bytes memory _inner, address _recipient) internal returns (uint256 txGas, uint256 subsidy) {
    IERC20 token = _payoutToken();
    bytes memory outer = abi.encodeCall(OperationExecutor.execute, (_exitTarget(), _inner, token, 0, 0, 0));

    uint256 potBefore = token.balanceOf(_relaySubsidy());
    _coolEveryAccountOfTheRelay(_recipient);
    vm.prank(WITHDRAWAL_RELAYER, WITHDRAWAL_RELAYER);
    (bool ok, bytes memory ret) = address(operationExecutor).call(outer);
    if (!ok) {
      console2.logBytes(ret);
      revert("the relayed exit reverted");
    }
    txGas = _relayTxGas(outer);
    lastRelayRefund = uint256(int256(vm.lastCallGas().gasRefunded));
    subsidy = potBefore - token.balanceOf(_relaySubsidy());
  }

  function _relayTxGas(bytes memory _outer) internal virtual returns (uint256) {
    return RelayerTransaction.lastTxGas(_outer);
  }

  function _relayedWithdrawalCall(address _recipient, uint256 _depth) internal returns (bytes memory) {
    WithdrawParams memory p = _relayedWithdrawalParams(_recipient, 0, RELAYED_WITHDRAWAL_ID);
    (bytes32[] memory path, bytes32 root) = _pathAndRoot(_messageHash(p), p.leafIndex, _depth);
    _insertRelayedWithdrawalRoot(root);
    return abi.encodeCall(IOxidePortal.withdraw, (_relayedWithdrawArgs(p, path, address(operationExecutor))));
  }

  function _exitTarget() internal view virtual returns (address) {
    return _relaySubsidy();
  }

  function _relayedWithdrawalParams(address _recipient, uint256 _leafIndex, bytes32 _withdrawalId)
    internal
    returns (WithdrawParams memory p)
  {
    p = _defaultWithdrawParams();
    p.executor = _relayExecutor();
    p.recipient = _recipient;
    p.amount = _relayedWithdrawalAmount();
    p.processorTip = RELAYED_WITHDRAWAL_TIP;
    p.proverTip = RELAYED_WITHDRAWAL_PROVER_TIP;
    p.epochNumber = RELAYED_WITHDRAWAL_EPOCH;
    p.leafIndex = _leafIndex;
    p.withdrawalId = _withdrawalId;
    p.userPayloadHash = Hash.sha256ToField(_relayUserPayload(p));
    _setCheckpoint(p.epochNumber);
  }

  function _insertRelayedWithdrawalRoot(bytes32 _root) internal {
    vm.prank(address(rollup));
    wiredOutbox.insert(Epoch.wrap(RELAYED_WITHDRAWAL_EPOCH), RELAYED_WITHDRAWAL_CHECKPOINTS, _root);
  }

  function _relayedWithdrawArgs(WithdrawParams memory p, bytes32[] memory _path, address _tipRecipient)
    internal
    view
    returns (IOxidePortal.WithdrawArgs memory)
  {
    return IOxidePortal.WithdrawArgs({
      content: _content(p),
      userPayload: _relayUserPayload(p),
      relayerPayload: _relayerPayload(_tipRecipient),
      epochNumber: p.epochNumber,
      numCheckpointsInEpoch: RELAYED_WITHDRAWAL_CHECKPOINTS,
      leafIndex: p.leafIndex,
      path: _path,
      checkpointNumber: p.checkpointNumber,
      withdrawalId: p.withdrawalId,
      teeSignature: _signTee(teePk, _finalDigest(p))
    });
  }

  function _feedTokenWeiPerEth() internal view returns (uint256) {
    (, int256 usdPerEth,,,) = ethUsdFeed.latestRoundData();
    return (uint256(usdPerEth) * 1e18) / 10 ** ethUsdFeed.decimals();
  }

  function _coolEveryAccountOfTheRelay(address _recipient) internal {
    address[13] memory touched = [
      address(portal),
      address(_payoutToken()),
      address(wiredOutbox),
      address(wiredInbox),
      address(rollup),
      address(registry),
      address(teeRegistry),
      _relayExecutor(),
      _relaySubsidy(),
      address(operationExecutor),
      WITHDRAWAL_RELAYER,
      WITHDRAWAL_FEE_BENEFICIARY,
      _recipient
    ];
    for (uint256 i = 0; i < touched.length; i++) {
      VmCoolAccount(address(vm)).cool(touched[i]);
    }
    address[] memory feed = _feedAccounts();
    for (uint256 i = 0; i < feed.length; i++) {
      VmCoolAccount(address(vm)).cool(feed[i]);
    }
    address[] memory route = _payoutRouteAccounts();
    for (uint256 i = 0; i < route.length; i++) {
      VmCoolAccount(address(vm)).cool(route[i]);
    }
  }

  function _pathAndRoot(bytes32 _leaf, uint256 _index, uint256 _depth)
    internal
    pure
    returns (bytes32[] memory path, bytes32 root)
  {
    path = _pathOfLength(_depth);
    bytes32 node = _leaf;
    uint256 index = _index;
    for (uint256 height = 0; height < _depth; height++) {
      node = (index & 1) == 1
        ? Hash.sha256ToField(bytes.concat(path[height], node))
        : Hash.sha256ToField(bytes.concat(node, path[height]));
      index >>= 1;
    }
    root = node;
  }
}
