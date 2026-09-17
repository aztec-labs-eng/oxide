// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;
import {console2} from "forge-std/console2.sol";
import {Vm} from "forge-std/Vm.sol";

import {Outbox} from "@aztec/core/messagebridge/Outbox.sol";
import {IOutbox} from "@aztec/core/interfaces/messagebridge/IOutbox.sol";
import {Epoch} from "@aztec/shared/libraries/TimeMath.sol";
import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";

import {HonkVerifier, Honk, Transcript, TranscriptLib} from "@generated/FrozenNotesRefundVerifier.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {IWithdrawalExecutor} from "@core/interfaces/IWithdrawalExecutor.sol";
import {WithdrawalSubsidyManager} from "@periphery/WithdrawalSubsidyManager.sol";
import {AggregatorV3Interface} from "@periphery/interfaces/AggregatorV3Interface.sol";

import {OxidePortalBase} from "@test/core/OxidePortalBase.t.sol";
import {MockV3Aggregator} from "@test/mocks/MockV3Aggregator.sol";

import {DeployWithdrawalSubsidyManager} from "../../script/DeployWithdrawalSubsidyManager.s.sol";

interface VmCool {
  function cool(address) external;
}

contract RefundVerifierWorkload is HonkVerifier {
  function priceVerification(bytes calldata _proof, bytes32[] calldata _publicInputs)
    external
    view
    returns (bool sumcheckPassed, bool shpleminiPassed)
  {
    Honk.VerificationKey memory vk = loadVerificationKey();
    Honk.Proof memory p = TranscriptLib.loadProof(_proof, $LOG_N);
    Transcript memory t = TranscriptLib.generateTranscript(p, _publicInputs, $VK_HASH, $NUM_PUBLIC_INPUTS, $LOG_N);
    t.relationParameters.publicInputsDelta = computePublicInputDelta(
      _publicInputs, p.pairingPointObject, t.relationParameters.beta, t.relationParameters.gamma, 5
    );
    sumcheckPassed = verifySumcheck(p, t);
    shpleminiPassed = verifyShplemini(p, vk, t);
  }
}

contract ModeledGasDefaults is DeployWithdrawalSubsidyManager {
  function withdrawalModeledGas() external pure returns (uint256) {
    return DEFAULT_WITHDRAWAL_MODELED_GAS;
  }

  function refundModeledGas() external pure returns (uint256) {
    return DEFAULT_REFUND_MODELED_GAS;
  }
}

