// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {console2} from "forge-std/console2.sol";
import {Inbox} from "@aztec/core/messagebridge/Inbox.sol";
import {IInbox} from "@aztec/core/interfaces/messagebridge/IInbox.sol";
import {Constants} from "@aztec/core/libraries/ConstantsGen.sol";
import {IERC20 as IOzERC20} from "@oz/token/ERC20/IERC20.sol";
import {Ownable} from "@oz/access/Ownable.sol";
import {Math} from "@oz/utils/math/Math.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {OxideConstants} from "@generated/OxideConstants.gen.sol";
import {OperationExecutor} from "@periphery/OperationExecutor.sol";
import {RecoveryCommitmentLib} from "@periphery/RecoveryCommitmentLib.sol";
import {AggregatorV3Interface} from "@periphery/interfaces/AggregatorV3Interface.sol";
import {SkyEscrow} from "@periphery/experiments/sky/SkyEscrow.sol";
import {SkyEscrowSubsidy} from "@periphery/experiments/sky/SkyEscrowSubsidy.sol";
import {SkyErrors} from "@periphery/experiments/sky/SkyErrors.sol";
import {SKY_ROUTE_STAKE, SKY_ROUTE_UNSTAKE} from "@periphery/experiments/sky/SkyTypes.sol";
import {MockV3Aggregator} from "@test/mocks/MockV3Aggregator.sol";
import {SkyTestBase} from "@test/periphery/experiments/sky/SkyTestBase.sol";
import {SkyRelayerTransaction} from "@test/periphery/experiments/sky/SkyRelayerTransaction.sol";

interface VmCool {
  function cool(address) external;
}

contract RelayingContract {
  function relay(OperationExecutor _executor, bytes calldata _call) external returns (uint256 payout) {
    (bool ok, bytes memory ret) = address(_executor).call(_call);
    require(ok, "relay reverted");
    payout = abi.decode(ret, (uint256));
  }

  function relayTwice(OperationExecutor _executor, bytes calldata _first, bytes calldata _second) external {
    Bubble.functionCall(address(_executor), _first);
    Bubble.functionCall(address(_executor), _second);
  }

  function relayAndRecover(OperationExecutor _executor, bytes calldata _call, IERC20 _dai, IERC20 _otherToken)
    external
  {
    Bubble.functionCall(address(_executor), _call);
    uint256 stranded = _dai.balanceOf(address(_executor));
    _executor.execute(address(_dai), abi.encodeCall(IERC20.transfer, (address(this), stranded)), _otherToken, 0, 0, 0);
  }

  function relayPadded(
    OperationExecutor _executor,
    SkyEscrowSubsidy _subsidy,
    IERC20 _payoutToken,
    SkyEscrow.Args calldata _args,
    uint256 _words
  ) external {
    bytes memory padding = new bytes(_words * 32);
    for (uint256 i = 0; i < padding.length; i++) {
      padding[i] = 0xff;
    }
    bytes memory data = bytes.concat(abi.encodeCall(SkyEscrowSubsidy.deployAndExecuteForSubsidy, (_args)), padding);
    _executor.execute(address(_subsidy), data, _payoutToken, 0, 0, 0);
  }
}

contract SubsidyCaller {
  function call(SkyEscrowSubsidy _subsidy, SkyEscrow.Args calldata _args) external {
    _subsidy.deployAndExecuteForSubsidy(_args);
  }
}

library Bubble {
  function functionCall(address _target, bytes memory _data) internal {
    (bool ok, bytes memory ret) = _target.call(_data);
    if (!ok) {
      assembly ("memory-safe") {
        revert(add(ret, 32), mload(ret))
      }
    }
  }
}

