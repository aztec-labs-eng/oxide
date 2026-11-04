// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {stdError} from "forge-std/StdError.sol";
import {TestERC20} from "@aztec/mock/TestERC20.sol";
import {IExecutor} from "@core/interfaces/IExecutor.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {Errors as CoreErrors} from "@core/lib/Errors.sol";
import {Errors} from "@periphery/Errors.sol";
import {PlainWithdrawalExecutor, LITE_PSM_USDC} from "@periphery/PlainWithdrawalExecutor.sol";
import {PlainWithdrawalSubsidy} from "@periphery/PlainWithdrawalSubsidy.sol";
import {RecoveryAuthLib} from "@periphery/RecoveryAuthLib.sol";
import {DAI, USDC, USDT, THREE_POOL, MAINNET_CHAIN_ID} from "@periphery/ThreePoolLib.sol";
import {IMakerPsm} from "@periphery/interfaces/IMakerPsm.sol";
import {MintableToken} from "@test/mocks/MintableToken.sol";
import {MockBlocklistToken} from "@test/mocks/MockBlocklistToken.sol";
import {MockCurve3Pool} from "@test/mocks/MockCurve3Pool.sol";
import {MockMakerPsm} from "@test/mocks/MockMakerPsm.sol";
import {PlainWithdrawalExecutorHelpers} from "@test/periphery/PlainWithdrawalExecutorTestBase.sol";

