// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {SafeERC20} from "@oz/token/ERC20/utils/SafeERC20.sol";
import {SafeCast} from "@oz/utils/math/SafeCast.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {IExecutor} from "@core/interfaces/IExecutor.sol";
import {IPolygonRootChain} from "@periphery/experiments/polymarket_bets/interfaces/IPolygonRootChain.sol";
import {PolygonCheckpointProofLib} from "@periphery/experiments/polymarket_bets/PolygonCheckpointProofLib.sol";
import {
  BetTerms,
  StakePayload,
  CheckpointedLogProof,
  PolygonLog
} from "@periphery/experiments/polymarket_bets/PolymarketBetTypes.sol";
import {PolymarketBetErrors} from "@periphery/experiments/polymarket_bets/PolymarketBetErrors.sol";

contract PolymarketBetExecutor is IExecutor {
  using SafeERC20 for IERC20;

  enum Status {
    None,
    Open,
    Won,
    Void
  }

  struct Bet {
    bytes32 conditionId;
    uint64 deadline;
    uint8 outcomeCount;
    uint8 winningOutcome;
    Status status;
    uint256 totalStaked;
  }

  struct Stake {
    bytes32 payoutCommitment;
    uint128 amount;
    uint8 outcome;
    bool claimed;
  }

  uint256 public constant MIN_OUTCOMES = 2;
  uint256 public constant MAX_OUTCOMES = 8;
  uint256 internal constant USER_PAYLOAD_BYTES = 7 * 32;
  uint256 internal constant RELAYER_PAYLOAD_BYTES = 20;
  uint256 internal constant CONDITION_RESOLUTION_TOPICS = 4;
  uint256 internal constant NO_WINNER = type(uint256).max;

  bytes32 public constant CONDITION_RESOLUTION_TOPIC =
    keccak256("ConditionResolution(bytes32,address,bytes32,uint256,uint256[])");

  IOxidePortal public immutable PORTAL;
  IERC20 public immutable ASSET;
  IPolygonRootChain public immutable ROOT_CHAIN;
  address public immutable CONDITIONAL_TOKENS;
  uint256 public immutable SETTLEMENT_WINDOW;

  mapping(bytes32 betId => Bet bet) public $bets;
  mapping(bytes32 betId => Stake[] stakes) public $stakes;
  mapping(bytes32 betId => mapping(uint256 outcome => uint256 amount)) public $outcomeTotals;

  event BetOpened(bytes32 indexed betId, bytes32 indexed conditionId, uint256 outcomeCount, uint256 deadline);
  event StakePlaced(
    bytes32 indexed betId, uint256 indexed stakeIndex, uint256 outcome, uint256 amount, bytes32 payoutCommitment
  );
  event StakeBounced(bytes32 indexed betId, bytes32 indexed payoutCommitment, uint256 amount);
  event BetSettled(bytes32 indexed betId, Status status, uint256 winningOutcome, uint256 polygonBlockNumber);
  event StakeClaimed(bytes32 indexed betId, uint256 indexed stakeIndex, bytes32 payoutCommitment, uint256 amount);

  constructor(
    IOxidePortal _portal,
    IPolygonRootChain _rootChain,
    address _conditionalTokens,
    uint256 _settlementWindow
  ) {
    require(address(_portal).code.length > 0, PolymarketBetErrors.PolymarketBetExecutor__InvalidPortal());
    require(address(_rootChain).code.length > 0, PolymarketBetErrors.PolymarketBetExecutor__InvalidRootChain());
    require(_conditionalTokens != address(0), PolymarketBetErrors.PolymarketBetExecutor__ZeroConditionalTokens());

    PORTAL = _portal;
    ASSET = _portal.UNDERLYING();
    ROOT_CHAIN = _rootChain;
    CONDITIONAL_TOKENS = _conditionalTokens;
    SETTLEMENT_WINDOW = _settlementWindow;

    ASSET.forceApprove(address(_portal), type(uint256).max);
  }

  function execute(IExecutor.Flow _flow, uint256 _amount, bytes calldata _userPayload, bytes calldata _relayerPayload)
    external
  {
    require(msg.sender == address(PORTAL), PolymarketBetErrors.PolymarketBetExecutor__UnauthorizedCaller());
    require(_flow == IExecutor.Flow.Withdrawal, PolymarketBetErrors.PolymarketBetExecutor__UnsupportedFlow());
    require(_userPayload.length == USER_PAYLOAD_BYTES, PolymarketBetErrors.PolymarketBetExecutor__InvalidUserPayload());
    require(
      _relayerPayload.length == RELAYER_PAYLOAD_BYTES,
      PolymarketBetErrors.PolymarketBetExecutor__InvalidRelayerPayload()
    );

    StakePayload memory payload = abi.decode(_userPayload, (StakePayload));
    address tipRecipient = address(bytes20(_relayerPayload));
    require(payload.payoutCommitment != bytes32(0), PolymarketBetErrors.PolymarketBetExecutor__ZeroPayoutCommitment());
    require(payload.relayerTip <= _amount, PolymarketBetErrors.PolymarketBetExecutor__RelayerTipExceedsAmount());
    require(
      !(payload.relayerTip > 0 && tipRecipient == address(0)),
      PolymarketBetErrors.PolymarketBetExecutor__ZeroTipRecipient()
    );

    if (payload.relayerTip > 0) {
      ASSET.safeTransfer(tipRecipient, payload.relayerTip);
    }

    uint256 amount = _amount - payload.relayerTip;
    bytes32 betId = betIdOf(payload.terms);
    if (amount == 0) {
      return;
    }
    if (!_acceptsStake(betId, payload)) {
      PORTAL.deposit(payload.payoutCommitment, amount);
      emit StakeBounced(betId, payload.payoutCommitment, amount);
      return;
    }

    Bet storage bet = $bets[betId];
    if (bet.status == Status.None) {
      bet.conditionId = payload.terms.conditionId;
      bet.deadline = uint64(payload.terms.deadline);
      bet.outcomeCount = uint8(payload.terms.outcomeCount);
      bet.status = Status.Open;
      emit BetOpened(betId, payload.terms.conditionId, payload.terms.outcomeCount, payload.terms.deadline);
    }
    bet.totalStaked += amount;
    $outcomeTotals[betId][payload.outcomeIndex] += amount;

    Stake[] storage stakes = $stakes[betId];
    stakes.push(
      Stake({
        payoutCommitment: payload.payoutCommitment,
        amount: SafeCast.toUint128(amount),
        outcome: uint8(payload.outcomeIndex),
        claimed: false
      })
    );
    emit StakePlaced(betId, stakes.length - 1, payload.outcomeIndex, amount, payload.payoutCommitment);
  }

  function settle(bytes32 _betId, CheckpointedLogProof calldata _proof) external {
    Bet storage bet = $bets[_betId];
    require(bet.status == Status.Open, PolymarketBetErrors.PolymarketBetExecutor__BetNotOpen());
    require(
      block.timestamp <= uint256(bet.deadline) + SETTLEMENT_WINDOW,
      PolymarketBetErrors.PolymarketBetExecutor__SettlementWindowClosed()
    );

    PolygonLog memory log = PolygonCheckpointProofLib.verifyLog(ROOT_CHAIN, _proof);
    require(
      log.emitter == CONDITIONAL_TOKENS && log.topics.length == CONDITION_RESOLUTION_TOPICS
        && log.topics[0] == CONDITION_RESOLUTION_TOPIC && log.topics[1] == bet.conditionId,
      PolymarketBetErrors.PolymarketBetExecutor__NotAConditionResolution()
    );
    (uint256 outcomeSlotCount, uint256[] memory payoutNumerators) = abi.decode(log.data, (uint256, uint256[]));
    require(
      outcomeSlotCount == bet.outcomeCount && payoutNumerators.length == bet.outcomeCount,
      PolymarketBetErrors.PolymarketBetExecutor__OutcomeCountMismatch()
    );

    uint256 winner = _soleWinner(payoutNumerators);
    if (_proof.blockTimestamp <= bet.deadline || winner == NO_WINNER || $outcomeTotals[_betId][winner] == 0) {
      bet.status = Status.Void;
      emit BetSettled(_betId, Status.Void, NO_WINNER, _proof.blockNumber);
      return;
    }
    bet.status = Status.Won;
    bet.winningOutcome = uint8(winner);
    emit BetSettled(_betId, Status.Won, winner, _proof.blockNumber);
  }

  function claim(bytes32 _betId, uint256[] calldata _stakeIndices) external {
    Bet storage bet = $bets[_betId];
    bool refund = isRefunding(_betId);
    require(refund || bet.status == Status.Won, PolymarketBetErrors.PolymarketBetExecutor__NotClaimable());

    Stake[] storage stakes = $stakes[_betId];
    uint256 winnerTotal = refund ? 0 : $outcomeTotals[_betId][bet.winningOutcome];
    for (uint256 i = 0; i < _stakeIndices.length; ++i) {
      uint256 index = _stakeIndices[i];
      Stake storage stake = stakes[index];
      require(!stake.claimed, PolymarketBetErrors.PolymarketBetExecutor__AlreadyClaimed(index));
      require(
        refund || stake.outcome == bet.winningOutcome, PolymarketBetErrors.PolymarketBetExecutor__NothingToClaim(index)
      );
      stake.claimed = true;

      uint256 amount = refund ? stake.amount : uint256(stake.amount) * bet.totalStaked / winnerTotal;
      PORTAL.deposit(stake.payoutCommitment, amount);
      emit StakeClaimed(_betId, index, stake.payoutCommitment, amount);
    }
  }

  function betIdOf(BetTerms memory _terms) public pure returns (bytes32) {
    return keccak256(abi.encode(_terms));
  }

  function isRefunding(bytes32 _betId) public view returns (bool) {
    Bet storage bet = $bets[_betId];
    return bet.status == Status.Void
      || (bet.status == Status.Open && block.timestamp > uint256(bet.deadline) + SETTLEMENT_WINDOW);
  }

  function stakeCount(bytes32 _betId) external view returns (uint256) {
    return $stakes[_betId].length;
  }

  function _acceptsStake(bytes32 _betId, StakePayload memory _payload) private view returns (bool) {
    BetTerms memory terms = _payload.terms;
    Status status = $bets[_betId].status;
    return (status == Status.None || status == Status.Open) && terms.conditionId != bytes32(0)
      && terms.outcomeCount >= MIN_OUTCOMES && terms.outcomeCount <= MAX_OUTCOMES
      && _payload.outcomeIndex < terms.outcomeCount && block.timestamp < terms.deadline
      && terms.deadline <= type(uint64).max;
  }

  function _soleWinner(uint256[] memory _payoutNumerators) private pure returns (uint256) {
    uint256 denominator;
    for (uint256 i = 0; i < _payoutNumerators.length; ++i) {
      denominator += _payoutNumerators[i];
    }
    for (uint256 i = 0; i < _payoutNumerators.length; ++i) {
      if (_payoutNumerators[i] == denominator && denominator > 0) {
        return i;
      }
    }
    return NO_WINNER;
  }
}