abstract contract SkyEscrowSubsidyFixture is SkyTestBase {
  struct Scenario {
    SkyEscrow.Args args;
    address escrow;
    uint256 ceiling;
  }

  bytes32 internal constant RECIPIENT_COMMITMENT =
    bytes32(uint256(keccak256("sky-subsidy-recipient")) % Constants.MAX_FIELD_VALUE);
  bytes32 internal constant RECOVERY_SALT = keccak256("sky-subsidy-recovery-salt");
  uint256 internal constant ESCROW_TIP = 1e18;
  uint256 internal constant ESCROWED = 100e18;
  uint256 internal constant BASEFEE = 10 gwei;
  uint256 internal constant DAI_WEI_PER_ETH = 2500e18;
  uint256 internal constant SAVINGS_RATE_PER_SECOND = 1e9;

  uint128 internal constant TARGET_PROFIT = 0.5e18;
  uint128 internal constant MAX_SUBSIDY = 20e18;
  uint128 internal constant MIN_CREDITED = 10e18;
  uint256 internal constant FUNDING = 1000e18;

  uint256 internal constant UNDERPAY_TOLERANCE = 2000;
  uint256 internal constant PADDING_WORDS = 400;

  address internal constant FRESH_RELAYER = address(0xF4E5);

  SkyEscrowSubsidy internal subsidy;
  OperationExecutor internal executor;
  MockV3Aggregator internal feed;
  RelayingContract internal relayingContract;
  address internal implementation;
  uint256 internal nonceCount;

  Scenario internal stake;
  Scenario internal unstakeDai;
  Scenario internal unstakeShares;
  Scenario internal unstakeSharesAndDai;
  Scenario internal deployedStake;
  Scenario internal deployedUnstake;
  Scenario internal zeroTip;

  function _setupInbox() internal override {
    wiredInbox = IInbox(
      address(
        new Inbox(
          address(rollup), IOzERC20(address(underlying)), ROLLUP_VERSION, Constants.L1_TO_L2_MSG_SUBTREE_HEIGHT, 2
        )
      )
    );
  }

  function setUp() public virtual override {
    super.setUp();
    feed = MockV3Aggregator(address(ethUsdFeed));
    executor = new OperationExecutor();
    subsidy = new SkyEscrowSubsidy(OWNER, escrowFactory, address(executor), ethUsdFeed);
    implementation = escrowFactory.IMPLEMENTATION();
    relayingContract = new RelayingContract();
    vm.prank(OWNER);
    subsidy.setConfig(TARGET_PROFIT, MAX_SUBSIDY, MIN_CREDITED);
    dai.mint(address(subsidy), FUNDING);
    dai.mint(RELAYER, 1e18);
    vm.fee(BASEFEE);
    vm.txGasPrice(BASEFEE);

    dai.mint(address(converter), 1);
    sUsds.setRatePerSecond(SAVINGS_RATE_PER_SECOND);
    _mintShares(makeAddr("saver"), 1000e18);
    _seed();

    _warmUp(_newScenario(SKY_ROUTE_STAKE, ESCROW_TIP, ESCROWED, 0, false));
    _warmUp(_newScenario(SKY_ROUTE_UNSTAKE, ESCROW_TIP, ESCROWED, 0, false));
    _warmUp(_newScenario(SKY_ROUTE_UNSTAKE, ESCROW_TIP, 0, ESCROWED, false));

    stake = _newScenario(SKY_ROUTE_STAKE, ESCROW_TIP, ESCROWED, 0, false);
    unstakeDai = _newScenario(SKY_ROUTE_UNSTAKE, ESCROW_TIP, ESCROWED, 0, false);
    unstakeShares = _newScenario(SKY_ROUTE_UNSTAKE, ESCROW_TIP, 0, ESCROWED, false);
    unstakeSharesAndDai = _newScenario(SKY_ROUTE_UNSTAKE, ESCROW_TIP, ESCROWED, ESCROWED, false);
    deployedStake = _newScenario(SKY_ROUTE_STAKE, ESCROW_TIP, ESCROWED, 0, true);
    deployedUnstake = _newScenario(SKY_ROUTE_UNSTAKE, ESCROW_TIP, ESCROWED, 0, true);
    zeroTip = _newScenario(SKY_ROUTE_UNSTAKE, 0, ESCROWED, 0, false);

    vm.warp(block.timestamp + 12);
  }

  function _seed() internal virtual {}

  function _relay(Scenario storage _scenario) internal returns (SkyRelayerTransaction.Receipt memory) {
    return _relayFrom(RELAYER, _scenario);
  }

  function _relayFrom(address _from, Scenario storage _scenario)
    internal
    returns (SkyRelayerTransaction.Receipt memory)
  {
    return SkyRelayerTransaction.send(_from, address(executor), _executeCall(_scenario.args, IERC20(address(dai))));
  }

  function _calibrate(string memory _label, address _from, Scenario storage _scenario)
    internal
    returns (SkyRelayerTransaction.Receipt memory receipt)
  {
    _coolAll(_scenario.escrow, _from);
    receipt = _relayFrom(_from, _scenario);
    _log(_label, receipt);
    console2.log("  ceiling", _scenario.ceiling);
    assertGt(receipt.subsidy, 0, "the calibration run must draw a subsidy");
    assertLt(receipt.pricedGas, (_scenario.ceiling * 85) / 100, "the ceiling sits too close to the run");
  }

  function _assertPricedAtTheTransactionGas(SkyRelayerTransaction.Receipt memory _receipt, uint256 _tolerance)
    internal
    pure
  {
    assertLe(_receipt.pricedGas, _receipt.txGas, "the subsidy priced more gas than the transaction used: it farms");
    assertGe(_receipt.pricedGas + _tolerance, _receipt.txGas, "the subsidy priced well below the transaction gas");
  }

  function _assertPaddingIsNotPriced(string memory _label, Scenario storage _scenario) internal {
    uint256 snapshot = vm.snapshotState();
    SkyRelayerTransaction.Receipt memory unpadded = _relayPadded(_scenario, 0);
    vm.revertToState(snapshot);
    SkyRelayerTransaction.Receipt memory padded = _relayPadded(_scenario, PADDING_WORDS);
    _log(string.concat(_label, ", contract relayer, padded calldata"), padded);

    assertGt(padded.subsidy, 0, "the padded run must draw a subsidy");
    assertEq(padded.pricedGas, unpadded.pricedGas, "the subsidy priced the padding");
    assertLe(padded.pricedGas, padded.txGas, "the subsidy priced more gas than the transaction used: it farms");
  }

  function _relayPadded(Scenario storage _scenario, uint256 _words)
    internal
    returns (SkyRelayerTransaction.Receipt memory)
  {
    _coolAll(_scenario.escrow, RELAYER);
    bytes memory outer =
      abi.encodeCall(RelayingContract.relayPadded, (executor, subsidy, IERC20(address(dai)), _scenario.args, _words));
    return SkyRelayerTransaction.send(RELAYER, address(relayingContract), outer);
  }

  function _log(string memory _label, SkyRelayerTransaction.Receipt memory _receipt) internal pure {
    console2.log(_label);
    console2.log("  txGas", _receipt.txGas);
    console2.log("  pricedGas", _receipt.pricedGas);
    console2.log("  txGas - pricedGas", int256(_receipt.txGas) - int256(_receipt.pricedGas));
    console2.log("  EVM refund", _receipt.refunded);
  }

  function _executeCall(SkyEscrow.Args memory _escrowArgs, IERC20 _payoutToken) internal view returns (bytes memory) {
    return SkyRelayerTransaction.executeCall(address(subsidy), _escrowArgs, _payoutToken);
  }

  function _expectedSubsidy(uint256 _pricedGas, uint256 _gasPrice, uint256 _tip, uint256 _profit)
    internal
    pure
    returns (uint256)
  {
    uint256 target = Math.mulDiv(_pricedGas * _gasPrice, DAI_WEI_PER_ETH, 1e18) + Math.min(_profit, _tip);
    return target > _tip ? Math.min(target - _tip, MAX_SUBSIDY) : 0;
  }

  function _warmUp(Scenario memory _scenario) internal {
    escrowFactory.deployAndExecute(_scenario.args);
  }

  function _newScenario(uint8 _route, uint256 _tip, uint256 _dai, uint256 _shares, bool _deploy)
    internal
    returns (Scenario memory scenario)
  {
    scenario.args = _args(_route, _tip);
    scenario.escrow = escrowFactory.predictEscrowAddress(scenario.args);
    scenario.ceiling =
      _route == SKY_ROUTE_STAKE ? subsidy.PRICED_TX_GAS_STAKE_CEILING() : subsidy.PRICED_TX_GAS_UNSTAKE_CEILING();
    if (_shares > 0) {
      scenario.ceiling += subsidy.PRICED_TX_GAS_REDEEM_HOP();
    }
    if (_deploy) {
      escrowFactory.deploy(scenario.args);
    } else {
      scenario.ceiling += subsidy.PRICED_TX_GAS_DEPLOY_ALLOWANCE();
    }
    if (_dai > 0) {
      dai.mint(scenario.escrow, _dai);
    }
    if (_shares > 0) {
      _mintShares(scenario.escrow, _shares);
    }
  }

  function _args(uint8 _route, uint256 _tip) internal returns (SkyEscrow.Args memory) {
    return SkyEscrow.Args({
      route: _route,
      recipientCommitment: RECIPIENT_COMMITMENT,
      recoveryCommitment: RecoveryCommitmentLib.deriveRecoveryCommitment(RECOVERY_SALT, makeAddr("owner")),
      relayerTip: _tip,
      nonce: keccak256(abi.encode("sky-subsidy-nonce", nonceCount++))
    });
  }

  function _coolAll(address _escrow, address _from) internal {
    address[20] memory touched = [
      _escrow,
      _from,
      address(executor),
      address(subsidy),
      address(escrowFactory),
      implementation,
      address(dai),
      address(usds),
      address(sUsds),
      address(converter),
      address(portal),
      address(sUsdsPortal),
      address(inbox),
      address(wiredInbox),
      address(rollup),
      address(registry),
      address(feed),
      address(relayingContract),
      FPC_FUNDER,
      address(0xdead)
    ];
    for (uint256 i = 0; i < touched.length; i++) {
      VmCool(address(vm)).cool(touched[i]);
    }
  }
}

