// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {console2} from "forge-std/console2.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@oz/token/ERC20/extensions/IERC20Metadata.sol";
import {SafeERC20} from "@oz/token/ERC20/utils/SafeERC20.sol";
import {Math} from "@oz/utils/math/Math.sol";
import {SafeCast} from "@oz/utils/math/SafeCast.sol";
import {IERC20 as IPayoutToken} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {OxideConstants} from "@generated/OxideConstants.gen.sol";
import {OxidePortal} from "@core/OxidePortal.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {OperationExecutor} from "@periphery/OperationExecutor.sol";
import {PlainWithdrawalExecutor} from "@periphery/PlainWithdrawalExecutor.sol";
import {RecoveryCommitmentLib} from "@periphery/RecoveryCommitmentLib.sol";
import {SkyWithdrawalExecutor} from "@periphery/experiments/sky/SkyWithdrawalExecutor.sol";
import {SkyEscrow} from "@periphery/experiments/sky/SkyEscrow.sol";
import {SkyEscrowFactory} from "@periphery/experiments/sky/SkyEscrowFactory.sol";
import {SkyEscrowSubsidy} from "@periphery/experiments/sky/SkyEscrowSubsidy.sol";
import {SKY_ROUTE_STAKE, SKY_ROUTE_UNSTAKE, SkyRoute} from "@periphery/experiments/sky/SkyTypes.sol";
import {IDaiUsds} from "@periphery/experiments/sky/interfaces/IDaiUsds.sol";
import {ISUsds} from "@periphery/experiments/sky/interfaces/ISUsds.sol";
import {DAI} from "@periphery/ThreePoolLib.sol";
import {MainnetForkFixture} from "@test/fork/MainnetForkFixture.sol";
import {OxidePortalBase} from "@test/core/OxidePortalBase.t.sol";
import {SkyHelpers} from "@test/periphery/experiments/sky/SkyTestBase.sol";
import {SkyRelayerTransaction} from "@test/periphery/experiments/sky/SkyRelayerTransaction.sol";

interface IDaiUsdsView {
  function dai() external view returns (address);

  function usds() external view returns (address);
}

abstract contract SkySavingsForkBase is MainnetForkFixture, SkyHelpers {
  using SafeERC20 for IERC20;

  IDaiUsds internal constant DAI_USDS = IDaiUsds(0x3225737a9Bbb6473CB4a45b7244ACa2BeFdB276A);
  IERC20 internal constant USDS = IERC20(0xdC035D45d973E3EC169d2276DDab16f1e407384F);
  ISUsds internal constant SUSDS = ISUsds(0xa3931d71877C0E7a3148CB7Eb4463524FEc27fbD);

  uint256 internal constant DAI_PORTAL_CUT = 0.5 ether;
  uint256 internal constant RELEASE_TIP = 1e18;
  uint256 internal constant ESCROW_TIP = 2e18;

  bytes32 internal constant RECIPIENT_COMMITMENT = keccak256("sky-fork-recipient");
  address internal constant PAYOUT_RECIPIENT = address(0xBEEF);
  address internal constant RELAYER = address(0xCAFE);

  bool internal live;

  OxidePortal internal daiPortal;
  OxidePortal internal sUsdsPortal;
  PlainWithdrawalExecutor internal daiExecutor;
  SkyWithdrawalExecutor internal skyExecutor;
  SkyEscrowFactory internal escrowFactory;

  function setUp() public virtual override(OxidePortalBase) {
    string memory rpc = vm.envOr("MAINNET_FORK_RPC_URL", string(""));
    if (bytes(rpc).length == 0) {
      console2.log("MAINNET_FORK_RPC_URL is not set, so the Sky fork test is skipped.");
      console2.log("The checked-in allocs fixture does not hold the Sky contracts.");
      return;
    }
    live = true;

    vm.createSelectFork(rpc, FORK_BLOCK);
    super.setUp();

    daiPortal = _newPortal(address(DAI), DAI_PORTAL_CUT);
    _initializeAndRegister(daiPortal, L2_PORTAL);
    sUsdsPortal = _newPortal(address(SUSDS), 0);
    _initializeAndRegister(sUsdsPortal, SUSDS_L2_PORTAL);

    daiExecutor = new PlainWithdrawalExecutor(address(daiPortal));
    skyExecutor = new SkyWithdrawalExecutor(sUsdsPortal, _route());
    escrowFactory = new SkyEscrowFactory(_route(), daiPortal, sUsdsPortal, skyExecutor);
  }

  function _requireFork() internal {
    if (!live) {
      vm.skip(true, "MAINNET_FORK_RPC_URL is not set");
    }
  }

  function _route() internal pure returns (SkyRoute memory) {
    return SkyRoute({dai: DAI, usds: USDS, sUsds: SUSDS, daiUsds: DAI_USDS});
  }

  function _args(uint8 _escrowRoute) internal pure returns (SkyEscrow.Args memory) {
    return SkyEscrow.Args({
      route: _escrowRoute,
      recipientCommitment: RECIPIENT_COMMITMENT,
      recoveryCommitment: RecoveryCommitmentLib.deriveRecoveryCommitment(keccak256("sky-fork-salt"), address(0xA11CE)),
      relayerTip: ESCROW_TIP,
      nonce: keccak256("sky-fork-nonce")
    });
  }

  function _acquireShares(address _to, uint256 _daiAmount) internal returns (uint256 shares) {
    address buyer = makeAddr("shareBuyer");
    deal(address(DAI), buyer, _daiAmount);
    vm.startPrank(buyer);
    DAI.forceApprove(address(DAI_USDS), _daiAmount);
    DAI_USDS.daiToUsds(buyer, _daiAmount);
    USDS.forceApprove(address(SUSDS), _daiAmount);
    shares = SUSDS.deposit(_daiAmount, _to);
    vm.stopPrank();
  }
}

