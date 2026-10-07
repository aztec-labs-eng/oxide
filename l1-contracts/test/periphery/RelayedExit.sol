// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;
import {Test} from "forge-std/Test.sol";
import {console2} from "forge-std/console2.sol";
import {Vm} from "forge-std/Vm.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import {Outbox} from "@aztec/core/messagebridge/Outbox.sol";
import {IOutbox} from "@aztec/core/interfaces/messagebridge/IOutbox.sol";
import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";
import {Constants} from "@aztec/core/libraries/ConstantsGen.sol";

import {
  HonkVerifier as FrozenNotesHonkVerifier,
  Honk as FrozenNotesHonk,
  Transcript as FrozenNotesTranscript,
  TranscriptLib as FrozenNotesTranscriptLib
} from "@generated/FrozenNotesRefundVerifier.sol";
import {
  HonkVerifier as FrozenDepositHonkVerifier,
  Honk as FrozenDepositHonk,
  Transcript as FrozenDepositTranscript,
  TranscriptLib as FrozenDepositTranscriptLib
} from "@generated/FrozenDepositRefundVerifier.sol";
import {
  HonkVerifier as UnprocessedDepositHonkVerifier,
  Honk as UnprocessedDepositHonk,
  Transcript as UnprocessedDepositTranscript,
  TranscriptLib as UnprocessedDepositTranscriptLib
} from "@generated/UnprocessedDepositRefundVerifier.sol";

import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {IExecutor} from "@core/interfaces/IExecutor.sol";
import {WithdrawalSubsidy} from "@periphery/WithdrawalSubsidy.sol";

import {RelayedWithdrawal} from "@test/periphery/RelayedWithdrawal.sol";

contract FrozenNotesRefundWorkload is FrozenNotesHonkVerifier {
  function priceVerification(bytes calldata _proof, bytes32[] calldata _publicInputs)
    external
    view
    returns (bool sumcheckPassed, bool shpleminiPassed)
  {
    FrozenNotesHonk.VerificationKey memory vk = loadVerificationKey();
    FrozenNotesHonk.Proof memory p = FrozenNotesTranscriptLib.loadProof(_proof, $LOG_N);
    FrozenNotesTranscript memory t =
      FrozenNotesTranscriptLib.generateTranscript(p, _publicInputs, $VK_HASH, $NUM_PUBLIC_INPUTS, $LOG_N);
    t.relationParameters.publicInputsDelta = computePublicInputDelta(
      _publicInputs, p.pairingPointObject, t.relationParameters.beta, t.relationParameters.gamma, 5
    );
    sumcheckPassed = verifySumcheck(p, t);
    shpleminiPassed = verifyShplemini(p, vk, t);
  }
}

contract FrozenDepositRefundWorkload is FrozenDepositHonkVerifier {
  function priceVerification(bytes calldata _proof, bytes32[] calldata _publicInputs)
    external
    view
    returns (bool sumcheckPassed, bool shpleminiPassed)
  {
    FrozenDepositHonk.VerificationKey memory vk = loadVerificationKey();
    FrozenDepositHonk.Proof memory p = FrozenDepositTranscriptLib.loadProof(_proof, $LOG_N);
    FrozenDepositTranscript memory t =
      FrozenDepositTranscriptLib.generateTranscript(p, _publicInputs, $VK_HASH, $NUM_PUBLIC_INPUTS, $LOG_N);
    t.relationParameters.publicInputsDelta = computePublicInputDelta(
      _publicInputs, p.pairingPointObject, t.relationParameters.beta, t.relationParameters.gamma, 5
    );
    sumcheckPassed = verifySumcheck(p, t);
    shpleminiPassed = verifyShplemini(p, vk, t);
  }
}