contract SkyEscrowSubsidyTest is SkyEscrowSubsidyFixture {
  event EscrowSubsidized(address indexed escrow, uint256 relayerTip, uint256 pricedGas, uint256 subsidy);

  function test_GivenAStake_WhenRelayed_ThenItIsPricedAtTheTransactionGas() external {
    _assertPricedAtTheTransactionGas(_calibrate("stake", RELAYER, stake), UNDERPAY_TOLERANCE);
  }

  function test_GivenAnUnstakeHoldingDai_WhenRelayed_ThenItIsPricedAtTheTransactionGas() external {
    _assertPricedAtTheTransactionGas(_calibrate("unstake holding DAI", RELAYER, unstakeDai), UNDERPAY_TOLERANCE);
  }

  function test_GivenAnUnstakeHoldingOnlyShares_WhenRelayed_ThenItIsPricedAtTheTransactionGas() external {
    _assertPricedAtTheTransactionGas(
      _calibrate("unstake holding only shares", RELAYER, unstakeShares), UNDERPAY_TOLERANCE
    );
  }

  function test_GivenAnUnstakeHoldingSharesAndDai_WhenRelayed_ThenItIsPricedAtTheTransactionGas() external {
    _assertPricedAtTheTransactionGas(
      _calibrate("unstake holding shares and DAI", RELAYER, unstakeSharesAndDai), UNDERPAY_TOLERANCE
    );
  }

  function test_GivenADeployedStakeEscrow_WhenRelayed_ThenItIsPricedAtTheTransactionGas() external {
    _assertPricedAtTheTransactionGas(
      _calibrate("stake, escrow already deployed", RELAYER, deployedStake), UNDERPAY_TOLERANCE
    );
  }

  function test_GivenADeployedUnstakeEscrow_WhenRelayed_ThenItIsPricedAtTheTransactionGas() external {
    _assertPricedAtTheTransactionGas(
      _calibrate("unstake, escrow already deployed", RELAYER, deployedUnstake), UNDERPAY_TOLERANCE
    );
  }

  function test_GivenAZeroTip_WhenRelayed_ThenItIsPricedAtTheTransactionGas() external {
    _assertPricedAtTheTransactionGas(_calibrate("unstake with zero tip", RELAYER, zeroTip), UNDERPAY_TOLERANCE);
  }

  function test_GivenAFreshRelayer_WhenRelayed_ThenItIsUnderPaidByTheNewBalanceWriteOnly() external {
    _assertPricedAtTheTransactionGas(
      _calibrate("unstake holding DAI, fresh relayer", FRESH_RELAYER, unstakeDai),
      subsidy.NEW_BALANCE_EXTRA_GAS() + UNDERPAY_TOLERANCE
    );
  }

  function test_GivenAContractRelayer_WhenItRelays_ThenItIsPaidAndThePricedGasIsBelowItsTransaction() external {
    _coolAll(unstakeDai.escrow, RELAYER);
    bytes memory outer =
      abi.encodeCall(RelayingContract.relay, (executor, _executeCall(unstakeDai.args, IERC20(address(dai)))));
    SkyRelayerTransaction.Receipt memory receipt = SkyRelayerTransaction.send(RELAYER, address(relayingContract), outer);
    _log("unstake holding DAI, contract relayer", receipt);

    assertGt(receipt.subsidy, 0, "a contract relayer is paid");
    assertEq(dai.balanceOf(address(relayingContract)), ESCROW_TIP + receipt.subsidy, "the contract gets the payout");
    assertLe(receipt.pricedGas, receipt.txGas, "the subsidy priced more gas than the outer transaction used");
  }

  function test_GivenPaddedCalldata_WhenAStakeIsRelayed_ThenThePaddingIsNotPriced() external {
    _assertPaddingIsNotPriced("stake", stake);
  }

  function test_GivenPaddedCalldata_WhenAnUnstakeIsRelayed_ThenThePaddingIsNotPriced() external {
    _assertPaddingIsNotPriced("unstake holding DAI", unstakeDai);
  }

  function test_GivenAnotherPayoutToken_WhenRelayed_ThenThePayoutIsStrandedInTheExecutor() external {
    _coolAll(unstakeDai.escrow, RELAYER);
    SkyRelayerTransaction.Receipt memory receipt =
      SkyRelayerTransaction.send(RELAYER, address(executor), _executeCall(unstakeDai.args, IERC20(address(usds))));
    _log("unstake holding DAI, USDS payout token", receipt);

    assertGt(receipt.subsidy, 0, "the subsidy cannot see the payout token, so it pays");
    assertEq(dai.balanceOf(address(executor)), ESCROW_TIP + receipt.subsidy, "the payout stays in the executor");
    assertEq(dai.balanceOf(RELAYER), 1e18, "the relayer gets no DAI");
    assertEq(dai.balanceOf(address(subsidy)), FUNDING - receipt.subsidy);
    assertLe(receipt.pricedGas, receipt.txGas, "the subsidy priced more gas than the transaction used");
  }

  function test_GivenAContractThatRecoversAStrandedPayout_WhenItRelays_ThenThePricedGasIsBelowItsTransaction()
    external
  {
    _coolAll(unstakeDai.escrow, RELAYER);
    bytes memory outer = abi.encodeCall(
      RelayingContract.relayAndRecover,
      (executor, _executeCall(unstakeDai.args, IERC20(address(usds))), IERC20(address(dai)), IERC20(address(usds)))
    );
    SkyRelayerTransaction.Receipt memory receipt = SkyRelayerTransaction.send(RELAYER, address(relayingContract), outer);
    _log("unstake holding DAI, USDS payout token, recovered in the same transaction", receipt);

    assertEq(dai.balanceOf(address(relayingContract)), ESCROW_TIP + receipt.subsidy, "the contract recovers it");
    assertLe(receipt.pricedGas, receipt.txGas, "the subsidy priced more gas than the transaction used");
  }

  function test_GivenAnEoa_WhenItCallsTheSubsidyDirectly_ThenReverts() external {
    vm.prank(RELAYER, RELAYER);
    vm.expectRevert(abi.encodeWithSelector(SkyErrors.SkyEscrowSubsidy__CallerNotExecutor.selector, RELAYER));
    subsidy.deployAndExecuteForSubsidy(unstakeDai.args);
  }

  function test_GivenAContract_WhenItCallsTheSubsidyDirectly_ThenReverts() external {
    SubsidyCaller caller = new SubsidyCaller();
    vm.expectRevert(abi.encodeWithSelector(SkyErrors.SkyEscrowSubsidy__CallerNotExecutor.selector, address(caller)));
    caller.call(subsidy, unstakeDai.args);
  }

  function test_GivenAnExecutorTargetThatCallsTheSubsidy_WhenRelayed_ThenReverts() external {
    SubsidyCaller caller = new SubsidyCaller();
    bytes memory inner = abi.encodeCall(SubsidyCaller.call, (subsidy, unstakeDai.args));
    vm.prank(RELAYER, RELAYER);
    vm.expectRevert(abi.encodeWithSelector(SkyErrors.SkyEscrowSubsidy__CallerNotExecutor.selector, address(caller)));
    executor.execute(address(caller), inner, IERC20(address(dai)), 0, 0, 0);
  }

  function test_GivenASecondRunInTheSameTransaction_WhenRelayed_ThenReverts() external {
    bytes memory first = _executeCall(unstakeDai.args, IERC20(address(dai)));
    bytes memory second = _executeCall(stake.args, IERC20(address(dai)));
    vm.prank(RELAYER, RELAYER);
    vm.expectRevert(SkyErrors.SkyEscrowSubsidy__AlreadyRunInTransaction.selector);
    relayingContract.relayTwice(executor, first, second);
  }

  function test_GivenConstructed_ThenItTakesItsWiringFromTheFactory() external view {
    assertEq(address(subsidy.FACTORY()), address(escrowFactory));
    assertEq(subsidy.EXECUTOR(), address(executor));
    assertEq(address(subsidy.DAI()), address(dai));
    assertEq(subsidy.DAI_SCALE(), 1e18);
    assertEq(subsidy.FEED_SCALE(), 1e8);
    assertEq(address(subsidy.SUSDS()), address(sUsds));
    assertEq(subsidy.DAI_PORTAL(), address(portal));
    assertEq(subsidy.SUSDS_PORTAL(), address(sUsdsPortal));
    assertEq(address(subsidy.PRICE_FEED()), address(ethUsdFeed));
    assertEq(subsidy.owner(), OWNER);
  }

  function test_GivenACodelessFeed_WhenConstructed_ThenReverts() external {
    vm.expectRevert(SkyErrors.SkyEscrowSubsidy__FeedWithoutCode.selector);
    new SkyEscrowSubsidy(OWNER, escrowFactory, address(executor), AggregatorV3Interface(makeAddr("eoa-feed")));
  }

  function test_GivenACodelessExecutor_WhenConstructed_ThenReverts() external {
    vm.expectRevert(SkyErrors.SkyEscrowSubsidy__ExecutorWithoutCode.selector);
    new SkyEscrowSubsidy(OWNER, escrowFactory, makeAddr("eoa-executor"), ethUsdFeed);
  }

  function test_GivenANonOwner_WhenItConfiguresOrDefunds_ThenReverts() external {
    vm.startPrank(RELAYER);
    vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, RELAYER));
    subsidy.setConfig(0, 0, 0);
    vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, RELAYER));
    subsidy.defund();
    vm.stopPrank();
  }

  function test_GivenTheOwner_WhenItConfigures_ThenTheConfigIsSet() external {
    vm.expectEmit(address(subsidy));
    emit SkyEscrowSubsidy.ConfigSet(1, 2, 3);
    vm.prank(OWNER);
    subsidy.setConfig(1, 2, 3);
    (uint128 profit, uint128 maxSubsidy, uint128 minCredited) = subsidy.$config();
    assertEq(profit, 1);
    assertEq(maxSubsidy, 2);
    assertEq(minCredited, 3);
  }

  function test_GivenTheOwner_WhenItDefunds_ThenTheDaiGoesToTheOwner() external {
    uint256 pot = dai.balanceOf(address(subsidy));
    vm.prank(OWNER);
    subsidy.defund();
    assertEq(dai.balanceOf(OWNER), pot);
    assertEq(dai.balanceOf(address(subsidy)), 0);
  }

  function test_GivenARun_WhenRelayed_ThenTheRelayerGetsTheTipAndTheSubsidyThroughTheExecutor() external {
    uint256 relayerBefore = dai.balanceOf(RELAYER);
    uint256 potBefore = dai.balanceOf(address(subsidy));
    uint256 portalBefore = dai.balanceOf(address(portal));

    SkyRelayerTransaction.Receipt memory receipt = _relay(unstakeDai);

    assertGt(receipt.subsidy, 0, "the run gets a subsidy");
    assertEq(receipt.tip, ESCROW_TIP);
    assertEq(dai.balanceOf(RELAYER) - relayerBefore, ESCROW_TIP + receipt.subsidy, "the relayer gets both");
    assertEq(potBefore - dai.balanceOf(address(subsidy)), receipt.subsidy, "the subsidy keeps no part of the tip");
    assertEq(dai.balanceOf(address(executor)), 0, "the executor keeps nothing");
    assertEq(dai.balanceOf(address(portal)) - portalBefore, ESCROWED - ESCROW_TIP - DAI_PORTAL_CUT);
    assertEq(
      receipt.subsidy, _expectedSubsidy(receipt.pricedGas, BASEFEE, ESCROW_TIP, TARGET_PROFIT), "the quote is exact"
    );
  }

  function test_GivenAStake_WhenRelayed_ThenTheSharesReachThePortalAndTheRunIsSubsidized() external {
    uint256 portalShares = sUsds.balanceOf(address(sUsdsPortal));
    uint256 expectedShares = sUsds.convertToShares(ESCROWED - ESCROW_TIP);

    SkyRelayerTransaction.Receipt memory receipt = _relay(stake);

    assertEq(sUsds.balanceOf(address(sUsdsPortal)) - portalShares, expectedShares, "the portal escrows the shares");
    assertEq(dai.balanceOf(stake.escrow), 0);
    assertGt(receipt.subsidy, 0);
  }

  function test_GivenAProfitAboveTheTip_WhenRelayed_ThenTheProfitIsCappedByTheTip() external {
    vm.prank(OWNER);
    subsidy.setConfig(100e18, MAX_SUBSIDY, MIN_CREDITED);

    SkyRelayerTransaction.Receipt memory receipt = _relay(unstakeDai);

    assertEq(
      receipt.subsidy,
      Math.mulDiv(receipt.pricedGas * BASEFEE, DAI_WEI_PER_ETH, 1e18),
      "the profit adds at most the tip, so the subsidy is the gas cost"
    );
  }

  function test_GivenATipAboveTheGasCostAndTheProfit_WhenRelayed_ThenNoSubsidyIsPaid() external {
    Scenario memory scenario = _newScenario(SKY_ROUTE_UNSTAKE, 50e18, ESCROWED, 0, false);
    uint256 relayerBefore = dai.balanceOf(RELAYER);

    SkyRelayerTransaction.Receipt memory receipt =
      SkyRelayerTransaction.send(RELAYER, address(executor), _executeCall(scenario.args, IERC20(address(dai))));

    assertGt(receipt.pricedGas, 0);
    assertEq(receipt.subsidy, 0);
    assertEq(dai.balanceOf(RELAYER) - relayerBefore, 50e18);
  }

  function test_GivenACreditBelowTheFloor_WhenRelayed_ThenOnlyTheTipIsPaid() external {
    Scenario memory scenario =
      _newScenario(SKY_ROUTE_UNSTAKE, ESCROW_TIP, ESCROW_TIP + DAI_PORTAL_CUT + MIN_CREDITED - 1, 0, false);

    SkyRelayerTransaction.Receipt memory receipt =
      SkyRelayerTransaction.send(RELAYER, address(executor), _executeCall(scenario.args, IERC20(address(dai))));

    assertEq(receipt.pricedGas, 0, "an ineligible run is not priced");
    assertEq(receipt.subsidy, 0);
    assertEq(receipt.tip, ESCROW_TIP);
  }

  function test_GivenAStakeCreditBelowTheFloorInDai_WhenRelayed_ThenOnlyTheTipIsPaid() external {
    sUsds.setPricePerShare(2e18);
    Scenario memory scenario = _newScenario(SKY_ROUTE_STAKE, ESCROW_TIP, ESCROW_TIP + MIN_CREDITED - 1e6, 0, false);

    SkyRelayerTransaction.Receipt memory receipt =
      SkyRelayerTransaction.send(RELAYER, address(executor), _executeCall(scenario.args, IERC20(address(dai))));

    assertEq(receipt.subsidy, 0, "the stake credit is valued in DAI, not in shares");
    assertEq(receipt.tip, ESCROW_TIP);
  }

  function test_GivenAStalePrice_WhenRelayed_ThenOnlyTheTipIsPaid() external {
    vm.warp(block.timestamp + 2 hours);
    feed.setUpdatedAt(block.timestamp - 1 hours - 1);

    SkyRelayerTransaction.Receipt memory receipt = _relay(unstakeDai);

    assertEq(receipt.subsidy, 0);
    assertEq(receipt.tip, ESCROW_TIP);
  }

  function test_GivenAHighGasPrice_WhenRelayed_ThenTheSubsidyIsCappedAtTheMax() external {
    vm.fee(10_000 gwei);
    vm.txGasPrice(10_000 gwei);

    assertEq(_relay(unstakeDai).subsidy, MAX_SUBSIDY);
  }

  function test_GivenALowBalance_WhenRelayed_ThenItPaysTheBalanceAndNotTheTipAgain() external {
    vm.prank(OWNER);
    subsidy.defund();
    dai.mint(address(subsidy), 1);
    uint256 relayerBefore = dai.balanceOf(RELAYER);

    SkyRelayerTransaction.Receipt memory receipt = _relay(unstakeDai);

    assertEq(receipt.subsidy, 1);
    assertEq(dai.balanceOf(RELAYER) - relayerBefore, ESCROW_TIP + 1);
    assertEq(dai.balanceOf(address(subsidy)), 0);
  }

  function test_GivenATipAboveTheBasefee_WhenRelayed_ThenTheGasPriceIsCappedAtTheMaxPriorityFee() external {
    vm.txGasPrice(BASEFEE + 1 gwei);

    SkyRelayerTransaction.Receipt memory receipt = _relay(unstakeDai);

    uint256 gasPrice = BASEFEE + OxideConstants.MAX_PRIORITY_FEE_WEI;
    assertEq(receipt.subsidy, _expectedSubsidy(receipt.pricedGas, gasPrice, ESCROW_TIP, TARGET_PROFIT));
  }

  function test_GivenNoPriorityFee_WhenRelayed_ThenTheGasPriceIsTheBasefee() external {
    vm.txGasPrice(BASEFEE);

    SkyRelayerTransaction.Receipt memory receipt = _relay(unstakeDai);

    assertEq(receipt.subsidy, _expectedSubsidy(receipt.pricedGas, BASEFEE, ESCROW_TIP, TARGET_PROFIT));
  }

  function test_GivenAQuote_ThenItMatchesThePaidSubsidy() external {
    uint256 potBefore = dai.balanceOf(address(subsidy));
    SkyRelayerTransaction.Receipt memory receipt = _relay(unstakeDai);
    dai.mint(address(subsidy), potBefore - dai.balanceOf(address(subsidy)));

    assertEq(subsidy.quoteSubsidy(ESCROW_TIP, receipt.pricedGas), receipt.subsidy);
    assertEq(subsidy.quoteSubsidy(ESCROW_TIP, 0), 0);
  }

  function test_GivenARun_WhenRelayed_ThenItEmitsTheEscrowTheTipThePricedGasAndTheSubsidy() external {
    uint256 potBefore = dai.balanceOf(address(subsidy));
    vm.expectEmit(true, false, false, false, address(subsidy));
    emit EscrowSubsidized(unstakeDai.escrow, 0, 0, 0);

    SkyRelayerTransaction.Receipt memory receipt = _relay(unstakeDai);

    assertEq(receipt.tip, ESCROW_TIP);
    assertGt(receipt.pricedGas, 0);
    assertEq(receipt.subsidy, potBefore - dai.balanceOf(address(subsidy)));
  }

  function test_GivenAnEmptyEscrow_WhenRelayed_ThenReverts() external {
    Scenario memory scenario = _newScenario(SKY_ROUTE_STAKE, ESCROW_TIP, ESCROW_TIP, 0, false);
    vm.prank(RELAYER, RELAYER);
    vm.expectRevert(SkyErrors.SkyEscrowSubsidy__NothingExecuted.selector);
    executor.execute(
      address(subsidy),
      abi.encodeCall(SkyEscrowSubsidy.deployAndExecuteForSubsidy, (scenario.args)),
      IERC20(address(dai)),
      0,
      0,
      0
    );
  }
}

