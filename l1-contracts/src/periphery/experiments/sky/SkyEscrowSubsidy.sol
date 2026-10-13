// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Ownable} from "@oz/access/Ownable.sol";
import {TransientSlot} from "@oz/utils/TransientSlot.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@oz/token/ERC20/extensions/IERC20Metadata.sol";
import {SafeERC20} from "@oz/token/ERC20/utils/SafeERC20.sol";
import {Math} from "@oz/utils/math/Math.sol";
import {OxideConstants} from "@generated/OxideConstants.gen.sol";
import {AggregatorV3Interface} from "@periphery/interfaces/AggregatorV3Interface.sol";
import {SkyEscrow} from "@periphery/experiments/sky/SkyEscrow.sol";
import {SkyEscrowFactory} from "@periphery/experiments/sky/SkyEscrowFactory.sol";
import {SkyErrors} from "@periphery/experiments/sky/SkyErrors.sol";
import {ISUsds} from "@periphery/experiments/sky/interfaces/ISUsds.sol";
import {SKY_ROUTE_STAKE} from "@periphery/experiments/sky/SkyTypes.sol";

contract SkyEscrowSubsidy is Ownable {
  using SafeERC20 for IERC20;
  using TransientSlot for bytes32;
  using TransientSlot for TransientSlot.BooleanSlot;

  struct Config {
    uint128 targetRelayerProfit;
    uint128 maxSubsidyPerOperation;
    // solhint-disable oxide/no-comments
    // The smallest deposit that we want to subsidize. This value stops a farmer from draining the pot.
    // The pricing pays at most the gas cost of a run, so a farmer cannot make a profit. But they can still empty the
    // pot at no loss if they relay their own escrow. The tip comes back to them, and the subsidy pays back what they
    // spent on gas.
    // A run should get a subsidy only when it credits at least this much DAI value to the portal. So each subsidized
    // run locks real capital in the bridge and pays the portal cut. To use that capital again, the farmer must withdraw
    // it from L2, which pays the L2 fee. Set this value high enough that locking it is a real cost.
    // A smaller run still executes, but the relayer only gets the tip.
    // solhint-enable oxide/no-comments
    uint128 minCreditedAmount;
  }

  struct Meter {
    uint256 frameGas;
    bool tipped;
    bool stake;
    bool deployed;
    bool redeems;
    bool drips;
    bool escrowHeldDai;
    bool executorStartedEmpty;
  }

  SkyEscrowFactory public immutable FACTORY;
  address public immutable EXECUTOR;
  IERC20 public immutable DAI;
  uint256 public immutable DAI_SCALE;
  ISUsds public immutable SUSDS;
  address public immutable DAI_PORTAL;
  address public immutable SUSDS_PORTAL;

  AggregatorV3Interface public immutable PRICE_FEED;
  uint256 public immutable FEED_SCALE;

  uint256 internal constant MAX_PRICE_AGE = 1 hours;

  bytes32 internal constant RAN_IN_TRANSACTION_SLOT = keccak256("oxide.SkyEscrowSubsidy.ranInTransaction");

  uint256 internal constant ARGS_CALLDATA_SIZE = 164;

  uint256 public constant TX_INTRINSIC_GAS = 21_000;
  uint256 public constant EXECUTOR_PATH_GAS = 52_400;
  uint256 public constant NEW_BALANCE_EXTRA_GAS = 17_100;
  uint256 public constant UNTIPPED_POT_WRITE_GAS = 2800;

  uint256 public constant CLEARED_SLOT_REFUND = 4800;
  uint256 public constant RESTORED_ZERO_SLOT_REFUND = 19_900;
  uint256 public constant RESTORED_SLOT_REFUND = 2800;

  uint256 public constant STAKE_RESTORED_ZERO_SLOTS = 5;
  uint256 public constant REDEEM_RESTORED_ZERO_SLOTS = 4;

  uint256 public constant PRICED_TX_GAS_STAKE_CEILING = 510_000;
  uint256 public constant PRICED_TX_GAS_UNSTAKE_CEILING = 240_000;
  uint256 public constant PRICED_TX_GAS_REDEEM_HOP = 260_000;
  uint256 public constant PRICED_TX_GAS_DEPLOY_ALLOWANCE = 90_000;

  Config public $config;

  event ConfigSet(uint128 targetRelayerProfit, uint128 maxSubsidyPerOperation, uint128 minCreditedAmount);
  event EscrowSubsidized(address indexed escrow, uint256 relayerTip, uint256 pricedGas, uint256 subsidy);

  constructor(address _owner, SkyEscrowFactory _factory, address _executor, AggregatorV3Interface _priceFeed)
    Ownable(_owner)
  {
    require(_executor.code.length > 0, SkyErrors.SkyEscrowSubsidy__ExecutorWithoutCode());
    require(address(_priceFeed).code.length > 0, SkyErrors.SkyEscrowSubsidy__FeedWithoutCode());

    FACTORY = _factory;
    EXECUTOR = _executor;
    IERC20 dai = IERC20(address(_factory.DAI()));
    DAI = dai;
    DAI_SCALE = 10 ** IERC20Metadata(address(dai)).decimals();
    SUSDS = ISUsds(address(_factory.SUSDS()));
    DAI_PORTAL = address(_factory.DAI_PORTAL());
    SUSDS_PORTAL = address(_factory.SUSDS_PORTAL());
    PRICE_FEED = _priceFeed;
    FEED_SCALE = 10 ** _priceFeed.decimals();
  }

  function setConfig(uint128 _targetRelayerProfit, uint128 _maxSubsidyPerOperation, uint128 _minCreditedAmount)
    external
    onlyOwner
  {
    $config = Config({
      targetRelayerProfit: _targetRelayerProfit,
      maxSubsidyPerOperation: _maxSubsidyPerOperation,
      minCreditedAmount: _minCreditedAmount
    });
    emit ConfigSet(_targetRelayerProfit, _maxSubsidyPerOperation, _minCreditedAmount);
  }

  function deployAndExecuteForSubsidy(SkyEscrow.Args calldata _args)
    external
    returns (address escrow, uint256 subsidy)
  {
    uint256 startGas = gasleft();
    require(msg.sender == EXECUTOR, SkyErrors.SkyEscrowSubsidy__CallerNotExecutor(msg.sender));
    _markRun();

    Meter memory meter;
    escrow = _openMeter(meter, _args);

    uint256 potBefore = DAI.balanceOf(address(this));
    uint256 credited = _runAndMeasureCredit(_args);
    require(credited > 0, SkyErrors.SkyEscrowSubsidy__NothingExecuted());
    uint256 tip = DAI.balanceOf(address(this)) - potBefore;

    Config memory cfg = $config;
    bool eligible = credited >= cfg.minCreditedAmount;
    bool canPay = eligible && cfg.maxSubsidyPerOperation > 0 && potBefore > 0;
    uint256 daiWeiPerEth = canPay ? _daiWeiPerEth() : 0;
    meter.frameGas = startGas - gasleft();
    meter.tipped = tip > 0;
    uint256 pricedGas = eligible ? _priceTransaction(meter) : 0;
    subsidy = _quote(cfg, tip, pricedGas, daiWeiPerEth, potBefore);

    uint256 payout = tip + subsidy;
    if (payout > 0) {
      DAI.safeTransfer(msg.sender, payout);
    }
    emit EscrowSubsidized(escrow, tip, pricedGas, subsidy);
  }

  function quoteSubsidy(uint256 _tip, uint256 _pricedGas) public view returns (uint256) {
    return _quote($config, _tip, _pricedGas, _daiWeiPerEth(), DAI.balanceOf(address(this)));
  }

  function defund() external onlyOwner {
    DAI.safeTransfer(owner(), DAI.balanceOf(address(this)));
  }

  function _markRun() internal {
    TransientSlot.BooleanSlot ran = RAN_IN_TRANSACTION_SLOT.asBoolean();
    require(!ran.tload(), SkyErrors.SkyEscrowSubsidy__AlreadyRunInTransaction());
    ran.tstore(true);
  }

  function _openMeter(Meter memory _meter, SkyEscrow.Args calldata _args) internal view returns (address escrow) {
    escrow = FACTORY.predictEscrowAddress(_args);
    _meter.stake = _args.route == SKY_ROUTE_STAKE;
    _meter.deployed = escrow.code.length == 0;

    // solhint-disable oxide/no-comments
    // An unstake escrow usually holds only DAI, because `SkyWithdrawalExecutor.execute` changes the shares to DAI
    // before it pays the escrow. But the escrow can hold sUSDS in these situations:
    // 1. The withdrawal settled in sUSDS through `SkyEscrow.withdrawInShares`.
    // 2. Someone sent sUSDS directly to the escrow address.
    // When the escrow holds sUSDS, the run redeems them to DAI first. That adds gas and storage refunds, so the model
    // must know about it.
    // solhint-enable oxide/no-comments
    _meter.redeems = !_meter.stake && SUSDS.balanceOf(escrow) > 0;

    // solhint-disable oxide/no-comments
    // sUSDS adds its yield in `drip()`, and it does work only in the first call of each block. That work moves
    // `vat.dai[sUSDS]` from zero to a value and back to zero in the same transaction, which gives one more storage
    // refund. The model must count this refund to price the run correctly.
    // This happens when the run touches sUSDS (a stake or redeem), and it is the first `drip()` call in this block (the
    // time of the last drip (`rho`) is before this block).
    // solhint-enable oxide/no-comments
    _meter.drips = (_meter.stake || _meter.redeems) && SUSDS.rho() < block.timestamp;

    _meter.escrowHeldDai = _meter.stake || DAI.balanceOf(escrow) > 0;
    _meter.executorStartedEmpty = DAI.balanceOf(msg.sender) == 0;
  }

  function _runAndMeasureCredit(SkyEscrow.Args calldata _args) internal returns (uint256) {
    if (_args.route == SKY_ROUTE_STAKE) {
      uint256 sharesBefore = SUSDS.balanceOf(SUSDS_PORTAL);
      FACTORY.deployAndExecute(_args);
      uint256 sharesAfter = SUSDS.balanceOf(SUSDS_PORTAL);
      return sharesAfter > sharesBefore ? SUSDS.convertToAssets(sharesAfter - sharesBefore) : 0;
    }
    uint256 before = DAI.balanceOf(DAI_PORTAL);
    FACTORY.deployAndExecute(_args);
    uint256 afterRun = DAI.balanceOf(DAI_PORTAL);
    return afterRun > before ? afterRun - before : 0;
  }

  function _priceTransaction(Meter memory _meter) internal pure returns (uint256) {
    uint256 gross = _meter.frameGas + TX_INTRINSIC_GAS + _calldataGas() + EXECUTOR_PATH_GAS;
    if (!_meter.executorStartedEmpty) {
      gross -= NEW_BALANCE_EXTRA_GAS;
    }
    if (!_meter.tipped) {
      gross += UNTIPPED_POT_WRITE_GAS;
    }
    uint256 refund = Math.min(_slotRefund(_meter), gross / 5);
    return Math.min(gross - refund, _ceiling(_meter));
  }

  function _slotRefund(Meter memory _meter) internal pure returns (uint256 refund) {
    uint256 restoredZeroSlots = 1;
    refund = _meter.escrowHeldDai ? CLEARED_SLOT_REFUND : RESTORED_ZERO_SLOT_REFUND;
    refund += _meter.executorStartedEmpty ? RESTORED_ZERO_SLOT_REFUND : RESTORED_SLOT_REFUND;
    if (_meter.stake) {
      restoredZeroSlots += STAKE_RESTORED_ZERO_SLOTS;
      refund += RESTORED_SLOT_REFUND;
    }
    if (_meter.redeems) {
      refund += CLEARED_SLOT_REFUND;
      restoredZeroSlots += REDEEM_RESTORED_ZERO_SLOTS;
    }
    if (_meter.drips) {
      restoredZeroSlots += 1;
    }
    refund += restoredZeroSlots * RESTORED_ZERO_SLOT_REFUND;
  }

  function _ceiling(Meter memory _meter) internal pure returns (uint256 ceiling) {
    ceiling = _meter.stake ? PRICED_TX_GAS_STAKE_CEILING : PRICED_TX_GAS_UNSTAKE_CEILING;
    if (_meter.redeems) {
      ceiling += PRICED_TX_GAS_REDEEM_HOP;
    }
    if (_meter.deployed) {
      ceiling += PRICED_TX_GAS_DEPLOY_ALLOWANCE;
    }
  }

  function _calldataGas() internal pure returns (uint256) {
    uint256 nonZero;
    assembly ("memory-safe") {
      function nonZeroBytes(word) -> count {
        let lowBits := 0x0101010101010101010101010101010101010101010101010101010101010101
        word := or(word, shr(4, word))
        word := or(word, shr(2, word))
        word := or(word, shr(1, word))
        count := shr(248, mul(and(word, lowBits), lowBits))
      }
      nonZero := nonZeroBytes(shr(224, calldataload(0)))
      for { let offset := 4 } lt(offset, ARGS_CALLDATA_SIZE) { offset := add(offset, 32) } {
        nonZero := add(nonZero, nonZeroBytes(calldataload(offset)))
      }
    }
    return nonZero * 16 + (ARGS_CALLDATA_SIZE - nonZero) * 4;
  }

  function _quote(Config memory _cfg, uint256 _tip, uint256 _pricedGas, uint256 _daiPerEth, uint256 _available)
    internal
    view
    returns (uint256)
  {
    if (_pricedGas == 0) {
      return 0;
    }
    uint256 gasPrice = Math.min(tx.gasprice, block.basefee + OxideConstants.MAX_PRIORITY_FEE_WEI);
    uint256 gasCost = Math.mulDiv(_pricedGas * gasPrice, _daiPerEth, 1e18);
    uint256 targetPayout = gasCost + Math.min(_cfg.targetRelayerProfit, _tip);
    if (targetPayout <= _tip) {
      return 0;
    }
    return Math.min(Math.min(targetPayout - _tip, _cfg.maxSubsidyPerOperation), _available);
  }

  function _daiWeiPerEth() internal view returns (uint256) {
    try PRICE_FEED.latestRoundData() returns (uint80, int256 usdPerEth, uint256, uint256 updatedAt, uint80) {
      if (usdPerEth < 0 || updatedAt > block.timestamp || block.timestamp - updatedAt > MAX_PRICE_AGE) {
        return 0;
      }
      return Math.mulDiv(uint256(usdPerEth), DAI_SCALE, FEED_SCALE);
    } catch {
      return 0;
    }
  }
}
