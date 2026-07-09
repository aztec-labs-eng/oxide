// SPDX-License-Identifier: Apache-2.0
// Copyright 2025 Aztec Labs.
pragma solidity >=0.8.27;

import {Ownable} from "@oz/access/Ownable.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {Math} from "@oz/utils/math/Math.sol";
import {SafeERC20} from "@oz/token/ERC20/utils/SafeERC20.sol";
import {ISubsidyManager} from "./interfaces/ISubsidyManager.sol";
import {ITippedPortal} from "@core/interfaces/ITippedPortal.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {Errors} from "@periphery/Errors.sol";

/**
 * @title OxidePortalFixedProfitSubsidyManager
 * @notice Subsidy policy that pays each processor / prover a fixed token profit per operation
 *         after accounting for the actual gas the whole batch cost.
 *
 *         For a batch of N ops with tips `t_i`, per-op fixed profit target `p_i`, per-op fixed
 *         execution gas `f_i`, per-op calldata gas `d_i`, shared gas-model
 *         `(batchBaseGas B, perItemGas w, pathStepGas s, zeroBalanceRecipientGasPremium z,
 *         perFrozenNoteGas n, releaseTipGas r)`, batch-framing calldata gas `D`, effective gas price
 *         `P = min(tx.gasprice, block.basefee + maxPriorityFeeWei, gasPriceCeilingWei)`, and token-per-ETH
 *         rate `R`:
 *
 *           execGas = B + [Σ t_i > 0 ? r (+ prover-rail escrow-cold premium) : 0]
 *                       + [rewardRecipient has 0 balance ? z : 0]
 *                       + [batch non-empty ? coldStartPremium(rail) : 0]
 *                       + Σ (f_i + w + s * pathLength_i + [selector-specific terms])
 *           totalGas = execGas + D + Σ d_i
 *           gasCostToken = totalGas * P * R / 1e18
 *           required = Σ p_i + gasCostToken
 *           batchSubsidy = max(0, required − Σ t_i), capped at Σ maxSubsidyToken_i and by budget
 *
 *         `B` and `w` are selected per rail and, on the processor rail, per Pool entrypoint (strict vs
 *         `AllowingSkip`), which carry different fixed overheads; the prover rail is strict-only. `B`
 *         includes the warm subsidy `release` that always fires when a batch is subsidized (warm on
 *         both rails, since the quote's `balanceOf` calls pre-warm the manager's and recipient's
 *         balance slots).
 *
 *         On average `Σ t_i + batchSubsidy − gasCostToken` lands on `Σ p_i`, so the average
 *         net take per op equals its `fixedProfitToken` target — independent of tip levels or
 *         batch size. Basefee is reimbursed in full; `maxPriorityFeeWei` caps the submitter-controlled
 *         tip so an inflated tip can't drain subsidy, and `gasPriceCeilingWei` is an absolute backstop
 *         against basefee spikes. The token/ETH rate is a governance stub the Chainlink integration
 *         will replace later.
 */