contract UnprocessedDepositRefundWorkload is UnprocessedDepositHonkVerifier {
  function priceVerification(bytes calldata _proof, bytes32[] calldata _publicInputs)
    external
    view
    returns (bool sumcheckPassed, bool shpleminiPassed)
  {
    UnprocessedDepositHonk.VerificationKey memory vk = loadVerificationKey();
    UnprocessedDepositHonk.Proof memory p = UnprocessedDepositTranscriptLib.loadProof(_proof, $LOG_N);
    UnprocessedDepositTranscript memory t =
      UnprocessedDepositTranscriptLib.generateTranscript(p, _publicInputs, $VK_HASH, $NUM_PUBLIC_INPUTS, $LOG_N);
    t.relationParameters.publicInputsDelta = computePublicInputDelta(
      _publicInputs, p.pairingPointObject, t.relationParameters.beta, t.relationParameters.gamma, 5
    );
    sumcheckPassed = verifySumcheck(p, t);
    shpleminiPassed = verifyShplemini(p, vk, t);
  }
}

abstract contract PricedExitAssertions is Test {
  uint256 internal constant PRICED_EXIT_TOLERANCE = 2000;

  function _assertPaysItsGas(string memory _label, uint256 _txGas, uint256 _priced) internal pure {
    console2.log(_label, "tx gas", _txGas);
    console2.log(_label, "priced", _priced);
    assertLe(_priced, _txGas, "the subsidy pays more gas than the relayer's transaction uses: a relayer farms it");
    assertGe(_priced + PRICED_EXIT_TOLERANCE, _txGas, "the subsidy pays less gas than a relayer spends on this exit");
  }
}

