// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Vm} from "forge-std/Vm.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";
import {IExecutor} from "@core/interfaces/IExecutor.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {OperationExecutor} from "@periphery/OperationExecutor.sol";
import {StablecoinWithdrawalSubsidy} from "@periphery/StablecoinWithdrawalSubsidy.sol";
import {Errors} from "@periphery/Errors.sol";
import {RelayedExit} from "@test/periphery/RelayedExit.sol";
import {SubsidyFarmSafety} from "@test/subsidy-check/subsidies/SubsidyFarmSafety.sol";

contract PassThroughExecutor is IExecutor {
  function execute(IExecutor.Flow, uint256, bytes calldata, bytes calldata) external {}
}

contract StablecoinWithdrawalSubsidyFarmSafetyTest is RelayedExit, SubsidyFarmSafety {
  uint256 internal constant TIP_RECIPIENT_IS_NOT_THE_EXECUTOR = 0;
  uint256 internal constant EXIT_OF_ANOTHER_EXECUTOR = 1;
  uint256 internal constant RECIPIENT_IS_THE_RELAYER = 2;
  uint256 internal constant OWN_SHAPES = 3;

  WithdrawParams[2] internal leaves;
  bytes32[2] internal leafHashes;
  uint256 internal seed;
  uint256[] internal staged;
  address[] internal stagedTipRecipients;

  function setUp() public override {
    super.setUp();
    teeSigner = TEST_TEE_SIGNER;
    teePk = TEST_TEE_PK;
    _registerSigner();
  }

  function _subsidy() internal view override returns (address) {
    return address(stablecoinWithdrawalSubsidy);
  }

  function _payoutToken() internal view override(RelayedExit, SubsidyFarmSafety) returns (IERC20) {
    return IERC20(address(underlying));
  }

  function _executor() internal view override returns (OperationExecutor) {
    return operationExecutor;
  }

  function _pot() internal view override returns (uint256) {
    return underlying.balanceOf(address(stablecoinWithdrawalSubsidy));
  }

  function _relayFee() internal pure override returns (uint256) {
    return RELAYED_WITHDRAWAL_TIP;
  }

  function _capEachPayment(uint256 _cap) internal override {
    (uint256 startPriceWei,) = stablecoinWithdrawalSubsidy.$pricing();
    vm.prank(OWNER);
    stablecoinWithdrawalSubsidy.setPricing(
      StablecoinWithdrawalSubsidy.Pricing({startPriceWei: startPriceWei, maxSubsidy: _cap})
    );
  }

  function _stage(uint256 _seed) internal override {
    seed = _seed;
    for (uint256 i = 0; i < 2; i++) {
      leaves[i] = _relayedWithdrawalParams(
        address(uint160(uint256(keccak256(abi.encode("farmedRecipient", _seed, i))))),
        i,
        keccak256(abi.encode("farmedWithdrawal", _seed, i))
      );
      leafHashes[i] = _messageHash(leaves[i]);
    }
    bytes32[] memory siblings = _pathOfLength(RELAYED_WITHDRAWAL_PATH_DEPTH);
    bytes32 node = Hash.sha256ToField(bytes.concat(leafHashes[0], leafHashes[1]));
    for (uint256 height = 1; height < RELAYED_WITHDRAWAL_PATH_DEPTH; height++) {
      node = Hash.sha256ToField(bytes.concat(node, siblings[height]));
    }
    _insertRelayedWithdrawalRoot(node);
    delete staged;
    delete stagedTipRecipients;
    vm.getRecordedLogs();
    vm.recordLogs();
  }

  function _relayCall(address _relayer, uint256 _index) internal override returns (bytes memory) {
    bytes32[] memory path = _pathOfLength(RELAYED_WITHDRAWAL_PATH_DEPTH);
    path[0] = leafHashes[1 - _index];
    staged.push(_index);
    stagedTipRecipients.push(_relayer);
    return abi.encodeCall(IOxidePortal.withdraw, (_relayedWithdrawArgs(leaves[_index], path, _relayer)));
  }

  function _isRelayerTransaction(uint256 _shape) internal pure override returns (bool) {
    return _shape == RELAYER || _shape == SAME_CODE_EXECUTOR;
  }

  function _stillRuns(uint256 _shape) internal pure override returns (bool) {
    return _shape == CONTRACT_CALLER || _shape == DELEGATED_EOA || _shape == CONSTRUCTOR_CALLER
      || _shape == OTHER_PAYOUT_TOKEN || _shape == SHARED_SHAPES + TIP_RECIPIENT_IS_NOT_THE_EXECUTOR;
  }

  function _reverts(uint256 _shape) internal pure override returns (bool) {
    return _shape == BATCH || _shape == CALLING_TARGET || _shape == DIRECT_CALL || _shape == OTHER_CODE_EXECUTOR
      || _shape == NESTED_EXECUTE || _shape == REPLAY || _shape == SHARED_SHAPES + EXIT_OF_ANOTHER_EXECUTOR;
  }

  function _assertTheOperationsRan() internal override {
    assertGt(staged.length, 0, "no withdrawal was staged, so the check tests nothing");
    Vm.Log[] memory logs = vm.getRecordedLogs();
    for (uint256 i = 0; i < staged.length; i++) {
      WithdrawParams storage leaf = leaves[staged[i]];
      assertTrue(portal.$isWithdrawalSpent(leaf.withdrawalId), "a call that is not a relayer transaction did not land");
      assertGt(underlying.balanceOf(leaf.recipient), 0, "a withdrawal that landed did not pay its recipient");
      assertTrue(
        _paidTheTip(logs, stagedTipRecipients[i]),
        "a withdrawal did not pay its tip to the recipient that the call names"
      );
    }
  }

  function _paidTheTip(Vm.Log[] memory _logs, address _tipRecipient) internal view returns (bool) {
    for (uint256 i = 0; i < _logs.length; i++) {
      Vm.Log memory log = _logs[i];
      if (
        log.emitter == address(underlying) && log.topics.length == 3
          && log.topics[0] == keccak256("Transfer(address,address,uint256)")
          && log.topics[1] == bytes32(uint256(uint160(address(stablecoinWithdrawalExecutor))))
          && log.topics[2] == bytes32(uint256(uint160(_tipRecipient)))
          && abi.decode(log.data, (uint256)) == RELAYED_WITHDRAWAL_TIP
      ) {
        return true;
      }
    }
    return false;
  }

  function _ownShapes() internal pure override returns (uint256) {
    return OWN_SHAPES;
  }

  function _sendOwnShape(uint256 _shape, address _caller, uint256) internal override returns (bool) {
    if (_shape == TIP_RECIPIENT_IS_NOT_THE_EXECUTOR) {
      return _send(_caller, address(operationExecutor), _outer(_relayCall(_caller, 0), _payoutToken()));
    }
    if (_shape == RECIPIENT_IS_THE_RELAYER) {
      return _sendExitToTheRelayer(_caller);
    }
    return _sendExitOfAnotherExecutor(_caller);
  }

  function _sendExitToTheRelayer(address _caller) internal returns (bool ok) {
    WithdrawParams memory p =
      _relayedWithdrawalParams(_caller, 0, keccak256(abi.encode("relayerRecipientWithdrawal", seed)));
    (bytes32[] memory path, bytes32 root) = _pathAndRoot(_messageHash(p), 0, RELAYED_WITHDRAWAL_PATH_DEPTH);
    _insertRelayedWithdrawalRoot(root);
    IOxidePortal.WithdrawArgs memory args = _relayedWithdrawArgs(p, path, address(operationExecutor));
    uint256 callerBefore = underlying.balanceOf(_caller);

    ok =
      _send(_caller, address(operationExecutor), _outer(abi.encodeCall(IOxidePortal.withdraw, (args)), _payoutToken()));

    assertTrue(ok, "a withdrawal to the relayer did not run");
    assertTrue(portal.$isWithdrawalSpent(p.withdrawalId), "a withdrawal to the relayer did not land");
    assertEq(
      underlying.balanceOf(_caller) - callerBefore,
      p.amount - p.proverTip - stablecoinWithdrawalFee,
      "the relayer did not get the withdrawal and its tip, and nothing more"
    );
  }

  function _sendExitOfAnotherExecutor(address _caller) internal returns (bool) {
    WithdrawParams memory p = _relayedWithdrawalParams(
      address(uint160(uint256(keccak256(abi.encode("passThroughRecipient", seed))))),
      0,
      keccak256(abi.encode("passThroughWithdrawal", seed))
    );
    p.executor = address(new PassThroughExecutor());
    (bytes32[] memory path, bytes32 root) = _pathAndRoot(_messageHash(p), 0, RELAYED_WITHDRAWAL_PATH_DEPTH);
    _insertRelayedWithdrawalRoot(root);
    IOxidePortal.WithdrawArgs memory args = _relayedWithdrawArgs(p, path, address(operationExecutor));

    vm.prank(_caller, _caller);
    (bool ok, bytes memory ret) =
      address(operationExecutor).call(_outer(abi.encodeCall(IOxidePortal.withdraw, (args)), _payoutToken()));
    assertFalse(ok, "the relay of another executor's exit landed");
    assertEq(
      ret,
      abi.encodeWithSelector(Errors.StablecoinWithdrawalSubsidy__UnexpectedExecutor.selector, p.executor),
      "the relay of another executor's exit reverted for another reason"
    );

    vm.prank(_caller, _caller);
    portal.withdraw(args);
    assertTrue(portal.$isWithdrawalSpent(p.withdrawalId), "the exit of another executor is not a valid withdrawal");
    return ok;
  }
}
