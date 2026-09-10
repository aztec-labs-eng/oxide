// SPDX-License-Identifier: Apache-2.0
// Copyright 2025 Aztec Labs.
pragma solidity >=0.8.27;

import {IRollup} from "@aztec/core/interfaces/IRollup.sol";
import {IOutbox} from "@aztec/core/interfaces/messagebridge/IOutbox.sol";
import {Epoch} from "@aztec/shared/libraries/TimeMath.sol";
import {Ownable} from "@oz/access/Ownable.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {SafeERC20} from "@oz/token/ERC20/utils/SafeERC20.sol";
import {IWithdrawalSubsidyManager} from "./interfaces/IWithdrawalSubsidyManager.sol";
import {IDepositPool} from "./interfaces/IDepositPool.sol";
import {IFirstProverCapture} from "./interfaces/IFirstProverCapture.sol";
import {ITippedPortal} from "@core/interfaces/ITippedPortal.sol";
import {IOxidePortalDeposit} from "@core/interfaces/IOxidePortalDeposit.sol";
import {ProverClaimLib} from "./ProverClaimLib.sol";
import {Errors} from "@periphery/Errors.sol";

contract Pool is Ownable, IDepositPool, IFirstProverCapture {
  using SafeERC20 for IERC20;

  IRollup public immutable ROLLUP;
  IOutbox public immutable OUTBOX;

  uint256 public immutable ROLLUP_VERSION;

  address public immutable NAME_REGISTRY;

  mapping(IERC20 token => ITippedPortal portal) public $portalFor;
  mapping(ITippedPortal portal => IERC20 token) public $tokenOf;
  mapping(address portal => mapping(uint256 epoch => mapping(uint256 leafId => bool claimed))) public $claimed;

  mapping(uint256 checkpointNumber => address prover) public $firstProver;

  event FirstProverRecorded(uint256 indexed checkpointNumber, address indexed prover);

  struct ProcessWithdrawalRequest {
    bytes processData;
    ITippedPortal.RewardContext subsidyContext;
  }

  struct ProcessResult {
    bool success;
  }

  struct BatchTotals {
    uint256 tip;
    uint256 subsidy;
    uint256 successCount;
    uint256 totalPathLength;
    uint256 startGas;
    uint256 failedAttemptGas;
  }

  constructor(IRollup _rollup, address _owner, address _nameRegistry) Ownable(_owner) {
    require(_nameRegistry != address(0), Errors.Pool__MissingNameRegistry());
    ROLLUP = _rollup;
    OUTBOX = _rollup.getOutbox();
    ROLLUP_VERSION = _rollup.getVersion();
    NAME_REGISTRY = _nameRegistry;
  }

  function registerPortal(ITippedPortal _portal) external onlyOwner {
    IERC20 token = _portal.UNDERLYING();
    require(address(token) != address(0), Errors.Pool__InvalidToken());
    require(address($portalFor[token]) == address(0), Errors.Pool__PortalAlreadyRegisteredForToken());
    require(_portal.POOL() == address(this), Errors.Pool__WrongRewardPool());

    $portalFor[token] = _portal;
    $tokenOf[_portal] = token;

    token.forceApprove(address(_portal), type(uint256).max);
  }

  function rollupVersion() external view override returns (uint256) {
    return ROLLUP_VERSION;
  }

  function relayedDeposit(address token, address relayer, uint256 amount, bytes32 recipientCommitment, uint256 fee)
    external
    override
    returns (bytes32 key, uint256 index, uint256 creditedAmount)
  {
    IERC20 depositToken = IERC20(token);
    IOxidePortalDeposit portal = IOxidePortalDeposit(address($portalFor[depositToken]));
    require(address(portal) != address(0), Errors.Pool__NoPortalForToken(token));
    depositToken.safeTransferFrom(msg.sender, address(this), amount);

    require(amount > fee, Errors.Pool__DepositBelowFee(amount, fee));

    (key, index, creditedAmount) = portal.deposit(recipientCommitment, amount - fee);

    _rewardRelayer(depositToken, fee, relayer);
  }

  function _rewardRelayer(IERC20 _depositToken, uint256 _fee, address _relayer) internal {
    if (_fee > 0) {
      _depositToken.safeTransfer(_relayer, _fee);
    }
  }

  function processWithdrawals(
    address _portal,
    IWithdrawalSubsidyManager _subsidyManager,
    ProcessWithdrawalRequest[] calldata _withdrawals
  ) external returns (ProcessResult[] memory results, uint256 totalSubsidy) {
    BatchTotals memory t;
    t.startGas = gasleft();
    require(address(_subsidyManager) != address(0), Errors.Pool__MissingSubsidyManager());

    results = new ProcessResult[](_withdrawals.length);

    for (uint256 i = 0; i < _withdrawals.length; i++) {
      uint256 before = gasleft();
      try ITippedPortal(_portal)
        .processWithdrawal(_withdrawals[i].processData) returns (ITippedPortal.RewardContext memory portalContext) {
        _assertContextsMatch(portalContext, _withdrawals[i].subsidyContext);
        results[i].success = true;
        t.successCount++;
        t.tip += portalContext.tip;
        t.totalPathLength += portalContext.pathLength;
      } catch {
        t.failedAttemptGas += before - gasleft();
      }
    }

    if (t.successCount > 0) {
      t.subsidy = _subsidyManager.batchWithdrawalSubsidy(
        _portal, t.successCount, t.totalPathLength, (t.startGas - gasleft()) - t.failedAttemptGas
      );
    }

    _settleTo(ITippedPortal(_portal), _subsidyManager, $tokenOf[ITippedPortal(_portal)], msg.sender, t.tip, t.subsidy);
    return (results, t.subsidy);
  }

  function processProverClaims(
    ITippedPortal _portal,
    IWithdrawalSubsidyManager _subsidyManager,
    ProverClaimLib.ProverClaim[] calldata _claims
  ) external returns (uint256 totalSubsidy) {
    uint256 totalTip;
    IERC20 token = $tokenOf[_portal];
    require(address(token) != address(0), Errors.Pool__PortalNotRegistered());
    require(address(_subsidyManager) != address(0), Errors.Pool__MissingSubsidyManager());

    ProverClaimLib.ChainEnv memory chainEnv = _chainEnv();

    for (uint256 i = 0; i < _claims.length; i++) {
      ProverClaimLib.ProverClaim calldata c = _claims[i];

      ITippedPortal.RewardContext memory portalContext =
        ProverClaimLib.verify(_portal, msg.sender, c, chainEnv, $claimed, $firstProver);
      _assertContextsMatch(portalContext, c.subsidyContext);

      totalTip += portalContext.tip;
    }

    totalSubsidy = _subsidyManager.batchProverSubsidy(_claims.length);

    _settleTo(_portal, _subsidyManager, token, msg.sender, totalTip, totalSubsidy);
  }

  function prepareFirstProver(uint256 _checkpointNumber, address _prover) external {
    require(_prover != address(0), Errors.Pool__InvalidProver());
    uint256 proven = ROLLUP.getProvenCheckpointNumber();
    require(proven < _checkpointNumber, Errors.Pool__CheckpointAlreadyProven(_checkpointNumber, proven));
    bytes32 slot = _computeFirstProverSlot(_checkpointNumber, _prover);
    assembly {
      tstore(slot, 1)
    }
  }

  function recordFirstProver(uint256 _checkpointNumber, uint256 _proofLength, address _prover) external {
    bytes32 slot = _computeFirstProverSlot(_checkpointNumber, _prover);
    uint256 prepared;
    assembly {
      prepared := tload(slot)
    }
    require(prepared == 1, Errors.Pool__FirstProverNotPrepared(_checkpointNumber, _prover));
    uint256 proven = ROLLUP.getProvenCheckpointNumber();
    require(proven == _checkpointNumber, Errors.Pool__CheckpointNotJustProven(_checkpointNumber, proven));
    address existing = $firstProver[_checkpointNumber];
    require(existing == address(0), Errors.Pool__FirstProverAlreadyRecorded(_checkpointNumber, existing));

    require(
      _proofLength > 0 && _proofLength <= _checkpointNumber,
      Errors.Pool__InvalidProofLengthForCheckpoint(_checkpointNumber, _proofLength)
    );
    uint256 epochNumber = Epoch.unwrap(ROLLUP.getEpochForCheckpoint(_checkpointNumber));
    uint256 firstCheckpointInEpoch = _checkpointNumber - _proofLength + 1;
    ProverClaimLib.assertFirstCheckpointInEpoch(ROLLUP, _checkpointNumber, epochNumber, firstCheckpointInEpoch);

    require(
      ROLLUP.getHasSubmitted(Epoch.wrap(epochNumber), _proofLength, _prover),
      Errors.Pool__ProverDidNotSubmit(_prover, epochNumber, _proofLength)
    );

    $firstProver[_checkpointNumber] = _prover;
    emit FirstProverRecorded(_checkpointNumber, _prover);
  }

  function _chainEnv() internal view returns (ProverClaimLib.ChainEnv memory) {
    return ProverClaimLib.ChainEnv({rollup: ROLLUP, outbox: OUTBOX, rollupVersion: ROLLUP_VERSION});
  }

  function _computeFirstProverSlot(uint256 _checkpointNumber, address _prover) internal pure returns (bytes32) {
    return keccak256(abi.encode("Pool.firstProverSlot", _checkpointNumber, _prover));
  }

  function _settleTo(
    ITippedPortal _portal,
    IWithdrawalSubsidyManager _subsidyManager,
    IERC20 _token,
    address _recipient,
    uint256 _totalTip,
    uint256 _totalSubsidy
  ) internal {
    if (_totalTip > 0) {
      _portal.release(_totalTip, _recipient);
    }
    if (_totalSubsidy > 0) {
      _subsidyManager.release(_token, _totalSubsidy, _recipient);
    }
  }

  function _assertContextsMatch(ITippedPortal.RewardContext memory _a, ITippedPortal.RewardContext calldata _b)
    private
    pure
  {
    require(
      _a.operationSelector == _b.operationSelector && _a.epochNumber == _b.epochNumber
        && _a.messageLeafIndex == _b.messageLeafIndex && _a.pathLength == _b.pathLength && _a.tip == _b.tip
        && keccak256(_a.policyData) == keccak256(_b.policyData),
      Errors.Pool__ContextMismatch()
    );
  }
}
