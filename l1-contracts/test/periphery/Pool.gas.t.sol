// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {console2} from "forge-std/console2.sol";

import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {Pool} from "@periphery/Pool.sol";
import {ProverClaimLib} from "@periphery/ProverClaimLib.sol";
import {ITippedPortal} from "@core/interfaces/ITippedPortal.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";

import {Outbox} from "@aztec/core/messagebridge/Outbox.sol";
import {IOutbox} from "@aztec/core/interfaces/messagebridge/IOutbox.sol";
import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";
import {Epoch} from "@aztec/core/libraries/TimeLib.sol";
import {Constants} from "@aztec/core/libraries/ConstantsGen.sol";

import {OxidePortalBase} from "@test/core/OxidePortalBase.t.sol";
import {MockOutbox} from "@test/fixtures/MockOutbox.sol";

/// @notice Gas measurement harness for the atlatl tipped flows, run against the REAL Aztec Outbox
///         (real `MerkleLib.verifyMembership` + bitmap nullifier SSTORE), not the mock. Sources the
///         gas-model defaults the off-chain policies use:
///           - `test_MeasurePoolGas` / `test_MeasurePortalGas` → withdrawal `POOL_GAS_MODEL__*` /
///             `PORTAL_GAS_MODEL__*` (atlatl-js withdrawal_processor + atlatl-oxide withdrawal).
///           - `test_MeasureProverClaimGas` → prover-claim `POOL_GAS_MODEL__*`
///             (atlatl-js profitable_partial_epoch_policy).
///           - `test_MeasureRefundGas` → per-refund Portal operation gas.
///
///         The Pool's own overhead (baseBatch + per-item) is independent of the Outbox path depth —
///         that depth cost lives in the Portal `operationGas` (PortalGasModel). So a small fixed-depth
///         tree is enough to exercise the real consume path here; what matters is that the per-item
///         cost reflects the real Outbox membership check + nullifier write.
contract PoolGasTest is OxidePortalBase {
  address internal constant PROCESSOR = address(0xC0FFEE);
  address internal constant RECIPIENT = address(0xA1);
  address internal constant PROVER = address(0xBEEF);

  // Fixed Outbox tree depth used for every batch so the per-withdrawal operation cost is constant
  // across batch sizes (clean slope). Pool overhead is depth-independent.
  uint256 internal constant DEPTH = 3;
  uint256 internal constant MAX_N = 6;

  // Prover-claim measurement: a depth-8 epoch tree keeps every claim in the epoch's first checkpoint
  // (checkpointIndexInEpoch = leafIndex >> (depth - 5) = 0 for leafIndex < 8), so the checkpoint
  // binding + proof length are uniform across the batch. proofLength 1 covers that first checkpoint.
  uint256 internal constant DEPTH_PC = 8;
  uint256 internal constant MAX_PC = 4;
  uint256 internal constant PROOF_LENGTH_PC = 1;

  Outbox internal realOutbox;

  // Measured results, kept in storage so the measure/report split doesn't blow the local stack.
  uint256[] internal strictTotals;
  uint256[] internal skipTotals;
  uint256 internal opColdGas;
  uint256 internal opBatchGas;
  uint256 internal subsidyGas;
  uint256 internal subsidyReleaseGas;
  uint256 internal releaseGas;
  uint256 internal strictBaseExec;
  uint256 internal skipBaseExec;
  uint256 internal emptyCalldata;
  uint256 internal perRequestCalldata;
  uint256 internal processDataCalldata;
  uint256 internal framingCalldata;

  // PORTAL_GAS_MODEL results.
  uint256[] internal opDepths;
  uint256[] internal opExecByDepth;
  uint256[] internal opCalldataByDepth;
  uint256 internal releaseWarmGas;
  uint256 internal releaseColdGas;
  uint256 internal subsidyStubGas;

  // Refund-path results (Portal execution via processWithdrawal, fresh recipient, warm contracts).
  // NOTE: the three noir-proof paths verify against MockProofVerifier — the real bb Honk verifier
  // gas is NOT included and must be sourced separately (no proof fixtures in-repo).
  uint256 internal refundWithdrawalExec;
  uint256 internal refundWithdrawalCalldata;
  uint256 internal refundFrozenNotesExec;
  uint256 internal refundFrozenNotesCalldata;
  uint256 internal refundFrozenDepositExec;
  uint256 internal refundFrozenDepositCalldata;
  uint256 internal refundUnprocessedDepositExec;
  uint256 internal refundUnprocessedDepositCalldata;
  // Outbox tree root / path reused for the refundWithdrawal freeze-epoch membership + consume.
  uint256 internal constant REFUND_DEPTH = 5;
  uint256 internal constant REFUND_AMOUNT = 100 ether;
  uint256 internal constant REFUND_TIP = 1 ether;
  uint256 internal constant REFUND_UD_MSG_LEAF_INDEX = 5000;

  // Prover-claim results, indexed by batch size.
  uint256[] internal proverClaimTotals;

  function _setupOutbox() internal override {
    // Keep the base `outbox` field populated (unused here) and wire the real Outbox instead.
    outbox = new MockOutbox();
    realOutbox = new Outbox(address(rollup), ROLLUP_VERSION);
    wiredOutbox = IOutbox(address(realOutbox));
  }

  function test_MeasurePoolGas() external givenPortalIsInitialized givenTeeIsRegistered("tee-gas") {
    underlying.mint(address(portal), 1_000_000 ether);

    // Warm the SubsidyManager's per-selector config slot and TOKEN.balanceOf path. Without this,
    // the cold→warm transition would land on N=1 (n=0 is an empty batch and never enters the
    // subsidy lookup), and the savings would amortise into N=2, making the N=2 marginal smaller
    // than the steady state — and on this branch, smaller than N=1's total. The slope is measured
    // from N=2 onwards on the assumption that everything except per-withdrawal work is already
    // warm.
    ITippedPortal.RewardContext memory subsidyWarmup = ITippedPortal.RewardContext({
      operationSelector: IOxidePortal.withdraw.selector,
      epochNumber: 0,
      checkpointNumber: 0,
      messageLeafIndex: 0,
      tip: 0
    });
    subsidyManager.withdrawalSubsidy(address(portal), subsidyWarmup, 0);

    strictTotals = new uint256[](MAX_N + 1);
    skipTotals = new uint256[](MAX_N + 1);
    for (uint256 n = 0; n <= MAX_N; n++) {
      strictTotals[n] = _measureStrict(100 + n, n);
    }
    for (uint256 n = 0; n <= MAX_N; n++) {
      skipTotals[n] = _measureSkip(200 + n, n);
    }

    opColdGas = _measureOpCold(300);
    opBatchGas = _measureOpBatchMarginal(310);
    subsidyGas = _measureSubsidy(320);
    releaseGas = _measureRelease();
    subsidyReleaseGas = _measureSubsidyRelease();

    // Warm-state empty-batch exec (fully warm pool slots): the pool's own per-batch overhead.
    strictBaseExec = _measureStrict(900, 0);
    skipBaseExec = _measureSkip(901, 0);

    // Calldata gas (EIP-2028: 16/nonzero, 4/zero), full-tx scope.
    emptyCalldata = _calldataGas(_encodeStrict(_buildBatch(910, 0)));
    Pool.ProcessWithdrawalRequest[] memory probe = _buildBatch(911, 2);
    perRequestCalldata = (_calldataGas(_encodeStrict(probe)) - emptyCalldata) / 2;
    processDataCalldata = _calldataGas(probe[0].processData);
    framingCalldata = perRequestCalldata - processDataCalldata;

    _report();
  }

  function _report() internal view {
    console2.log("=== Pool.processWithdrawals gas (real Outbox, depth %s) ===", DEPTH);
    console2.log("N | strict total | strict marginal");
    for (uint256 n = 0; n <= MAX_N; n++) {
      console2.log(n, strictTotals[n], n == 0 ? 0 : strictTotals[n] - strictTotals[n - 1]);
    }
    console2.log("N | skip total | skip marginal");
    for (uint256 n = 0; n <= MAX_N; n++) {
      console2.log(n, skipTotals[n], n == 0 ? 0 : skipTotals[n] - skipTotals[n - 1]);
    }

    // Steady-state slope: measured across N=2..MAX_N, where global warm-up (token, portal, pool,
    // recipient slots) is done and only per-withdrawal work remains. N=0/1 are warm-up outliers.
    uint256 strictSlope = (strictTotals[MAX_N] - strictTotals[2]) / (MAX_N - 2);
    uint256 skipSlope = (skipTotals[MAX_N] - skipTotals[2]) / (MAX_N - 2);
    // Pool-only execution residuals (slope minus same-regime Portal/subsidy components).
    uint256 strictPerExec = strictSlope - opBatchGas - subsidyGas;
    uint256 skipPerExec = skipSlope - opBatchGas - subsidyGas;

    console2.log("--- isolated components (real Outbox) ---");
    console2.log("operationGas cold  (standalone withdrawal, fresh epoch word):", opColdGas);
    console2.log("operationGas batch (marginal, shared epoch nullifier word):", opBatchGas);
    console2.log("subsidyGas         (subsidyManager.withdrawalSubsidy):", subsidyGas);
    console2.log("releaseGas         (portal.release):", releaseGas);
    console2.log("subsidyReleaseGas  (subsidyManager.release):", subsidyReleaseGas);

    console2.log("--- calldata (16/nonzero, 4/zero) ---");
    console2.log("empty-batch calldata gas:", emptyCalldata);
    console2.log("per-request calldata gas (incl processData):", perRequestCalldata);
    console2.log("processData calldata gas (-> Portal operationGas):", processDataCalldata);
    console2.log("framing calldata gas per withdrawal (-> Pool):", framingCalldata);

    console2.log("=== POOL_GAS_MODEL (full-tx, warm steady-state) ===");
    console2.log(
      "strict baseBatchGas = 21000 + emptyCalldata + warmEmptyExec:", 21_000 + emptyCalldata + strictBaseExec
    );
    console2.log("strict perWithdrawalGas = poolExec + framingCalldata:", strictPerExec + framingCalldata);
    console2.log("skip   baseBatchGas = 21000 + emptyCalldata + warmEmptyExec:", 21_000 + emptyCalldata + skipBaseExec);
    console2.log("skip   perWithdrawalGas = poolExec + framingCalldata:", skipPerExec + framingCalldata);
    console2.log("(pool exec residual strict / skip:)", strictPerExec, skipPerExec);
  }

  /// @notice Portal-side gas for the `withdraw` operation, sourcing the atlatl-oxide withdrawal
  ///         config. The `withdraw` operationGas is path-dependent and split so the path part is
  ///         computed per job (see gas_model.ts `estimateWithdrawOperationGas`):
  ///           operationGas = calldataGas(processData) + EXEC_BASE + EXEC_PER_PATH_ELEMENT * pathLength
  ///         EXEC_BASE / EXEC_PER_PATH_ELEMENT are the intercept / slope of exec gas vs path depth;
  ///         RELEASE_FUNDS_GAS is `Portal.release`. Subsidy gases stay 0 while SubsidyManager is a stub.
  function test_MeasurePortalGas() external givenPortalIsInitialized givenTeeIsRegistered("tee-portal-gas") {
    underlying.mint(address(portal), 1_000_000 ether);

    // Warm the Portal/token contract accounts (amortised once per batch in the Pool base) so each
    // per-operation number reflects the in-batch regime: warm contracts, cold per-withdrawal slots.
    Pool.ProcessWithdrawalRequest[] memory w = _buildBatch(1999, 1, 5, true);
    vm.prank(address(pool));
    portal.processWithdrawal(w[0].processData);

    // OPERATION__WITHDRAW across Outbox path depths. Floor is the fixed epoch tree (height 5,
    // OUT_HASH_TREE_LEAF_COUNT=32); real depth adds the tx/block/checkpoint subtree heights on top.
    uint256[5] memory depths = [uint256(5), 8, 12, 16, 20];
    opDepths = new uint256[](5);
    opExecByDepth = new uint256[](5);
    opCalldataByDepth = new uint256[](5);
    for (uint256 k = 0; k < depths.length; k++) {
      Pool.ProcessWithdrawalRequest[] memory b = _buildBatch(2000 + k * 10, 1, depths[k], true);
      vm.prank(address(pool));
      portal.processWithdrawal(b[0].processData);
      opDepths[k] = depths[k];
      opExecByDepth[k] = vm.lastCallGas().gasTotalUsed;
      opCalldataByDepth[k] = _calldataGas(b[0].processData);
    }

    // releaseFunds: warm processor (already holds the token) vs a fresh processor (zero→nonzero).
    vm.prank(address(pool));
    portal.release(1 ether, PROCESSOR);
    vm.prank(address(pool));
    portal.release(1 ether, PROCESSOR);
    releaseWarmGas = vm.lastCallGas().gasTotalUsed;
    vm.prank(address(pool));
    portal.release(1 ether, address(uint160(uint256(keccak256("fresh-processor")))));
    releaseColdGas = vm.lastCallGas().gasTotalUsed;

    // Warm-state cost of one `withdrawalSubsidy` lookup against the default (zero-config)
    // policy: $processorConfig SLOAD + TOKEN.balanceOf(this) external call. Configured policies
    // with a nonzero `base`/`matchBps`/`max` only add arithmetic, not extra SLOADs, so this is a
    // representative per-withdrawal floor.
    subsidyManager.withdrawalSubsidy(address(portal), w[0].subsidyContext, 0);
    subsidyManager.withdrawalSubsidy(address(portal), w[0].subsidyContext, 0);
    subsidyStubGas = vm.lastCallGas().gasTotalUsed;

    _reportPortal();
  }

  function _reportPortal() internal view {
    console2.log("=== PORTAL_GAS_MODEL (real Outbox, distinct fresh recipients) ===");
    console2.log("OPERATION__WITHDRAW = opExec + processData calldata, by path depth:");
    console2.log("depth | opExec | processData calldata");
    for (uint256 k = 0; k < opDepths.length; k++) {
      console2.log(opDepths[k], opExecByDepth[k], opCalldataByDepth[k]);
    }
    console2.log("depth | OPERATION__WITHDRAW (exec + calldata):");
    for (uint256 k = 0; k < opDepths.length; k++) {
      console2.log(opDepths[k], opExecByDepth[k] + opCalldataByDepth[k]);
    }
    console2.log("releaseFundsGas warm (processor holds balance):", releaseWarmGas);
    console2.log("releaseFundsGas cold (fresh processor zero->nonzero):", releaseColdGas);
    console2.log("subsidyGas (subsidyManager.withdrawalSubsidy, warm):", subsidyStubGas);
  }

  /// @notice Portal-side gas for each refund operation dispatched through `processWithdrawal`.
  ///         refundWithdrawal uses the REAL Outbox (freeze-epoch membership + consume) so its number
  ///         is complete. The three noir-proof paths verify against the MOCK proof verifier, so the
  ///         dominant bb Honk verifier gas is EXCLUDED — these are the Portal wrapper cost only.
  function test_MeasureRefundGas() external givenPortalIsInitialized givenTeeIsRegistered("tee-refund-gas") {
    underlying.mint(address(portal), 1_000_000 ether);

    // Freeze with the refundWithdrawal tree root pinned as the freeze-epoch out hash, so a freeze-epoch
    // refund verifies its frozen path against it. Freeze reads checkpoint DEFAULT_CHECKPOINT_NUMBER.
    WithdrawParams memory rw = _refundWithdrawParams(REFUND_DEPTH);
    bytes32[] memory leaf1 = new bytes32[](1);
    leaf1[0] = _messageHash(rw);
    (bytes32 root, bytes32[][] memory paths) = _buildTree(leaf1, REFUND_DEPTH);
    _setCheckpoint(rw.epochNumber, root); // freeze epoch = rw.epochNumber, epochOutHashAtFreezeTime = root
    _freezeAsOwner();
    vm.prank(address(rollup));
    realOutbox.insert(Epoch.wrap(rw.epochNumber), 1, root);

    // Warm the Portal + token contract accounts once so each measured op reflects the in-batch regime.
    _measureRefundFrozenDeposit(0xD00D);

    refundWithdrawalExec = _measureRefundWithdrawal(rw, paths[0]);
    refundWithdrawalCalldata = _calldataGas(_refundWithdrawalProcessData(rw, paths[0]));

    (refundFrozenNotesExec, refundFrozenNotesCalldata) = _measureRefundFrozenNotes(0xF00D);
    refundFrozenDepositExec = _measureRefundFrozenDeposit(0xBEEF); // sets refundFrozenDepositCalldata
    (refundUnprocessedDepositExec, refundUnprocessedDepositCalldata) = _measureRefundUnprocessedDeposit(0xCAFE);

    _reportRefundGas();
  }

  function _reportRefundGas() internal view {
    console2.log("=== REFUND PATHS (Portal exec via processWithdrawal, warm contracts) ===");
    console2.log("refundWithdrawal: REAL outbox (freeze-epoch membership + consume), depth", REFUND_DEPTH);
    console2.log("  exec:", refundWithdrawalExec, "processData calldata:", refundWithdrawalCalldata);
    console2.log("  operationGas (exec + calldata):", refundWithdrawalExec + refundWithdrawalCalldata);
    console2.log("--- noir-proof paths: SNARK verifier MOCKED, bb Honk verify gas EXCLUDED ---");
    console2.log("refundFrozenNotes (1 nullifier) exec:", refundFrozenNotesExec, "calldata:", refundFrozenNotesCalldata);
    console2.log("refundFrozenDeposit exec:", refundFrozenDepositExec, "calldata:", refundFrozenDepositCalldata);
    console2.log(
      "refundUnprocessedDeposit (real inbox membership) exec:",
      refundUnprocessedDepositExec,
      "calldata:",
      refundUnprocessedDepositCalldata
    );
  }

  // ─── refund measurement helpers ───

  function _refundWithdrawParams(uint256 _seed) internal pure returns (WithdrawParams memory p) {
    p = _defaultWithdrawParams();
    p.recipient = address(uint160(uint256(keccak256(abi.encode("refund-recipient", _seed)))));
    p.amount = 100 ether;
    p.processorTip = 1 ether;
    p.proverTip = 0;
    // Freeze-epoch refund: epoch must equal the freeze epoch so the frozen-path membership runs.
    p.epochNumber = 2;
    p.leafIndex = 0;
    p.withdrawalId = bytes32(_seed + 1);
  }

  function _refundWithdrawalProcessData(WithdrawParams memory _p, bytes32[] memory _path)
    internal
    view
    returns (bytes memory)
  {
    return abi.encodePacked(
      IOxidePortal.refundWithdrawal.selector,
      abi.encode(
        IOxidePortal.RefundWithdrawalArgs({
          content: _content(_p),
          epochNumber: _p.epochNumber,
          numCheckpointsInEpoch: 1,
          leafIndex: _p.leafIndex,
          frozenPath: _path,
          currentPath: _path,
          withdrawalId: _p.withdrawalId,
          teeSignature: _signTee(teePk, _finalDigest(_p))
        })
      )
    );
  }

  function _measureRefundWithdrawal(WithdrawParams memory _p, bytes32[] memory _path) internal returns (uint256) {
    bytes memory processData = _refundWithdrawalProcessData(_p, _path);
    vm.prank(address(pool));
    portal.processWithdrawal(processData);
    return vm.lastCallGas().gasTotalUsed;
  }

  function _measureRefundFrozenNotes(uint256 _seed) internal returns (uint256 exec, uint256 calldataGas) {
    address recipient = address(uint160(uint256(keccak256(abi.encode("fn-recipient", _seed)))));
    bytes32[] memory nullifiers = new bytes32[](1);
    nullifiers[0] = bytes32(_seed);
    uint256 amount = 100 ether;
    uint256 tip = 1 ether;
    bytes memory proof = hex"c0ffee";
    bytes32[] memory publicInputs = _frozenNotesRefundPublicInputs(recipient, amount, tip, nullifiers);
    frozenNotesRefundVerifier.setExpected(proof, publicInputs);

    WithdrawParams memory p = _defaultWithdrawParams();
    (p.recipient, p.amount, p.processorTip) = (recipient, amount, tip);
    bytes memory sig = _signTee(teePk, _teeFrozenNotesRefundFinalDigest(publicInputs));
    bytes memory processData = abi.encodePacked(
      IOxidePortal.refundFrozenNotes.selector,
      abi.encode(
        IOxidePortal.RefundFrozenNotesArgs({
          recipient: recipient,
          amount: amount,
          processorTip: tip,
          nullifiers: nullifiers,
          proof: proof,
          teeSignature: sig
        })
      )
    );
    calldataGas = _calldataGas(processData);
    vm.prank(address(pool));
    portal.processWithdrawal(processData);
    exec = vm.lastCallGas().gasTotalUsed;
  }

  function _measureRefundFrozenDeposit(uint256 _seed) internal returns (uint256 exec) {
    address recipient = address(uint160(uint256(keccak256(abi.encode("fd-recipient", _seed)))));
    bytes32 siloedNullifier = bytes32(_seed);
    uint256 amount = 100 ether;
    uint256 tip = 1 ether;
    bytes memory proof = hex"c0ffee";
    bytes32[] memory publicInputs = _frozenDepositRefundPublicInputs(recipient, amount, tip, siloedNullifier);
    frozenDepositRefundVerifier.setExpected(proof, publicInputs);

    bytes memory sig = _signTee(teePk, _teeFrozenDepositRefundFinalDigest(publicInputs));
    bytes memory processData = abi.encodePacked(
      IOxidePortal.refundFrozenDeposit.selector,
      abi.encode(
        IOxidePortal.RefundFrozenDepositArgs({
          recipient: recipient,
          amount: amount,
          processorTip: tip,
          siloedNullifier: siloedNullifier,
          proof: proof,
          teeSignature: sig
        })
      )
    );
    refundFrozenDepositCalldata = _calldataGas(processData);
    vm.prank(address(pool));
    portal.processWithdrawal(processData);
    exec = vm.lastCallGas().gasTotalUsed;
  }

  function _measureRefundUnprocessedDeposit(uint256 _seed) internal returns (uint256 exec, uint256 calldataGas) {
    bytes32 messageHash = bytes32(uint256(0xDEEDF0) + _seed);
    bytes32[] memory inboxPath = _primeInbox(messageHash, REFUND_UD_MSG_LEAF_INDEX);
    bytes memory processData = _refundUnprocessedDepositProcessData(_seed, messageHash, inboxPath);
    calldataGas = _calldataGas(processData);
    vm.prank(address(pool));
    portal.processWithdrawal(processData);
    exec = vm.lastCallGas().gasTotalUsed;
  }

  function _refundUnprocessedDepositProcessData(uint256 _seed, bytes32 _messageHash, bytes32[] memory _inboxPath)
    internal
    returns (bytes memory)
  {
    address recipient = address(uint160(uint256(keccak256(abi.encode("ud-recipient", _seed)))));
    bytes32 siloedNullifier = bytes32(_seed);
    bytes memory proof = hex"c0ffee";
    bytes32[] memory publicInputs = _unprocessedDepositRefundPublicInputs(
      recipient, REFUND_AMOUNT, REFUND_TIP, _messageHash, REFUND_UD_MSG_LEAF_INDEX, siloedNullifier
    );
    unprocessedDepositRefundVerifier.setExpected(proof, publicInputs);
    return abi.encodePacked(
      IOxidePortal.refundUnprocessedDeposit.selector,
      abi.encode(
        IOxidePortal.RefundUnprocessedDepositArgs({
          recipient: recipient,
          amount: REFUND_AMOUNT,
          processorTip: REFUND_TIP,
          siloedNullifier: siloedNullifier,
          messageHash: _messageHash,
          messageLeafIndex: REFUND_UD_MSG_LEAF_INDEX,
          inboxSiblingPath: _inboxPath,
          proof: proof,
          teeSignature: _signTee(teePk, _teeUnprocessedDepositRefundFinalDigest(publicInputs))
        })
      )
    );
  }

  /// @dev Prime the real inbox membership for `(messageHash, messageLeafIndex)` with a 10-deep zero
  ///      sibling path and return that path. Mirrors `_verifyInboxMembership`'s subtree indexing.
  function _primeInbox(bytes32 _messageHash, uint256 _messageLeafIndex) internal returns (bytes32[] memory inboxPath) {
    uint256 subtreeSize = 1 << Constants.L1_TO_L2_MSG_SUBTREE_HEIGHT;
    uint256 checkpointNumber = (_messageLeafIndex / subtreeSize) + Constants.INITIAL_CHECKPOINT_NUMBER;
    inboxPath = new bytes32[](10);
    bytes32 subtreeRoot = _inboxSubtreeRoot(_messageHash, _messageLeafIndex % subtreeSize, inboxPath);
    inbox.setRoot(checkpointNumber, subtreeRoot);
    inbox.setInProgress(uint64(checkpointNumber + 1));
  }

  /// @dev Rebuild an inbox subtree root from a leaf + zero sibling path (mirrors MerkleLib hashing).
  function _inboxSubtreeRoot(bytes32 _leaf, uint256 _indexInSubtree, bytes32[] memory _path)
    internal
    pure
    returns (bytes32 root)
  {
    root = _leaf;
    for (uint256 i = 0; i < _path.length; i++) {
      bool isRight = ((_indexInSubtree >> i) & 1) == 1;
      root =
        isRight ? Hash.sha256ToField(bytes.concat(_path[i], root)) : Hash.sha256ToField(bytes.concat(root, _path[i]));
    }
  }

  /// @notice Sources the prover-path `POOL_GAS_MODEL` in atlatl-js profitable_partial_epoch_policy/
  ///         config.ts. The policy estimates a claim as `perClaimGas + subsidyGas + operationGas` and
  ///         a batch as `baseBatchGas + Σ claims + release`, so this measures the two pool terms with
  ///         the others held at their atlatl-oxide config values: `operationGas` = 68_000
  ///         (PROVER_CLAIM__OPERATION_GAS, the Portal's TEE-sig recovery + `ProverClaimLib.verify`),
  ///         `subsidyGas` = 4_000, `release` = 9_000.
  ///
  ///         - `perClaimGas` = steady-state per-claim marginal − subsidyGas − operationGas.
  ///         - `baseBatchGas` = N≥2 batch intercept + the once-per-batch cold first-prover scan
  ///           premium − release (added separately by the policy). The first claim pays the cold
  ///           eligibility scan across the epoch's checkpoint range; later same-checkpoint claims hit
  ///           those slots warm, so it is a per-batch cost, not a per-claim one.
  function test_MeasureProverClaimGas() external givenPortalIsInitialized givenTeeIsRegistered("tee-prover-claim-gas") {
    underlying.mint(address(portal), 1_000_000 ether);

    proverClaimTotals = new uint256[](MAX_PC + 1);
    for (uint256 n = 1; n <= MAX_PC; n++) {
      // Space epoch/checkpoint far beyond MAX_CHECKPOINTS_PER_EPOCH so each measurement's
      // first-prover eligibility scan (~32 checkpoints) and `$claimed` entries are independent —
      // otherwise a later batch reuses warm slots from an earlier one and totals aren't comparable.
      uint256 epoch = 1000 * n;
      uint256 checkpoint = 1000 * n;
      proverClaimTotals[n] = _measureProverClaims(epoch, checkpoint, n);
    }

    console2.log("=== Pool.processProverClaims gas (real MerkleLib membership, depth %s) ===", DEPTH_PC);
    console2.log("N | total | marginal");
    for (uint256 n = 1; n <= MAX_PC; n++) {
      console2.log(n, proverClaimTotals[n], n == 1 ? 0 : proverClaimTotals[n] - proverClaimTotals[n - 1]);
    }

    // Steady-state per-claim marginal (N=2..MAX): the warm per-claim cost. The N≥2 line's intercept
    // is the per-batch base (incl. one settlement); the single-claim total sits above that line by
    // the cold first-prover scan premium the first claim alone pays.
    uint256 marginal = (proverClaimTotals[MAX_PC] - proverClaimTotals[2]) / (MAX_PC - 2);
    uint256 intercept = proverClaimTotals[2] - 2 * marginal;
    uint256 coldScanPremium = proverClaimTotals[1] - (intercept + marginal);

    console2.log("steady-state per-claim marginal:", marginal);
    console2.log("single-claim total (incl. cold first-prover scan):", proverClaimTotals[1]);
    console2.log("cold first-prover scan premium (once per batch):", coldScanPremium);
    // perClaimGas = marginal minus the policy's separately-added subsidyGas (4_000) and operationGas
    // (68_000). baseBatchGas = intercept + cold scan minus the separately-added release (9_000).
    console2.log("POOL_GAS_MODEL__PER_CLAIM_GAS (marginal - 4000 - 68000):", marginal - 4000 - 68_000);
    console2.log("POOL_GAS_MODEL__BASE_BATCH_GAS (intercept + coldScan - 9000):", intercept + coldScanPremium - 9000);
  }

  function _measureProverClaims(uint256 _epoch, uint256 _checkpoint, uint256 _n) internal returns (uint256) {
    // Bind `_checkpoint` as the first checkpoint of `_epoch` (predecessor in an earlier epoch) and
    // mark the prover as having submitted the covering proof.
    rollup.setCheckpoint(_checkpoint, DEFAULT_ARCHIVE_ROOT, _epoch, bytes32(0));
    rollup.setCheckpoint(_checkpoint - 1, bytes32(0), _epoch - 1, bytes32(0));
    rollup.setHasSubmitted(_epoch, PROOF_LENGTH_PC, PROVER, true);

    ProverClaimLib.ProverClaim[] memory batch = _buildProverClaims(_epoch, _checkpoint, _n);
    vm.prank(PROVER);
    pool.processProverClaims(ITippedPortal(address(portal)), subsidyManager, PROVER, batch, 0);
    return vm.lastCallGas().gasTotalUsed;
  }

  function _buildProverClaims(uint256 _epoch, uint256 _checkpoint, uint256 _n)
    internal
    returns (ProverClaimLib.ProverClaim[] memory batch)
  {
    WithdrawParams[] memory params = new WithdrawParams[](_n);
    bytes32[] memory leaves = new bytes32[](_n);
    for (uint256 i = 0; i < _n; i++) {
      WithdrawParams memory p = _defaultWithdrawParams();
      p.recipient = address(uint160(uint256(keccak256(abi.encode("prover-claim-recipient", _epoch, i)))));
      p.amount = 100 ether;
      p.processorTip = 0;
      p.proverTip = 1 ether;
      p.epochNumber = _epoch;
      p.checkpointNumber = _checkpoint;
      p.leafIndex = i;
      p.randomness = _epoch * 1000 + i;
      p.withdrawalId = bytes32(_epoch * 1000 + i + 1);
      params[i] = p;
      leaves[i] = _messageHash(p);
    }

    (bytes32 root, bytes32[][] memory paths) = _buildTree(leaves, DEPTH_PC);
    vm.prank(address(rollup));
    realOutbox.insert(Epoch.wrap(_epoch), 1, root);

    batch = new ProverClaimLib.ProverClaim[](_n);
    for (uint256 i = 0; i < _n; i++) {
      bytes memory claimData = abi.encodePacked(
        IOxidePortal.withdraw.selector,
        abi.encode(
          IOxidePortal.ProverClaimArgs({
            content: _content(params[i]),
            epochNumber: _epoch,
            leafIndex: i,
            checkpointNumber: _checkpoint,
            withdrawalId: params[i].withdrawalId,
            teeSignature: _signTee(teePk, _finalDigest(params[i]))
          })
        )
      );
      batch[i] = ProverClaimLib.ProverClaim({
        claimData: claimData,
        path: paths[i],
        proofLength: PROOF_LENGTH_PC,
        subsidyContext: ITippedPortal.RewardContext({
          operationSelector: IOxidePortal.withdraw.selector,
          epochNumber: _epoch,
          checkpointNumber: _checkpoint,
          messageLeafIndex: i,
          tip: params[i].proverTip
        })
      });
    }
  }

  // ─── measurement helpers ───

  function _measureStrict(uint256 _epoch, uint256 _n) internal returns (uint256) {
    Pool.ProcessWithdrawalRequest[] memory batch = _buildBatch(_epoch, _n);
    vm.prank(PROCESSOR);
    pool.processWithdrawals(address(portal), subsidyManager, batch, 0);
    return vm.lastCallGas().gasTotalUsed;
  }

  function _measureSkip(uint256 _epoch, uint256 _n) internal returns (uint256) {
    Pool.ProcessWithdrawalRequest[] memory batch = _buildBatch(_epoch, _n);
    vm.prank(PROCESSOR);
    pool.processWithdrawalsAllowingSkip(address(portal), subsidyManager, batch, 0);
    return vm.lastCallGas().gasTotalUsed;
  }

  /// @dev Cost of a lone withdrawal in a fresh epoch: cold root SLOAD + cold nullifier word
  ///      (zero→nonzero) + cold `$isWithdrawalSpent`. This is what a 1-withdrawal batch pays.
  function _measureOpCold(uint256 _epoch) internal returns (uint256) {
    Pool.ProcessWithdrawalRequest[] memory b = _buildBatch(_epoch, 1);
    vm.prank(address(pool));
    portal.processWithdrawal(b[0].processData);
    return vm.lastCallGas().gasTotalUsed;
  }

  /// @dev Marginal cost of an additional withdrawal that shares an already-touched epoch (warm root,
  ///      nullifier bit set in an already-nonzero word) — matches the 2nd+ withdrawal inside a batch.
  function _measureOpBatchMarginal(uint256 _epoch) internal returns (uint256) {
    Pool.ProcessWithdrawalRequest[] memory b = _buildBatch(_epoch, 2);
    vm.prank(address(pool));
    portal.processWithdrawal(b[0].processData);
    vm.prank(address(pool));
    portal.processWithdrawal(b[1].processData);
    return vm.lastCallGas().gasTotalUsed;
  }

  function _measureSubsidy(uint256 _epoch) internal returns (uint256) {
    Pool.ProcessWithdrawalRequest[] memory b = _buildBatch(_epoch, 1);
    subsidyManager.withdrawalSubsidy(address(portal), b[0].subsidyContext, 0);
    subsidyManager.withdrawalSubsidy(address(portal), b[0].subsidyContext, 0);
    return vm.lastCallGas().gasTotalUsed;
  }

  function _measureRelease() internal returns (uint256) {
    vm.prank(address(pool));
    portal.release(1 ether, PROCESSOR);
    vm.prank(address(pool));
    portal.release(1 ether, PROCESSOR);
    return vm.lastCallGas().gasTotalUsed;
  }

  /// @dev Warm-state cost of `subsidyManager.release` (the per-batch subsidy payout the Pool emits
  ///      when `totalProcessorSubsidy > 0`). Funds the SubsidyManager first so `safeTransfer`
  ///      doesn't revert, and discards the first call so the returned number reflects warm slots.
  function _measureSubsidyRelease() internal returns (uint256) {
    underlying.mint(address(subsidyManager), 1000 ether);
    vm.prank(address(pool));
    subsidyManager.release(IERC20(address(underlying)), 1 ether, PROCESSOR);
    vm.prank(address(pool));
    subsidyManager.release(IERC20(address(underlying)), 1 ether, PROCESSOR);
    return vm.lastCallGas().gasTotalUsed;
  }

  function _encodeStrict(Pool.ProcessWithdrawalRequest[] memory _batch) internal view returns (bytes memory) {
    return abi.encodeWithSelector(Pool.processWithdrawals.selector, address(portal), subsidyManager, _batch, uint256(0));
  }

  /// @dev EIP-2028 calldata cost: 16 gas per nonzero byte, 4 per zero byte.
  function _calldataGas(bytes memory _data) internal pure returns (uint256 gas) {
    for (uint256 i = 0; i < _data.length; i++) {
      gas += _data[i] == 0 ? 4 : 16;
    }
  }

  // ─── batch + tree construction ───

  /// @dev `_buildBatch` at the default Pool-measurement depth with a shared recipient.
  function _buildBatch(uint256 _epoch, uint256 _n) internal returns (Pool.ProcessWithdrawalRequest[] memory batch) {
    return _buildBatch(_epoch, _n, DEPTH, false);
  }

  /// @dev Builds `_n` withdrawals anchored to a fresh `_epoch` at Outbox path depth `_depth`, inserts
  ///      the matching root, and returns the requests with real sibling paths so `OUTBOX.consume`
  ///      verifies for real. `_distinctRecipients` gives each withdrawal a fresh (cold, zero-balance)
  ///      recipient — the realistic case where each finalisation pays a `zero→nonzero` balance write.
  function _buildBatch(uint256 _epoch, uint256 _n, uint256 _depth, bool _distinctRecipients)
    internal
    returns (Pool.ProcessWithdrawalRequest[] memory batch)
  {
    batch = new Pool.ProcessWithdrawalRequest[](_n);
    if (_n == 0) {
      return batch;
    }

    WithdrawParams[] memory params = new WithdrawParams[](_n);
    bytes32[] memory leaves = new bytes32[](_n);
    for (uint256 i = 0; i < _n; i++) {
      WithdrawParams memory p = _defaultWithdrawParams();
      p.recipient =
        _distinctRecipients ? address(uint160(uint256(keccak256(abi.encode("recipient", _epoch, i))))) : RECIPIENT;
      p.amount = 100 ether;
      p.processorTip = 1 ether;
      p.proverTip = 0;
      p.epochNumber = _epoch;
      p.leafIndex = i;
      p.randomness = _epoch * 1000 + i;
      p.withdrawalId = bytes32(_epoch * 1000 + i + 1);
      params[i] = p;
      leaves[i] = _messageHash(p);
    }

    (bytes32 root, bytes32[][] memory paths) = _buildTree(leaves, _depth);
    vm.prank(address(rollup));
    realOutbox.insert(_epochOf(_epoch), 1, root);

    for (uint256 i = 0; i < _n; i++) {
      IOxidePortal.WithdrawArgs memory args = IOxidePortal.WithdrawArgs({
        content: _content(params[i]),
        epochNumber: params[i].epochNumber,
        numCheckpointsInEpoch: 1,
        leafIndex: params[i].leafIndex,
        path: paths[i],
        checkpointNumber: params[i].checkpointNumber,
        withdrawalId: params[i].withdrawalId,
        teeSignature: _signTee(teePk, _finalDigest(params[i]))
      });
      batch[i] = Pool.ProcessWithdrawalRequest({
        processData: abi.encodePacked(IOxidePortal.withdraw.selector, abi.encode(args)),
        subsidyContext: ITippedPortal.RewardContext({
          operationSelector: IOxidePortal.withdraw.selector,
          epochNumber: params[i].epochNumber,
          checkpointNumber: params[i].checkpointNumber,
          messageLeafIndex: params[i].leafIndex,
          tip: params[i].processorTip
        })
      });
    }
  }

  function _epochOf(uint256 _epoch) internal pure returns (Epoch) {
    return Epoch.wrap(_epoch);
  }

  /// @dev Balanced binary tree over `_leaves` (zero-padded to 2**_depth), hashing with the same
  ///      `sha256ToField` the Outbox uses. Returns the root and a sibling path per real leaf.
  ///      A single leaf (leafIndex 0) is built sparsely from zero-subtree hashes so deep trees don't
  ///      allocate 2**_depth nodes — this is the shape every per-operation measurement uses.
  function _buildTree(bytes32[] memory _leaves, uint256 _depth)
    internal
    pure
    returns (bytes32 root, bytes32[][] memory paths)
  {
    if (_leaves.length == 1) {
      bytes32[] memory p = new bytes32[](_depth);
      bytes32 zero = bytes32(0);
      bytes32 node = _leaves[0];
      for (uint256 h = 0; h < _depth; h++) {
        p[h] = zero; // leaf 0's siblings are all all-zero subtrees
        node = Hash.sha256ToField(bytes.concat(node, zero));
        zero = Hash.sha256ToField(bytes.concat(zero, zero));
      }
      root = node;
      paths = new bytes32[][](1);
      paths[0] = p;
      return (root, paths);
    }

    uint256 width = 1 << _depth;
    bytes32[][] memory levels = new bytes32[][](_depth + 1);
    levels[0] = new bytes32[](width);
    for (uint256 i = 0; i < width; i++) {
      levels[0][i] = i < _leaves.length ? _leaves[i] : bytes32(0);
    }
    for (uint256 h = 0; h < _depth; h++) {
      uint256 nextWidth = width >> (h + 1);
      levels[h + 1] = new bytes32[](nextWidth);
      for (uint256 j = 0; j < nextWidth; j++) {
        levels[h + 1][j] = Hash.sha256ToField(bytes.concat(levels[h][2 * j], levels[h][2 * j + 1]));
      }
    }
    root = levels[_depth][0];

    paths = new bytes32[][](_leaves.length);
    for (uint256 i = 0; i < _leaves.length; i++) {
      bytes32[] memory p = new bytes32[](_depth);
      uint256 idx = i;
      for (uint256 h = 0; h < _depth; h++) {
        p[h] = levels[h][idx ^ 1];
        idx >>= 1;
      }
      paths[i] = p;
    }
  }
}