contract WithdrawalSubsidyManagerModeledGasTest is OxidePortalBase {
  uint256 internal constant INTRINSIC_TX_GAS = 21_000;
  uint256 internal constant HEADROOM_PERCENT = 115;
  uint256 internal constant TYPICAL_PATH_DEPTH = 20;
  uint256 internal constant REFUND_PROOF_BYTES = 8480;
  uint256 internal constant SUMCHECK_UNIVARIATES_OFFSET = 8 * 0x20 + 8 * 0x40;
  uint256 internal constant SUMCHECK_UNIVARIATES_BYTES = 18 * 8 * 0x20;

  address internal constant RELAYER = address(0x9E14);

  WithdrawalSubsidyManager internal subsidyManager;
  ModeledGasDefaults internal defaults;

  function _setupOutbox() internal override {
    wiredOutbox = IOutbox(address(new Outbox(address(rollup), ROLLUP_VERSION)));
  }

  function setUp() public virtual override {
    fpcFundingCut = 0.1 ether;
    super.setUp();
    defaults = new ModeledGasDefaults();
    subsidyManager = new WithdrawalSubsidyManager(
      OWNER, address(portal), AggregatorV3Interface(address(new MockV3Aggregator(8, 2500e8)))
    );
    underlying.mint(address(subsidyManager), 1_000_000 ether);
    vm.startPrank(OWNER);
    subsidyManager.setFlowPricing(
      IWithdrawalExecutor.Flow.Withdrawal,
      WithdrawalSubsidyManager.FlowPricing({
        startPriceWei: 0, modeledGas: defaults.withdrawalModeledGas(), maxSubsidy: 1000 ether
      })
    );
    subsidyManager.setFlowPricing(
      IWithdrawalExecutor.Flow.FrozenNotesRefund,
      WithdrawalSubsidyManager.FlowPricing({
        startPriceWei: 0, modeledGas: defaults.refundModeledGas(), maxSubsidy: 1000 ether
      })
    );
    subsidyManager.setExecutorAllowed(address(plainWithdrawalExecutor), true);
    vm.stopPrank();
    vm.fee(4 gwei);
    vm.txGasPrice(4 gwei);
  }

  function test_GivenATypicalWithdrawal_ThenTheModeledGasCoversIt()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee")
  {
    _withdrawChainCost(1, 11);
    _withdrawChainCost(2, 12);
    uint256 measured = _withdrawChainCost(3, 13);
    uint256 priced = defaults.withdrawalModeledGas() + subsidyManager.TX_OVERHEAD_GAS();

    console2.log("withdrawal, typical chain cost", measured, "priced", priced);
    assertGe(
      priced,
      measured,
      "the withdrawal gas model sits under a typical withdrawal: every relayer is paid less than it costs"
    );
    assertLe(
      priced,
      (measured * HEADROOM_PERCENT) / 100,
      "the withdrawal gas model has drifted well above a typical withdrawal"
    );
  }

  function test_GivenATypicalRefund_ThenTheModeledGasCoversIt()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee")
  {
    frozenNotesRefundVerifier.setAcceptAll(true);
    _freezeAsOwner();
    _refundChainCost(1);
    _refundChainCost(2);
    uint256 measured = _refundChainCost(3) + _honkVerificationGas();
    uint256 priced = defaults.refundModeledGas() + subsidyManager.TX_OVERHEAD_GAS();

    console2.log("refund, typical chain cost", measured, "priced", priced);
    assertGe(
      priced, measured, "the refund gas model sits under a typical refund: every relayer is paid less than it costs"
    );
    assertLe(
      priced, (measured * HEADROOM_PERCENT) / 100, "the refund gas model has drifted well above a typical refund"
    );
  }

  function _honkVerificationGas() internal returns (uint256) {
    string memory json = vm.readFile("./test/fixtures/frozen_notes_refund_proof.json");
    bytes memory proof = vm.parseJsonBytes(json, ".proof");
    bytes32[] memory publicInputs = vm.parseJsonBytes32Array(json, ".publicInputs");
    for (uint256 i = SUMCHECK_UNIVARIATES_OFFSET; i < SUMCHECK_UNIVARIATES_OFFSET + SUMCHECK_UNIVARIATES_BYTES; i++) {
      proof[i] = 0;
    }

    RefundVerifierWorkload workload = new RefundVerifierWorkload();
    bytes memory callData = abi.encodeCall(RefundVerifierWorkload.priceVerification, (proof, publicInputs));
    (bool ok,) = address(workload).staticcall(callData);
    require(ok, "the refund verifier did not run its full workload");
    return _lastCallCost(callData) - _calldataGas(callData);
  }

  function _withdrawChainCost(uint256 _seed, uint256 _leafIndex) internal returns (uint256) {
    address recipient = address(uint160(uint256(keccak256(abi.encode("withdrawalRecipient", _seed)))));
    bytes memory userPayload = abi.encode(recipient, uint256(1 ether));

    WithdrawParams memory p = _defaultWithdrawParams();
    p.recipient = recipient;
    p.leafIndex = _leafIndex;
    p.withdrawalId = bytes32(_seed);
    p.userPayloadHash = Hash.sha256ToField(userPayload);

    (bytes32[] memory path, bytes32 root) = _pathAndRoot(_messageHash(p), _leafIndex, TYPICAL_PATH_DEPTH);
    vm.prank(address(rollup));
    wiredOutbox.insert(Epoch.wrap(p.epochNumber), 1, root);

    (uint8 v, bytes32 r, bytes32 s) = vm.sign(teePk, _finalDigest(p));
    underlying.mint(address(portal), p.amount);

    bytes memory callData = abi.encodeCall(
      IOxidePortal.withdraw,
      (IOxidePortal.WithdrawArgs({
          content: _content(p),
          userPayload: userPayload,
          relayerPayload: abi.encode(RELAYER, address(subsidyManager)),
          epochNumber: p.epochNumber,
          numCheckpointsInEpoch: 1,
          leafIndex: p.leafIndex,
          path: path,
          checkpointNumber: p.checkpointNumber,
          withdrawalId: p.withdrawalId,
          teeSignature: abi.encodePacked(r, s, v)
        }))
    );
    return _chainCostOfPortalCall(callData, recipient);
  }

  function _refundChainCost(uint256 _seed) internal returns (uint256) {
    address recipient = address(uint160(uint256(keccak256(abi.encode("refundRecipient", _seed)))));
    bytes memory userPayload = abi.encode(recipient, uint256(1 ether));

    WithdrawParams memory p = _defaultWithdrawParams();
    p.recipient = recipient;
    p.amount = 10 ether;
    p.userPayloadHash = Hash.sha256ToField(userPayload);

    bytes32[] memory nullifiers = new bytes32[](1);
    nullifiers[0] = keccak256(abi.encode("refundNullifier", _seed));

    (uint8 v, bytes32 r, bytes32 s) = vm.sign(teePk, _frozenNotesRefundFinalDigest(p, nullifiers));
    underlying.mint(address(portal), p.amount);

    bytes memory callData = abi.encodeCall(
      IOxidePortal.refundFrozenNotes,
      (IOxidePortal.RefundFrozenNotesArgs({
          dispatch: IOxidePortal.RefundDispatch({
            executor: address(plainWithdrawalExecutor),
            userPayloadHash: p.userPayloadHash,
            userPayload: userPayload,
            relayerPayload: abi.encode(RELAYER, address(subsidyManager))
          }),
          amount: p.amount,
          nullifiers: nullifiers,
          proof: _proofSizedBlob(),
          teeSignature: abi.encodePacked(r, s, v)
        }))
    );
    return _chainCostOfPortalCall(callData, recipient);
  }

  function _proofSizedBlob() internal pure returns (bytes memory blob) {
    blob = new bytes(REFUND_PROOF_BYTES);
    for (uint256 i = 0; i < REFUND_PROOF_BYTES; i++) {
      blob[i] = bytes1(uint8(uint256(keccak256(abi.encode(i))) % 255) + 1);
    }
  }

  function _chainCostOfPortalCall(bytes memory _callData, address _recipient) internal returns (uint256) {
    _coolEveryAccountARelayerTouches(_recipient);
    vm.prank(RELAYER, RELAYER);
    (bool ok, bytes memory ret) = address(portal).call(_callData);
    if (!ok) {
      console2.logBytes(ret);
      revert("the metered portal call reverted");
    }
    return _lastCallCost(_callData) + INTRINSIC_TX_GAS;
  }

  function _coolEveryAccountARelayerTouches(address _recipient) internal {
    address[9] memory touched = [
      address(portal),
      address(underlying),
      address(wiredOutbox),
      address(rollup),
      address(plainWithdrawalExecutor),
      address(subsidyManager),
      RELAYER,
      FPC_FUNDER,
      _recipient
    ];
    for (uint256 i = 0; i < touched.length; i++) {
      VmCool(address(vm)).cool(touched[i]);
    }
  }

  function _pathAndRoot(bytes32 _leaf, uint256 _index, uint256 _depth)
    internal
    pure
    returns (bytes32[] memory path, bytes32 root)
  {
    path = new bytes32[](_depth);
    bytes32 node = _leaf;
    uint256 index = _index;
    for (uint256 height = 0; height < _depth; height++) {
      path[height] = keccak256(abi.encodePacked("sibling", height));
      node = (index & 1) == 1
        ? Hash.sha256ToField(bytes.concat(path[height], node))
        : Hash.sha256ToField(bytes.concat(node, path[height]));
      index >>= 1;
    }
    root = node;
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
}
