// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test, stdJson} from "forge-std/Test.sol";

import {IERC20} from "@oz/token/ERC20/IERC20.sol";

import {Pool} from "@periphery/Pool.sol";
import {ProverClaimLib} from "@periphery/ProverClaimLib.sol";
import {WithdrawalSubsidyManager} from "@periphery/WithdrawalSubsidyManager.sol";
import {AggregatorV3Interface} from "@periphery/interfaces/AggregatorV3Interface.sol";
import {ITippedPortal} from "@core/interfaces/ITippedPortal.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";

import {Outbox} from "@aztec/core/messagebridge/Outbox.sol";
import {IOutbox} from "@aztec/core/interfaces/messagebridge/IOutbox.sol";
import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";
import {Epoch} from "@aztec/core/libraries/TimeLib.sol";
import {Constants} from "@aztec/core/libraries/ConstantsGen.sol";

import {HonkVerifier as FrozenNotesRefundHonkVerifier} from "@generated/FrozenNotesRefundVerifier.sol";
import {HonkVerifier as FrozenDepositRefundHonkVerifier} from "@generated/FrozenDepositRefundVerifier.sol";
import {HonkVerifier as UnprocessedDepositRefundHonkVerifier} from "@generated/UnprocessedDepositRefundVerifier.sol";
import {OxideConstants} from "@generated/OxideConstants.gen.sol";

import {OxidePortalBase} from "@test/core/OxidePortalBase.t.sol";
import {MockV3Aggregator} from "@test/mocks/MockV3Aggregator.sol";
import {MockOutbox} from "@test/fixtures/MockOutbox.sol";
import {MockProofVerifier} from "@test/fixtures/MockProofVerifier.sol";
import {NoopSubsidyManager} from "@test/fixtures/NoopSubsidyManager.sol";

/// @dev Foundry `cool` cheatcode (resets an account + its slots to EIP-2929 cold), not declared in the
///      vendored forge-std `Vm`. Used to simulate a fresh transaction's cold-start when measuring it.
interface VmCool {
  function cool(address account) external;
}