contract SkyEscrowSubsidySeededExecutorTest is SkyEscrowSubsidyFixture {
  function _seed() internal override {
    dai.mint(address(executor), 1);
  }

  function test_GivenAnExecutorHoldingDai_WhenAnUnstakeIsRelayed_ThenItIsPricedAtTheTransactionGas() external {
    _assertPricedAtTheTransactionGas(
      _calibrate("unstake holding DAI, executor seeded with 1 wei", RELAYER, unstakeDai), UNDERPAY_TOLERANCE
    );
  }

  function test_GivenAnExecutorHoldingDai_WhenAStakeIsRelayed_ThenItIsPricedAtTheTransactionGas() external {
    _assertPricedAtTheTransactionGas(
      _calibrate("stake, executor seeded with 1 wei", RELAYER, stake), UNDERPAY_TOLERANCE
    );
  }
}

contract SkyEscrowSubsidyHighSharePriceTest is SkyEscrowSubsidyFixture {
  function _seed() internal override {
    sUsds.setPricePerShare(1.25e18);
  }

  function test_GivenAHighSharePrice_WhenAStakeIsRelayed_ThenItIsPricedAtTheTransactionGas() external {
    _assertPricedAtTheTransactionGas(_calibrate("stake at 1.25 USDS per share", RELAYER, stake), UNDERPAY_TOLERANCE);
  }

  function test_GivenAHighSharePrice_WhenARedeemIsRelayed_ThenItIsPricedAtTheTransactionGas() external {
    _assertPricedAtTheTransactionGas(
      _calibrate("unstake holding only shares at 1.25 USDS per share", RELAYER, unstakeShares), UNDERPAY_TOLERANCE
    );
  }
}