contract OxidePortalFixedProfitSubsidyManager is ISubsidyManager, Ownable {
  using SafeERC20 for IERC20;

  /// @notice Selector-specific subsidy economics: the fixed token profit target and per-op subsidy cap.
  struct OperationConfig {
    uint256 fixedProfitToken;
    uint256 maxSubsidyToken;
  }

  struct OperationGasModel {
    uint256 baseGas;
    uint256 baseCalldataGas;
  }

  struct BatchGasModel {
    uint256 baseGas;
    uint256 perItemGas;
    uint256 baseCalldataGas;
  }

  struct GasModel {
    /// Batch-base gas for the processor rail's strict `processWithdrawals` entrypoint: base tx (21k), Pool
    /// execution overhead, and end-of-batch settlement — including the warm subsidy `release` that always
    /// fires when a batch is subsidized.
    uint256 processorStrictBatchBaseGas;
    /// Batch-base gas for the processor rail's best-effort `processWithdrawalsAllowingSkip` entrypoint.
    uint256 processorSkipBatchBaseGas;
    /// Batch-base gas for the prover rail's strict `processProverClaims` entrypoint.
    uint256 proverStrictBatchBaseGas;
    /// Per-op gas on the processor strict rail: the Pool's per-op loop overhead (subsidy query, context
    /// match, reward accumulation) plus the manager's own per-context quote work, on top of the per-selector
    /// Portal operation gas in `OperationGasModel.baseGas`.
    uint256 processorStrictPerItemGas;
    /// Per-op gas on the processor best-effort rail.
    uint256 processorSkipPerItemGas;
    /// Per-op gas on the prover strict rail.
    uint256 proverStrictPerItemGas;
    /// Merkle-path verification gas, charged once per `RewardContext.pathLength`.
    uint256 pathStepGas;
    /// Extra cost of an ERC-20 balance SSTORE that writes a zero slot to non-zero.
    uint256 zeroBalanceRecipientGasPremium;
    /// Gas per frozen note, consumed only by `refundFrozenNotes`.
    uint256 perFrozenNoteGas;
    /// Portal `release` that ships the accrued tip out of escrow, charged once per batch, measured warm.
    uint256 releaseTipGas;
    /// Extra `releaseTipGas` on the prover rail: its tip release finds the Portal escrow balance slot cold
    /// (the processor rail warms it via in-call transfers; the quote's `balanceOf` calls warm the token
    /// account and recipient slot on both rails, so only the escrow slot differs).
    uint256 proverReleaseTipGasPremium;
    /// Cold cost of flipping an epoch's Outbox `nullified` bitmap word from zero to non-zero. On-chain it is
    /// paid once per 256-leaf word (the first leaf consumed in it; later same-word consumes find it warm), but
    /// the quote charges it to every consuming op (processor `withdraw` / `refundWithdrawal`) — correct while
    /// withdrawals are sparse (≈ one leaf per word). If buckets later fill up, set this toward 0 or lower the
    /// profit target.
    uint256 outboxConsumeGasPremium;
    /// First-transaction cold-start on the processor rail: the batch tx is the first to touch the Pool /
    /// Portal / Outbox / token / manager / rollup accounts and their shared slots, each paying EIP-2929 cold
    /// access the warm per-op / base measurements exclude. Added once per processor batch (every batch is its
    /// own tx, so this is never amortized across batches).
    uint256 processorColdStartGasPremium;
    /// First-transaction cold-start on the prover rail (smaller: the prover path transfers nothing in-call
    /// and only reads Outbox membership, so it first-touches fewer accounts / slots).
    uint256 proverColdStartGasPremium;
  }

  /// @notice Shared calldata model, as EIP-2028 gas (16/non-zero byte, 4/zero) measured off-chain from
  ///         realistic field profiles.
  struct CalldataGasModel {
    uint256 processorBatchBaseCalldataGas;
    uint256 proverBatchBaseCalldataGas;
    uint256 perWithdrawalCalldataGas;
    uint256 perProverClaimCalldataGas;
    uint256 perPathStepCalldataGas;
    uint256 perFrozenNoteCalldataGas;
  }

  address public immutable PORTAL;
  address public immutable POOL;
  IERC20 public immutable TOKEN;

  mapping(bytes4 selector => OperationGasModel gasModel) public $processorGasModel;
  mapping(bytes4 selector => OperationGasModel gasModel) public $proverGasModel;
  mapping(bytes4 selector => OperationConfig config) public $processorConfig;
  mapping(bytes4 selector => OperationConfig config) public $proverConfig;

  /// @dev Internal (not an auto-getter): the 14-field tuple an auto-getter would return overflows the
  ///      ABI decoder's stack in on-chain callers. `getGasModel` returns it as a single memory struct.
  GasModel internal $gasModel;
  CalldataGasModel public $calldataGasModel;

  function getGasModel() external view returns (GasModel memory) {
    return $gasModel;
  }

  /// @notice Absolute ceiling on `tx.gasprice` used to price gas — a backstop against basefee spikes.
  uint256 public $gasPriceCeilingWei;
  /// @notice Ceiling on the priority fee (`tx.gasprice − block.basefee`) reimbursed when pricing gas. Basefee
  ///         is passed through in full, so this bounds only the submitter-controlled tip: an inflated tip
  ///         can't drain subsidy, while a legitimate basefee spike is still reimbursed (up to the ceiling).
  uint256 public $maxPriorityFeeWei;
  /// @notice TODO(leila): Use Chainlink.
  uint256 public $tokenWeiPerEth;

  event ProcessorGasModelSet(bytes4 indexed selector, OperationGasModel gasModel);
  event ProverGasModelSet(bytes4 indexed selector, OperationGasModel gasModel);
  event GasModelSet(GasModel model);
  event CalldataGasModelSet(CalldataGasModel model);
  event ProcessorConfigSet(bytes4 indexed selector, OperationConfig config);
  event ProverConfigSet(bytes4 indexed selector, OperationConfig config);
  event GasPriceCeilingSet(uint256 gasPriceCeilingWei);
  event MaxPriorityFeeSet(uint256 maxPriorityFeeWei);
  event TokenWeiPerEthSet(uint256 tokenWeiPerEth);

  constructor(address _owner, address _portal) Ownable(_owner) {
    ITippedPortal portal = ITippedPortal(_portal);
    PORTAL = _portal;
    POOL = portal.POOL();
    TOKEN = portal.UNDERLYING();
  }

  function setProcessorGasModel(bytes4 _selector, OperationGasModel calldata _gasModel) external onlyOwner {
    $processorGasModel[_selector] = _gasModel;
    emit ProcessorGasModelSet(_selector, _gasModel);
  }

  function setProverGasModel(bytes4 _selector, OperationGasModel calldata _gasModel) external onlyOwner {
    $proverGasModel[_selector] = _gasModel;
    emit ProverGasModelSet(_selector, _gasModel);
  }

  function setGasModel(GasModel calldata _model) external onlyOwner {
    $gasModel = _model;
    emit GasModelSet(_model);
  }

  function setCalldataGasModel(CalldataGasModel calldata _model) external onlyOwner {
    $calldataGasModel = _model;
    emit CalldataGasModelSet(_model);
  }

  function setProcessorConfig(bytes4 _selector, OperationConfig calldata _cfg) external onlyOwner {
    $processorConfig[_selector] = _cfg;
    emit ProcessorConfigSet(_selector, _cfg);
  }

  function setProverConfig(bytes4 _selector, OperationConfig calldata _cfg) external onlyOwner {
    $proverConfig[_selector] = _cfg;
    emit ProverConfigSet(_selector, _cfg);
  }

  function setGasPriceCeilingWei(uint256 _ceiling) external onlyOwner {
    $gasPriceCeilingWei = _ceiling;
    emit GasPriceCeilingSet(_ceiling);
  }

  function setMaxPriorityFeeWei(uint256 _maxPriorityFeeWei) external onlyOwner {
    $maxPriorityFeeWei = _maxPriorityFeeWei;
    emit MaxPriorityFeeSet(_maxPriorityFeeWei);
  }

  function setTokenWeiPerEth(uint256 _rate) external onlyOwner {
    $tokenWeiPerEth = _rate;
    emit TokenWeiPerEthSet(_rate);
  }

  function depositSubsidy(address, IERC20, uint256) external pure override returns (uint256) {
    return 0;
  }

  function withdrawalSubsidy(address, ITippedPortal.RewardContext calldata, uint256)
    external
    pure
    override
    returns (uint256)
  {
    return 0;
  }

  function proverSubsidy(address, ITippedPortal.RewardContext calldata, uint256)
    external
    pure
    override
    returns (uint256)
  {
    return 0;
  }

  /// @notice Quote the batch-level processor subsidy. Failed withdrawals on the `AllowingSkip` path are
  ///         not subsidized.
  function batchWithdrawalSubsidy(
    address _portal,
    ITippedPortal.RewardContext[] memory _contexts,
    bool _allowingSkip,
    address _rewardRecipient
  ) external view override returns (uint256) {
    GasModel storage model = $gasModel;
    BatchGasModel memory batchGasModel = BatchGasModel({
      baseGas: _allowingSkip ? model.processorSkipBatchBaseGas : model.processorStrictBatchBaseGas,
      perItemGas: _allowingSkip ? model.processorSkipPerItemGas : model.processorStrictPerItemGas,
      baseCalldataGas: $calldataGasModel.processorBatchBaseCalldataGas
    });
    return _quoteBatch(_portal, batchGasModel, $processorGasModel, $processorConfig, _contexts, false, _rewardRecipient);
  }

  /// @notice Quotes the batch-level prover subsidy. Only the strict `processProverClaims` entrypoint is subsidized;
  ///         requests using the best-effort `AllowingSkip` path are rejected. The best-effort path is mainly used
  ///         by provers who did not complete the first-prover-registration flow, which is encouraged.
  function batchProverSubsidy(
    address _portal,
    ITippedPortal.RewardContext[] memory _contexts,
    bool _allowingSkip,
    address _rewardRecipient
  ) external view override returns (uint256) {
    require(!_allowingSkip, Errors.OxidePortalFixedProfitSubsidyManager__ProverAllowingSkipUnsupported());
    GasModel storage model = $gasModel;
    BatchGasModel memory batchGasModel = BatchGasModel({
      baseGas: model.proverStrictBatchBaseGas,
      perItemGas: model.proverStrictPerItemGas,
      baseCalldataGas: $calldataGasModel.proverBatchBaseCalldataGas
    });
    return _quoteBatch(_portal, batchGasModel, $proverGasModel, $proverConfig, _contexts, true, _rewardRecipient);
  }

  function release(IERC20 _token, uint256 _amount, address _to) external override {
    require(msg.sender == POOL, Errors.OxidePortalFixedProfitSubsidyManager__UnauthorizedPool());
    require(address(_token) == address(TOKEN), Errors.OxidePortalFixedProfitSubsidyManager__WrongToken());
    _token.safeTransfer(_to, _amount);
  }

  function _quoteBatch(
    address _portal,
    BatchGasModel memory _batchGasModel,
    mapping(bytes4 => OperationGasModel) storage _gasModels,
    mapping(bytes4 => OperationConfig) storage _configs,
    ITippedPortal.RewardContext[] memory _contexts,
    bool _forProver,
    address _rewardRecipient
  ) internal view returns (uint256) {
    require(_portal == PORTAL, Errors.OxidePortalFixedProfitSubsidyManager__WrongPortal());

    uint256 totalGas = _batchGasModel.baseGas + _batchGasModel.baseCalldataGas;
    uint256 totalTip = 0;
    uint256 summedProfit = 0;
    uint256 summedMaxSubsidy = 0;
    for (uint256 i = 0; i < _contexts.length; i++) {
      ITippedPortal.RewardContext memory ctx = _contexts[i];
      OperationConfig storage cfg = _configs[ctx.operationSelector];
      totalGas += _batchGasModel.perItemGas + _perOpGas(_gasModels[ctx.operationSelector], ctx, _forProver);
      totalTip += ctx.tip;
      summedProfit += cfg.fixedProfitToken;
      summedMaxSubsidy += cfg.maxSubsidyToken;
    }

    if (totalTip > 0) {
      totalGas += $gasModel.releaseTipGas;
      if (_forProver) {
        totalGas += $gasModel.proverReleaseTipGasPremium;
      }
    }

    // Every batch is its own transaction, first to touch the Pool / Portal / Outbox / token / manager
    // accounts and shared slots — EIP-2929 cold access the warm per-op / base terms exclude. Charged once.
    if (_contexts.length > 0) {
      totalGas += _forProver ? $gasModel.proverColdStartGasPremium : $gasModel.processorColdStartGasPremium;
    }

    if (TOKEN.balanceOf(_rewardRecipient) == 0) {
      totalGas += $gasModel.zeroBalanceRecipientGasPremium;
    }

    // Prover claims don't transfer in-call, so only the processor rail owes withdrawal-recipient premiums.
    if (!_forProver) {
      totalGas += _recipientZeroBalancePremiums(_contexts);
    }

    uint256 gasCostToken = _priceGas(totalGas);
    uint256 required = summedProfit + gasCostToken;
    uint256 quoted = required > totalTip ? Math.min(required - totalTip, summedMaxSubsidy) : 0;
    if (TOKEN.balanceOf(address(this)) < quoted) {
      return 0;
    }
    return quoted;
  }

  function _priceGas(uint256 _gasUnits) internal view returns (uint256) {
    uint256 gasPrice = Math.min(tx.gasprice, Math.min(block.basefee + $maxPriorityFeeWei, $gasPriceCeilingWei));
    return Math.mulDiv(_gasUnits * gasPrice, $tokenWeiPerEth, 1e18);
  }

  function _perOpGas(OperationGasModel storage _gm, ITippedPortal.RewardContext memory _ctx, bool _forProver)
    internal
    view
    returns (uint256)
  {
    GasModel storage model = $gasModel;
    CalldataGasModel storage cd = $calldataGasModel;

    uint256 gas = _gm.baseGas + model.pathStepGas * _ctx.pathLength;

    uint256 calldataGas =
      _gm.baseCalldataGas + (_forProver ? cd.perProverClaimCalldataGas : cd.perWithdrawalCalldataGas)
      + cd.perPathStepCalldataGas * _ctx.pathLength;

    if (_ctx.operationSelector == IOxidePortal.refundWithdrawal.selector) {
      // `refundWithdrawal` (for both processor and prover) performs a second membership check
      // using the extra freeze sibling path.
      gas += model.pathStepGas * _ctx.pathLength;
      calldataGas += cd.perPathStepCalldataGas * _ctx.pathLength;
    }

    if (!_forProver && _ctx.operationSelector == IOxidePortal.refundFrozenNotes.selector) {
      // `refundFrozenNotes` (processor-only) carries `frozenNoteCount`, which adds both proof-verification
      // gas and calldata per frozen note.
      IOxidePortal.OxidePortalRefundFrozenNotesPolicyData memory policy =
        abi.decode(_ctx.policyData, (IOxidePortal.OxidePortalRefundFrozenNotesPolicyData));
      gas += model.perFrozenNoteGas * policy.frozenNoteCount;
      calldataGas += cd.perFrozenNoteCalldataGas * policy.frozenNoteCount;
    }

    // The outbox `consume` cold-bitmap SSTORE is charged to every consuming op (processor `withdraw` /
    // `refundWithdrawal`), assuming each is the first (and only) leaf consumed in its epoch's 256-leaf bitmap
    // word — true while withdrawals are sparse. If buckets later hold many messages this over-pays (only the
    // first leaf per word pays the cold write on-chain); set `outboxConsumeGasPremium` toward 0 or lower the
    // profit target then.
    if (
      !_forProver
        && (_ctx.operationSelector == IOxidePortal.withdraw.selector
          || _ctx.operationSelector == IOxidePortal.refundWithdrawal.selector)
    ) {
      gas += model.outboxConsumeGasPremium;
    }

    return gas + calldataGas;
  }

  /// @dev The recipient and net amount transferred, from the first two fields shared by both withdrawal
  ///      policy shapes.
  function _recipientAndAmount(ITippedPortal.RewardContext memory _ctx)
    internal
    pure
    returns (address recipient, uint256 amount)
  {
    if (_ctx.operationSelector == IOxidePortal.refundFrozenNotes.selector) {
      IOxidePortal.OxidePortalRefundFrozenNotesPolicyData memory fp =
        abi.decode(_ctx.policyData, (IOxidePortal.OxidePortalRefundFrozenNotesPolicyData));
      return (fp.recipient, fp.recipientAmount);
    }
    IOxidePortal.OxidePortalWithdrawPolicyData memory wp =
      abi.decode(_ctx.policyData, (IOxidePortal.OxidePortalWithdrawPolicyData));
    return (wp.recipient, wp.recipientAmount);
  }

  /// @dev The zero→non-zero ERC-20 balance SSTORE premium the batch's in-call transfers incur. Called at
  ///      settlement (after the Portal's transfers), so `balanceOf(recipient)` equals the recipient's
  ///      pre-batch balance plus everything this batch sent them. Charged once per recipient whose transfer
  ///      lifted its balance off zero.
  function _recipientZeroBalancePremiums(ITippedPortal.RewardContext[] memory _contexts)
    internal
    view
    returns (uint256 premium)
  {
    for (uint256 i = 0; i < _contexts.length; i++) {
      (address recipient, uint256 amount) = _recipientAndAmount(_contexts[i]);
      // Assumes each recipient appears at most once per batch, so this op's `amount` is the recipient's whole
      // batch inflow: `balanceOf == amount` means it had zero balance before.
      if (amount > 0 && TOKEN.balanceOf(recipient) == amount) {
        premium += $gasModel.zeroBalanceRecipientGasPremium;
      }
    }
  }
}
