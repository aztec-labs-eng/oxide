// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";
import {TestERC20} from "@aztec/mock/TestERC20.sol";

import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {IExecutor} from "@core/interfaces/IExecutor.sol";
import {OperationExecutor} from "@periphery/OperationExecutor.sol";
import {PlainWithdrawalSubsidy} from "@periphery/PlainWithdrawalSubsidy.sol";

import {RelayedExit} from "@test/periphery/RelayedExit.sol";
import {RelayerTransaction} from "@test/periphery/RelayerTransaction.sol";

contract WithdrawalBatch {
  function withdrawAll(PlainWithdrawalSubsidy _subsidy, IOxidePortal.WithdrawArgs[] calldata _args) external {
    for (uint256 i = 0; i < _args.length; i++) {
      _subsidy.withdraw(_args[i]);
    }
  }
}

contract RevisedOperationExecutor is OperationExecutor {
  function revision() external pure returns (uint256) {
    return 2;
  }
}

contract PassThroughExecutor is IExecutor {
  function execute(IExecutor.Flow, uint256, bytes calldata, bytes calldata) external {}
}

contract PlainWithdrawalSubsidyFarmSafetyTest is RelayedExit {
  address internal constant FARMER = address(0xFA12);

  WithdrawalBatch internal batch;

  function setUp() public virtual override {
    super.setUp();
    batch = new WithdrawalBatch();
  }

  function test_GivenARelayerTransaction_ThenTheWithdrawalIsPaid() external givenTeeIsRegistered("tee") {
    IOxidePortal.WithdrawArgs[] memory args = _withdrawals(1, address(operationExecutor));
    uint256 potBefore = _pot();

    _execute(FARMER, address(plainWithdrawalSubsidy), abi.encodeCall(IOxidePortal.withdraw, (args[0])));

    uint256 paid = potBefore - _pot();
    assertGt(paid, 0, "a relayer transaction is paid the subsidy");
    assertEq(underlying.balanceOf(FARMER), RELAYED_WITHDRAWAL_TIP + paid, "the relayer gets the tip and the subsidy");
  }

  function test_GivenADirectCallToThePortal_ThenTheWithdrawalLandsAndThePotIsUntouched()
    external
    givenTeeIsRegistered("tee")
  {
    IOxidePortal.WithdrawArgs[] memory args = _withdrawals(1, FARMER);
    uint256 potBefore = _pot();

    vm.prank(FARMER, FARMER);
    portal.withdraw(args[0]);

    _assertLandedUnpaid(args[0], potBefore);
    assertEq(underlying.balanceOf(FARMER), RELAYED_WITHDRAWAL_TIP, "the direct caller gets the tip alone");
  }

  function test_GivenTheExecutorTargetingThePortal_ThenTheWithdrawalLandsAndThePotIsUntouched()
    external
    givenTeeIsRegistered("tee")
  {
    IOxidePortal.WithdrawArgs[] memory args = _withdrawals(1, address(operationExecutor));
    uint256 potBefore = _pot();

    _execute(FARMER, address(portal), abi.encodeCall(IOxidePortal.withdraw, (args[0])));

    _assertLandedUnpaid(args[0], potBefore);
    assertEq(underlying.balanceOf(FARMER), RELAYED_WITHDRAWAL_TIP, "the relayer gets the tip alone");
  }

  function test_GivenAnEOACallingTheSubsidy_ThenTheWithdrawalLandsAndThePotIsUntouched()
    external
    givenTeeIsRegistered("tee")
  {
    IOxidePortal.WithdrawArgs[] memory args = _withdrawals(1, FARMER);
    uint256 potBefore = _pot();

    vm.prank(FARMER, FARMER);
    plainWithdrawalSubsidy.withdraw(args[0]);

    _assertLandedUnpaid(args[0], potBefore);
    assertEq(underlying.balanceOf(FARMER), RELAYED_WITHDRAWAL_TIP, "the caller gets the tip alone");
  }

  function test_GivenABatchThroughTheExecutor_ThenBothWithdrawalsLandAndThePotIsUntouched()
    external
    givenTeeIsRegistered("tee")
  {
    IOxidePortal.WithdrawArgs[] memory args = _withdrawals(2, address(operationExecutor));
    uint256 potBefore = _pot();

    _execute(FARMER, address(batch), abi.encodeCall(WithdrawalBatch.withdrawAll, (plainWithdrawalSubsidy, args)));

    _assertLandedUnpaid(args[0], potBefore);
    _assertLandedUnpaid(args[1], potBefore);
    assertEq(underlying.balanceOf(FARMER), 2 * RELAYED_WITHDRAWAL_TIP, "the batch gets both tips alone");
  }

  function test_GivenAContractCaller_ThenTheWithdrawalLandsAndThePotIsUntouched() external givenTeeIsRegistered("tee") {
    IOxidePortal.WithdrawArgs[] memory args = _withdrawals(1, address(operationExecutor));
    uint256 potBefore = _pot();

    _execute(address(batch), FARMER, address(plainWithdrawalSubsidy), abi.encodeCall(IOxidePortal.withdraw, (args[0])));

    _assertLandedUnpaid(args[0], potBefore);
    assertEq(underlying.balanceOf(address(batch)), RELAYED_WITHDRAWAL_TIP, "the contract gets the tip alone");
  }

  function test_GivenADelegatedEOA_ThenTheWithdrawalLandsAndThePotIsUntouched() external givenTeeIsRegistered("tee") {
    vm.etch(FARMER, abi.encodePacked(hex"ef0100", address(batch)));
    IOxidePortal.WithdrawArgs[] memory args = _withdrawals(1, address(operationExecutor));
    uint256 potBefore = _pot();

    _execute(FARMER, address(plainWithdrawalSubsidy), abi.encodeCall(IOxidePortal.withdraw, (args[0])));

    _assertLandedUnpaid(args[0], potBefore);
    assertEq(underlying.balanceOf(FARMER), RELAYED_WITHDRAWAL_TIP, "the delegated EOA gets the tip alone");
  }

  function test_GivenAnotherPayoutToken_ThenTheWithdrawalLandsAndThePotIsUntouched()
    external
    givenTeeIsRegistered("tee")
  {
    IOxidePortal.WithdrawArgs[] memory args = _withdrawals(1, address(operationExecutor));
    IERC20 otherToken = IERC20(address(new TestERC20("Other", "OTH", address(this))));
    uint256 potBefore = _pot();

    vm.prank(FARMER, FARMER);
    operationExecutor.execute(
      address(plainWithdrawalSubsidy), abi.encodeCall(IOxidePortal.withdraw, (args[0])), otherToken, 0, 0, 0
    );

    _assertLandedUnpaid(args[0], potBefore);
  }

  function test_GivenATipRecipientOtherThanTheExecutor_ThenTheWithdrawalLandsAndThePotIsUntouched()
    external
    givenTeeIsRegistered("tee")
  {
    IOxidePortal.WithdrawArgs[] memory args = _withdrawals(1, FARMER);
    uint256 potBefore = _pot();

    _execute(FARMER, address(plainWithdrawalSubsidy), abi.encodeCall(IOxidePortal.withdraw, (args[0])));

    _assertLandedUnpaid(args[0], potBefore);
    assertEq(underlying.balanceOf(FARMER), RELAYED_WITHDRAWAL_TIP, "the tip recipient gets the tip alone");
  }

  function test_GivenAnExitThroughAnotherExecutor_ThenTheWithdrawalLandsAndThePotIsUntouched()
    external
    givenTeeIsRegistered("tee")
  {
    WithdrawParams memory p =
      _relayedWithdrawalParams(makeAddr("passThroughRecipient"), 0, keccak256("passThroughWithdrawal"));
    p.executor = address(new PassThroughExecutor());
    (bytes32[] memory path, bytes32 root) = _pathAndRoot(_messageHash(p), 0, RELAYED_WITHDRAWAL_PATH_DEPTH);
    _insertRelayedWithdrawalRoot(root);
    IOxidePortal.WithdrawArgs memory args = _relayedWithdrawArgs(p, path, address(operationExecutor));
    uint256 potBefore = _pot();

    _execute(FARMER, address(plainWithdrawalSubsidy), abi.encodeCall(IOxidePortal.withdraw, (args)));

    _assertLandedUnpaid(args, potBefore);
  }

  function test_GivenAnotherOperationExecutorWithTheSameCode_ThenItsRelayerTransactionIsPaid()
    external
    givenTeeIsRegistered("tee")
  {
    OperationExecutor other = new OperationExecutor();
    IOxidePortal.WithdrawArgs[] memory args = _withdrawals(1, address(other));
    uint256 potBefore = _pot();

    _executeThrough(other, FARMER, address(plainWithdrawalSubsidy), abi.encodeCall(IOxidePortal.withdraw, (args[0])));

    assertGt(potBefore - _pot(), 0, "every OperationExecutor runs the same code, so each one's relays are paid");
  }

  function test_GivenAnExecutorWithOtherCodeThatIsNotAccepted_ThenTheWithdrawalLandsAndThePotIsUntouched()
    external
    givenTeeIsRegistered("tee")
  {
    OperationExecutor other = new RevisedOperationExecutor();
    IOxidePortal.WithdrawArgs[] memory args = _withdrawals(1, address(other));
    uint256 potBefore = _pot();

    _executeThrough(other, FARMER, address(plainWithdrawalSubsidy), abi.encodeCall(IOxidePortal.withdraw, (args[0])));

    _assertLandedUnpaid(args[0], potBefore);
  }

  function test_GivenAnExtraAcceptedExecutor_ThenItsRelayerTransactionIsPaid() external givenTeeIsRegistered("tee") {
    OperationExecutor other = new RevisedOperationExecutor();
    vm.prank(OWNER);
    plainWithdrawalSubsidy.setExtraOperationExecutor(address(other), true);
    IOxidePortal.WithdrawArgs[] memory args = _withdrawals(1, address(other));
    uint256 potBefore = _pot();

    _executeThrough(other, FARMER, address(plainWithdrawalSubsidy), abi.encodeCall(IOxidePortal.withdraw, (args[0])));

    assertGt(potBefore - _pot(), 0, "an extra accepted executor's relayer transaction is paid");
  }

  function test_GivenAnExtraExecutorThatWasRemoved_ThenTheWithdrawalLandsAndThePotIsUntouched()
    external
    givenTeeIsRegistered("tee")
  {
    OperationExecutor other = new RevisedOperationExecutor();
    vm.startPrank(OWNER);
    plainWithdrawalSubsidy.setExtraOperationExecutor(address(other), true);
    plainWithdrawalSubsidy.setExtraOperationExecutor(address(other), false);
    vm.stopPrank();
    IOxidePortal.WithdrawArgs[] memory args = _withdrawals(1, address(other));
    uint256 potBefore = _pot();

    _executeThrough(other, FARMER, address(plainWithdrawalSubsidy), abi.encodeCall(IOxidePortal.withdraw, (args[0])));

    _assertLandedUnpaid(args[0], potBefore);
  }

  function test_GivenAZeroAmountWithdrawal_ThenItLandsAndThePotIsUntouched() external givenTeeIsRegistered("tee") {
    IOxidePortal.WithdrawArgs memory args = _withdrawalOf(0, 0);
    uint256 potBefore = _pot();

    _execute(FARMER, address(plainWithdrawalSubsidy), abi.encodeCall(IOxidePortal.withdraw, (args)));

    _assertLandedUnpaid(args, potBefore);
  }

  function test_GivenAWithdrawalThatNetsOnlyTheExecutorFee_ThenItLandsAndThePotIsUntouched()
    external
    givenTeeIsRegistered("tee")
  {
    IOxidePortal.WithdrawArgs memory args = _withdrawalOf(
      RELAYED_WITHDRAWAL_PROVER_TIP + plainWithdrawalExecutor.FEE(), RELAYED_WITHDRAWAL_PROVER_TIP
    );
    uint256 potBefore = _pot();

    _execute(FARMER, address(plainWithdrawalSubsidy), abi.encodeCall(IOxidePortal.withdraw, (args)));

    _assertLandedUnpaid(args, potBefore);
  }

  function test_GivenAReplayedWithdrawal_ThenTheRelayRevertsAndThePotIsUntouched()
    external
    givenTeeIsRegistered("tee")
  {
    IOxidePortal.WithdrawArgs[] memory args = _withdrawals(1, address(operationExecutor));
    bytes memory data = abi.encodeCall(IOxidePortal.withdraw, (args[0]));
    _execute(FARMER, address(plainWithdrawalSubsidy), data);
    uint256 potBefore = _pot();

    vm.prank(FARMER, FARMER);
    (bool ok,) = address(operationExecutor)
      .call(
        abi.encodeCall(
          OperationExecutor.execute, (address(plainWithdrawalSubsidy), data, IERC20(address(underlying)), 0, 0, 0)
        )
      );

    assertFalse(ok, "a replayed withdrawal must revert");
    assertEq(_pot(), potBefore, "the pot must be untouched");
  }

  function test_GivenARelayedRefund_ThenItIsPaid() external givenTeeIsRegistered("tee") {
    frozenNotesRefundVerifier.setAcceptAll(true);
    _freeze();
    (bytes memory inner,) =
      _frozenNotesRefundCall(2, RELAYED_REFUND_AMOUNT, RELAYED_REFUND_TIP, address(operationExecutor), 1);
    uint256 potBefore = _pot();

    _execute(FARMER, address(plainWithdrawalSubsidy), inner);

    uint256 paid = potBefore - _pot();
    assertGt(paid, 0, "a relayer transaction is paid the refund subsidy");
    assertEq(underlying.balanceOf(FARMER), RELAYED_REFUND_TIP + paid, "the relayer gets the tip and the subsidy");
  }

  function test_GivenADirectRefund_ThenTheRefundLandsAndThePotIsUntouched() external givenTeeIsRegistered("tee") {
    frozenNotesRefundVerifier.setAcceptAll(true);
    _freeze();
    (bytes memory inner,) = _frozenNotesRefundCall(2, RELAYED_REFUND_AMOUNT, RELAYED_REFUND_TIP, FARMER, 1);
    uint256 potBefore = _pot();

    vm.prank(FARMER, FARMER);
    (bool ok,) = address(portal).call(inner);

    assertTrue(ok, "the direct refund must land");
    assertEq(_pot(), potBefore, "the pot must be untouched");
    assertEq(underlying.balanceOf(FARMER), RELAYED_REFUND_TIP, "the direct caller gets the tip alone");
  }

  function test_GivenCalldataAppendedUnderTheCeiling_ThenTheSubsidyPaysItBackAndNoMore()
    external
    givenTeeIsRegistered("tee")
  {
    IOxidePortal.WithdrawArgs[] memory args = _withdrawals(1, address(operationExecutor));

    (uint256 txGas, uint256 priced) = _relayPadded(args[0], 0, 2000);

    assertLt(
      priced, plainWithdrawalSubsidy.exitGasCeiling(IExecutor.Flow.Withdrawal), "the padded relay is under the ceiling"
    );
    assertLe(priced, txGas, "the subsidy pays more gas than the padded relay uses");
    assertGe(priced + EXIT_PRICING_TOLERANCE, txGas, "the subsidy does not pay the appended calldata back");
  }

  function test_GivenCalldataAppendedPastTheCeiling_ThenThePaymentStopsAtTheCeiling()
    external
    givenTeeIsRegistered("tee")
  {
    IOxidePortal.WithdrawArgs[] memory args = _withdrawals(1, address(operationExecutor));

    (uint256 txGas, uint256 priced) = _relayPadded(args[0], 0, 8000);

    uint256 ceiling = plainWithdrawalSubsidy.exitGasCeiling(IExecutor.Flow.Withdrawal);
    assertGt(txGas, ceiling, "the padded relay uses more gas than the ceiling");
    assertEq(priced, ceiling, "padding past the ceiling is priced at the ceiling");
  }

  function _relayPadded(IOxidePortal.WithdrawArgs memory _args, uint256 _index, uint256 _padding)
    internal
    returns (uint256 txGas, uint256 priced)
  {
    bytes memory padding = new bytes(_padding);
    for (uint256 i = 0; i < _padding; i++) {
      padding[i] = 0xff;
    }
    bytes memory outer = abi.encodeCall(
      OperationExecutor.execute,
      (
        address(plainWithdrawalSubsidy),
        bytes.concat(abi.encodeCall(IOxidePortal.withdraw, (_args)), padding),
        IERC20(address(underlying)),
        0,
        0,
        0
      )
    );
    uint256 potBefore = _pot();
    _coolEveryAccountOfTheRelay(_farmedRecipient(_index));
    vm.prank(WITHDRAWAL_RELAYER, WITHDRAWAL_RELAYER);
    (bool ok,) = address(operationExecutor).call(outer);
    require(ok, "the padded relay reverted");
    txGas = RelayerTransaction.lastTxGas(outer);
    priced = ((potBefore - _pot()) * 1e18) / (RELAY_GAS_PRICE * _feedTokenWeiPerEth());
  }

  function _withdrawals(uint256 _count, address _tipRecipient)
    internal
    returns (IOxidePortal.WithdrawArgs[] memory args)
  {
    require(_count <= 2, "one tree level holds two withdrawals");
    WithdrawParams[] memory params = new WithdrawParams[](_count);
    bytes32[] memory leaves = new bytes32[](2);
    for (uint256 i = 0; i < _count; i++) {
      params[i] = _relayedWithdrawalParams(_farmedRecipient(i), i, keccak256(abi.encode("farmedWithdrawal", i)));
      leaves[i] = _messageHash(params[i]);
    }
    bytes32[] memory siblings = _pathOfLength(RELAYED_WITHDRAWAL_PATH_DEPTH);
    if (_count == 1) {
      leaves[1] = siblings[0];
    }
    bytes32 node = Hash.sha256ToField(bytes.concat(leaves[0], leaves[1]));
    for (uint256 height = 1; height < RELAYED_WITHDRAWAL_PATH_DEPTH; height++) {
      node = Hash.sha256ToField(bytes.concat(node, siblings[height]));
    }
    _insertRelayedWithdrawalRoot(node);

    args = new IOxidePortal.WithdrawArgs[](_count);
    for (uint256 i = 0; i < _count; i++) {
      bytes32[] memory path = _pathOfLength(RELAYED_WITHDRAWAL_PATH_DEPTH);
      path[0] = leaves[1 - i];
      args[i] = _relayedWithdrawArgs(params[i], path, _tipRecipient);
    }
  }

  function _withdrawalOf(uint256 _amount, uint256 _proverTip) internal returns (IOxidePortal.WithdrawArgs memory) {
    WithdrawParams memory p = _relayedWithdrawalParams(makeAddr("smallRecipient"), 0, keccak256("smallWithdrawal"));
    p.amount = _amount;
    p.proverTip = _proverTip;
    p.processorTip = 0;
    _syncPayloadHash(p);
    (bytes32[] memory path, bytes32 root) = _pathAndRoot(_messageHash(p), 0, RELAYED_WITHDRAWAL_PATH_DEPTH);
    _insertRelayedWithdrawalRoot(root);
    return _relayedWithdrawArgs(p, path, address(operationExecutor));
  }

  function _farmedRecipient(uint256 _index) internal returns (address) {
    return makeAddr(string.concat("farmedRecipient", vm.toString(_index)));
  }

  function _assertLandedUnpaid(IOxidePortal.WithdrawArgs memory _args, uint256 _potBefore) internal view {
    assertTrue(portal.$isWithdrawalSpent(_args.withdrawalId), "the withdrawal must still land");
    assertEq(_pot(), _potBefore, "the pot must be untouched");
  }

  function _execute(address _from, address _target, bytes memory _data) internal {
    _execute(_from, _from, _target, _data);
  }

  function _execute(address _sender, address _origin, address _target, bytes memory _data) internal {
    vm.prank(_sender, _origin);
    operationExecutor.execute(_target, _data, IERC20(address(underlying)), 0, 0, 0);
  }

  function _executeThrough(OperationExecutor _executor, address _from, address _target, bytes memory _data) internal {
    vm.prank(_from, _from);
    _executor.execute(_target, _data, IERC20(address(underlying)), 0, 0, 0);
  }

  function _pot() internal view returns (uint256) {
    return underlying.balanceOf(address(plainWithdrawalSubsidy));
  }
}