contract PlainWithdrawalExecutorStablecoinTest is PlainWithdrawalExecutorHelpers {
  uint256 internal constant AMOUNT = 2500e18;
  uint256 internal constant FEE = 3e18;
  uint256 internal constant TIP = 25e18;
  uint256 internal constant PROVER_TIP = 100e18;
  uint256 internal constant SWAPPED = AMOUNT - FEE - TIP;
  uint256 internal constant DUST = 456_789_012_345;

  uint256 internal constant WAD = 1e18;
  uint256 internal constant TO_18 = 1e12;
  uint256 internal constant USDC_OUT = SWAPPED / TO_18;
  uint256 internal constant TOUT = 1e15;
  uint256 internal constant HALTED = type(uint256).max;
  uint256 internal constant USDT_RATE = 0.998e6;
  uint256 internal constant USDT_OUT = (SWAPPED * USDT_RATE) / WAD;
  uint256 internal constant USDT_LOW_RATE = 0.98e6;
  uint256 internal constant USDT_SLIPPAGE_BOUND = (SWAPPED * 9900) / 10_000 / TO_18;

  uint256 internal constant SEPOLIA_CHAIN_ID = 11_155_111;
  uint256 internal constant OTHER_KEY = 0xBAD;
  uint256 internal constant SUBSIDY_GAS_PRICE = 10 gwei;

  TestERC20 internal dai;
  MockBlocklistToken internal usdc;
  MintableToken internal usdt;
  MockMakerPsm internal psm;
  MockCurve3Pool internal threePool;
  PlainWithdrawalExecutor internal executor;
  PlainWithdrawalSubsidy internal subsidy;

  address internal relayer = makeAddr("relayer");
  address internal alice = makeAddr("alice");
  address internal feeBeneficiary = makeAddr("fee-beneficiary");
  address internal recoveryRecipient = makeAddr("recovery-recipient");
  uint256 internal deadline;

  function setUp() public override {
    vm.chainId(MAINNET_CHAIN_ID);
    super.setUp();
    _registerSigner();

    dai = underlying;
    vm.etch(address(USDC), address(new MockBlocklistToken("USD Coin", "USDC", 6)).code);
    vm.etch(address(USDT), address(new MintableToken("Tether USD", "USDT", 6)).code);
    vm.etch(address(LITE_PSM_USDC), address(new MockMakerPsm(address(dai), address(USDC), 6)).code);
    vm.etch(address(THREE_POOL), address(new MockCurve3Pool()).code);
    usdc = MockBlocklistToken(address(USDC));
    usdt = MintableToken(address(USDT));
    psm = MockMakerPsm(address(LITE_PSM_USDC));
    threePool = MockCurve3Pool(address(THREE_POOL));
    threePool.setCoins(address(dai), address(usdc), address(usdt));
    threePool.setRate(address(usdt), USDT_RATE);
    usdc.mint(address(psm), 1_000_000e6);
    usdt.mint(address(threePool), 1_000_000e6);

    executor = new PlainWithdrawalExecutor(address(portal), FEE, feeBeneficiary, OWNER, ethUsdFeed);
    subsidy = executor.SUBSIDY();
    deadline = block.timestamp + 1 days;
  }

  function test_GivenTheDaiPayload_WhenRelayed_ThenTheRecipientGetsTheDai() external {
    _relay(_daiPayload(alice, TIP), AMOUNT);

    assertEq(dai.balanceOf(alice), SWAPPED);
    _assertFeeAndTipPaid();
    _assertNothingSticks();
  }

  function test_GivenTheUsdcPayload_WhenRelayed_ThenTheRecipientGetsThePsmUsdcAndTheRelayerTheDaiDust() external {
    _relay(_stablecoinPayload(alice, TIP, address(USDC), USDC_OUT), AMOUNT + DUST);

    assertEq(usdc.balanceOf(alice), USDC_OUT);
    assertEq(dai.balanceOf(alice), 0);
    assertEq(dai.balanceOf(address(psm)), USDC_OUT * TO_18);
    assertEq(dai.balanceOf(feeBeneficiary), FEE);
    assertEq(dai.balanceOf(relayer), TIP + DUST);
    _assertNothingSticks();
  }

  function test_GivenNoTipRecipient_WhenTheUsdcPayloadIsRelayed_ThenTheDaiDustStaysInTheExecutor() external {
    IOxidePortal.WithdrawArgs memory args =
      _relayedArgs(portal, executor, AMOUNT + DUST, 0, _stablecoinPayload(alice, 0, address(USDC), 0), address(0));
    dai.mint(address(portal), AMOUNT + DUST);

    vm.prank(alice);
    portal.withdraw(args);

    assertEq(usdc.balanceOf(alice), (AMOUNT - FEE) / TO_18);
    assertEq(dai.balanceOf(alice), 0);
    assertEq(dai.balanceOf(address(executor)), DUST);
    assertEq(dai.allowance(address(executor), address(psm)), 0);
  }

  function test_GivenThePsmChargesAFee_WhenTheUsdcPayloadIsRelayed_ThenTheRecipientGetsTheUsdcThatTheDaiBuys()
    external
  {
    psm.setTout(TOUT);
    uint256 gemAmt = (SWAPPED * WAD) / (TO_18 * (WAD + TOUT));
    uint256 daiIn = gemAmt * TO_18 + (gemAmt * TO_18 * TOUT) / WAD;

    _relay(_stablecoinPayload(alice, TIP, address(USDC), gemAmt), AMOUNT);

    assertEq(usdc.balanceOf(alice), gemAmt);
    assertEq(dai.balanceOf(alice), 0);
    assertEq(dai.balanceOf(address(psm)), daiIn);
    assertEq(dai.balanceOf(feeBeneficiary), FEE);
    assertEq(dai.balanceOf(relayer), TIP + SWAPPED - daiIn);
    _assertNothingSticks();
  }

  function test_GivenTheUsdtPayload_WhenRelayed_ThenTheRecipientGetsThe3poolUsdt() external {
    _relay(_stablecoinPayload(alice, TIP, address(USDT), USDT_OUT), AMOUNT);

    assertEq(usdt.balanceOf(alice), USDT_OUT);
    assertEq(dai.balanceOf(alice), 0);
    assertEq(threePool.callCount(), 1);
    assertEq(threePool.lastI(), 0);
    assertEq(threePool.lastJ(), 2);
    assertEq(threePool.lastDx(), SWAPPED);
    assertEq(threePool.lastMinDy(), USDT_OUT);
    _assertFeeAndTipPaid();
    _assertNothingSticks();
  }

  function test_GivenUsdtAlreadyInTheExecutor_WhenRelayed_ThenOnlyTheSwapOutputIsPaid() external {
    uint256 donation = 123e6;
    usdt.mint(address(executor), donation);

    _relay(_stablecoinPayload(alice, TIP, address(USDT), USDT_OUT), AMOUNT);

    assertEq(usdt.balanceOf(alice), USDT_OUT);
    assertEq(usdt.balanceOf(address(executor)), donation);
  }

  function test_GivenAUsdtMinOutBelowTheSlippageBound_WhenRelayed_ThenThe3poolMinimumIsTheBound() external {
    _relay(_stablecoinPayload(alice, TIP, address(USDT), 0), AMOUNT);

    assertEq(threePool.lastMinDy(), USDT_SLIPPAGE_BOUND);
    assertEq(usdt.balanceOf(alice), USDT_OUT);
  }

  function test_GivenEachRoute_WhenRelayed_ThenTheTipRecipientGetsTheTipAndTheSubsidy() external {
    _priceTheSubsidy();
    bytes[3] memory payloads = [
      _daiPayload(alice, TIP),
      _stablecoinPayload(alice, TIP, address(USDC), 0),
      _stablecoinPayload(alice, TIP, address(USDT), 0)
    ];
    for (uint256 i = 0; i < payloads.length; i++) {
      uint256 quoted = subsidy.quoteSubsidy(IExecutor.Flow.Withdrawal);
      assertGt(quoted, 0, "the subsidy must quote a payout");
      uint256 relayerBefore = dai.balanceOf(relayer);
      uint256 subsidyBefore = dai.balanceOf(address(subsidy));

      _relay(payloads[i], AMOUNT);

      assertEq(dai.balanceOf(relayer) - relayerBefore, TIP + quoted);
      assertEq(subsidyBefore - dai.balanceOf(address(subsidy)), quoted);
    }
    _assertNothingSticks();
  }

  function test_GivenAUserPayloadOfAnotherLength_WhenRelayed_ThenItRevertsAndTheWithdrawalStaysPending() external {
    bytes memory words =
      bytes.concat(_stablecoinPayload(alice, TIP, address(USDC), 0), _stablecoinPayload(alice, TIP, address(USDC), 0));
    uint256[10] memory lengths = [uint256(0), 20, 32, 63, 65, 96, 128, 159, 161, 192];
    for (uint256 i = 0; i < lengths.length; i++) {
      _assertRelayReverts(
        _withdrawalArgs(_prefix(words, lengths[i]), AMOUNT, 0),
        abi.encodeWithSelector(Errors.PlainWithdrawalExecutor__InvalidUserPayload.selector)
      );
    }
  }

  function test_GivenAnOutputTokenWordWithDirtyHighBits_WhenRelayed_ThenItReverts() external {
    bytes32 dirtyUsdc = bytes32(uint256(uint160(address(USDC))) | (uint256(1) << 160));
    bytes memory payload = abi.encode(alice, TIP, dirtyUsdc, uint256(0), _recoveryCommitment());

    _assertRelayReverts(
      _withdrawalArgs(payload, AMOUNT, 0),
      abi.encodeWithSelector(Errors.PlainWithdrawalExecutor__InvalidUserPayload.selector)
    );
  }

  function test_GivenAnOutputTokenOtherThanUsdcOrUsdt_WhenRelayed_ThenItReverts() external {
    address[4] memory tokens = [address(0), address(DAI), address(dai), makeAddr("other-token")];
    for (uint256 i = 0; i < tokens.length; i++) {
      _assertRelayReverts(
        _withdrawalArgs(_stablecoinPayload(alice, TIP, tokens[i], 0), AMOUNT, 0),
        abi.encodeWithSelector(Errors.PlainWithdrawalExecutor__UnsupportedOutputToken.selector, tokens[i])
      );
    }
  }

  function test_GivenAChainOtherThanMainnet_WhenAStablecoinPayloadIsRelayed_ThenItRevertsAndTheDaiPayloadPays()
    external
  {
    vm.chainId(SEPOLIA_CHAIN_ID);
    _assertRelayReverts(
      _withdrawalArgs(_stablecoinPayload(alice, TIP, address(USDC), 0), AMOUNT, 0),
      abi.encodeWithSelector(Errors.PlainWithdrawalExecutor__StablecoinPayoutOffMainnet.selector)
    );
    _assertRelayReverts(
      _withdrawalArgs(_stablecoinPayload(alice, TIP, address(USDT), 0), AMOUNT, 0),
      abi.encodeWithSelector(Errors.PlainWithdrawalExecutor__StablecoinPayoutOffMainnet.selector)
    );

    _relay(_daiPayload(alice, TIP), AMOUNT);

    assertEq(dai.balanceOf(alice), SWAPPED);
    assertEq(threePool.callCount(), 0);
  }

  function test_GivenAChainOtherThanMainnet_WhenAStablecoinWithdrawalIsRecovered_ThenTheRecipientGetsTheDai() external {
    vm.chainId(SEPOLIA_CHAIN_ID);
    IOxidePortal.WithdrawArgs memory args = _withdrawalArgs(_stablecoinPayload(alice, TIP, address(USDC), 0), AMOUNT, 0);
    _assertRelayReverts(
      args, abi.encodeWithSelector(Errors.PlainWithdrawalExecutor__StablecoinPayoutOffMainnet.selector)
    );

    _recover(executor, args, recoveryRecipient, deadline);

    _assertRecovered(args, AMOUNT - FEE);
  }

  function test_GivenAUsdcMinOutAboveThePsmOutput_WhenRelayed_ThenItReverts() external {
    _assertRelayReverts(
      _withdrawalArgs(_stablecoinPayload(alice, TIP, address(USDC), USDC_OUT + 1), AMOUNT, 0),
      abi.encodeWithSelector(Errors.PlainWithdrawalExecutor__InsufficientOutput.selector, USDC_OUT, USDC_OUT + 1)
    );
  }

  function test_GivenAUsdtMinOutAboveThe3poolOutput_WhenRelayed_ThenItReverts() external {
    _assertRelayReverts(
      _withdrawalArgs(_stablecoinPayload(alice, TIP, address(USDT), USDT_OUT + 1), AMOUNT, 0),
      bytes("Exchange resulted in fewer coins than expected")
    );
  }

  function test_GivenThePsmIsHalted_WhenTheUsdcPayloadIsRelayed_ThenItRevertsAndRecoverPaysTheDai() external {
    psm.setTout(HALTED);
    IOxidePortal.WithdrawArgs memory args = _withdrawalArgs(_stablecoinPayload(alice, TIP, address(USDC), 0), AMOUNT, 0);
    _assertRelayReverts(args, stdError.arithmeticError);

    _assertRecoverPaysTheDai(args);
  }

  function test_GivenThePsmBuyGemReverts_WhenTheUsdcPayloadIsRelayed_ThenItRevertsAndRecoverPaysTheDai() external {
    bytes memory halted = abi.encodeWithSignature("Halted()");
    vm.mockCallRevert(address(psm), abi.encodeWithSelector(IMakerPsm.buyGem.selector), halted);
    IOxidePortal.WithdrawArgs memory args = _withdrawalArgs(_stablecoinPayload(alice, TIP, address(USDC), 0), AMOUNT, 0);
    _assertRelayReverts(args, halted);

    _assertRecoverPaysTheDai(args);
  }

  function test_GivenThe3poolMissesTheMinOut_WhenTheUsdtPayloadIsRelayed_ThenItRevertsAndRecoverPaysTheDai() external {
    threePool.setRate(address(usdt), USDT_LOW_RATE);
    IOxidePortal.WithdrawArgs memory args = _withdrawalArgs(_stablecoinPayload(alice, TIP, address(USDT), 0), AMOUNT, 0);
    _assertRelayReverts(args, bytes("Exchange resulted in fewer coins than expected"));

    _assertRecoverPaysTheDai(args);
  }

  function test_GivenUsdcBlocksTheRecipient_WhenTheUsdcPayloadIsRelayed_ThenItRevertsAndRecoverPaysTheDai() external {
    usdc.setBlocked(alice, true);
    IOxidePortal.WithdrawArgs memory args = _withdrawalArgs(_stablecoinPayload(alice, TIP, address(USDC), 0), AMOUNT, 0);
    _assertRelayReverts(args, bytes("MockBlocklistToken: blocked"));

    _assertRecoverPaysTheDai(args);
  }

  function test_GivenAProverTip_WhenRecovered_ThenTheRecipientGetsTheRestAfterTheFeeWithNoTipOrSubsidy() external {
    _priceTheSubsidy();
    IOxidePortal.WithdrawArgs memory args =
      _withdrawalArgs(_stablecoinPayload(alice, TIP, address(USDC), 0), AMOUNT, PROVER_TIP);
    bytes memory signature = _recoverySignature(executor, args.withdrawalId, recoveryRecipient, deadline, RECOVERY_KEY);
    address account = _recoveryAccount();
    vm.expectCall(address(subsidy), abi.encodeWithSelector(PlainWithdrawalSubsidy.paySubsidy.selector), 0);

    vm.expectEmit(true, true, true, true, address(executor));
    emit PlainWithdrawalExecutor.Recovered(args.withdrawalId, recoveryRecipient, AMOUNT - PROVER_TIP - FEE);
    executor.recover(args, RECOVERY_SALT, account, signature, recoveryRecipient, deadline);

    _assertRecovered(args, AMOUNT - PROVER_TIP - FEE);
    assertEq(dai.balanceOf(address(portal)), PROVER_TIP);
  }

  function test_GivenAWrongSignatureSaltOrDeadline_WhenRecovered_ThenItReverts() external {
    IOxidePortal.WithdrawArgs memory args = _withdrawalArgs(_stablecoinPayload(alice, TIP, address(USDC), 0), AMOUNT, 0);
    IOxidePortal.WithdrawArgs memory other =
      _withdrawalArgs(_stablecoinPayload(alice, TIP, address(USDC), 0), AMOUNT, 0);
    bytes memory signature = _recoverySignature(executor, args.withdrawalId, recoveryRecipient, deadline, RECOVERY_KEY);
    bytes4 invalid = RecoveryAuthLib.RecoveryAuthLib__InvalidSignature.selector;
    address account = _recoveryAccount();

    bytes memory otherKey = _recoverySignature(executor, args.withdrawalId, recoveryRecipient, deadline, OTHER_KEY);
    vm.expectRevert(invalid);
    executor.recover(args, RECOVERY_SALT, account, otherKey, recoveryRecipient, deadline);
    vm.expectRevert(invalid);
    executor.recover(args, RECOVERY_SALT, account, signature, makeAddr("thief"), deadline);
    vm.expectRevert(invalid);
    executor.recover(other, RECOVERY_SALT, account, signature, recoveryRecipient, deadline);
    vm.expectRevert(RecoveryAuthLib.RecoveryAuthLib__RecoveryCommitmentMismatch.selector);
    executor.recover(args, keccak256("wrong-salt"), account, signature, recoveryRecipient, deadline);
    vm.expectRevert(RecoveryAuthLib.RecoveryAuthLib__RecoveryCommitmentMismatch.selector);
    executor.recover(args, RECOVERY_SALT, vm.addr(OTHER_KEY), otherKey, recoveryRecipient, deadline);
    vm.warp(deadline + 1);
    vm.expectRevert(abi.encodeWithSelector(RecoveryAuthLib.RecoveryAuthLib__RecoveryExpired.selector, deadline));
    executor.recover(args, RECOVERY_SALT, account, signature, recoveryRecipient, deadline);

    assertFalse(portal.$isWithdrawalSpent(args.withdrawalId));
    assertEq(dai.balanceOf(recoveryRecipient), 0);
  }

  function test_GivenARecoveredWithdrawal_WhenRecoveredAgain_ThenItReverts() external {
    IOxidePortal.WithdrawArgs memory args = _withdrawalArgs(_stablecoinPayload(alice, TIP, address(USDC), 0), AMOUNT, 0);
    _recover(executor, args, recoveryRecipient, deadline);
    bytes memory signature = _recoverySignature(executor, args.withdrawalId, recoveryRecipient, deadline, RECOVERY_KEY);

    vm.expectRevert(CoreErrors.OxidePortal__WithdrawalAlreadyClaimed.selector);
    executor.recover(args, RECOVERY_SALT, _recoveryAccount(), signature, recoveryRecipient, deadline);

    assertEq(dai.balanceOf(recoveryRecipient), AMOUNT - FEE);
  }

  function test_GivenARelayedWithdrawal_WhenRecovered_ThenItReverts() external {
    IOxidePortal.WithdrawArgs memory args = _relay(_stablecoinPayload(alice, TIP, address(USDC), 0), AMOUNT);
    bytes memory signature = _recoverySignature(executor, args.withdrawalId, recoveryRecipient, deadline, RECOVERY_KEY);

    vm.expectRevert(CoreErrors.OxidePortal__WithdrawalAlreadyClaimed.selector);
    executor.recover(args, RECOVERY_SALT, _recoveryAccount(), signature, recoveryRecipient, deadline);
  }

  function test_GivenTheDaiPayload_WhenRecovered_ThenItRevertsBecauseItHasNoRecoveryCommitment() external {
    IOxidePortal.WithdrawArgs memory args = _withdrawalArgs(_daiPayload(alice, TIP), AMOUNT, 0);
    bytes memory signature = _recoverySignature(executor, args.withdrawalId, recoveryRecipient, deadline, RECOVERY_KEY);

    vm.expectRevert(Errors.PlainWithdrawalExecutor__NoRecoveryCommitment.selector);
    executor.recover(args, RECOVERY_SALT, _recoveryAccount(), signature, recoveryRecipient, deadline);
  }

  function test_GivenAWithdrawalToAnotherExecutor_WhenRecovered_ThenItReverts() external {
    IOxidePortal.WithdrawArgs memory args = _relayedArgs(
      portal, plainWithdrawalExecutor, AMOUNT, 0, _stablecoinPayload(alice, TIP, address(USDC), 0), relayer
    );
    bytes memory signature = _recoverySignature(executor, args.withdrawalId, recoveryRecipient, deadline, RECOVERY_KEY);

    vm.expectRevert(Errors.PlainWithdrawalExecutor__NotThisExecutor.selector);
    executor.recover(args, RECOVERY_SALT, _recoveryAccount(), signature, recoveryRecipient, deadline);
  }

  function test_GivenAZeroRecoveryRecipient_WhenRecovered_ThenItReverts() external {
    IOxidePortal.WithdrawArgs memory args = _withdrawalArgs(_stablecoinPayload(alice, TIP, address(USDC), 0), AMOUNT, 0);
    bytes memory signature = _recoverySignature(executor, args.withdrawalId, address(0), deadline, RECOVERY_KEY);

    vm.expectRevert(Errors.PlainWithdrawalExecutor__ZeroRecoveryRecipient.selector);
    executor.recover(args, RECOVERY_SALT, _recoveryAccount(), signature, address(0), deadline);
  }

  function test_GivenARecover_WhenAnotherWithdrawalIsRelayedInTheSameTransaction_ThenItRunsItsRoute() external {
    _recover(
      executor,
      _withdrawalArgs(_stablecoinPayload(alice, TIP, address(USDC), 0), AMOUNT, 0),
      recoveryRecipient,
      deadline
    );

    _relay(_stablecoinPayload(alice, TIP, address(USDC), 0), AMOUNT);

    assertEq(dai.balanceOf(recoveryRecipient), AMOUNT - FEE);
    assertEq(usdc.balanceOf(alice), USDC_OUT);
    assertEq(dai.balanceOf(relayer), TIP);
    _assertNothingSticks();
  }

  function _assertRecoverPaysTheDai(IOxidePortal.WithdrawArgs memory _args) internal {
    bytes memory signature = _recoverySignature(executor, _args.withdrawalId, recoveryRecipient, deadline, RECOVERY_KEY);
    address account = _recoveryAccount();

    vm.expectEmit(true, true, true, true, address(executor));
    emit PlainWithdrawalExecutor.Recovered(_args.withdrawalId, recoveryRecipient, AMOUNT - FEE);
    vm.prank(makeAddr("anyone"));
    executor.recover(_args, RECOVERY_SALT, account, signature, recoveryRecipient, deadline);

    _assertRecovered(_args, AMOUNT - FEE);
  }

  function _assertRecovered(IOxidePortal.WithdrawArgs memory _args, uint256 _paid) internal view {
    assertTrue(portal.$isWithdrawalSpent(_args.withdrawalId));
    assertEq(dai.balanceOf(recoveryRecipient), _paid);
    assertEq(dai.balanceOf(feeBeneficiary), FEE);
    assertEq(dai.balanceOf(relayer), 0);
    assertEq(dai.balanceOf(alice), 0);
    assertEq(usdc.balanceOf(alice), 0);
    assertEq(usdt.balanceOf(alice), 0);
    _assertNothingSticks();
  }

  function _assertFeeAndTipPaid() internal view {
    assertEq(dai.balanceOf(feeBeneficiary), FEE);
    assertEq(dai.balanceOf(relayer), TIP);
  }

  function _assertNothingSticks() internal view {
    assertEq(dai.balanceOf(address(executor)), 0, "no DAI sticks");
    assertEq(usdc.balanceOf(address(executor)), 0, "no USDC sticks");
    assertEq(usdt.balanceOf(address(executor)), 0, "no USDT sticks");
    assertEq(dai.allowance(address(executor), address(psm)), 0, "no PSM allowance sticks");
    assertEq(dai.allowance(address(executor), address(threePool)), 0, "no 3pool allowance sticks");
  }

  function _priceTheSubsidy() internal {
    vm.prank(OWNER);
    subsidy.setFlowPricing(
      IExecutor.Flow.Withdrawal, PlainWithdrawalSubsidy.FlowPricing({startPriceWei: 0, maxSubsidy: 100 ether})
    );
    dai.mint(address(subsidy), 100 ether);
    vm.fee(SUBSIDY_GAS_PRICE);
    vm.txGasPrice(SUBSIDY_GAS_PRICE);
  }

  function _withdrawalArgs(bytes memory _userPayload, uint256 _amount, uint256 _proverTip)
    internal
    returns (IOxidePortal.WithdrawArgs memory args)
  {
    args = _relayedArgs(portal, executor, _amount, _proverTip, _userPayload, relayer);
    dai.mint(address(portal), _amount);
  }

  function _relay(bytes memory _userPayload, uint256 _amount) internal returns (IOxidePortal.WithdrawArgs memory args) {
    args = _withdrawalArgs(_userPayload, _amount, 0);
    vm.prank(relayer);
    portal.withdraw(args);
    assertTrue(portal.$isWithdrawalSpent(args.withdrawalId));
  }

  function _assertRelayReverts(IOxidePortal.WithdrawArgs memory _args, bytes memory _revertData) internal {
    uint256 portalBalance = dai.balanceOf(address(portal));

    vm.prank(relayer);
    vm.expectRevert(_revertData);
    portal.withdraw(_args);

    assertFalse(portal.$isWithdrawalSpent(_args.withdrawalId), "the withdrawal stays pending");
    assertEq(dai.balanceOf(address(portal)), portalBalance, "the portal keeps the funds");
  }

  function _prefix(bytes memory _data, uint256 _length) internal pure returns (bytes memory prefix) {
    prefix = new bytes(_length);
    for (uint256 i = 0; i < _length; i++) {
      prefix[i] = _data[i];
    }
  }
}
