// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {ReentrancyGuardTransient} from "@oz/utils/ReentrancyGuardTransient.sol";
import {IExecutor} from "@core/interfaces/IExecutor.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {IProverSubsidy} from "@core/interfaces/IProverSubsidy.sol";
import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";
import {OxidePortalBase, PortalHarness} from "@test/core/OxidePortalBase.t.sol";
import {VerifiedOxidePortalBase} from "@test/core/VerifiedOxidePortalBase.t.sol";

contract CallbackExecutor is IExecutor {
  IERC20 private immutable asset;
  bytes private callback;
  bool public callbackSuccess;
  bytes public callbackData;
  bool public approveDeposit;

  constructor(IERC20 _asset) {
    asset = _asset;
  }

  function configure(bytes calldata _callback, bool _approveDeposit) external {
    callback = _callback;
    approveDeposit = _approveDeposit;
  }

  function execute(IExecutor.Flow, uint256, bytes calldata, bytes calldata) external {
    if (approveDeposit) {
      asset.approve(msg.sender, type(uint256).max);
    }
    (callbackSuccess, callbackData) = msg.sender.call(callback);
  }
}

// solhint-disable oxide/no-comments
// `withdraw` hands control to an untrusted `IExecutor` after the funds leave the portal, so these tests pin down what
// that callee can call back into: every exit and state-critical entrypoint must be blocked by the re-entrancy guard,
// and `deposit` must stay open.
// solhint-enable oxide/no-comments
abstract contract PortalReentrancySuite is PortalHarness {
  CallbackExecutor internal executor;

  function setUp() public virtual override {
    super.setUp();
    executor = new CallbackExecutor(IERC20(address(underlying)));
  }

  function testExecutorCannotReenterWithdraw() external givenTeeIsRegistered("callback-withdraw") {
    WithdrawParams memory p = _defaultWithdrawParams();
    IOxidePortal.WithdrawArgs memory args = _withdrawArgs(p, _dummyPath(), "");
    _withdrawWithCallback(p, abi.encodeCall(portal.withdraw, (args)), false, false);
  }

  function testExecutorCannotReenterFrozenNotesRefund() external givenTeeIsRegistered("callback-frozen-notes") {
    bytes32[] memory nullifiers = new bytes32[](0);
    _withdrawWithCallback(
      _defaultWithdrawParams(),
      abi.encodeCall(
        portal.refundFrozenNotes, (IOxidePortal.RefundFrozenNotesArgs(address(0), "", "", 0, nullifiers, "", ""))
      ),
      false,
      false
    );
  }

  function testExecutorCannotReenterFrozenDepositsRefund() external givenTeeIsRegistered("callback-frozen-deposits") {
    _withdrawWithCallback(
      _defaultWithdrawParams(),
      abi.encodeCall(
        portal.refundFrozenDeposits,
        (IOxidePortal.RefundFrozenDepositsArgs(address(0), "", "", 0, new bytes32[](0), "", ""))
      ),
      false,
      false
    );
  }

  function testExecutorCannotReenterUnprocessedDepositRefund()
    external
    givenTeeIsRegistered("callback-unprocessed-deposit")
  {
    _withdrawWithCallback(
      _defaultWithdrawParams(),
      abi.encodeCall(
        portal.refundUnprocessedDeposit,
        (IOxidePortal.RefundUnprocessedDepositArgs(address(0), "", "", 0, bytes32(0), bytes32(0), 0, "", ""))
      ),
      false,
      false
    );
  }

  function testExecutorCannotReenterProverClaims() external givenTeeIsRegistered("callback-prover-claims") {
    IOxidePortal.ProverTipClaim[] memory claims = new IOxidePortal.ProverTipClaim[](0);
    _withdrawWithCallback(
      _defaultWithdrawParams(),
      abi.encodeCall(portal.claimProverTips, (IProverSubsidy(address(0)), claims)),
      false,
      false
    );
  }

  function testExecutorCannotReenterFreeze() external givenTeeIsRegistered("callback-freeze") {
    _withdrawWithCallback(_defaultWithdrawParams(), abi.encodeCall(portal.freeze, ()), false, false);
  }

  function _withdrawWithCallback(
    WithdrawParams memory p,
    bytes memory callback,
    bool approveDeposit,
    bool expectSuccess
  ) internal {
    p.executor = address(executor);
    p.userPayloadHash = Hash.sha256ToField(_userPayload(p));
    executor.configure(callback, approveDeposit);
    underlying.mint(address(portal), p.amount);
    _withdraw(p, _dummyPath(), _signTee(teePk, _finalDigest(p)));
    assertEq(executor.callbackSuccess(), expectSuccess);
  }

  function _withdrawArgs(WithdrawParams memory p, bytes32[] memory path, bytes memory signature)
    private
    view
    returns (IOxidePortal.WithdrawArgs memory)
  {
    return IOxidePortal.WithdrawArgs({
      content: _content(p),
      userPayload: _userPayload(p),
      relayerPayload: _relayerPayload(address(0)),
      epochNumber: p.epochNumber,
      numCheckpointsInEpoch: 1,
      leafIndex: p.leafIndex,
      path: path,
      checkpointNumber: p.checkpointNumber,
      withdrawalId: p.withdrawalId,
      teeSignature: signature
    });
  }
}

contract OxidePortalReentrancyTest is OxidePortalBase, PortalReentrancySuite {
  function setUp() public override(PortalHarness, PortalReentrancySuite) {
    super.setUp();
  }

  function testExecutorCanDepositDuringWithdraw() external givenTeeIsRegistered("callback-deposit") {
    WithdrawParams memory p = _defaultWithdrawParams();
    bytes32 commitment = bytes32(uint256(1));
    _withdrawWithCallback(p, abi.encodeCall(portal.deposit, (commitment, p.amount)), true, true);
    assertEq(underlying.balanceOf(address(portal)), p.amount);
  }
}

contract VerifiedOxidePortalReentrancyTest is VerifiedOxidePortalBase, PortalReentrancySuite {
  function setUp() public override(PortalHarness, PortalReentrancySuite) {
    super.setUp();
  }

  function testExecutorCannotDepositDuringWithdraw() external givenTeeIsRegistered("callback-deposit") {
    WithdrawParams memory p = _defaultWithdrawParams();
    bytes32 commitment = bytes32(uint256(1));
    _presentAuthorization(address(executor), commitment, p.amount);
    _withdrawWithCallback(p, abi.encodeCall(portal.deposit, (commitment, p.amount)), true, false);
    assertEq(
      executor.callbackData(), abi.encodeWithSelector(ReentrancyGuardTransient.ReentrancyGuardReentrantCall.selector)
    );
    assertEq(underlying.balanceOf(address(portal)), 0);
  }
}