abstract contract RelayedExit is RelayedWithdrawal {
  uint256 internal constant SUMCHECK_UNIVARIATES_OFFSET = 8 * 0x20 + 8 * 0x40;
  uint256 internal constant BATCHED_RELATION_PARTIAL_LENGTH = 8;
  uint256 internal constant FROZEN_NOTES_REFUND_LOG_N = 18;
  uint256 internal constant FROZEN_DEPOSIT_REFUND_LOG_N = 17;
  uint256 internal constant UNPROCESSED_DEPOSIT_REFUND_LOG_N = 17;

  uint256 internal constant INBOX_SUBTREE_SIZE = 1 << Constants.L1_TO_L2_MSG_SUBTREE_HEIGHT;

  uint256 internal constant RELAYED_REFUND_AMOUNT = 10 ether;
  uint256 internal constant RELAYED_REFUND_TIP = 1 ether;

  function _setupOutbox() internal virtual override {
    wiredOutbox = IOutbox(address(new Outbox(address(rollup), ROLLUP_VERSION)));
  }

  function setUp() public virtual override {
    fpcFundingCut = 0.1 ether;
    super.setUp();
    underlying.mint(address(withdrawalSubsidy), 1_000_000 ether);
    vm.startPrank(OWNER);
    for (uint256 flow = 0; flow <= uint256(IExecutor.Flow.UnprocessedDepositRefund); flow++) {
      withdrawalSubsidy.setFlowPricing(
        IExecutor.Flow(flow), WithdrawalSubsidy.FlowPricing({startPriceWei: 0, maxSubsidy: 1000 ether})
      );
    }
    vm.stopPrank();
    _fundRelayAccounts();
    vm.fee(RELAY_GAS_PRICE);
    vm.txGasPrice(RELAY_GAS_PRICE);
  }

  function _relayFrozenNotesRefund(uint256 _notes) internal returns (uint256 txGas, uint256 priced) {
    frozenNotesRefundVerifier.setAcceptAll(true);
    _freezeAsOwner();
    (bytes memory inner, address recipient) =
      _frozenNotesRefundCall(1, RELAYED_REFUND_AMOUNT, RELAYED_REFUND_TIP, address(operationExecutor), _notes);
    return _relayExit(inner, recipient);
  }

  function _relayFrozenDepositRefund() internal returns (uint256 txGas, uint256 priced) {
    frozenDepositRefundVerifier.setAcceptAll(true);
    _freezeAsOwner();
    (bytes memory inner, address recipient) =
      _frozenDepositRefundCall(1, RELAYED_REFUND_AMOUNT, RELAYED_REFUND_TIP, address(operationExecutor));
    return _relayExit(inner, recipient);
  }

  function _relayUnprocessedDepositRefund() internal returns (uint256 txGas, uint256 priced) {
    unprocessedDepositRefundVerifier.setAcceptAll(true);
    _freezeAsOwner();
    (bytes memory inner, address recipient) =
      _unprocessedDepositRefundCall(1, RELAYED_REFUND_AMOUNT, RELAYED_REFUND_TIP, address(operationExecutor));
    return _relayExit(inner, recipient);
  }

  function _frozenNotesVerificationGas() internal returns (uint256) {
    return _verificationGas(address(new FrozenNotesRefundWorkload()), "frozen_notes_refund", FROZEN_NOTES_REFUND_LOG_N);
  }

  function _frozenDepositVerificationGas() internal returns (uint256) {
    return
      _verificationGas(address(new FrozenDepositRefundWorkload()), "frozen_deposit_refund", FROZEN_DEPOSIT_REFUND_LOG_N);
  }

  function _unprocessedDepositVerificationGas() internal returns (uint256) {
    return _verificationGas(
      address(new UnprocessedDepositRefundWorkload()), "unprocessed_deposit_refund", UNPROCESSED_DEPOSIT_REFUND_LOG_N
    );
  }

  function _refundParams(address _recipient, uint256 _amount, uint256 _tip)
    internal
    view
    returns (WithdrawParams memory p)
  {
    p = _defaultWithdrawParams();
    p.recipient = _recipient;
    p.amount = _amount;
    p.processorTip = _tip;
    _syncPayloadHash(p);
  }

  function _frozenNotesRefundCall(uint256 _seed, uint256 _amount, uint256 _tip, address _tipRecipient, uint256 _notes)
    internal
    returns (bytes memory callData, address recipient)
  {
    recipient = address(uint160(uint256(keccak256(abi.encode("notesRecipient", _seed)))));
    WithdrawParams memory p = _refundParams(recipient, _amount, _tip);

    bytes32[] memory nullifiers = new bytes32[](_notes);
    for (uint256 i = 0; i < _notes; i++) {
      nullifiers[i] = keccak256(abi.encode("notesNullifier", _seed, i));
    }

    (bytes memory proof,) = _fixtureProof("frozen_notes_refund");

    callData = abi.encodeCall(
      IOxidePortal.refundFrozenNotes,
      (IOxidePortal.RefundFrozenNotesArgs({
          executor: p.executor,
          userPayload: _userPayload(p),
          relayerPayload: _relayerPayload(_tipRecipient, address(withdrawalSubsidy)),
          amount: p.amount,
          nullifiers: nullifiers,
          proof: proof,
          teeSignature: _signTee(teePk, _frozenNotesRefundFinalDigest(p, nullifiers))
        }))
    );
  }

  function _frozenDepositRefundCall(uint256 _seed, uint256 _amount, uint256 _tip, address _tipRecipient)
    internal
    returns (bytes memory callData, address recipient)
  {
    recipient = address(uint160(uint256(keccak256(abi.encode("depositRecipient", _seed)))));
    WithdrawParams memory p = _refundParams(recipient, _amount, _tip);

    bytes32 siloedNullifier = keccak256(abi.encode("depositNullifier", _seed));
    (bytes memory proof,) = _fixtureProof("frozen_deposit_refund");

    callData = abi.encodeCall(
      IOxidePortal.refundFrozenDeposit,
      (IOxidePortal.RefundFrozenDepositArgs({
          executor: p.executor,
          userPayload: _userPayload(p),
          relayerPayload: _relayerPayload(_tipRecipient, address(withdrawalSubsidy)),
          amount: p.amount,
          siloedNullifier: siloedNullifier,
          proof: proof,
          teeSignature: _signTee(teePk, _frozenDepositRefundFinalDigest(p, siloedNullifier))
        }))
    );
  }

  function _unprocessedDepositRefundCall(uint256 _seed, uint256 _amount, uint256 _tip, address _tipRecipient)
    internal
    returns (bytes memory callData, address recipient)
  {
    recipient = address(uint160(uint256(keccak256(abi.encode("unprocessedRecipient", _seed)))));
    WithdrawParams memory p = _refundParams(recipient, _amount, _tip);

    bytes32 siloedNullifier = keccak256(abi.encode("unprocessedNullifier", _seed));
    bytes32 messageHash = keccak256(abi.encode("unprocessedMessage", _seed));
    uint256 messageLeafIndex = 5000 + _seed;
    bytes32[] memory inboxSiblingPath = _primeInbox(messageHash, messageLeafIndex);

    (bytes memory proof,) = _fixtureProof("unprocessed_deposit_refund");

    callData = abi.encodeCall(
      IOxidePortal.refundUnprocessedDeposit,
      (IOxidePortal.RefundUnprocessedDepositArgs({
          executor: p.executor,
          userPayload: _userPayload(p),
          relayerPayload: _relayerPayload(_tipRecipient, address(withdrawalSubsidy)),
          amount: p.amount,
          siloedNullifier: siloedNullifier,
          messageHash: messageHash,
          messageLeafIndex: messageLeafIndex,
          inboxSiblingPath: inboxSiblingPath,
          proof: proof,
          teeSignature: _signTee(
            teePk, _unprocessedDepositRefundFinalDigest(p, messageHash, messageLeafIndex, siloedNullifier)
          )
        }))
    );
  }

  function _primeInbox(bytes32 _messageHash, uint256 _messageLeafIndex) internal returns (bytes32[] memory path) {
    uint256 checkpointNumber = (_messageLeafIndex / INBOX_SUBTREE_SIZE) + Constants.INITIAL_CHECKPOINT_NUMBER;
    uint256 subtreeIndex = _messageLeafIndex % INBOX_SUBTREE_SIZE;
    path = _pathOfLength(Constants.L1_TO_L2_MSG_SUBTREE_HEIGHT);

    bytes32 node = _messageHash;
    for (uint256 i = 0; i < path.length; i++) {
      node = ((subtreeIndex >> i) & 1) == 1
        ? Hash.sha256ToField(bytes.concat(path[i], node))
        : Hash.sha256ToField(bytes.concat(node, path[i]));
    }
    inbox.setRoot(checkpointNumber, node);
    inbox.setInProgress(uint64(checkpointNumber + 1));
  }

  function _verificationGas(address _workload, string memory _fixture, uint256 _logN) internal returns (uint256) {
    (bytes memory proof, bytes32[] memory publicInputs) = _fixtureProof(_fixture);
    uint256 end = SUMCHECK_UNIVARIATES_OFFSET + _logN * BATCHED_RELATION_PARTIAL_LENGTH * 0x20;
    for (uint256 i = SUMCHECK_UNIVARIATES_OFFSET; i < end; i++) {
      proof[i] = 0;
    }

    bytes memory callData = abi.encodeCall(FrozenNotesRefundWorkload.priceVerification, (proof, publicInputs));
    (bool ok,) = _workload.staticcall(callData);
    require(ok, "the refund verifier did not run its full workload");
    return _lastCallCost(callData) - _calldataGas(callData);
  }

  function _fixtureProof(string memory _fixture)
    internal
    view
    returns (bytes memory proof, bytes32[] memory publicInputs)
  {
    string memory json = vm.readFile(string.concat("./test/fixtures/", _fixture, "_proof.json"));
    proof = vm.parseJsonBytes(json, ".proof");
    publicInputs = vm.parseJsonBytes32Array(json, ".publicInputs");
  }

  function _calldataGas(bytes memory _data) internal pure returns (uint256 total) {
    for (uint256 i = 0; i < _data.length; i++) {
      total += _data[i] == 0 ? 4 : 16;
    }
  }

  function _lastCallCost(bytes memory _callData) internal returns (uint256) {
    Vm.Gas memory g = vm.lastCallGas();
    uint256 burnt = uint256(g.gasTotalUsed);
    uint256 refunded = uint256(int256(g.gasRefunded));
    return _calldataGas(_callData) + burnt - (refunded < burnt / 5 ? refunded : burnt / 5);
  }

  function _fund(address _to, uint256 _amount) internal virtual override {
    underlying.mint(_to, _amount);
  }

  function _payoutToken() internal view virtual override returns (IERC20) {
    return IERC20(address(underlying));
  }
}