contract SkySavingsForkTest is SkySavingsForkBase {
  function test_GivenMainnet_ThenTheSkyAddressesAreWhatWeExpect() external {
    _requireFork();
    assertEq(IERC20Metadata(address(DAI)).symbol(), "DAI", "the dai address is wrong");
    assertEq(IERC20Metadata(address(USDS)).symbol(), "USDS", "the usds address is wrong");
    assertEq(IERC20Metadata(address(SUSDS)).symbol(), "sUSDS", "the susds address is wrong");
    assertEq(SUSDS.asset(), address(USDS), "susds does not hold usds");
    assertEq(IDaiUsdsView(address(DAI_USDS)).dai(), address(DAI), "the converter does not hold dai");
    assertEq(IDaiUsdsView(address(DAI_USDS)).usds(), address(USDS), "the converter does not hold usds");
    assertGe(SUSDS.convertToAssets(1e18), 1e18, "the susds share price never drops under one");
  }

  function test_GivenRealShares_WhenReleasedThroughTheSkyExecutor_ThenTheRecipientIsPaidInDai() external {
    _requireFork();
    uint256 shares = _acquireShares(address(sUsdsPortal), 1000e18);
    uint256 assets = SUSDS.previewRedeem(shares);
    IOxidePortal.WithdrawArgs memory args = _withdrawArgs(
      sUsdsPortal,
      address(skyExecutor),
      shares,
      abi.encode(PAYOUT_RECIPIENT, RELEASE_TIP),
      abi.encode(RELAYER, address(0))
    );

    vm.prank(RELAYER);
    uint256 before = gasleft();
    sUsdsPortal.withdraw(args);
    console2.log("fork: sUSDS portal withdraw through SkyWithdrawalExecutor, gas:", before - gasleft());

    assertEq(DAI.balanceOf(RELAYER), RELEASE_TIP);
    assertEq(DAI.balanceOf(PAYOUT_RECIPIENT), assets - RELEASE_TIP);
    assertEq(SUSDS.balanceOf(address(skyExecutor)), 0);
    assertEq(USDS.balanceOf(address(skyExecutor)), 0);
  }

  function test_GivenAStake_WhenTheReleaseAndTheRunLand_ThenTheSUsdsPortalEscrowsRealShares() external {
    _requireFork();
    SkyEscrow.Args memory args = _args(0);
    address escrow = escrowFactory.predictEscrowAddress(args);
    uint256 amount = 1000e18;
    deal(address(DAI), address(daiPortal), amount);

    IOxidePortal.WithdrawArgs memory release = _withdrawArgs(
      daiPortal, address(daiExecutor), amount, abi.encode(escrow, RELEASE_TIP), abi.encode(RELAYER, address(0))
    );
    vm.prank(RELAYER);
    uint256 before = gasleft();
    daiPortal.withdraw(release);
    console2.log("fork: stake release, a plain DAI withdraw, gas:", before - gasleft());

    uint256 escrowed = amount - DAI_PORTAL_CUT - RELEASE_TIP;
    uint256 expectedShares = SUSDS.previewDeposit(escrowed - ESCROW_TIP);
    vm.expectEmit(true, true, false, true, address(SUSDS));
    emit ISUsds.Referral(2014, escrow, escrowed - ESCROW_TIP, expectedShares);
    vm.prank(RELAYER);
    before = gasleft();
    escrowFactory.deployAndExecute(args);
    console2.log("fork: stake run, deploy and DAI to sUSDS deposit, gas:", before - gasleft());

    assertEq(SUSDS.balanceOf(address(sUsdsPortal)), expectedShares, "the sUSDS portal escrows the shares");
    assertEq(DAI.balanceOf(RELAYER), RELEASE_TIP + ESCROW_TIP);
    assertEq(DAI.balanceOf(escrow), 0);
    assertEq(USDS.balanceOf(escrow), 0);
    assertApproxEqRel(SUSDS.convertToAssets(expectedShares), escrowed - ESCROW_TIP, 1e12);
  }

  function test_GivenAnUnstake_WhenTheReleaseAndTheRunLand_ThenTheDaiPortalEscrowsTheDai() external {
    _requireFork();
    SkyEscrow.Args memory args = _args(1);
    address escrow = escrowFactory.predictEscrowAddress(args);
    uint256 shares = _acquireShares(address(sUsdsPortal), 1000e18);
    uint256 assets = SUSDS.previewRedeem(shares);

    IOxidePortal.WithdrawArgs memory release = _withdrawArgs(
      sUsdsPortal, address(skyExecutor), shares, abi.encode(escrow, RELEASE_TIP), abi.encode(RELAYER, address(0))
    );
    vm.prank(RELAYER);
    uint256 before = gasleft();
    sUsdsPortal.withdraw(release);
    console2.log("fork: unstake release, sUSDS to DAI through the Sky executor, gas:", before - gasleft());
    assertEq(DAI.balanceOf(escrow), assets - RELEASE_TIP);

    vm.prank(RELAYER);
    before = gasleft();
    escrowFactory.deployAndExecute(args);
    console2.log("fork: unstake run, deploy and DAI portal deposit, gas:", before - gasleft());

    assertEq(DAI.balanceOf(address(daiPortal)), assets - RELEASE_TIP - ESCROW_TIP - DAI_PORTAL_CUT);
    assertEq(DAI.balanceOf(RELAYER), RELEASE_TIP + ESCROW_TIP);
    assertEq(DAI.balanceOf(FPC_FUNDER), DAI_PORTAL_CUT);
  }

  function test_GivenSharesInAnUnstakeEscrow_WhenRun_ThenTheRealVaultRedeemsThem() external {
    _requireFork();
    SkyEscrow.Args memory args = _args(1);
    address escrow = escrowFactory.predictEscrowAddress(args);
    uint256 shares = _acquireShares(escrow, 1000e18);
    uint256 assets = SUSDS.previewRedeem(shares);

    vm.prank(RELAYER);
    uint256 before = gasleft();
    escrowFactory.deployAndExecute(args);
    console2.log("fork: unstake run that redeems shares first, gas:", before - gasleft());

    assertEq(SUSDS.balanceOf(escrow), 0);
    assertEq(DAI.balanceOf(address(daiPortal)), assets - ESCROW_TIP - DAI_PORTAL_CUT);
  }
}