contract SkyEscrowSubsidyRelayerTest is SkyEscrowSubsidyFixture {
  uint256 internal tightTip;
  Scenario internal tightUnstake;
  Scenario internal tightStake;

  function setUp() public override {
    super.setUp();
    tightTip = Math.ceilDiv(
      (SkyRelayerTransaction.RELAYER_EXTRA_CALLDATA_GAS + UNDERPAY_TOLERANCE) * BASEFEE * DAI_WEI_PER_ETH, 1e18
    );
    tightUnstake = _newScenario(SKY_ROUTE_UNSTAKE, tightTip, ESCROWED, 0, false);
    tightStake = _newScenario(SKY_ROUTE_STAKE, tightTip, ESCROWED, 0, false);
  }

  function test_GivenATipThatCoversTheRelayerGap_WhenAnUnstakeIsRelayed_ThenTheRelayerAcceptsThePayout() external {
    assertTrue(_relayerAccepts(tightUnstake), "the relayer would not send: the payout is below its gas cost");
  }

  function test_GivenATipThatCoversTheRelayerGap_WhenAStakeIsRelayed_ThenTheRelayerAcceptsThePayout() external {
    assertTrue(_relayerAccepts(tightStake), "the relayer would not send: the payout is below its gas cost");
  }

  function test_GivenAZeroTip_WhenARunIsRelayed_ThenTheRelayerRejectsThePayout() external {
    assertFalse(_relayerAccepts(zeroTip), "an untipped run cannot cover the gas that the subsidy does not price");
  }

  function test_GivenAFeedThatReverts_WhenARunIsRelayed_ThenItCompletesAndPaysTheTipOnly() external {
    vm.mockCallRevert(
      address(feed), abi.encodeWithSelector(AggregatorV3Interface.latestRoundData.selector), "feed is down"
    );
    SkyRelayerTransaction.Receipt memory receipt = _relay(unstakeDai);
    assertEq(receipt.tip, ESCROW_TIP);
    assertEq(receipt.subsidy, 0, "a failed price read pays the tip only");
    assertEq(dai.balanceOf(address(subsidy)), FUNDING, "the pot pays nothing");
  }

  function test_GivenAZeroCap_WhenARunIsRelayed_ThenTheFeedIsNotRead() external {
    vm.prank(OWNER);
    subsidy.setConfig(TARGET_PROFIT, 0, MIN_CREDITED);
    vm.expectCall(address(feed), abi.encodeWithSelector(AggregatorV3Interface.latestRoundData.selector), 0);
    SkyRelayerTransaction.Receipt memory receipt = _relay(unstakeDai);
    assertEq(receipt.subsidy, 0);
  }

  function test_GivenAnEmptyPot_WhenARunIsRelayed_ThenTheFeedIsNotRead() external {
    vm.prank(OWNER);
    subsidy.defund();
    vm.expectCall(address(feed), abi.encodeWithSelector(AggregatorV3Interface.latestRoundData.selector), 0);
    SkyRelayerTransaction.Receipt memory receipt = _relay(unstakeDai);
    assertEq(receipt.subsidy, 0);
  }

  function _relayerAccepts(Scenario storage _scenario) internal returns (bool) {
    _coolAll(_scenario.escrow, RELAYER);
    SkyRelayerTransaction.Receipt memory receipt = _relay(_scenario);
    assertGt(receipt.pricedGas, 0, "the run is priced");
    return SkyRelayerTransaction.relayerAccepts(receipt.tip + receipt.subsidy, receipt.txGas, BASEFEE, DAI_WEI_PER_ETH);
  }
}