/// @notice Shared measurement harness for the Oxide gas / calldata model, sourced against the REAL
///         Aztec Outbox and the REAL bb Honk refund verifiers. `_measureAll` populates every state var
///         (Pool overhead, OxidePortal operation gas, and subsidy-manager quote/settlement gas); the
///         concrete `*.gas.t.sol` tests each run it once and report + assert only their concern, so the
///         three JSON models stay consistent slices of one measurement.
///
///         The per-batch base and per-item costs are driven through a REAL withdrawal subsidy manager
///         (`fpm`), decomposed into their Pool and subsidy-manager parts. Each per-selector `baseGas_<selector>`
///         is the selector's Portal execution (plus real verifier gas for refund-proof paths), measured
///         path/frozen-note free so the off-chain fold can re-add those at fixed assumed counts.
abstract contract GasModelBase is OxidePortalBase {
  using stdJson for string;

  address internal constant PROCESSOR = address(0xC0FFEE);
  address internal constant RECIPIENT = address(0xA1);
  address internal constant PROVER = address(0xBEEF);

  uint256 internal constant DEPTH = 3;
  uint256 internal constant DEPTH_PC = 8;
  uint256 internal constant PROOF_LENGTH_PC = 1;
  uint256 internal constant REFUND_DEPTH = 5;
  uint256 internal constant REFUND_AMOUNT = 100 ether;
  uint256 internal constant REFUND_TIP = 1 ether;
  uint256 internal constant REFUND_UD_MSG_LEAF_INDEX = 5000;
  uint256 internal constant INBOX_PATH_LEN = 10;

  Outbox internal realOutbox;

  // Real withdrawal subsidy manager the Pool batches are driven through. Configured so `_quoteBatch` does
  // real work (per-batch balanceOf, per-context policy decode + math) but quotes zero (maxSubsidy 0), so
  // the Pool never calls `release` during the driven batches — keeping the base / per-item measurements
  // isolated. The settlement `release` is measured on its own and folded into the base separately.
  WithdrawalSubsidyManager internal fpm;

  // Constant-gas manager the Pool base / per-item measurements run through, so the actual manager's per-context
  // work does not leak into the Pool figure. The full `fpm` batches still drive the subsidy-manager slice.
  NoopSubsidyManager internal nsm;

  // Fresh Outbox epoch / checkpoint allocator for the fpm-driven measurements.
  uint256 internal nextEpoch = 9000;

  // GasModel results. The batch-base and per-item fields are sums (Pool + subsidy manager). The prover rail
  // is strict-only (the manager rejects its `AllowingSkip` entrypoint), so it has no skip fields.
  uint256 internal processorStrictBatchBaseGas;
  uint256 internal processorSkipBatchBaseGas;
  uint256 internal proverStrictBatchBaseGas;
  uint256 internal processorStrictPerItemGas;
  uint256 internal processorSkipPerItemGas;
  uint256 internal proverStrictPerItemGas;
  uint256 internal pathStepGas;
  uint256 internal zeroBalanceRecipientGasPremium;
  uint256 internal perFrozenNoteGas;
  // Cold surcharge of the first outbox `consume` in an epoch (its `nullified` bitmap word flips 0->nonzero);
  // charged once per processor batch. The per-op `baseGas` for the outbox-consuming selectors is the warm cost.
  uint256 internal outboxConsumeGasPremium;
  // First-transaction cold-start per rail: EIP-2929 cold access of the Pool / Portal / Outbox / token /
  // manager / rollup accounts + shared slots the warm per-op / base terms exclude. Charged once per batch.
  uint256 internal processorColdStartGasPremium;
  uint256 internal proverColdStartGasPremium;
  uint256 internal releaseTipGas;
  // Warm subsidy `release` out of the manager, folded into every *BatchBaseGas (always fires once per
  // subsidized batch).
  uint256 internal releaseSubsidyGas;
  // Prover tip-release cost with a cold Portal escrow slot (token account + recipient slot pre-warmed,
  // as the subsidy quote's `balanceOf` calls do), and its premium over the fully-warm `releaseTipGas`.
  // Added on the prover rail only, when the summed tip is non-zero.
  uint256 internal proverColdReleaseAbs;
  uint256 internal proverReleaseTipGasPremium;

  // Extra manager per-context quote gas for the heavier refund-selector `_perOpGas` branches, over the
  // withdraw baseline that `subsidyManager*PerItemGas` measures. Folded into those selectors' baseGas.
  uint256 internal smBranchDeltaRefundWithdrawalProc;
  uint256 internal smBranchDeltaRefundFrozenNotes;
  uint256 internal smBranchDeltaRefundWithdrawalProver;

  // Pool-implementation split of the batch-base and per-item costs.
  uint256 internal poolProcessorStrictBatchBaseGas;
  uint256 internal poolProcessorSkipBatchBaseGas;
  uint256 internal poolProverStrictBatchBaseGas;
  uint256 internal poolProverSkipBatchBaseGas;
  uint256 internal poolProcessorStrictPerItemGas;
  uint256 internal poolProcessorSkipPerItemGas;
  uint256 internal poolProverStrictPerItemGas;
  uint256 internal poolProverSkipPerItemGas;

  // Subsidy-manager-implementation split (entrypoint-independent per rail, so Strict == Skip on the
  // processor rail; the prover rail is strict-only).
  uint256 internal subsidyManagerProcessorStrictBatchBaseGas;
  uint256 internal subsidyManagerProcessorSkipBatchBaseGas;
  uint256 internal subsidyManagerProverStrictBatchBaseGas;
  uint256 internal subsidyManagerProcessorStrictPerItemGas;
  uint256 internal subsidyManagerProcessorSkipPerItemGas;
  uint256 internal subsidyManagerProverStrictPerItemGas;

  // CalldataModel results (EIP-2028 gas). Strict and allowingSkip share one processor batch base
  // (identical calldata layout), so only one is measured.
  uint256 internal processorStrictBatchBaseCalldataGas;
  uint256 internal proverBatchBaseCalldataGas;
  uint256 internal perWithdrawalCalldataGas;
  uint256 internal perProverClaimCalldataGas;
  uint256 internal perPathStepCalldataGas;
  uint256 internal perFrozenNoteCalldataGas;

  // Real verifier exec gas + the mock exec it replaces inside `processWithdrawal`. The mock is measured
  // per circuit with that circuit's real proof bytes and public-input count, so the `realVerify −
  // mockVerify` swap cancels the shared proof-forwarding cost and leaves only the real internal work.
  uint256 internal realVerifyGasFrozenNotes;
  uint256 internal realVerifyGasFrozenDeposit;
  uint256 internal realVerifyGasUnprocessed;
  uint256 internal mockVerifyGasFrozenNotes;
  uint256 internal mockVerifyGasFrozenDeposit;
  uint256 internal mockVerifyGasUnprocessed;

  // Real fixture proofs, reused by the refund exec measurements so the Portal decodes / forwards the
  // real-sized proof (not a dummy) into the verifier call.
  bytes internal proofFrozenNotes;
  bytes internal proofFrozenDeposit;
  bytes internal proofUnprocessed;

  // Per-selector operation gas (Portal execution + its calldata).
  uint256 internal baseGasWithdraw;
  uint256 internal baseCalldataGasWithdraw;
  uint256 internal baseGasRefundWithdrawal;
  uint256 internal baseCalldataGasRefundWithdrawal;
  uint256 internal baseGasRefundFrozenNotes;
  uint256 internal baseCalldataGasRefundFrozenNotes;
  uint256 internal baseGasRefundFrozenDeposit;
  uint256 internal baseCalldataGasRefundFrozenDeposit;
  uint256 internal baseGasRefundUnprocessedDeposit;
  uint256 internal baseCalldataGasRefundUnprocessedDeposit;
  // Prover-rail per-selector gas: same selectors as the processor, but the Portal path is
  // `consumeProverClaimContext` and the calldata is the `ProverClaim{Args,RefundWithdrawalArgs}` shape.
  uint256 internal baseGasProverWithdraw;
  uint256 internal baseCalldataGasProverWithdraw;
  uint256 internal baseGasProverRefundWithdrawal;
  uint256 internal baseCalldataGasProverRefundWithdrawal;

  // Freeze-epoch refundWithdrawal fixture, built pre-freeze and reused for exec + calldata.
  bytes32[] internal rwPath;

  function _setupOutbox() internal override {
    outbox = new MockOutbox();
    realOutbox = new Outbox(address(rollup), ROLLUP_VERSION);
    wiredOutbox = IOutbox(address(realOutbox));
  }

  /// @dev Fund escrow + warm-balance recipients here (a separate tx) so the token account and balance
  ///      slots start cold in the test body — required to measure the prover rail's cold first-release.
  function setUp() public virtual override {
    super.setUp();
    underlying.mint(address(portal), 10_000_000 ether);
    underlying.mint(RECIPIENT, 1 ether);
    underlying.mint(PROCESSOR, 1 ether);
    underlying.mint(PROVER, 1 ether);
  }

  /// @dev Runs the full measurement pipeline, populating every state var. Concrete tests call this
  ///      (under `givenPortalIsInitialized givenTeeIsRegistered`) then report + assert their slice.
  function _measureAll() internal {
    _measureAllNonFrozen();
    // 7. Freeze with the refundWithdrawal tree root pinned as the freeze-epoch out hash.
    _freezeAndMeasureRefunds();
  }

  /// @dev Steps 1–6: everything measurable without freezing the portal. Split out so composition tests
  ///      can populate the non-frozen model then keep driving real `withdraw` / prover batches (a freeze
  ///      would reject them — post-freeze the portal only serves refunds).
  function _measureAllNonFrozen() internal {
    // 1. Deploy + configure the real withdrawal subsidy manager the batch measurements run through.
    _deployWithdrawalSubsidyManager();

    // 2. Prover-rail tip release with a cold Portal escrow slot. The Portal escrow slot is still cold
    //    here (funded in setUp; nothing in this tx has transferred out of it — the fpm deploy only minted
    //    to fpm). First reproduce the subsidy quote's warmup (it reads `balanceOf(recipient)` and
    //    `balanceOf(manager)`), which warms the token account + PROVER slot, leaving only the escrow slot
    //    cold — exactly the prover rail at settlement. Measured via `gasleft` (includes the CALL
    //    overhead); `_measureNonFrozen` diffs it against the fully-warm `releaseTipGas`.
    IERC20 quoteToken = fpm.TOKEN();
    quoteToken.balanceOf(PROVER);
    quoteToken.balanceOf(address(fpm));
    vm.prank(address(pool));
    uint256 gasBefore = gasleft();
    portal.release(1 ether, PROVER);
    proverColdReleaseAbs = gasBefore - gasleft();

    // 3. Real verifier exec gas (fixtures) + the mock verify it stands in for.
    _measureRealVerifiers();

    // 4. Calldata model (no freeze needed).
    _measureCalldataModel();

    // 5. Non-frozen gas-model fields + the `withdraw` per-selector gas. Sets `pathStepGas`, which the
    //    prover per-item decomposition consumes.
    _measureNonFrozen();

    // 6. Batch-base + per-item costs through `fpm`, split into Pool and subsidy-manager parts.
    _measureDecomposition();

    // 7. First-transaction cold-start per rail. Reconfigures `fpm` to actually subsidize; nothing later in
    //    the non-frozen pipeline re-uses `fpm`'s batch path, and the frozen step drives the Portal directly.
    _measureColdStart();
  }

  // ─── cold-start premium ───

  /// @dev Cool the accounts (and their slots) a batch tx first-touches through the Pool, so the next call pays
  ///      EIP-2929 cold access — simulating a fresh transaction. The Pool is deliberately left warm: it is the
  ///      direct tx target (`processWithdrawals` / `processProverClaims`), which EIP-2929 pre-warms, so its
  ///      access is not part of the cold-start premium. The rest are reached via internal calls and are
  ///      genuinely cold in a real tx. Both `_measureColdStart` (which derives the premium) and the
  ///      composition-test runners cool this same set, so the measurement and the tests stay consistent.
  function _coolSharedAccounts() internal {
    VmCool c = VmCool(address(vm));
    c.cool(address(portal));
    c.cool(address(wiredOutbox));
    c.cool(address(underlying));
    c.cool(address(fpm));
    c.cool(address(rollup));
    c.cool(address(inbox));
  }

  /// @dev Per-rail once-per-batch cold-start: a full subsidized 1-op batch run warm, then again with the
  ///      shared accounts cooled. Both use a fresh epoch + fresh recipient, so the outbox-consume (fresh
  ///      bitmap word) and recipient (fresh balance slot) colds appear in both and cancel; only the shared
  ///      account / slot cold-start survives. Subsidized so the settlement `release` path's cold slots count.
  function _measureColdStart() internal {
    // Lift the subsidy cap so the quote actually pays out; the per-selector gas model is untouched.
    WithdrawalSubsidyManager.SelectorConfig[] memory cfg = new WithdrawalSubsidyManager.SelectorConfig[](1);
    cfg[0] = WithdrawalSubsidyManager.SelectorConfig(
      IOxidePortal.withdraw.selector,
      WithdrawalSubsidyManager.OperationConfig({fixedProfitToken: 0, maxSubsidyToken: 1e30})
    );
    vm.prank(OWNER);
    fpm.setPricing(
      WithdrawalSubsidyManager.Pricing({
        gasPriceCeilingWei: 100 gwei, maxPriorityFeeWei: 100 gwei, processor: cfg, prover: cfg
      })
    );
    vm.txGasPrice(10 gwei);

    // Processor: warm baseline, then a cooled run (build first — the build warms the Outbox — then cool).
    _runSubsidizedProcessor(_freshEpoch()); // warm the shared accounts
    uint256 warmP = _runSubsidizedProcessor(_freshEpoch());
    Pool.ProcessWithdrawalRequest[] memory pBatch = _buildBatch(_freshEpoch(), 1, DEPTH, true, 0);
    _coolSharedAccounts();
    vm.prank(PROCESSOR);
    pool.processWithdrawals(address(portal), fpm, pBatch, Pool.RewardFloors({perOp: 0, batch: 0}));
    processorColdStartGasPremium = vm.lastCallGas().gasTotalUsed - warmP;

    // Prover: prepare + build before cooling (both warm the rollup / Outbox), then cool and measure.
    _runSubsidizedProver(_freshEpoch()); // warm the shared accounts
    uint256 warmV = _runSubsidizedProver(_freshEpoch());
    uint256 e = _freshEpoch();
    _prepareProverRail(e, e);
    ProverClaimLib.ProverClaim[] memory vBatch = _buildProverClaims(e, e, 1, 0);
    _coolSharedAccounts();
    vm.prank(PROVER);
    pool.processProverClaims(
      ITippedPortal(address(portal)), fpm, PROVER, vBatch, Pool.RewardFloors({perOp: 0, batch: 0})
    );
    proverColdStartGasPremium = vm.lastCallGas().gasTotalUsed - warmV;
  }

  function _runSubsidizedProcessor(uint256 _epoch) internal returns (uint256) {
    Pool.ProcessWithdrawalRequest[] memory batch = _buildBatch(_epoch, 1, DEPTH, true, 0);
    vm.prank(PROCESSOR);
    pool.processWithdrawals(address(portal), fpm, batch, Pool.RewardFloors({perOp: 0, batch: 0}));
    return vm.lastCallGas().gasTotalUsed;
  }

  function _runSubsidizedProver(uint256 _epoch) internal returns (uint256) {
    _prepareProverRail(_epoch, _epoch);
    ProverClaimLib.ProverClaim[] memory batch = _buildProverClaims(_epoch, _epoch, 1, 0);
    vm.prank(PROVER);
    pool.processProverClaims(
      ITippedPortal(address(portal)), fpm, PROVER, batch, Pool.RewardFloors({perOp: 0, batch: 0})
    );
    return vm.lastCallGas().gasTotalUsed;
  }

  // ─── real verifier + mock verify gas ───

  function _measureRealVerifiers() internal {
    proofFrozenNotes = _fixtureProof("test/fixtures/frozen_notes_refund_proof.json");
    proofFrozenDeposit = _fixtureProof("test/fixtures/frozen_deposit_refund_proof.json");
    proofUnprocessed = _fixtureProof("test/fixtures/unprocessed_deposit_refund_proof.json");

    realVerifyGasFrozenNotes =
      _measureRealVerify(address(new FrozenNotesRefundHonkVerifier()), "test/fixtures/frozen_notes_refund_proof.json");
    realVerifyGasFrozenDeposit = _measureRealVerify(
      address(new FrozenDepositRefundHonkVerifier()), "test/fixtures/frozen_deposit_refund_proof.json"
    );
    realVerifyGasUnprocessed = _measureRealVerify(
      address(new UnprocessedDepositRefundHonkVerifier()), "test/fixtures/unprocessed_deposit_refund_proof.json"
    );

    // Mock exec the Portal runs per SNARK refund, measured with the real proof and the circuit's
    // public-input count so it matches the mock call embedded in the real-proof exec measurement.
    mockVerifyGasFrozenNotes = _measureMockVerify(
      frozenNotesRefundVerifier, proofFrozenNotes, OxideConstants.FROZEN_NOTES_REFUND_PUBLIC_INPUT_COUNT
    );
    mockVerifyGasFrozenDeposit = _measureMockVerify(
      frozenDepositRefundVerifier, proofFrozenDeposit, OxideConstants.FROZEN_DEPOSIT_REFUND_PUBLIC_INPUT_COUNT
    );
    mockVerifyGasUnprocessed = _measureMockVerify(
      unprocessedDepositRefundVerifier, proofUnprocessed, OxideConstants.UNPROCESSED_DEPOSIT_REFUND_PUBLIC_INPUT_COUNT
    );
  }

  function _measureRealVerify(address _verifier, string memory _fixture) internal returns (uint256) {
    string memory j = vm.readFile(_fixture);
    bytes memory proof = j.readBytes(".proof");
    bytes32[] memory pubInputs = vm.parseJsonBytes32Array(j, ".publicInputs");
    assertTrue(FrozenNotesRefundHonkVerifier(_verifier).verify(proof, pubInputs), "real verify failed");
    FrozenNotesRefundHonkVerifier(_verifier).verify(proof, pubInputs);
    return vm.lastCallGas().gasTotalUsed;
  }

  /// @dev Warm mock `verify(proof, pub)` gas for a `_numInputs`-length public-input vector. The mock
  ///      hashes both operands, so gas tracks proof size and input count — matching the mock call the
  ///      Portal makes inside the real-proof refund exec.
  function _measureMockVerify(MockProofVerifier _verifier, bytes memory _proof, uint256 _numInputs)
    internal
    returns (uint256)
  {
    bytes32[] memory pub = new bytes32[](_numInputs);
    for (uint256 i = 0; i < _numInputs; i++) {
      pub[i] = bytes32(i + 1);
    }
    _verifier.setExpected(_proof, pub);
    _verifier.verify(_proof, pub);
    _verifier.verify(_proof, pub);
    return vm.lastCallGas().gasTotalUsed;
  }

  // ─── calldata model ───

  /// @dev The calldata model is priced as EIP-2028 gas (16 per non-zero byte, 4 per zero) from profile-valued
  ///      synthetic payloads — real fixtures aren't byte-representative (small counters, real Merkle paths with
  ///      incidental zeros). Each field is set to a value whose zero/non-zero byte profile matches what it
  ///      realistically carries on-chain, so the summed estimate sits at or just above a real tx's calldata gas
  ///      (conservative for the crypto fields, realistic for the integer/amount fields):
  ///
  ///        - Merkle path element / frozen-note nullifier: `type(uint256).max` — all 32 bytes non-zero (512 gas),
  ///          since siblings and nullifiers are ~uniform and effectively never zero.
  ///        - randomness, withdrawalId, siloedNullifier, messageHash (bytes32): `type(uint256).max`, 32 non-zero.
  ///        - teeSignature: 65 all-non-zero bytes (ECDSA secp256k1).
  ///        - recipient / address fields: `type(uint160).max` — 20 non-zero + 12 zero pad.
  ///        - checkpointNumber: `_CD_CHECKPOINT` (4 bytes, `uint32.max`) — ~4,900 y at one checkpoint / 36 s.
  ///        - epochNumber: `_CD_EPOCH` (3 bytes) — ~612 y at one epoch / 32 checkpoints.
  ///        - leafIndex / messageLeafIndex: `_CD_LEAF_INDEX` (2^17-1, 3 non-zero + 29 zero) — max epoch out-hash
  ///          leaf at ~10 tps (8 out-hashes/tx, 360 tx/checkpoint, 32 checkpoints/epoch).
  ///        - pathLength: `0xFF` — tree height, sub-byte (1 non-zero + 31 zero).
  ///        - amount / processorTip / proverTip / recipientAmount / tip / RewardFloors: the largest all-non-zero
  ///          value below `TX_AMOUNT_CAP` (9 non-zero low bytes + 23 zero) — these fields are capped, so a
  ///          full-width non-zero mantissa up to the cap is their worst-case byte profile.
  ///        - ZK proof (frozen-notes / frozen-deposit / unprocessed-deposit refunds): real Honk proof bytes from
  ///          the committed fixtures, so their zero/non-zero mix is exact rather than assumed.
  function _measureCalldataModel() internal {
    Pool.RewardFloors memory floors = _cdFloors();

    // Batch framing (empty batch, profile floors) and per-item framing (profile context, empty payload).
    processorStrictBatchBaseCalldataGas = _eip2028Gas(_encodeCd(new Pool.ProcessWithdrawalRequest[](0), floors));
    proverBatchBaseCalldataGas = _eip2028Gas(_encodeProverCd(new ProverClaimLib.ProverClaim[](0), floors));

    Pool.ProcessWithdrawalRequest[] memory two = new Pool.ProcessWithdrawalRequest[](2);
    two[0] = Pool.ProcessWithdrawalRequest({processData: "", subsidyContext: _profileCtx("")});
    two[1] = two[0];
    perWithdrawalCalldataGas = (_eip2028Gas(_encodeCd(two, floors)) - processorStrictBatchBaseCalldataGas) / 2;

    ProverClaimLib.ProverClaim[] memory twoClaims = new ProverClaimLib.ProverClaim[](2);
    twoClaims[0] = ProverClaimLib.ProverClaim({
      claimData: "", path: new bytes32[](0), proofLength: PROOF_LENGTH_PC, subsidyContext: _profileCtx("")
    });
    twoClaims[1] = twoClaims[0];
    perProverClaimCalldataGas = (_eip2028Gas(_encodeProverCd(twoClaims, floors)) - proverBatchBaseCalldataGas) / 2;

    // A path element / frozen-note nullifier is a 32-byte non-zero word.
    perPathStepCalldataGas = 32 * 16;
    perFrozenNoteCalldataGas = 32 * 16;

    // Per-selector payloads: the processData / claimData content, excluding the framing and the Merkle-path /
    // nullifier words priced above. Proof-carrying selectors reuse the real (non-zero) Honk proof bytes.
    bytes memory withdrawPol =
      abi.encode(IOxidePortal.OxidePortalWithdrawPolicyData({recipient: _CD_ADDR, recipientAmount: _cdAmount()}));
    baseCalldataGasWithdraw = _procContentGas(_cdWithdraw(DEPTH), withdrawPol, floors) - perPathStepCalldataGas * DEPTH;
    baseCalldataGasRefundWithdrawal = _procContentGas(_cdRefundWithdrawal(REFUND_DEPTH), withdrawPol, floors) - 2
      * perPathStepCalldataGas * REFUND_DEPTH;
    baseCalldataGasRefundFrozenNotes = _procContentGas(
        _cdRefundFrozenNotes(1, _fixtureProof("test/fixtures/frozen_notes_refund_proof.json")),
        abi.encode(
          IOxidePortal.OxidePortalRefundFrozenNotesPolicyData({
            recipient: _CD_ADDR, recipientAmount: _cdAmount(), frozenNoteCount: 1
          })
        ),
        floors
      ) - perFrozenNoteCalldataGas * 1;
    baseCalldataGasRefundFrozenDeposit = _procContentGas(
      _cdRefundFrozenDeposit(_fixtureProof("test/fixtures/frozen_deposit_refund_proof.json")), withdrawPol, floors
    );
    baseCalldataGasRefundUnprocessedDeposit = _procContentGas(
        _cdRefundUnprocessedDeposit(
          INBOX_PATH_LEN, _fixtureProof("test/fixtures/unprocessed_deposit_refund_proof.json")
        ),
        withdrawPol,
        floors
      ) - perPathStepCalldataGas * INBOX_PATH_LEN;

    bytes memory proverPol =
      abi.encode(IOxidePortal.OxidePortalProverClaimPolicyData({recipient: _CD_ADDR, recipientAmount: _cdAmount()}));
    baseCalldataGasProverWithdraw =
      _provContentGas(_cdProverWithdraw(), _ffPath(DEPTH_PC), proverPol, floors) - perPathStepCalldataGas * DEPTH_PC;
    baseCalldataGasProverRefundWithdrawal = _provContentGas(
        _cdProverRefundWithdrawal(REFUND_DEPTH), _ffPath(REFUND_DEPTH), proverPol, floors
      ) - 2 * perPathStepCalldataGas * REFUND_DEPTH;
  }

  /// @dev EIP-2028 calldata gas of a byte string: 16 per non-zero byte, 4 per zero byte.
  function _eip2028Gas(bytes memory _data) internal pure returns (uint256 g) {
    for (uint256 i = 0; i < _data.length; i++) {
      g += _data[i] == 0 ? 4 : 16;
    }
  }

  // ─── calldata-gas profile fixtures (encode-only; values chosen for their zero/non-zero byte profile) ───

  address internal constant _CD_ADDR = address(type(uint160).max);

  /// @dev Counter/index calldata-profile values, sized to their real domain (worst-case non-zero byte width).
  ///      `_CD_CHECKPOINT`: 4 bytes (`uint32.max`) — ~4,900 y at one checkpoint / 36 s. `_CD_EPOCH`: 3 bytes —
  ///      ~612 y at one epoch / 32 checkpoints. `_CD_LEAF_INDEX`: 2^17-1, the max epoch out-hash leaf at ~10 tps
  ///      (8 out-hashes/tx · 360 tx/checkpoint · 32 checkpoints/epoch → tree height 17).
  uint256 internal constant _CD_CHECKPOINT = type(uint32).max;
  uint256 internal constant _CD_EPOCH = 0xFFFFFF;
  uint256 internal constant _CD_LEAF_INDEX = 0x01FFFF;
  /// @dev v5 outbox partial-proof depth: 1 byte — at most 32 checkpoints per epoch.
  uint256 internal constant _CD_NUM_CHECKPOINTS = 32;

  /// @dev Calldata-profile value for capped amount fields (amount / tip / recipientAmount / RewardFloors): the
  ///      largest all-non-zero-byte number below `TX_AMOUNT_CAP` — drop the cap's top byte by one and set every
  ///      lower byte to 0xFF. Amounts can't exceed the cap, so this is their worst-case calldata byte profile.
  function _cdAmount() internal pure returns (uint256 v) {
    uint256 cap = OxideConstants.TX_AMOUNT_CAP;
    uint256 len = 0;
    for (uint256 t = cap; t > 0; t >>= 8) {
      len++;
    }
    uint256 shift = 8 * (len - 1);
    v = ((cap >> shift) - 1) << shift; // cap's top byte minus one, lower bytes cleared
    for (uint256 i = 0; i < len - 1; i++) {
      v |= uint256(0xFF) << (8 * i); // fill every lower byte non-zero
    }
  }

  function _cdFloors() internal pure returns (Pool.RewardFloors memory) {
    return Pool.RewardFloors({perOp: _cdAmount(), batch: _cdAmount()});
  }

  /// @dev Profile RewardContext: u32 epoch/checkpoint, sub-byte leafIndex/pathLength, capped tip.
  function _profileCtx(bytes memory _policyData) internal pure returns (ITippedPortal.RewardContext memory) {
    return ITippedPortal.RewardContext({
      operationSelector: IOxidePortal.withdraw.selector,
      epochNumber: _CD_EPOCH,
      checkpointNumber: _CD_CHECKPOINT,
      messageLeafIndex: _CD_LEAF_INDEX,
      pathLength: 0xFF,
      tip: _cdAmount(),
      policyData: _policyData
    });
  }

  // Worst-case (all-non-zero) framing addresses for the portal / subsidy-manager / prover, so the batch-base
  // calldata gas is a deterministic worst-case bound and doesn't track the incidental zero-bytes of whatever
  // address the contracts deploy at (which shifts on any bytecode change).
  function _encodeCd(Pool.ProcessWithdrawalRequest[] memory _b, Pool.RewardFloors memory _f)
    internal
    pure
    returns (bytes memory)
  {
    return abi.encodeWithSelector(Pool.processWithdrawals.selector, _CD_ADDR, _CD_ADDR, _b, _f);
  }

  function _encodeProverCd(ProverClaimLib.ProverClaim[] memory _b, Pool.RewardFloors memory _f)
    internal
    pure
    returns (bytes memory)
  {
    return abi.encodeWithSelector(Pool.processProverClaims.selector, _CD_ADDR, _CD_ADDR, _CD_ADDR, _b, _f);
  }

  /// @dev The processData + policyData content of one processor request, net of batch + per-item framing.
  function _procContentGas(bytes memory _pd, bytes memory _pol, Pool.RewardFloors memory _f)
    internal
    view
    returns (uint256)
  {
    Pool.ProcessWithdrawalRequest[] memory one = new Pool.ProcessWithdrawalRequest[](1);
    one[0] = Pool.ProcessWithdrawalRequest({processData: _pd, subsidyContext: _profileCtx(_pol)});
    return _eip2028Gas(_encodeCd(one, _f)) - processorStrictBatchBaseCalldataGas - perWithdrawalCalldataGas;
  }

  /// @dev The claimData content of one prover claim, net of batch + per-item framing (the Outbox `path` is
  ///      priced separately by the caller).
  function _provContentGas(bytes memory _cd, bytes32[] memory _path, bytes memory _pol, Pool.RewardFloors memory _f)
    internal
    view
    returns (uint256)
  {
    ProverClaimLib.ProverClaim[] memory one = new ProverClaimLib.ProverClaim[](1);
    one[0] = ProverClaimLib.ProverClaim({
      claimData: _cd, path: _path, proofLength: PROOF_LENGTH_PC, subsidyContext: _profileCtx(_pol)
    });
    return _eip2028Gas(_encodeProverCd(one, _f)) - proverBatchBaseCalldataGas - perProverClaimCalldataGas;
  }

  function _ffPath(uint256 _n) internal pure returns (bytes32[] memory p) {
    p = new bytes32[](_n);
    for (uint256 i = 0; i < _n; i++) {
      p[i] = bytes32(type(uint256).max);
    }
  }

  function _cdContent() internal pure returns (IOxidePortal.WithdrawContent memory) {
    return IOxidePortal.WithdrawContent({
      recipient: _CD_ADDR,
      amount: _cdAmount(),
      processorTip: _cdAmount(),
      proverTip: _cdAmount(),
      randomness: type(uint256).max
    });
  }

  function _cdWithdraw(uint256 _depth) internal pure returns (bytes memory) {
    return abi.encodePacked(
      IOxidePortal.withdraw.selector,
      abi.encode(
        IOxidePortal.WithdrawArgs({
          content: _cdContent(),
          epochNumber: _CD_EPOCH,
          numCheckpointsInEpoch: _CD_NUM_CHECKPOINTS,
          leafIndex: _CD_LEAF_INDEX,
          path: _ffPath(_depth),
          checkpointNumber: _CD_CHECKPOINT,
          withdrawalId: bytes32(type(uint256).max),
          teeSignature: _nonZeroBytes(65)
        })
      )
    );
  }

  function _cdRefundWithdrawal(uint256 _depth) internal pure returns (bytes memory) {
    return abi.encodePacked(
      IOxidePortal.refundWithdrawal.selector,
      abi.encode(
        IOxidePortal.RefundWithdrawalArgs({
          content: _cdContent(),
          epochNumber: _CD_EPOCH,
          numCheckpointsInEpoch: _CD_NUM_CHECKPOINTS,
          leafIndex: _CD_LEAF_INDEX,
          frozenPath: _ffPath(_depth),
          currentPath: _ffPath(_depth),
          withdrawalId: bytes32(type(uint256).max),
          teeSignature: _nonZeroBytes(65)
        })
      )
    );
  }

  function _cdRefundFrozenNotes(uint256 _count, bytes memory _proof) internal pure returns (bytes memory) {
    return abi.encodePacked(
      IOxidePortal.refundFrozenNotes.selector,
      abi.encode(
        IOxidePortal.RefundFrozenNotesArgs({
          recipient: _CD_ADDR,
          amount: _cdAmount(),
          processorTip: _cdAmount(),
          nullifiers: _ffPath(_count),
          proof: _proof,
          teeSignature: _nonZeroBytes(65)
        })
      )
    );
  }

  function _cdRefundFrozenDeposit(bytes memory _proof) internal pure returns (bytes memory) {
    return abi.encodePacked(
      IOxidePortal.refundFrozenDeposit.selector,
      abi.encode(
        IOxidePortal.RefundFrozenDepositArgs({
          recipient: _CD_ADDR,
          amount: _cdAmount(),
          processorTip: _cdAmount(),
          siloedNullifier: bytes32(type(uint256).max),
          proof: _proof,
          teeSignature: _nonZeroBytes(65)
        })
      )
    );
  }

  function _cdRefundUnprocessedDeposit(uint256 _inboxLen, bytes memory _proof) internal pure returns (bytes memory) {
    return abi.encodePacked(
      IOxidePortal.refundUnprocessedDeposit.selector,
      abi.encode(
        IOxidePortal.RefundUnprocessedDepositArgs({
          recipient: _CD_ADDR,
          amount: _cdAmount(),
          processorTip: _cdAmount(),
          siloedNullifier: bytes32(type(uint256).max),
          messageHash: bytes32(type(uint256).max),
          messageLeafIndex: _CD_LEAF_INDEX,
          inboxSiblingPath: _ffPath(_inboxLen),
          proof: _proof,
          teeSignature: _nonZeroBytes(65)
        })
      )
    );
  }

  function _cdProverWithdraw() internal pure returns (bytes memory) {
    return abi.encodePacked(
      IOxidePortal.withdraw.selector,
      abi.encode(
        IOxidePortal.ProverClaimArgs({
          content: _cdContent(),
          epochNumber: _CD_EPOCH,
          leafIndex: _CD_LEAF_INDEX,
          checkpointNumber: _CD_CHECKPOINT,
          withdrawalId: bytes32(type(uint256).max),
          teeSignature: _nonZeroBytes(65)
        })
      )
    );
  }

  function _cdProverRefundWithdrawal(uint256 _depth) internal pure returns (bytes memory) {
    return abi.encodePacked(
      IOxidePortal.refundWithdrawal.selector,
      abi.encode(
        IOxidePortal.ProverClaimRefundWithdrawalArgs({
          content: _cdContent(),
          epochNumber: _CD_EPOCH,
          leafIndex: _CD_LEAF_INDEX,
          checkpointNumber: _CD_CHECKPOINT,
          frozenPath: _ffPath(_depth),
          withdrawalId: bytes32(type(uint256).max),
          teeSignature: _nonZeroBytes(65)
        })
      )
    );
  }

  function _nonZeroBytes(uint256 _n) internal pure returns (bytes memory b) {
    b = new bytes(_n);
    for (uint256 i = 0; i < _n; i++) {
      b[i] = 0xff;
    }
  }

  // ─── withdrawal subsidy manager deploy + config ───

  function _deployWithdrawalSubsidyManager() internal {
    nsm = new NoopSubsidyManager();
    fpm = new WithdrawalSubsidyManager(
      OWNER, address(portal), AggregatorV3Interface(address(new MockV3Aggregator(8, 3000e8)))
    );
    // Fund the manager so the warm subsidy `release` (folded into the batch base) can transfer.
    underlying.mint(address(fpm), 1_000_000 ether);
    // maxSubsidyToken 0 ⇒ every quote is 0 ⇒ the Pool never calls `release` during the driven batches
    // (settlement is measured separately and folded into the base); the per-batch balanceOf and
    // per-context policy decode + math still run.
    WithdrawalSubsidyManager.OperationConfig memory cfg =
      WithdrawalSubsidyManager.OperationConfig({fixedProfitToken: 0, maxSubsidyToken: 0});
    // Configure every selector whose per-context quote runs, so config SLOADs stay warm and equal across
    // the withdraw baseline and the refund-selector slopes.
    bytes4[3] memory selectors =
      [IOxidePortal.withdraw.selector, IOxidePortal.refundWithdrawal.selector, IOxidePortal.refundFrozenNotes.selector];
    WithdrawalSubsidyManager.SelectorGasModel[] memory selGas =
      new WithdrawalSubsidyManager.SelectorGasModel[](selectors.length);
    WithdrawalSubsidyManager.SelectorConfig[] memory selCfg =
      new WithdrawalSubsidyManager.SelectorConfig[](selectors.length);
    for (uint256 i = 0; i < selectors.length; i++) {
      selGas[i] = WithdrawalSubsidyManager.SelectorGasModel(selectors[i], 60_000);
      selCfg[i] = WithdrawalSubsidyManager.SelectorConfig(selectors[i], cfg);
    }

    vm.startPrank(OWNER);
    // Representative non-zero model values; their magnitude does not change the quote gas.
    fpm.setGasModels(
      WithdrawalSubsidyManager.GasModels({
        gasModel: WithdrawalSubsidyManager.GasModel({
          processor: WithdrawalSubsidyManager.RailGasModel({batchBaseGas: 25_000, perItemGas: 9000}),
          prover: WithdrawalSubsidyManager.RailGasModel({batchBaseGas: 25_000, perItemGas: 44_000})
        }),
        processor: selGas,
        prover: selGas
      })
    );
    fpm.setPricing(
      WithdrawalSubsidyManager.Pricing({
        gasPriceCeilingWei: 10 gwei, maxPriorityFeeWei: 10 gwei, processor: selCfg, prover: selCfg
      })
    );
    vm.stopPrank();
  }

  // ─── batch base + per-item decomposition ───

  function _measureDecomposition() internal {
    // The manager's own quote cost first, measured against the real `fpm`.
    _measureSubsidyManagerOwnCost();

    // Per-item is split by differencing full batches at the same size. Pool per-item = the `nsm` slope over
    // shared-recipient batches minus the Portal op — SM-independent (`nsm` does no per-context work) and
    // recipient-independent (the Pool's per-op work does not vary with the recipient), so the Pool gas model
    // holds for any manager the caller picks at runtime. Manager per-item = the `fpm` − `nsm` slope over
    // distinct-recipient batches, matching a real batch where each op pays the manager's per-op
    // reconstruction (one `balanceOf`). The `fpm` − `nsm` differencing cancels the identical Pool + Portal
    // work (including the fresh recipients' cold-transfer gas), leaving the manager's in-batch marginal.
    // The reconstruction runs identically on both entrypoints, so the strict differential serves both.
    // Pool base = empty-batch overhead (no subsidy-manager call fires at N = 0, no op runs). Measured
    // directly rather than via a 1-vs-2 intercept, which the first op's cold nullifier-word SSTORE
    // (absent from a warm marginal op) would otherwise inflate. Sum base = Pool base + manager base.
    // The Pool's own calldata `abi.decode` is captured here automatically: the empty-batch frame decodes
    // the fixed call args (portal, subsidyManager, RewardFloors, array header) → base, and the warm slope
    // decodes one more request element → per-item.
    _measureStrictNsm(_freshEpoch(), 1, false); // warm pool / token slots
    poolProcessorStrictBatchBaseGas = 21_000 + _measureStrictNsm(_freshEpoch(), 0, false);
    processorStrictBatchBaseGas = poolProcessorStrictBatchBaseGas + subsidyManagerProcessorStrictBatchBaseGas;
    uint256 portalOpMarginal = _measureOpBatchMarginal(_freshEpoch());
    uint256 pmSlope = _measureStrictNsm(_freshEpoch(), 2, false) - _measureStrictNsm(_freshEpoch(), 1, false);
    poolProcessorStrictPerItemGas = pmSlope - portalOpMarginal;
    // Manager per-item over distinct recipients (one `balanceOf` per op), shared across both entrypoints.
    uint256 dmSlope = _measureStrictNsm(_freshEpoch(), 2, true) - _measureStrictNsm(_freshEpoch(), 1, true);
    uint256 dfSlope = _measureStrictFpm(_freshEpoch(), 2, true) - _measureStrictFpm(_freshEpoch(), 1, true);
    subsidyManagerProcessorStrictPerItemGas = dfSlope - dmSlope;
    subsidyManagerProcessorSkipPerItemGas = subsidyManagerProcessorStrictPerItemGas;
    processorStrictPerItemGas = poolProcessorStrictPerItemGas + subsidyManagerProcessorStrictPerItemGas;

    _measureSkipNsm(_freshEpoch(), 1);
    poolProcessorSkipBatchBaseGas = 21_000 + _measureSkipNsm(_freshEpoch(), 0);
    processorSkipBatchBaseGas = poolProcessorSkipBatchBaseGas + subsidyManagerProcessorSkipBatchBaseGas;
    uint256 psmSlope = _measureSkipNsm(_freshEpoch(), 2) - _measureSkipNsm(_freshEpoch(), 1);
    poolProcessorSkipPerItemGas = psmSlope - portalOpMarginal;
    processorSkipPerItemGas = poolProcessorSkipPerItemGas + subsidyManagerProcessorSkipPerItemGas;

    // Prover rail runs claim verification (Outbox membership walk over DEPTH_PC, priced by pathStepGas)
    // plus the Portal `consumeProverClaimContext` in the Pool; both belong to the per-op config, so
    // subtract them from the Pool slope.
    _measureProverStrictNsm(_freshEpoch(), 1);
    poolProverStrictBatchBaseGas = 21_000 + _measureProverStrictNsm(_freshEpoch(), 0);
    proverStrictBatchBaseGas = poolProverStrictBatchBaseGas + subsidyManagerProverStrictBatchBaseGas;
    // Prover `withdraw` op base gas = the Portal `consumeProverClaimContext` call (TEE-sig +
    // spent SSTORE, no Merkle walk) — distinct from the processor `withdraw` op (`processWithdrawal`).
    baseGasProverWithdraw = _measureConsumeProverClaim(_freshEpoch(), _freshEpoch());
    uint256 vmSlope = _measureProverStrictNsm(_freshEpoch(), 2) - _measureProverStrictNsm(_freshEpoch(), 1);
    uint256 vfSlope = _measureProverStrictFpm(_freshEpoch(), 2) - _measureProverStrictFpm(_freshEpoch(), 1);
    poolProverStrictPerItemGas = vmSlope - baseGasProverWithdraw - pathStepGas * DEPTH_PC;
    subsidyManagerProverStrictPerItemGas = vfSlope - vmSlope;
    proverStrictPerItemGas = vfSlope - baseGasProverWithdraw - pathStepGas * DEPTH_PC;

    // The Pool's prover `AllowingSkip` entrypoint still exists, so its skip base / per-item are measured
    // through the noop manager for the Pool gas model. The subsidy manager rejects that entrypoint, so it
    // contributes no prover-skip gas of its own.
    _measureProverSkipNsm(_freshEpoch(), 1);
    poolProverSkipBatchBaseGas = 21_000 + _measureProverSkipNsm(_freshEpoch(), 0);
    uint256 vsmSlope = _measureProverSkipNsm(_freshEpoch(), 2) - _measureProverSkipNsm(_freshEpoch(), 1);
    poolProverSkipPerItemGas = vsmSlope - baseGasProverWithdraw - pathStepGas * DEPTH_PC;
  }

  /// @dev Subsidy-manager's own batch base + refund-selector branch deltas, measured by calling `fpm`
  ///      directly (entrypoint-agnostic, so Strict == Skip per rail). Batch base = intercept of
  ///      `batchSubsidy` over 1, 2 contexts. Warm each call first so cold slots don't skew it. The manager
  ///      per-item is not measured here — it comes from the `fpm` − `nsm` batch differential in
  ///      `_measureDecomposition`, which prices it warm and in situ.
  function _measureSubsidyManagerOwnCost() internal {
    // Processor rail.
    Pool.ProcessWithdrawalRequest[] memory pb = _buildBatch(_freshEpoch(), 2, DEPTH, false, 0);
    ITippedPortal.RewardContext[] memory pc1 = new ITippedPortal.RewardContext[](1);
    pc1[0] = pb[0].subsidyContext;
    ITippedPortal.RewardContext[] memory pc2 = new ITippedPortal.RewardContext[](2);
    pc2[0] = pb[0].subsidyContext;
    pc2[1] = pb[1].subsidyContext;

    // Measure via `gasleft` (warm shared state after the first call) so the intercept picks up the
    // Pool's caller-side CALL overhead into the manager quote, not just the callee frame.
    fpm.batchWithdrawalSubsidy(address(portal), pc1, false, PROCESSOR);
    uint256 g = gasleft();
    fpm.batchWithdrawalSubsidy(address(portal), pc1, false, PROCESSOR);
    uint256 sm1 = g - gasleft();
    g = gasleft();
    fpm.batchWithdrawalSubsidy(address(portal), pc2, false, PROCESSOR);
    uint256 sm2 = g - gasleft();
    // The manager base bundles the quote intercept (incl. the CALL overhead) plus the warm subsidy
    // `release` fired at settle. `releaseSubsidyGas` is folded into both rails' batch-base (here and the
    // prover base below) unconditionally: a batch only routes through this manager when its quoted subsidy
    // is > 0 (otherwise there is nothing to subsidize and no reason to invoke it), so the `release` always
    // fires.
    subsidyManagerProcessorStrictBatchBaseGas = 2 * sm1 - sm2 + releaseSubsidyGas;
    subsidyManagerProcessorSkipBatchBaseGas = subsidyManagerProcessorStrictBatchBaseGas;

    // Prover rail.
    uint256 e = _freshEpoch();
    ProverClaimLib.ProverClaim[] memory vb = _buildProverClaims(e, e, 2, 0);
    ITippedPortal.RewardContext[] memory vc1 = new ITippedPortal.RewardContext[](1);
    vc1[0] = vb[0].subsidyContext;
    ITippedPortal.RewardContext[] memory vc2 = new ITippedPortal.RewardContext[](2);
    vc2[0] = vb[0].subsidyContext;
    vc2[1] = vb[1].subsidyContext;

    fpm.batchProverSubsidy(address(portal), vc1, false, PROVER);
    uint256 pg = gasleft();
    fpm.batchProverSubsidy(address(portal), vc1, false, PROVER);
    uint256 psm1 = pg - gasleft();
    pg = gasleft();
    fpm.batchProverSubsidy(address(portal), vc2, false, PROVER);
    uint256 psm2 = pg - gasleft();
    subsidyManagerProverStrictBatchBaseGas = 2 * psm1 - psm2 + releaseSubsidyGas;

    // Refund-selector branch deltas over the withdraw baseline slope (quote-only, no freeze needed).
    // A dummy path just sets `pathLength`; the branch execution cost is independent of its value.
    bytes32[] memory dummyPath = new bytes32[](REFUND_DEPTH);
    smBranchDeltaRefundWithdrawalProc =
      _smProcCtxSlope(_refundWithdrawalRequest(_refundWithdrawParams(), dummyPath).subsidyContext) - (sm2 - sm1);
    smBranchDeltaRefundFrozenNotes = _smProcCtxSlope(_frozenNotesRequest(1, hex"c0ffee").subsidyContext) - (sm2 - sm1);
    smBranchDeltaRefundWithdrawalProver = _smProverCtxSlope(
        _proverRefundWithdrawalClaim(_refundWithdrawParams(), dummyPath).subsidyContext
      ) - (psm2 - psm1);
  }

  /// @dev Per-context quote slope for the processor rail: marginal `batchWithdrawalSubsidy` gas of a
  ///      second identical context. Measured via `gasleft` to match the withdraw baseline slope this is
  ///      differenced against (so the CALL overhead cancels and only the branch delta remains).
  function _smProcCtxSlope(ITippedPortal.RewardContext memory _ctx) internal returns (uint256) {
    ITippedPortal.RewardContext[] memory c1 = new ITippedPortal.RewardContext[](1);
    c1[0] = _ctx;
    ITippedPortal.RewardContext[] memory c2 = new ITippedPortal.RewardContext[](2);
    c2[0] = _ctx;
    c2[1] = _ctx;
    fpm.batchWithdrawalSubsidy(address(portal), c1, false, PROCESSOR);
    uint256 g = gasleft();
    fpm.batchWithdrawalSubsidy(address(portal), c1, false, PROCESSOR);
    uint256 s1 = g - gasleft();
    g = gasleft();
    fpm.batchWithdrawalSubsidy(address(portal), c2, false, PROCESSOR);
    return (g - gasleft()) - s1;
  }

  /// @dev Per-context quote slope for the prover rail (measured via `gasleft`, see `_smProcCtxSlope`).
  function _smProverCtxSlope(ITippedPortal.RewardContext memory _ctx) internal returns (uint256) {
    ITippedPortal.RewardContext[] memory c1 = new ITippedPortal.RewardContext[](1);
    c1[0] = _ctx;
    ITippedPortal.RewardContext[] memory c2 = new ITippedPortal.RewardContext[](2);
    c2[0] = _ctx;
    c2[1] = _ctx;
    fpm.batchProverSubsidy(address(portal), c1, false, PROVER);
    uint256 g = gasleft();
    fpm.batchProverSubsidy(address(portal), c1, false, PROVER);
    uint256 s1 = g - gasleft();
    g = gasleft();
    fpm.batchProverSubsidy(address(portal), c2, false, PROVER);
    return (g - gasleft()) - s1;
  }

  function _freshEpoch() internal returns (uint256) {
    return nextEpoch++;
  }

  // ─── non-frozen gas model + withdraw config ───

  function _measureNonFrozen() internal {
    // Warm the Portal / Outbox / ROLLUP / sha256 slots so both depth samples below run fully warm and
    // no first-call cold access lands in only one of them.
    _measureWithdrawalOpAtDepth(79, DEPTH);

    // Marginal exec per Merkle path element (fixed terms cancel across depths, warm recipient).
    pathStepGas = (_measureWithdrawalOpAtDepth(80, 11) - _measureWithdrawalOpAtDepth(81, 3)) / (11 - 3);

    // Zero-balance recipient premium: same depth, warm (prefunded) vs cold (fresh) recipient.
    uint256 warmExec = _measureWithdrawalOpAtDepth(93, DEPTH);
    Pool.ProcessWithdrawalRequest[] memory cold = _buildBatch(94, 1, DEPTH, true);
    vm.prank(address(pool));
    portal.processWithdrawal(cold[0].processData);
    uint256 coldExec = vm.lastCallGas().gasTotalUsed;
    zeroBalanceRecipientGasPremium = coldExec - warmExec;

    // withdraw op base gas: warm Portal `processWithdrawal` exec (warm recipient) minus the
    // per-path term. The first withdraw in an epoch also pays a cold outbox `consume` (its `nullified` bitmap
    // word flips 0->nonzero); later same-word leaves find it warm. Measure both in one fresh epoch: op[0] is
    // the first (cold) consume, op[1] the warm marginal. baseGas is the warm per-op cost; the cold surcharge
    // is `outboxConsumeGasPremium`, priced once per batch. Portal globals are already warm from the depth
    // samples above, so only this epoch's bitmap word is cold for op[0].
    Pool.ProcessWithdrawalRequest[] memory consumeBatch = _buildBatch(_freshEpoch(), 2, DEPTH, false);
    vm.prank(address(pool));
    portal.processWithdrawal(consumeBatch[0].processData);
    uint256 firstWithdrawExec = vm.lastCallGas().gasTotalUsed;
    vm.prank(address(pool));
    portal.processWithdrawal(consumeBatch[1].processData);
    uint256 warmWithdrawExec = vm.lastCallGas().gasTotalUsed;
    outboxConsumeGasPremium = firstWithdrawExec - warmWithdrawExec;
    baseGasWithdraw = warmWithdrawExec - pathStepGas * DEPTH;

    // Once-per-batch Portal `release` of accrued tip (warm PROCESSOR balance); measured warm on the 2nd
    // call via `gasleft` so the caller-side CALL overhead the Pool pays is included.
    vm.prank(address(pool));
    portal.release(1 ether, PROCESSOR);
    vm.prank(address(pool));
    uint256 gTip = gasleft();
    portal.release(1 ether, PROCESSOR);
    releaseTipGas = gTip - gasleft();

    // Once-per-batch subsidy `release` out of the manager to a warm recipient; folded into the batch
    // base since a subsidized batch always fires exactly one. Cache TOKEN() before pranking — an
    // external call in the argument would consume the prank and revert as an unauthorized caller.
    // Measured warm via `gasleft` (includes the Pool's CALL overhead).
    IERC20 token = fpm.TOKEN();
    vm.prank(address(pool));
    fpm.release(token, 1 ether, PROCESSOR);
    vm.prank(address(pool));
    uint256 gSub = gasleft();
    fpm.release(token, 1 ether, PROCESSOR);
    releaseSubsidyGas = gSub - gasleft();

    // Prover-rail tip-release premium: the cold-escrow release (step 2) over this fully-warm baseline
    // (both via `gasleft`, so the CALL overhead cancels and only the escrow-cold surcharge remains).
    proverReleaseTipGasPremium = proverColdReleaseAbs - releaseTipGas;
  }

  // ─── frozen: perFrozenNoteGas + refund configs ───

  function _freezeAndMeasureRefunds() internal {
    // Pin the refundWithdrawal tree root as the freeze-epoch out hash so the frozen-path membership
    // verifies. `_refundWithdrawParams` uses the warm RECIPIENT for a warm-balance transfer.
    WithdrawParams memory rw = _refundWithdrawParams();
    bytes32[] memory leaf1 = new bytes32[](1);
    leaf1[0] = _messageHash(rw);
    (bytes32 root, bytes32[][] memory paths) = _buildTree(leaf1, REFUND_DEPTH);
    // Restore the proven checkpoint the prover measurements advanced, so `freeze()` captures the
    // checkpoint `_setCheckpoint` writes (epoch `rw.epochNumber`) rather than a prover epoch.
    rollup.setProvenCheckpointNumber(DEFAULT_CHECKPOINT_NUMBER);
    _setCheckpoint(rw.epochNumber, root);
    _freezeAsOwner();
    vm.prank(address(rollup));
    realOutbox.insert(Epoch.wrap(rw.epochNumber), 1, root);
    rwPath = paths[0];

    // Warm the Portal + token contract accounts.
    _execRefundFrozenDeposit(0xD00D);

    // perFrozenNoteGas: marginal exec per extra nullifier, warm recipient, frozen.
    uint256 exec4 = _execRefundFrozenNotes(0x100, 4);
    uint256 exec1 = _execRefundFrozenNotes(0x200, 1);
    perFrozenNoteGas = (exec4 - exec1) / (4 - 1);

    // refundFrozenNotes config (1 note): the exec already runs the real proof (Portal decode + forward),
    // so swap only the mock verify internal for the real one (matched proof + 18 inputs cancel the
    // shared forward cost), drop the per-note term, and add the manager's heavier-branch quote overhead.
    uint256 fnExec = _execRefundFrozenNotes(0x300, 1);
    baseGasRefundFrozenNotes = fnExec + realVerifyGasFrozenNotes - mockVerifyGasFrozenNotes - perFrozenNoteGas * 1
      + smBranchDeltaRefundFrozenNotes;

    // refundFrozenDeposit config: swap mock verify for real (8 inputs), no in-calldata Merkle path.
    uint256 fdExec = _execRefundFrozenDeposit(0x400);
    baseGasRefundFrozenDeposit = fdExec + realVerifyGasFrozenDeposit - mockVerifyGasFrozenDeposit;

    // refundUnprocessedDeposit config: swap mock verify for real (10 inputs), drop the inbox path term.
    uint256 udExec = _execRefundUnprocessedDeposit(0x500);
    baseGasRefundUnprocessedDeposit =
      udExec + realVerifyGasUnprocessed - mockVerifyGasUnprocessed - pathStepGas * INBOX_PATH_LEN;

    // refundWithdrawal config: Outbox membership (no SNARK), drop both walked path terms, add the
    // manager's heavier-branch quote overhead. `refundWithdrawal` also calls `OUTBOX.consume`, so `rwExec`
    // is a first-in-freeze-epoch (cold) consume — subtract the shared `outboxConsumeGasPremium` so the
    // per-op baseGas is warm and the cold surcharge is billed once per batch instead.
    uint256 rwExec = _execRefundWithdrawal(rw, rwPath);
    baseGasRefundWithdrawal =
      rwExec - 2 * pathStepGas * REFUND_DEPTH + smBranchDeltaRefundWithdrawalProc - outboxConsumeGasPremium;

    // Prover refundWithdrawal config: `consumeProverClaimContext` runs the frozen-path membership walk
    // (dropped, priced by pathStepGas), TEE-sig recovery, and the spent SSTORE.
    baseGasProverRefundWithdrawal = _measureConsumeProverRefundWithdrawal(rw, rwPath) - pathStepGas * REFUND_DEPTH
      + smBranchDeltaRefundWithdrawalProver;
  }

  // ─── refund exec helpers (warm RECIPIENT, portal frozen) ───

  function _execRefundFrozenNotes(uint256 _seed, uint256 _noteCount) internal returns (uint256) {
    bytes32[] memory nullifiers = new bytes32[](_noteCount);
    for (uint256 i = 0; i < _noteCount; i++) {
      nullifiers[i] = bytes32(_seed + i);
    }
    bytes memory proof = proofFrozenNotes;
    bytes32[] memory pub = _frozenNotesRefundPublicInputs(RECIPIENT, REFUND_AMOUNT, REFUND_TIP, nullifiers);
    frozenNotesRefundVerifier.setExpected(proof, pub);
    bytes memory processData = abi.encodePacked(
      IOxidePortal.refundFrozenNotes.selector,
      abi.encode(
        IOxidePortal.RefundFrozenNotesArgs({
          recipient: RECIPIENT,
          amount: REFUND_AMOUNT,
          processorTip: REFUND_TIP,
          nullifiers: nullifiers,
          proof: proof,
          teeSignature: _signTee(teePk, _teeFrozenNotesRefundFinalDigest(pub))
        })
      )
    );
    vm.prank(address(pool));
    portal.processWithdrawal(processData);
    return vm.lastCallGas().gasTotalUsed;
  }

  function _execRefundFrozenDeposit(uint256 _seed) internal returns (uint256) {
    bytes32 siloedNullifier = bytes32(_seed);
    bytes memory proof = proofFrozenDeposit;
    bytes32[] memory pub = _frozenDepositRefundPublicInputs(RECIPIENT, REFUND_AMOUNT, REFUND_TIP, siloedNullifier);
    frozenDepositRefundVerifier.setExpected(proof, pub);
    bytes memory processData = abi.encodePacked(
      IOxidePortal.refundFrozenDeposit.selector,
      abi.encode(
        IOxidePortal.RefundFrozenDepositArgs({
          recipient: RECIPIENT,
          amount: REFUND_AMOUNT,
          processorTip: REFUND_TIP,
          siloedNullifier: siloedNullifier,
          proof: proof,
          teeSignature: _signTee(teePk, _teeFrozenDepositRefundFinalDigest(pub))
        })
      )
    );
    vm.prank(address(pool));
    portal.processWithdrawal(processData);
    return vm.lastCallGas().gasTotalUsed;
  }

  function _execRefundUnprocessedDeposit(uint256 _seed) internal returns (uint256) {
    bytes32 messageHash = bytes32(uint256(0xDEEDF0) + _seed);
    bytes32[] memory inboxPath = _primeInbox(messageHash, REFUND_UD_MSG_LEAF_INDEX);
    bytes32 siloedNullifier = bytes32(_seed);
    bytes memory proof = proofUnprocessed;
    bytes32[] memory pub = _unprocessedDepositRefundPublicInputs(
      RECIPIENT, REFUND_AMOUNT, REFUND_TIP, messageHash, REFUND_UD_MSG_LEAF_INDEX, siloedNullifier
    );
    unprocessedDepositRefundVerifier.setExpected(proof, pub);
    bytes memory processData = abi.encodePacked(
      IOxidePortal.refundUnprocessedDeposit.selector,
      abi.encode(
        IOxidePortal.RefundUnprocessedDepositArgs({
          recipient: RECIPIENT,
          amount: REFUND_AMOUNT,
          processorTip: REFUND_TIP,
          siloedNullifier: siloedNullifier,
          messageHash: messageHash,
          messageLeafIndex: REFUND_UD_MSG_LEAF_INDEX,
          inboxSiblingPath: inboxPath,
          proof: proof,
          teeSignature: _signTee(teePk, _teeUnprocessedDepositRefundFinalDigest(pub))
        })
      )
    );
    vm.prank(address(pool));
    portal.processWithdrawal(processData);
    return vm.lastCallGas().gasTotalUsed;
  }

  function _execRefundWithdrawal(WithdrawParams memory _p, bytes32[] memory _path) internal returns (uint256) {
    bytes memory processData = _refundWithdrawalProcessData(_p, _path);
    vm.prank(address(pool));
    portal.processWithdrawal(processData);
    return vm.lastCallGas().gasTotalUsed;
  }

  // ─── request builders (calldata sizing: dummy 65-byte sig, real fixture proof) ───

  function _refundWithdrawParams() internal pure returns (WithdrawParams memory p) {
    p = _defaultWithdrawParams();
    p.recipient = RECIPIENT;
    p.amount = REFUND_AMOUNT;
    p.processorTip = REFUND_TIP;
    p.proverTip = 0;
    p.epochNumber = 2; // freeze epoch
    p.leafIndex = 0;
    p.withdrawalId = bytes32(uint256(0xF00D));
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

  function _refundWithdrawalRequest(WithdrawParams memory _p, bytes32[] memory _path)
    internal
    view
    returns (Pool.ProcessWithdrawalRequest memory)
  {
    return _request(
      _refundWithdrawalProcessData(_p, _path),
      IOxidePortal.refundWithdrawal.selector,
      _path.length,
      _withdrawPolicyData()
    );
  }

  function _frozenNotesRequest(uint256 _noteCount, bytes memory _proof)
    internal
    view
    returns (Pool.ProcessWithdrawalRequest memory)
  {
    bytes32[] memory nullifiers = new bytes32[](_noteCount);
    for (uint256 i = 0; i < _noteCount; i++) {
      nullifiers[i] = bytes32(i + 1);
    }
    bytes memory processData = abi.encodePacked(
      IOxidePortal.refundFrozenNotes.selector,
      abi.encode(
        IOxidePortal.RefundFrozenNotesArgs({
          recipient: RECIPIENT,
          amount: REFUND_AMOUNT,
          processorTip: REFUND_TIP,
          nullifiers: nullifiers,
          proof: _proof,
          teeSignature: new bytes(65)
        })
      )
    );
    bytes memory policy = abi.encode(
      IOxidePortal.OxidePortalRefundFrozenNotesPolicyData({
        recipient: RECIPIENT, recipientAmount: REFUND_AMOUNT - REFUND_TIP, frozenNoteCount: _noteCount
      })
    );
    return _request(processData, IOxidePortal.refundFrozenNotes.selector, 0, policy);
  }

  function _frozenDepositRequest(uint256 _seed, bytes memory _proof)
    internal
    view
    returns (Pool.ProcessWithdrawalRequest memory)
  {
    bytes memory processData = abi.encodePacked(
      IOxidePortal.refundFrozenDeposit.selector,
      abi.encode(
        IOxidePortal.RefundFrozenDepositArgs({
          recipient: RECIPIENT,
          amount: REFUND_AMOUNT,
          processorTip: REFUND_TIP,
          siloedNullifier: bytes32(_seed),
          proof: _proof,
          teeSignature: new bytes(65)
        })
      )
    );
    return _request(processData, IOxidePortal.refundFrozenDeposit.selector, 0, _withdrawPolicyData());
  }

  function _unprocessedDepositRequest(uint256 _seed, bytes memory _proof)
    internal
    view
    returns (Pool.ProcessWithdrawalRequest memory)
  {
    bytes32[] memory inboxPath = new bytes32[](INBOX_PATH_LEN);
    bytes memory processData = abi.encodePacked(
      IOxidePortal.refundUnprocessedDeposit.selector,
      abi.encode(
        IOxidePortal.RefundUnprocessedDepositArgs({
          recipient: RECIPIENT,
          amount: REFUND_AMOUNT,
          processorTip: REFUND_TIP,
          siloedNullifier: bytes32(_seed),
          messageHash: bytes32(_seed + 1),
          messageLeafIndex: REFUND_UD_MSG_LEAF_INDEX,
          inboxSiblingPath: inboxPath,
          proof: _proof,
          teeSignature: new bytes(65)
        })
      )
    );
    return _request(processData, IOxidePortal.refundUnprocessedDeposit.selector, 0, _withdrawPolicyData());
  }

  function _withdrawPolicyData() internal pure returns (bytes memory) {
    return abi.encode(
      IOxidePortal.OxidePortalWithdrawPolicyData({recipient: RECIPIENT, recipientAmount: REFUND_AMOUNT - REFUND_TIP})
    );
  }

  function _fixtureProof(string memory _fixture) internal view returns (bytes memory) {
    string memory j = vm.readFile(_fixture);
    return j.readBytes(".proof");
  }

  function _request(bytes memory _processData, bytes4 _selector, uint256 _pathLength, bytes memory _policyData)
    internal
    pure
    returns (Pool.ProcessWithdrawalRequest memory)
  {
    return Pool.ProcessWithdrawalRequest({
      processData: _processData,
      subsidyContext: ITippedPortal.RewardContext({
        operationSelector: _selector,
        epochNumber: 0,
        checkpointNumber: 0,
        messageLeafIndex: 0,
        pathLength: _pathLength,
        tip: REFUND_TIP,
        policyData: _policyData
      })
    });
  }

  function _emptyRequest() internal pure returns (Pool.ProcessWithdrawalRequest memory) {
    return _request("", IOxidePortal.withdraw.selector, 0, "");
  }

  function _emptyClaim() internal pure returns (ProverClaimLib.ProverClaim memory) {
    return ProverClaimLib.ProverClaim({
      claimData: "",
      path: new bytes32[](0),
      proofLength: PROOF_LENGTH_PC,
      subsidyContext: ITippedPortal.RewardContext({
        operationSelector: IOxidePortal.withdraw.selector,
        epochNumber: 0,
        checkpointNumber: 0,
        messageLeafIndex: 0,
        pathLength: 0,
        tip: REFUND_TIP,
        policyData: ""
      })
    });
  }

  /// @dev Per-request marginal encoded calldata = single-element strict batch minus the empty batch.

  // ─── encoding (real RewardFloors struct, not uint256(0)) ───

  function _encodeStrict(Pool.ProcessWithdrawalRequest[] memory _batch) internal view returns (bytes memory) {
    return abi.encodeWithSelector(
      Pool.processWithdrawals.selector, address(portal), subsidyManager, _batch, Pool.RewardFloors({perOp: 0, batch: 0})
    );
  }

  function _encodeSkip(Pool.ProcessWithdrawalRequest[] memory _batch) internal view returns (bytes memory) {
    return abi.encodeWithSelector(
      Pool.processWithdrawalsAllowingSkip.selector,
      address(portal),
      subsidyManager,
      _batch,
      Pool.RewardFloors({perOp: 0, batch: 0})
    );
  }

  function _encodeProverStrict(ProverClaimLib.ProverClaim[] memory _batch) internal view returns (bytes memory) {
    return abi.encodeWithSelector(
      Pool.processProverClaims.selector,
      address(portal),
      subsidyManager,
      PROVER,
      _batch,
      Pool.RewardFloors({perOp: 0, batch: 0})
    );
  }

  // ─── measurement helpers ───

  /// @dev Full strict processor batch of `_n` tipless withdraws through the real `fpm`. Differenced against the
  ///      matching `nsm` batch to isolate the manager's in-batch marginal (its cost measured warm, in situ).
  ///      `_distinct` pays each op a fresh recipient, so the manager's per-op reconstruction work (map insert
  ///      + `balanceOf` per distinct recipient) is priced as a normal batch incurs it, not collapsed to one
  ///      recipient. The extra Portal cold-transfer gas cancels against the matching `nsm` batch.
  function _measureStrictFpm(uint256 _epoch, uint256 _n, bool _distinct) internal returns (uint256) {
    Pool.ProcessWithdrawalRequest[] memory batch = _buildBatch(_epoch, _n, DEPTH, _distinct, 0);
    vm.prank(PROCESSOR);
    pool.processWithdrawals(address(portal), fpm, batch, Pool.RewardFloors({perOp: 0, batch: 0}));
    return vm.lastCallGas().gasTotalUsed;
  }

  /// @dev Full strict prover batch of `_n` tipless claims through the real `fpm`, for the manager differential.
  function _measureProverStrictFpm(uint256 _epoch, uint256 _n) internal returns (uint256) {
    _prepareProverRail(_epoch, _epoch);
    ProverClaimLib.ProverClaim[] memory batch = _buildProverClaims(_epoch, _epoch, _n, 0);
    vm.prank(PROVER);
    pool.processProverClaims(
      ITippedPortal(address(portal)), fpm, PROVER, batch, Pool.RewardFloors({perOp: 0, batch: 0})
    );
    return vm.lastCallGas().gasTotalUsed;
  }

  /// @dev Full strict processor batch of `_n` tipless withdraws through the constant-gas `nsm`. `_distinct`
  ///      selects a fresh recipient per op (the Portal cold-transfer term that cancels in the manager
  ///      differential) vs a shared warm RECIPIENT (used for the Pool slope, which is recipient-independent).
  function _measureStrictNsm(uint256 _epoch, uint256 _n, bool _distinct) internal returns (uint256) {
    Pool.ProcessWithdrawalRequest[] memory batch = _buildBatch(_epoch, _n, DEPTH, _distinct, 0);
    vm.prank(PROCESSOR);
    pool.processWithdrawals(address(portal), nsm, batch, Pool.RewardFloors({perOp: 0, batch: 0}));
    return vm.lastCallGas().gasTotalUsed;
  }

  /// @dev `AllowingSkip` variant of `_measureStrictNsm`.
  function _measureSkipNsm(uint256 _epoch, uint256 _n) internal returns (uint256) {
    Pool.ProcessWithdrawalRequest[] memory batch = _buildBatch(_epoch, _n, DEPTH, false, 0);
    vm.prank(PROCESSOR);
    pool.processWithdrawalsAllowingSkip(address(portal), nsm, batch, Pool.RewardFloors({perOp: 0, batch: 0}));
    return vm.lastCallGas().gasTotalUsed;
  }

  /// @dev Full strict prover batch of `_n` tipless claims through the constant-gas `nsm`.
  function _measureProverStrictNsm(uint256 _epoch, uint256 _n) internal returns (uint256) {
    _prepareProverRail(_epoch, _epoch);
    ProverClaimLib.ProverClaim[] memory batch = _buildProverClaims(_epoch, _epoch, _n, 0);
    vm.prank(PROVER);
    pool.processProverClaims(
      ITippedPortal(address(portal)), nsm, PROVER, batch, Pool.RewardFloors({perOp: 0, batch: 0})
    );
    return vm.lastCallGas().gasTotalUsed;
  }

  /// @dev `AllowingSkip` variant of `_measureProverStrictNsm`.
  function _measureProverSkipNsm(uint256 _epoch, uint256 _n) internal returns (uint256) {
    _prepareProverRail(_epoch, _epoch);
    ProverClaimLib.ProverClaim[] memory batch = _buildProverClaims(_epoch, _epoch, _n, 0);
    vm.prank(PROVER);
    pool.processProverClaimsAllowingSkip(
      ITippedPortal(address(portal)), nsm, PROVER, batch, Pool.RewardFloors({perOp: 0, batch: 0})
    );
    return vm.lastCallGas().gasTotalUsed;
  }

  function _measureWithdrawalOpAtDepth(uint256 _epoch, uint256 _depth) internal returns (uint256) {
    Pool.ProcessWithdrawalRequest[] memory b = _buildBatch(_epoch, 1, _depth, false);
    vm.prank(address(pool));
    portal.processWithdrawal(b[0].processData);
    return vm.lastCallGas().gasTotalUsed;
  }

  function _measureOpBatchMarginal(uint256 _epoch) internal returns (uint256) {
    Pool.ProcessWithdrawalRequest[] memory b = _buildBatch(_epoch, 2, DEPTH, false, 0);
    vm.prank(address(pool));
    portal.processWithdrawal(b[0].processData);
    vm.prank(address(pool));
    portal.processWithdrawal(b[1].processData);
    return vm.lastCallGas().gasTotalUsed;
  }

  /// @dev Full strict prover batch of `_n` tipless claims at a chosen Outbox tree depth, through `fpm`, for
  ///      the path-step confirmation. Binds PROVER as first prover for `_checkpoint` so eligibility reads the
  ///      warm capture, not the cold full-epoch scan.
  function _measureProverStrictFpmAtDepth(uint256 _epoch, uint256 _n, uint256 _depth) internal returns (uint256) {
    _prepareProverRail(_epoch, _epoch);
    ProverClaimLib.ProverClaim[] memory batch = _buildProverClaims(_epoch, _epoch, _n, 0, _depth);
    vm.prank(PROVER);
    pool.processProverClaims(
      ITippedPortal(address(portal)), fpm, PROVER, batch, Pool.RewardFloors({perOp: 0, batch: 0})
    );
    return vm.lastCallGas().gasTotalUsed;
  }

  function _prepareProverRail(uint256 _epoch, uint256 _checkpoint) internal {
    _prepareProverRail(_epoch, _checkpoint, PROVER);
  }

  function _prepareProverRail(uint256 _epoch, uint256 _checkpoint, address _prover) internal {
    rollup.setCheckpoint(_checkpoint, DEFAULT_ARCHIVE_ROOT, _epoch, bytes32(0));
    rollup.setCheckpoint(_checkpoint - 1, bytes32(0), _epoch - 1, bytes32(0));
    rollup.setHasSubmitted(_epoch, PROOF_LENGTH_PC, _prover, true);
    _registerFirstProver(_checkpoint, _prover);
  }

  /// @dev Warm cost of the Portal `consumeProverClaimContext` call — the prover rail's Portal
  ///      operation, analogous to `processWithdrawal`. Measures the second of two calls.
  function _measureConsumeProverClaim(uint256 _epoch, uint256 _checkpoint) internal returns (uint256) {
    rollup.setCheckpoint(_checkpoint, DEFAULT_ARCHIVE_ROOT, _epoch, bytes32(0));
    rollup.setCheckpoint(_checkpoint - 1, bytes32(0), _epoch - 1, bytes32(0));
    ProverClaimLib.ProverClaim[] memory batch = _buildProverClaims(_epoch, _checkpoint, 2);
    vm.prank(address(pool));
    portal.consumeProverClaimContext(batch[0].claimData);
    vm.prank(address(pool));
    portal.consumeProverClaimContext(batch[1].claimData);
    return vm.lastCallGas().gasTotalUsed;
  }

  /// @dev claimData for a prover `refundWithdrawal` claim (ProverClaimRefundWithdrawalArgs). The TEE
  ///      signature is over `_finalDigest` (archiveRoot == `$freezeArchive` == DEFAULT_ARCHIVE_ROOT).
  function _proverRefundWithdrawalClaimData(WithdrawParams memory _p, bytes32[] memory _frozenPath)
    internal
    view
    returns (bytes memory)
  {
    return abi.encodePacked(
      IOxidePortal.refundWithdrawal.selector,
      abi.encode(
        IOxidePortal.ProverClaimRefundWithdrawalArgs({
          content: _content(_p),
          epochNumber: _p.epochNumber,
          leafIndex: _p.leafIndex,
          checkpointNumber: _p.checkpointNumber,
          frozenPath: _frozenPath,
          withdrawalId: _p.withdrawalId,
          teeSignature: _signTee(teePk, _finalDigest(_p))
        })
      )
    );
  }

  /// @dev A full prover `refundWithdrawal` ProverClaim, for calldata sizing. Outbox membership path is
  ///      set to `_frozenPath.length` so both walked paths match the manager's single `pathLength`.
  function _proverRefundWithdrawalClaim(WithdrawParams memory _p, bytes32[] memory _frozenPath)
    internal
    view
    returns (ProverClaimLib.ProverClaim memory)
  {
    return ProverClaimLib.ProverClaim({
      claimData: _proverRefundWithdrawalClaimData(_p, _frozenPath),
      path: new bytes32[](_frozenPath.length),
      proofLength: PROOF_LENGTH_PC,
      subsidyContext: ITippedPortal.RewardContext({
        operationSelector: IOxidePortal.refundWithdrawal.selector,
        epochNumber: _p.epochNumber,
        checkpointNumber: _p.checkpointNumber,
        messageLeafIndex: _p.leafIndex,
        pathLength: _frozenPath.length,
        tip: _p.proverTip,
        policyData: abi.encode(
          IOxidePortal.OxidePortalProverClaimPolicyData({
            recipient: _p.recipient, recipientAmount: _p.amount - _p.processorTip - _p.proverTip
          })
        )
      })
    });
  }

  /// @dev Warm `consumeProverClaimContext` cost for the prover refundWithdrawal path (portal frozen).
  ///      Two distinct withdrawalIds so each pays its own cold spent-slot SSTORE.
  function _measureConsumeProverRefundWithdrawal(WithdrawParams memory _p, bytes32[] memory _frozenPath)
    internal
    returns (uint256)
  {
    // Independent structs (a plain `= _p` aliases the same memory) with distinct withdrawalIds; content
    // is identical so both share the frozen-path leaf, and each re-signs its own `_finalDigest`.
    WithdrawParams memory a = _refundWithdrawParams();
    a.withdrawalId = bytes32(uint256(_p.withdrawalId) + 1);
    WithdrawParams memory b = _refundWithdrawParams();
    b.withdrawalId = bytes32(uint256(_p.withdrawalId) + 2);
    // Build claimData (which signs via the `vm.sign` cheatcode) before pranking — otherwise evaluating
    // the argument consumes the prank and the Pool-only call reverts with `OxidePortal__NotPool`.
    bytes memory dataA = _proverRefundWithdrawalClaimData(a, _frozenPath);
    bytes memory dataB = _proverRefundWithdrawalClaimData(b, _frozenPath);
    vm.prank(address(pool));
    portal.consumeProverClaimContext(dataA);
    vm.prank(address(pool));
    portal.consumeProverClaimContext(dataB);
    return vm.lastCallGas().gasTotalUsed;
  }

  /// @dev Bind PROVER as first prover for `_checkpoint` via the real prepare/record flow.
  function _registerFirstProver(uint256 _checkpoint) internal {
    _registerFirstProver(_checkpoint, PROVER);
  }

  function _registerFirstProver(uint256 _checkpoint, address _prover) internal {
    rollup.setProvenCheckpointNumber(_checkpoint - 1);
    pool.prepareFirstProver(_checkpoint, _prover);
    rollup.setProvenCheckpointNumber(_checkpoint);
    pool.recordFirstProver(_checkpoint, PROOF_LENGTH_PC, _prover);
    assertEq(pool.$firstProver(_checkpoint), _prover, "prover not registered as first prover");
  }

  // ─── inbox membership priming (refundUnprocessedDeposit) ───

  function _primeInbox(bytes32 _messageHash, uint256 _messageLeafIndex) internal returns (bytes32[] memory inboxPath) {
    uint256 subtreeSize = 1 << Constants.L1_TO_L2_MSG_SUBTREE_HEIGHT;
    uint256 checkpointNumber = (_messageLeafIndex / subtreeSize) + Constants.INITIAL_CHECKPOINT_NUMBER;
    inboxPath = new bytes32[](INBOX_PATH_LEN);
    bytes32 subtreeRoot = _inboxSubtreeRoot(_messageHash, _messageLeafIndex % subtreeSize, inboxPath);
    inbox.setRoot(checkpointNumber, subtreeRoot);
    inbox.setInProgress(uint64(checkpointNumber + 1));
  }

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

  // ─── batch + tree construction ───

  function _buildBatch(uint256 _epoch, uint256 _n) internal returns (Pool.ProcessWithdrawalRequest[] memory batch) {
    return _buildBatch(_epoch, _n, DEPTH, false);
  }

  function _buildBatch(uint256 _epoch, uint256 _n, uint256 _depth, bool _distinctRecipients)
    internal
    returns (Pool.ProcessWithdrawalRequest[] memory batch)
  {
    return _buildBatch(_epoch, _n, _depth, _distinctRecipients, 1 ether);
  }

  function _buildBatch(uint256 _epoch, uint256 _n, uint256 _depth, bool _distinctRecipients, uint256 _tip)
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
      p.processorTip = _tip;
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
    realOutbox.insert(Epoch.wrap(_epoch), 1, root);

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
          pathLength: paths[i].length,
          tip: params[i].processorTip,
          policyData: abi.encode(
            IOxidePortal.OxidePortalWithdrawPolicyData({
              recipient: params[i].recipient,
              recipientAmount: params[i].amount - params[i].processorTip - params[i].proverTip
            })
          )
        })
      });
    }
  }

  /// @dev Like `_buildBatch` but places each withdrawal at an explicit `_leafIndices[i]` in a `_depth`-deep
  ///      tree (one shared epoch / root). Callers space the indices ≥256 apart so each lands in a distinct
  ///      256-leaf `nullified` bitmap word — every consume then flips a fresh word (the cold SSTORE_SET the
  ///      per-op `outboxConsumeGasPremium` models), while `roots[epoch]` is read once for the whole batch.
  function _buildSpacedBatch(uint256 _epoch, uint256[] memory _leafIndices, uint256 _depth, uint256 _tip)
    internal
    returns (Pool.ProcessWithdrawalRequest[] memory batch)
  {
    return _buildSpacedBatch(_epoch, _leafIndices, _depth, _tip, address(0));
  }

  /// @dev As above, but `_recipient != address(0)` forces every withdrawal to the same recipient (else each
  ///      op gets its own fresh recipient). A shared recipient shares one ERC-20 balance slot, so only its
  ///      first inflow is a cold `SSTORE_SET` — the case the per-recipient zero-balance premium mis-prices.
  function _buildSpacedBatch(
    uint256 _epoch,
    uint256[] memory _leafIndices,
    uint256 _depth,
    uint256 _tip,
    address _recipient
  ) internal returns (Pool.ProcessWithdrawalRequest[] memory batch) {
    batch = new Pool.ProcessWithdrawalRequest[](_leafIndices.length);
    if (_leafIndices.length == 0) {
      return batch;
    }
    uint256 maxIndex = 0;
    for (uint256 i = 0; i < _leafIndices.length; i++) {
      if (_leafIndices[i] > maxIndex) maxIndex = _leafIndices[i];
    }
    WithdrawParams[] memory params = new WithdrawParams[](_leafIndices.length);
    bytes32[] memory leaves = new bytes32[](maxIndex + 1);
    for (uint256 i = 0; i < _leafIndices.length; i++) {
      WithdrawParams memory p = _defaultWithdrawParams();
      // A shared `_recipient` (when set) collapses all ops onto one balance slot; else each op is distinct.
      p.recipient = address(uint160(uint256(keccak256(abi.encode("recipient", _epoch, i)))));
      if (_recipient != address(0)) {
        p.recipient = _recipient;
      }
      p.amount = 100 ether;
      p.processorTip = _tip;
      p.proverTip = 0;
      p.epochNumber = _epoch;
      p.leafIndex = _leafIndices[i];
      p.randomness = _epoch * 1000 + i;
      p.withdrawalId = bytes32(_epoch * 1000 + i + 1);
      params[i] = p;
      leaves[_leafIndices[i]] = _messageHash(p);
    }

    (bytes32 root, bytes32[][] memory paths) = _buildTreePathsFor(leaves, _depth, _leafIndices);
    vm.prank(address(rollup));
    realOutbox.insert(Epoch.wrap(_epoch), 1, root);

    for (uint256 i = 0; i < _leafIndices.length; i++) {
      batch[i] = _spacedRequest(params[i], paths[i], _tip);
    }
  }

  /// @dev A "sparse" processor batch where each of `_n` withdrawals sits at leaf index 0 of its OWN fresh epoch
  ///      tree of depth `_depth`. Each op therefore consumes a distinct outbox `nullified` word (a cold
  ///      `SSTORE_SET`) while keeping a shallow path — distinct buckets come from many shallow trees, not one
  ///      deep tree, so path depth is decoupled from batch size. `_recipient == address(0)` gives each op a
  ///      fresh recipient; else all share `_recipient`. Each single-leaf tree hits `_buildTreePathsFor`'s O(depth)
  ///      fast path, so a large batch stays cheap.
  function _buildMultiEpochBatch(uint256 _n, uint256 _depth, uint256 _tip, address _recipient)
    internal
    returns (Pool.ProcessWithdrawalRequest[] memory batch)
  {
    batch = new Pool.ProcessWithdrawalRequest[](_n);
    uint256[] memory idx0 = new uint256[](1); // leaf index 0
    for (uint256 i = 0; i < _n; i++) {
      Pool.ProcessWithdrawalRequest[] memory one = _buildSpacedBatch(_freshEpoch(), idx0, _depth, _tip, _recipient);
      batch[i] = one[0];
    }
  }

  /// @dev The prover-rail analogue of `_buildMultiEpochBatch`: `_n` claims, each the sole message in its own
  ///      fresh epoch's shallow tree of depth `_depth`. Epochs advance by two so one op's `checkpoint - 1`
  ///      continuity slot isn't clobbered by the next op's `_prepareProverRail`. Keeps path depth independent of
  ///      batch size, so the batch isolates the prover's inline-verification cost rather than a deep-tree artifact.
  function _buildMultiEpochProverClaims(uint256 _n, uint256 _depth, uint256 _tip, address _prover)
    internal
    returns (ProverClaimLib.ProverClaim[] memory batch)
  {
    batch = new ProverClaimLib.ProverClaim[](_n);
    for (uint256 i = 0; i < _n; i++) {
      uint256 epoch = _freshEpoch();
      _freshEpoch(); // burn one so this epoch's checkpoint-1 slot survives the next op's prepare
      _prepareProverRail(epoch, epoch, _prover);
      ProverClaimLib.ProverClaim[] memory one = _buildProverClaims(epoch, epoch, 1, _tip, _depth);
      batch[i] = one[0];
    }
  }

  /// @dev Root + Merkle paths for only `_indices` (not every leaf), so a sparse batch in a deep tree doesn't
  ///      allocate 2^depth paths and blow forge's per-call memory limit — only the `levels` arrays are held.
  ///      `paths[k]` is the path for `_indices[k]`.
  function _buildTreePathsFor(bytes32[] memory _leaves, uint256 _depth, uint256[] memory _indices)
    internal
    pure
    returns (bytes32 root, bytes32[][] memory paths)
  {
    // Single leaf at index 0: path is the zero-subtree chain, root the hash chain — O(depth), so a deep tree
    // (e.g. the band's pathLength-17 case) is cheap instead of materializing 2^depth levels.
    if (_leaves.length == 1 && _indices.length == 1 && _indices[0] == 0) {
      bytes32[] memory p = new bytes32[](_depth);
      bytes32 zero = bytes32(0);
      bytes32 node = _leaves[0];
      for (uint256 h = 0; h < _depth; h++) {
        p[h] = zero;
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
    for (uint256 i = 0; i < _leaves.length && i < width; i++) {
      levels[0][i] = _leaves[i];
    }
    for (uint256 h = 0; h < _depth; h++) {
      uint256 nextWidth = width >> (h + 1);
      levels[h + 1] = new bytes32[](nextWidth);
      for (uint256 j = 0; j < nextWidth; j++) {
        levels[h + 1][j] = Hash.sha256ToField(bytes.concat(levels[h][2 * j], levels[h][2 * j + 1]));
      }
    }
    root = levels[_depth][0];

    paths = new bytes32[][](_indices.length);
    for (uint256 k = 0; k < _indices.length; k++) {
      bytes32[] memory p = new bytes32[](_depth);
      uint256 idx = _indices[k];
      for (uint256 h = 0; h < _depth; h++) {
        p[h] = levels[h][idx ^ 1];
        idx >>= 1;
      }
      paths[k] = p;
    }
  }

  /// @dev The `ProcessWithdrawalRequest` for one spaced withdrawal (its own stack frame keeps
  ///      `_buildSpacedBatch` within the stack limit).
  function _spacedRequest(WithdrawParams memory _p, bytes32[] memory _path, uint256 _tip)
    internal
    view
    returns (Pool.ProcessWithdrawalRequest memory)
  {
    IOxidePortal.WithdrawArgs memory args = IOxidePortal.WithdrawArgs({
      content: _content(_p),
      epochNumber: _p.epochNumber,
      numCheckpointsInEpoch: 1,
      leafIndex: _p.leafIndex,
      path: _path,
      checkpointNumber: _p.checkpointNumber,
      withdrawalId: _p.withdrawalId,
      teeSignature: _signTee(teePk, _finalDigest(_p))
    });
    return Pool.ProcessWithdrawalRequest({
      processData: abi.encodePacked(IOxidePortal.withdraw.selector, abi.encode(args)),
      subsidyContext: ITippedPortal.RewardContext({
        operationSelector: IOxidePortal.withdraw.selector,
        epochNumber: _p.epochNumber,
        checkpointNumber: _p.checkpointNumber,
        messageLeafIndex: _p.leafIndex,
        pathLength: _path.length,
        tip: _tip,
        policyData: abi.encode(
          IOxidePortal.OxidePortalWithdrawPolicyData({recipient: _p.recipient, recipientAmount: _p.amount - _tip})
        )
      })
    });
  }

  function _buildProverClaims(uint256 _epoch, uint256 _checkpoint, uint256 _n)
    internal
    returns (ProverClaimLib.ProverClaim[] memory batch)
  {
    return _buildProverClaims(_epoch, _checkpoint, _n, 1 ether);
  }

  function _buildProverClaims(uint256 _epoch, uint256 _checkpoint, uint256 _n, uint256 _tip)
    internal
    returns (ProverClaimLib.ProverClaim[] memory batch)
  {
    return _buildProverClaims(_epoch, _checkpoint, _n, _tip, DEPTH_PC);
  }

  function _buildProverClaims(uint256 _epoch, uint256 _checkpoint, uint256 _n, uint256 _tip, uint256 _depth)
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
      p.proverTip = _tip;
      p.epochNumber = _epoch;
      p.checkpointNumber = _checkpoint;
      p.leafIndex = i;
      p.randomness = _epoch * 1000 + i;
      p.withdrawalId = bytes32(_epoch * 1000 + i + 1);
      params[i] = p;
      leaves[i] = _messageHash(p);
    }

    (bytes32 root, bytes32[][] memory paths) = _buildTree(leaves, _depth);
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
          pathLength: paths[i].length,
          tip: params[i].proverTip,
          policyData: abi.encode(
            IOxidePortal.OxidePortalProverClaimPolicyData({
              recipient: params[i].recipient,
              recipientAmount: params[i].amount - params[i].processorTip - params[i].proverTip
            })
          )
        })
      });
    }
  }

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
        p[h] = zero;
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