contract SkyEscrowSubsidyForkTest is SkySavingsForkBase {
  uint256 internal constant ESCROWED = 1000e18;
  uint256 internal constant SUBSIDY_TIP = 0.01e18;
  uint128 internal constant TARGET_PROFIT = 0.1e18;
  uint128 internal constant MAX_SUBSIDY = 1000e18;
  uint128 internal constant MIN_CREDITED = 1e18;
  uint256 internal constant POT_FUNDING = 10_000e18;
  uint256 internal constant RELAYER_FUNDING = 1e18;
  uint256 internal constant DRIP_WARP = 12;
  uint256 internal constant UNDERPAY_TOLERANCE = 2000;

  struct Scenario {
    SkyEscrow.Args args;
    address escrow;
    uint256 ceiling;
    bool escrowHeldDai;
    bool redeems;
  }

  struct ModelRefund {
    uint256 escrowDai;
    uint256 executorDai;
    uint256 routeBase;
    uint256 stake;
    uint256 redeem;
    uint256 drip;
    uint256 total;
  }

  OperationExecutor internal executor;
  SkyEscrowSubsidy internal subsidy;
  uint256 internal daiWeiPerEth;
  uint256 internal subsidyNonceCount;

  Scenario internal stake;
  Scenario internal unstakeDai;
  Scenario internal unstakeShares;
  Scenario internal unstakeSharesAndDai;
  Scenario internal deployedStake;
  Scenario internal deployedUnstake;

  function setUp() public override {
    super.setUp();
    if (live) {
      _setUpSubsidy();
    }
  }

  function test_GivenRealSky_WhenAStakeIsRelayed_ThenItIsPricedAtTheTransactionGas() external {
    _requireFork();
    vm.warp(block.timestamp + DRIP_WARP);
    _relayAndCheck("fork: subsidy, stake, sUSDS drips", stake, true);
  }

  function test_GivenRealSky_WhenAStakeIsRelayedWithoutADrip_ThenItIsPricedAtTheTransactionGas() external {
    _requireFork();
    _relayAndCheck("fork: subsidy, stake, sUSDS does not drip", stake, false);
  }

  function test_GivenRealSky_WhenAnUnstakeHoldingDaiIsRelayed_ThenItIsPricedAtTheTransactionGas() external {
    _requireFork();
    vm.warp(block.timestamp + DRIP_WARP);
    _relayAndCheck("fork: subsidy, unstake holding DAI", unstakeDai, false);
  }

  function test_GivenRealSky_WhenAnUnstakeHoldingOnlySharesIsRelayed_ThenItIsPricedAtTheTransactionGas() external {
    _requireFork();
    vm.warp(block.timestamp + DRIP_WARP);
    _relayAndCheck("fork: subsidy, unstake holding only shares, sUSDS drips", unstakeShares, true);
  }

  function test_GivenRealSky_WhenAnUnstakeHoldingSharesAndDaiIsRelayed_ThenItIsPricedAtTheTransactionGas() external {
    _requireFork();
    vm.warp(block.timestamp + DRIP_WARP);
    _relayAndCheck("fork: subsidy, unstake holding shares and DAI, sUSDS drips", unstakeSharesAndDai, true);
  }

  function test_GivenRealSky_WhenAStakeToADeployedEscrowIsRelayed_ThenItIsPricedAtTheTransactionGas() external {
    _requireFork();
    vm.warp(block.timestamp + DRIP_WARP);
    _relayAndCheck("fork: subsidy, stake, escrow already deployed, sUSDS drips", deployedStake, true);
  }

  function test_GivenRealSky_WhenAnUnstakeFromADeployedEscrowIsRelayed_ThenItIsPricedAtTheTransactionGas() external {
    _requireFork();
    vm.warp(block.timestamp + DRIP_WARP);
    _relayAndCheck("fork: subsidy, unstake holding DAI, escrow already deployed", deployedUnstake, false);
  }

  function test_GivenRealSky_WhenTheGasPriceIsAboveTheCap_ThenTheSubsidyUsesTheCappedPrice() external {
    _requireFork();
    vm.warp(block.timestamp + DRIP_WARP);
    vm.txGasPrice(block.basefee + OxideConstants.MAX_PRIORITY_FEE_WEI + 10 gwei);
    _relayAndCheck("fork: subsidy, unstake holding DAI, gas price above the cap", unstakeDai, false);
  }

  function test_GivenRealSky_WhenAReleaseLands_ThenItUsesMoreGasThanBundlingItWithTheRunCanSave() external {
    _requireFork();
    uint256 bundleSaving =
      withdrawalSubsidy.WITHDRAWAL_TX_GAS() + subsidy.TX_INTRINSIC_GAS() + subsidy.RESTORED_ZERO_SLOT_REFUND()
      - subsidy.CLEARED_SLOT_REFUND();

    SkyEscrow.Args memory stakeArgs = _args(SKY_ROUTE_STAKE);
    deal(address(DAI), address(daiPortal), ESCROWED);
    IOxidePortal.WithdrawArgs memory stakeRelease = _withdrawArgs(
      daiPortal,
      address(daiExecutor),
      ESCROWED,
      abi.encode(escrowFactory.predictEscrowAddress(stakeArgs), RELEASE_TIP),
      abi.encode(RELAYER, address(0))
    );
    vm.prank(RELAYER);
    uint256 before = gasleft();
    daiPortal.withdraw(stakeRelease);
    _checkRelease("fork: stake release, a plain DAI withdraw", before - gasleft(), bundleSaving);

    SkyEscrow.Args memory unstakeArgs = _args(SKY_ROUTE_UNSTAKE);
    IOxidePortal.WithdrawArgs memory unstakeRelease = _withdrawArgs(
      sUsdsPortal,
      address(skyExecutor),
      _acquireShares(address(sUsdsPortal), ESCROWED),
      abi.encode(escrowFactory.predictEscrowAddress(unstakeArgs), RELEASE_TIP),
      abi.encode(RELAYER, address(0))
    );
    vm.prank(RELAYER);
    before = gasleft();
    sUsdsPortal.withdraw(unstakeRelease);
    _checkRelease("fork: unstake release, sUSDS to DAI through the Sky executor", before - gasleft(), bundleSaving);
  }

  function _checkRelease(string memory _label, uint256 _gasUsed, uint256 _bundleSaving) internal view {
    console2.log(_label);
    console2.log("fork:   gas of the withdraw call", _gasUsed);
    console2.log("fork:   WITHDRAWAL_TX_GAS", withdrawalSubsidy.WITHDRAWAL_TX_GAS());
    console2.log("fork:   modeled gas plus the most that a bundle saves", _bundleSaving);
    assertGt(_gasUsed, _bundleSaving, "a release bundled with the run can farm the two subsidies");
  }

  function _setUpSubsidy() internal {
    vm.txGasPrice(block.basefee);
    (, int256 usdPerEth,, uint256 updatedAt,) = ethUsdFeed.latestRoundData();
    assertEq(updatedAt, block.timestamp, "the feed must be fresh at the fork timestamp");
    daiWeiPerEth = Math.mulDiv(SafeCast.toUint256(usdPerEth), 1e18, 10 ** ethUsdFeed.decimals());

    executor = new OperationExecutor();
    subsidy = new SkyEscrowSubsidy(OWNER, escrowFactory, address(executor), ethUsdFeed);
    vm.prank(OWNER);
    subsidy.setConfig(TARGET_PROFIT, MAX_SUBSIDY, MIN_CREDITED);
    deal(address(DAI), address(subsidy), POT_FUNDING);
    deal(address(DAI), RELAYER, RELAYER_FUNDING);

    _warmUp(_newScenario(SKY_ROUTE_STAKE, true, false, false));
    _warmUp(_newScenario(SKY_ROUTE_UNSTAKE, true, false, false));
    _warmUp(_newScenario(SKY_ROUTE_UNSTAKE, false, true, false));

    stake = _newScenario(SKY_ROUTE_STAKE, true, false, false);
    unstakeDai = _newScenario(SKY_ROUTE_UNSTAKE, true, false, false);
    unstakeShares = _newScenario(SKY_ROUTE_UNSTAKE, false, true, false);
    unstakeSharesAndDai = _newScenario(SKY_ROUTE_UNSTAKE, true, true, false);
    deployedStake = _newScenario(SKY_ROUTE_STAKE, true, false, true);
    deployedUnstake = _newScenario(SKY_ROUTE_UNSTAKE, true, false, true);
    assertEq(SUSDS.rho(), block.timestamp, "the warm-up must leave sUSDS dripped at the fork timestamp");
  }

  function _relayAndCheck(string memory _label, Scenario storage _scenario, bool _drips) internal {
    bytes memory outer = SkyRelayerTransaction.executeCall(address(subsidy), _scenario.args, IPayoutToken(address(DAI)));
    SkyRelayerTransaction.Receipt memory receipt = SkyRelayerTransaction.send(RELAYER, address(executor), outer);

    ModelRefund memory model = _modelRefund(_scenario, _drips);
    uint256 gasPrice = Math.min(tx.gasprice, block.basefee + OxideConstants.MAX_PRIORITY_FEE_WEI);
    _log(_label, _scenario, receipt, model, gasPrice, outer);

    if (_scenario.args.route == SKY_ROUTE_STAKE || _scenario.redeems) {
      assertEq(SUSDS.rho(), block.timestamp, "a run that touches sUSDS leaves it dripped");
    }
    assertEq(receipt.tip, SUBSIDY_TIP, "the subsidy collects the escrow tip");
    assertGt(receipt.pricedGas, 0, "the run is eligible, so the subsidy prices it");
    assertLe(receipt.pricedGas, receipt.txGas, "the subsidy priced more gas than the transaction used: it farms");
    assertGe(receipt.pricedGas + UNDERPAY_TOLERANCE, receipt.txGas, "the subsidy priced well below the transaction gas");
    assertLt(receipt.pricedGas, (_scenario.ceiling * 85) / 100, "the ceiling sits too close to the run");

    uint256 target = Math.mulDiv(receipt.pricedGas * gasPrice, daiWeiPerEth, 1e18) + SUBSIDY_TIP;
    assertEq(receipt.subsidy, target - SUBSIDY_TIP, "the subsidy pays the priced gas at the capped gas price");
    assertGt(receipt.subsidy, 0, "the subsidy pays the relayer");
    assertEq(DAI.balanceOf(RELAYER), RELAYER_FUNDING + receipt.tip + receipt.subsidy, "the relayer gets the payout");
    assertEq(DAI.balanceOf(address(subsidy)), POT_FUNDING - receipt.subsidy, "the pot pays the subsidy");
    assertEq(DAI.balanceOf(address(executor)), 0, "the executor keeps nothing");
  }

  function _modelRefund(Scenario storage _scenario, bool _drips) internal view returns (ModelRefund memory model) {
    model.escrowDai = _scenario.escrowHeldDai ? subsidy.CLEARED_SLOT_REFUND() : subsidy.RESTORED_ZERO_SLOT_REFUND();
    model.executorDai = subsidy.RESTORED_ZERO_SLOT_REFUND();
    model.routeBase = subsidy.RESTORED_ZERO_SLOT_REFUND();
    if (_scenario.args.route == SKY_ROUTE_STAKE) {
      model.stake =
        subsidy.STAKE_RESTORED_ZERO_SLOTS() * subsidy.RESTORED_ZERO_SLOT_REFUND() + subsidy.RESTORED_SLOT_REFUND();
    }
    if (_scenario.redeems) {
      model.redeem =
        subsidy.CLEARED_SLOT_REFUND() + subsidy.REDEEM_RESTORED_ZERO_SLOTS() * subsidy.RESTORED_ZERO_SLOT_REFUND();
    }
    if (_drips) {
      model.drip = subsidy.RESTORED_ZERO_SLOT_REFUND();
    }
    model.total = model.escrowDai + model.executorDai + model.routeBase + model.stake + model.redeem + model.drip;
  }

  function _log(
    string memory _label,
    Scenario storage _scenario,
    SkyRelayerTransaction.Receipt memory _receipt,
    ModelRefund memory _model,
    uint256 _gasPrice,
    bytes memory _outer
  ) internal view {
    console2.log(_label);
    console2.log("fork:   txGas", _receipt.txGas);
    console2.log("fork:   pricedGas", _receipt.pricedGas);
    console2.log("fork:   txGas - pricedGas", int256(_receipt.txGas) - int256(_receipt.pricedGas));
    console2.log("fork:   ceiling", _scenario.ceiling);
    console2.log("fork:   ceiling - pricedGas", int256(_scenario.ceiling) - int256(_receipt.pricedGas));
    console2.log("fork:   EVM gasTotalUsed of the call", _receipt.gasTotalUsed);
    console2.log("fork:   EVM gasRefunded, the refund counter", _receipt.refunded);
    console2.log("fork:   model refund sum, before the gross / 5 cap", _model.total);
    console2.log("fork:   EVM refund - model refund", int256(_receipt.refunded) - int256(_model.total));
    console2.log("fork:   EVM refund applied, after the total / 5 cap", _appliedRefund(_receipt, _outer));
    console2.log("fork:   model refund applied, after the gross / 5 cap", _appliedModelRefund(_receipt, _model));
    console2.log("fork:     model, escrow DAI slot", _model.escrowDai);
    console2.log("fork:     model, executor DAI slot", _model.executorDai);
    console2.log("fork:     model, one restored zero slot on every route", _model.routeBase);
    console2.log("fork:     model, stake restored zero slots", _model.stake);
    console2.log("fork:     model, redeem cleared share slot and restored zero slots", _model.redeem);
    console2.log("fork:     model, sUSDS drip restored zero slot", _model.drip);
    console2.log("fork:   gas price used, wei", _gasPrice);
    console2.log("fork:   tip", _receipt.tip);
    console2.log("fork:   subsidy", _receipt.subsidy);
  }

  function _appliedRefund(SkyRelayerTransaction.Receipt memory _receipt, bytes memory _outer)
    internal
    pure
    returns (uint256)
  {
    return SkyRelayerTransaction.TX_INTRINSIC_GAS + SkyRelayerTransaction.calldataGas(_outer) + _receipt.gasTotalUsed
      - _receipt.txGas;
  }

  function _appliedModelRefund(SkyRelayerTransaction.Receipt memory _receipt, ModelRefund memory _model)
    internal
    pure
    returns (uint256)
  {
    if ((_receipt.pricedGas + _model.total) / 5 >= _model.total) {
      return _model.total;
    }
    return (_receipt.pricedGas * 5) / 4 - _receipt.pricedGas;
  }

  function _warmUp(Scenario memory _scenario) internal {
    escrowFactory.deployAndExecute(_scenario.args);
  }

  function _newScenario(uint8 _escrowRoute, bool _withDai, bool _withShares, bool _deploy)
    internal
    returns (Scenario memory scenario)
  {
    scenario.args = _args(_escrowRoute);
    scenario.args.relayerTip = SUBSIDY_TIP;
    scenario.args.nonce = keccak256(abi.encode("sky-fork-subsidy-nonce", subsidyNonceCount++));
    scenario.escrow = escrowFactory.predictEscrowAddress(scenario.args);
    scenario.escrowHeldDai = _escrowRoute == SKY_ROUTE_STAKE || _withDai;
    scenario.redeems = _withShares;
    scenario.ceiling =
      _escrowRoute == SKY_ROUTE_STAKE ? subsidy.PRICED_TX_GAS_STAKE_CEILING() : subsidy.PRICED_TX_GAS_UNSTAKE_CEILING();
    if (_withShares) {
      scenario.ceiling += subsidy.PRICED_TX_GAS_REDEEM_HOP();
    }
    if (_deploy) {
      escrowFactory.deploy(scenario.args);
    } else {
      scenario.ceiling += subsidy.PRICED_TX_GAS_DEPLOY_ALLOWANCE();
    }
    if (_withDai) {
      deal(address(DAI), scenario.escrow, ESCROWED);
    }
    if (_withShares) {
      _acquireShares(scenario.escrow, ESCROWED);
    }
  }
}
