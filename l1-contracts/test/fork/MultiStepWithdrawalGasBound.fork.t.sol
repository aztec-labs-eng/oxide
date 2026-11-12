// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import {IExecutor} from "@core/interfaces/IExecutor.sol";
import {MultiStepExecutor} from "@periphery/MultiStepExecutor.sol";
import {OperationExecutor} from "@periphery/OperationExecutor.sol";
import {IOxideAccountFactory} from "@periphery/interfaces/IOxideAccountFactory.sol";

import {OxidePortalBase} from "@test/core/OxidePortalBase.t.sol";
import {DaiRelayForkFixture} from "@test/fork/DaiRelayForkFixture.sol";
import {RelayedWithdrawal} from "@test/periphery/RelayedWithdrawal.sol";
import {RelayerTransaction} from "@test/periphery/RelayerTransaction.sol";

contract RouteStepTarget {
  uint256[] internal $slots;

  function fill(uint256 _count) external {
    for (uint256 i = 0; i < _count; i++) {
      $slots.push(1);
    }
  }

  function clear() external {
    delete $slots;
  }

  function pad(bytes calldata) external {}
}

abstract contract MultiStepWithdrawalGasBoundFixture is DaiRelayForkFixture, RelayedWithdrawal {
  uint256 internal constant PORTAL_WITHDRAWAL_GAS_BOUND = 165_000;
  uint256 internal constant MAX_QUOTED_USER_PAYLOAD_BYTES = 4096;

  uint256 internal constant GAS_COST_ARGS_CALLDATA_GAS = 768;
  uint256 internal constant MAX_SLACK = 5000;
  uint256 internal constant SHALLOW_PATH_DEPTH = 5;
  uint256 internal constant DEEPEST_PATH_DEPTH = 20;
  uint256 internal constant CLEARED_SLOTS = 60;
  uint256 internal constant FILLED_SLOTS = 12;
  bytes32 internal constant RECOVERY_COMMITMENT = keccak256("multiStepWithdrawalGasBoundRecovery");

  enum Route {
    Plain,
    LongestPayload,
    RefundsAboveTheCap
  }

  MultiStepExecutor internal multiStepExecutor;
  RouteStepTarget internal stepTarget;
  Route internal route;

  function setUp() public virtual override(OxidePortalBase, DaiRelayForkFixture) {
    DaiRelayForkFixture.setUp();
    multiStepExecutor = new MultiStepExecutor();
    stepTarget = new RouteStepTarget();
    stepTarget.fill(CLEARED_SLOTS);
    teeSigner = TEST_TEE_SIGNER;
    teePk = TEST_TEE_PK;
    _registerSigner();
    _usePortalToken();
    _fundRelayAccounts();
    vm.fee(RELAY_GAS_PRICE);
    vm.txGasPrice(RELAY_GAS_PRICE);
    RelayerTransaction.requireIsolation();
  }

  function _usePortalToken() internal virtual;

  function test_TheBoundCoversTheRelayerTransactionOutsideTheRoute() external {
    uint256 leastSlack = type(uint256).max;
    for (uint256 holds = 0; holds < 2; holds++) {
      for (uint256 deep = 0; deep < 2; deep++) {
        for (uint256 r = 0; r <= uint256(type(Route).max); r++) {
          uint256 slack = _slackOfCell(holds == 1, deep == 1 ? DEEPEST_PATH_DEPTH : SHALLOW_PATH_DEPTH, Route(r));
          leastSlack = slack < leastSlack ? slack : leastSlack;
        }
      }
    }
    assertLe(leastSlack, MAX_SLACK, "the bound follows the gas of the worst cell");
  }

  function _slackOfCell(bool _relayerHoldsTheToken, uint256 _depth, Route _route) internal returns (uint256) {
    uint256 cell = vm.snapshotState();
    route = _route;
    if (_relayerHoldsTheToken) {
      _fund(WITHDRAWAL_RELAYER, 1);
    }
    address recipient = makeAddr("routeRecipient");
    bytes memory inner = _relayedWithdrawalCall(recipient, _depth);

    uint256 beforeTheRoute = vm.snapshotState();
    uint256 routeGas = _routeGas(recipient);
    vm.revertToState(beforeTheRoute);

    (uint256 txGas,) = _sendRelay(inner, recipient);
    assertTrue(portal.$isWithdrawalSpent(RELAYED_WITHDRAWAL_ID), "the withdrawal lands");
    vm.revertToState(beforeTheRoute);
    _assertTheFirstGasLimitIsEnough(inner, txGas);

    uint256 gasToCover = txGas + GAS_COST_ARGS_CALLDATA_GAS;
    uint256 bound = routeGas + PORTAL_WITHDRAWAL_GAS_BOUND;
    assertLe(gasToCover, bound, "the bound covers the gas that the relayer covers");
    vm.revertToState(cell);
    return bound - gasToCover;
  }

  function _routeGas(address _recipient) internal returns (uint256 routeGas) {
    WithdrawParams memory p = _relayedWithdrawalParams(_recipient, 0, RELAYED_WITHDRAWAL_ID);
    uint256 executionAmount = p.amount - p.proverTip;
    IERC20 token = _payoutToken();
    bytes memory userPayload = _relayUserPayload(p);
    bytes memory relayerPayload = _relayerPayload(address(operationExecutor));
    vm.prank(address(portal), address(portal));
    (bool funded,) = address(token).call(abi.encodeCall(IERC20.transfer, (address(multiStepExecutor), executionAmount)));
    assertTrue(funded, "the portal funds the executor");
    vm.prank(address(portal), address(portal));
    multiStepExecutor.execute(IExecutor.Flow.Withdrawal, executionAmount, userPayload, relayerPayload);
    routeGas = RelayerTransaction.lastIsolatedTxGas();
    bytes memory routeCall = abi.encodeCall(
      MultiStepExecutor.execute, (IExecutor.Flow.Withdrawal, executionAmount, userPayload, relayerPayload)
    );
    uint256 calldataFloor = RelayerTransaction.TX_INTRINSIC_GAS + (RelayerTransaction.calldataGas(routeCall) * 5) / 2;
    assertGt(routeGas, calldataFloor, "the route uses more gas than its calldata floor");
  }

  function _assertTheFirstGasLimitIsEnough(bytes memory _inner, uint256 _txGas) internal {
    bytes memory outer = abi.encodeCall(OperationExecutor.execute, (_exitTarget(), _inner, _payoutToken(), 0, 0, 0));
    uint256 intrinsicGas = RelayerTransaction.TX_INTRINSIC_GAS + RelayerTransaction.calldataGas(outer);
    vm.prank(WITHDRAWAL_RELAYER, WITHDRAWAL_RELAYER);
    (bool ok,) = address(operationExecutor).call{gas: (_txGas * 3) / 2 - intrinsicGas}(outer);
    assertTrue(ok, "the relayer transaction passes at 3/2 of its gas");
  }

  function _relayUserPayload(WithdrawParams memory p) internal view override returns (bytes memory payload) {
    MultiStepExecutor.Step[] memory steps =
      new MultiStepExecutor.Step[](route == Route.Plain ? 0 : route == Route.LongestPayload ? 2 : 1);
    if (route == Route.RefundsAboveTheCap) {
      steps[0] = MultiStepExecutor.Step({target: address(stepTarget), data: abi.encodeCall(RouteStepTarget.clear, ())});
    }
    if (route == Route.LongestPayload) {
      steps[0] = MultiStepExecutor.Step({
        target: address(stepTarget), data: abi.encodeCall(RouteStepTarget.fill, (FILLED_SLOTS))
      });
      steps[1] = MultiStepExecutor.Step({target: address(stepTarget), data: _padCall(0)});
      uint256 base = abi.encode(_payload(p, steps)).length;
      steps[1].data = _padCall(MAX_QUOTED_USER_PAYLOAD_BYTES - base);
    }
    payload = abi.encode(_payload(p, steps));
    if (route == Route.LongestPayload) {
      require(payload.length == MAX_QUOTED_USER_PAYLOAD_BYTES, "the payload has the longest quoted length");
    }
  }

  function _payload(WithdrawParams memory p, MultiStepExecutor.Step[] memory _steps)
    internal
    pure
    returns (MultiStepExecutor.UserPayload memory)
  {
    return MultiStepExecutor.UserPayload({
      relayerTip: p.processorTip,
      recoveryCommitment: RECOVERY_COMMITMENT,
      remainderRecipient: p.recipient,
      transfers: new MultiStepExecutor.Transfer[](0),
      steps: _steps
    });
  }

  function _padCall(uint256 _length) internal pure returns (bytes memory) {
    bytes memory padding = new bytes(_length);
    for (uint256 i = 0; i < _length; i++) {
      padding[i] = 0xff;
    }
    return abi.encodeCall(RouteStepTarget.pad, (padding));
  }

  function _relayExecutor() internal view override returns (address) {
    return address(multiStepExecutor);
  }

  function _exitTarget() internal view override returns (address) {
    return address(portal);
  }

  function _relayerHoldsToken() internal pure override returns (bool) {
    return false;
  }

  function _relayTxGas(bytes memory) internal override returns (uint256) {
    return RelayerTransaction.lastIsolatedTxGas();
  }

  function _setupInbox() internal override(OxidePortalBase, DaiRelayForkFixture) {
    DaiRelayForkFixture._setupInbox();
  }

  function _setupOutbox() internal override(OxidePortalBase, DaiRelayForkFixture) {
    DaiRelayForkFixture._setupOutbox();
  }

  function _deployAccountFactory()
    internal
    override(OxidePortalBase, DaiRelayForkFixture)
    returns (IOxideAccountFactory)
  {
    return DaiRelayForkFixture._deployAccountFactory();
  }
}

/// forge-config: default.isolate = true
contract MultiStepWithdrawalGasBoundDaiForkTest is MultiStepWithdrawalGasBoundFixture {
  function _usePortalToken() internal override {}

  function _fund(address _to, uint256 _amount) internal override {
    _dealDai(_to, _amount);
  }

  function _payoutToken() internal pure override returns (IERC20) {
    return DAI_TOKEN;
  }
}

/// forge-config: default.isolate = true
contract MultiStepWithdrawalGasBoundSusdsForkTest is MultiStepWithdrawalGasBoundFixture {
  IERC20 internal constant SUSDS = IERC20(0xa3931d71877C0E7a3148CB7Eb4463524FEc27fbD);

  function _usePortalToken() internal override {
    portal = _buildPortal(address(SUSDS));
  }

  function _fund(address _to, uint256 _amount) internal override {
    deal(address(SUSDS), _to, SUSDS.balanceOf(_to) + _amount);
  }

  function _payoutToken() internal pure override returns (IERC20) {
    return SUSDS;
  }
}
