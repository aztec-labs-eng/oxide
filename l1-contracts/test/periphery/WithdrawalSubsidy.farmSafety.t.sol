// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import {Outbox} from "@aztec/core/messagebridge/Outbox.sol";
import {IOutbox} from "@aztec/core/interfaces/messagebridge/IOutbox.sol";
import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";

import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {IExecutor} from "@core/interfaces/IExecutor.sol";
import {OperationExecutor} from "@periphery/OperationExecutor.sol";
import {WithdrawalSubsidy} from "@periphery/WithdrawalSubsidy.sol";

import {RelayedWithdrawal} from "@test/periphery/RelayedWithdrawal.sol";

contract WithdrawalBatch {
  function withdrawAll(IOxidePortal _portal, IOxidePortal.WithdrawArgs[] calldata _args) external {
    for (uint256 i = 0; i < _args.length; i++) {
      _portal.withdraw(_args[i]);
    }
  }
}

contract WithdrawalSubsidyFarmSafetyTest is RelayedWithdrawal {
  uint256 internal constant CAP = 1 ether;
  address internal constant FARMER = address(0xFA12);

  WithdrawalBatch internal batch;

  function _setupOutbox() internal override {
    wiredOutbox = IOutbox(address(new Outbox(address(rollup), ROLLUP_VERSION)));
  }

  function setUp() public virtual override {
    fpcFundingCut = 0.1 ether;
    super.setUp();
    batch = new WithdrawalBatch();
    underlying.mint(address(withdrawalSubsidy), 1_000_000 ether);
    vm.prank(OWNER);
    withdrawalSubsidy.setFlowPricing(
      IExecutor.Flow.Withdrawal, WithdrawalSubsidy.FlowPricing({startPriceWei: 0, maxSubsidy: CAP})
    );
    vm.fee(RELAY_GAS_PRICE);
    vm.txGasPrice(RELAY_GAS_PRICE);
    assertEq(withdrawalSubsidy.quoteSubsidy(IExecutor.Flow.Withdrawal), CAP, "every withdrawal quotes the cap");
  }

  function test_GivenARelayerTransaction_ThenTheWithdrawalIsPaid()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee")
  {
    IOxidePortal.WithdrawArgs[] memory args = _withdrawals(1, address(operationExecutor));
    uint256 potBefore = _pot();

    _execute(FARMER, address(portal), abi.encodeCall(IOxidePortal.withdraw, (args[0])));

    assertEq(potBefore - _pot(), CAP, "a relayer transaction is paid the subsidy");
    assertEq(underlying.balanceOf(FARMER), RELAYED_WITHDRAWAL_TIP + CAP, "the relayer gets the tip and the subsidy");
  }

  function test_GivenADirectCallToThePortal_ThenTheWithdrawalLandsAndThePotIsUntouched()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee")
  {
    IOxidePortal.WithdrawArgs[] memory args = _withdrawals(1, FARMER);
    uint256 potBefore = _pot();

    vm.prank(FARMER, FARMER);
    portal.withdraw(args[0]);

    assertTrue(portal.$isWithdrawalSpent(args[0].withdrawalId), "the direct withdrawal must still land");
    assertEq(underlying.balanceOf(FARMER), RELAYED_WITHDRAWAL_TIP, "the direct caller gets the tip alone");
    assertEq(_pot(), potBefore, "the pot must be untouched");
  }

  function test_GivenABatchThroughTheExecutor_ThenOnlyOneWithdrawalIsPaid()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee")
  {
    IOxidePortal.WithdrawArgs[] memory args = _withdrawals(2, address(operationExecutor));
    uint256 potBefore = _pot();

    _execute(FARMER, address(batch), abi.encodeCall(WithdrawalBatch.withdrawAll, (portal, args)));

    assertTrue(portal.$isWithdrawalSpent(args[0].withdrawalId), "the first withdrawal must land");
    assertTrue(portal.$isWithdrawalSpent(args[1].withdrawalId), "the second withdrawal must land");
    assertEq(potBefore - _pot(), CAP, "a transaction is paid one withdrawal subsidy");
    assertEq(underlying.balanceOf(FARMER), 2 * RELAYED_WITHDRAWAL_TIP + CAP, "the batch gets both tips");
  }

  function test_GivenAContractCaller_ThenTheWithdrawalLandsAndThePotIsUntouched()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee")
  {
    IOxidePortal.WithdrawArgs[] memory args = _withdrawals(1, address(operationExecutor));
    uint256 potBefore = _pot();

    _execute(address(batch), FARMER, address(portal), abi.encodeCall(IOxidePortal.withdraw, (args[0])));

    assertTrue(portal.$isWithdrawalSpent(args[0].withdrawalId), "the withdrawal must still land");
    assertEq(underlying.balanceOf(address(batch)), RELAYED_WITHDRAWAL_TIP, "the contract gets the tip alone");
    assertEq(_pot(), potBefore, "the pot must be untouched");
  }

  function test_GivenADelegatedEOA_ThenTheWithdrawalLandsAndThePotIsUntouched()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee")
  {
    vm.etch(FARMER, abi.encodePacked(hex"ef0100", address(batch)));
    IOxidePortal.WithdrawArgs[] memory args = _withdrawals(1, address(operationExecutor));
    uint256 potBefore = _pot();

    _execute(FARMER, address(portal), abi.encodeCall(IOxidePortal.withdraw, (args[0])));

    assertTrue(portal.$isWithdrawalSpent(args[0].withdrawalId), "the withdrawal must still land");
    assertEq(underlying.balanceOf(FARMER), RELAYED_WITHDRAWAL_TIP, "the delegated EOA gets the tip alone");
    assertEq(_pot(), potBefore, "the pot must be untouched");
  }

  function _withdrawals(uint256 _count, address _tipRecipient)
    internal
    returns (IOxidePortal.WithdrawArgs[] memory args)
  {
    require(_count <= 2, "one tree level holds two withdrawals");
    WithdrawParams[] memory params = new WithdrawParams[](_count);
    bytes32[] memory leaves = new bytes32[](2);
    for (uint256 i = 0; i < _count; i++) {
      params[i] = _relayedWithdrawalParams(
        makeAddr(string.concat("farmedRecipient", vm.toString(i))), i, keccak256(abi.encode("farmedWithdrawal", i))
      );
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
    _fund(address(portal), _count * RELAYED_WITHDRAWAL_AMOUNT);

    args = new IOxidePortal.WithdrawArgs[](_count);
    for (uint256 i = 0; i < _count; i++) {
      bytes32[] memory path = _pathOfLength(RELAYED_WITHDRAWAL_PATH_DEPTH);
      path[0] = leaves[1 - i];
      args[i] = _relayedWithdrawArgs(params[i], path, _tipRecipient);
    }
  }

  function _execute(address _from, address _target, bytes memory _data) internal {
    _execute(_from, _from, _target, _data);
  }

  function _execute(address _sender, address _origin, address _target, bytes memory _data) internal {
    vm.prank(_sender, _origin);
    operationExecutor.executeWithGasFloor(_target, _data, IERC20(address(underlying)), 0, 0, 0);
  }

  function _pot() internal view returns (uint256) {
    return underlying.balanceOf(address(withdrawalSubsidy));
  }

  function _fund(address _to, uint256 _amount) internal override {
    underlying.mint(_to, _amount);
  }

  function _payoutToken() internal view override returns (IERC20) {
    return IERC20(address(underlying));
  }
}
