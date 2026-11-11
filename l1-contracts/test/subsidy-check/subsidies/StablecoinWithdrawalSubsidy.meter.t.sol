// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Math} from "@oz/utils/math/Math.sol";
import {StablecoinWithdrawalSubsidy} from "@periphery/StablecoinWithdrawalSubsidy.sol";
import {Errors} from "@periphery/Errors.sol";
import {USDT, THREE_POOL} from "@periphery/ThreePoolLib.sol";
import {WETH, LITE_PSM_USDC_POCKET} from "@periphery/StablecoinWithdrawalExecutor.sol";
import {StablecoinWithdrawalSubsidySetup, SubsidyMath} from "@test/subsidy-check/subsidies/SubsidySetup.sol";
import {StablecoinWithdrawalSubsidyHarness} from "@test/subsidy-check/subsidies/SubsidyHarnesses.sol";
import {RelayerTransaction} from "@test/periphery/RelayerTransaction.sol";

contract StablecoinWithdrawalSubsidyMeterTest is StablecoinWithdrawalSubsidySetup {
  uint256 internal constant TX_INTRINSIC_GAS = 21_000;
  uint256 internal constant CLEARED_SLOT = 4800;
  uint256 internal constant RESTORED_ZERO_SLOT = 19_900;
  uint256 internal constant RESTORED_SLOT = 2800;
  uint256 internal constant NO_CEILING = type(uint128).max;
  uint256 internal constant CATEGORIES = 8;
  uint8 internal constant ROUTE_USDC = 0;
  uint8 internal constant ROUTE_USDT = 1;
  uint8 internal constant ROUTE_DAI = 2;
  uint256 internal constant ROUTES = 3;
  uint256 internal constant RECIPIENTS = 5;
  address internal constant RELAYER = address(0x9E1A);
  address internal constant RECIPIENT = address(0xBEEF);

  struct Relay {
    uint256 frameGas;
    uint256 calldataGas;
    uint256 headGas;
    bool startedEmpty;
    bool exitStartedEmpty;
    bool fresh;
  }

  function _relay(uint256 _frame, uint256 _calldata, uint256 _head, uint256 _category)
    internal
    pure
    returns (Relay memory r)
  {
    r.frameGas = bound(_frame, 0, 2 ** 24);
    r.calldataGas = bound(_calldata, 0, 2 ** 20);
    r.headGas = bound(_head, 0, 2 ** 20);
    r.startedEmpty = _category & 1 != 0;
    r.exitStartedEmpty = _category & 2 != 0;
    r.fresh = _category & 4 != 0;
  }

  function _gross(Relay memory _r) internal view returns (uint256 gross) {
    gross = _r.frameGas + TX_INTRINSIC_GAS + _r.calldataGas + _r.headGas + subsidy.EXIT_PATH_GAS();
    if (_r.fresh) gross += subsidy.FRESH_BALANCE_GAS();
  }

  function _protocolRefund(Relay memory _r) internal pure returns (uint256) {
    return
      (_r.startedEmpty ? RESTORED_ZERO_SLOT : RESTORED_SLOT)
        + (_r.exitStartedEmpty ? RESTORED_ZERO_SLOT : RESTORED_SLOT);
  }

  function _priced(Relay memory _r, uint256 _ceiling) internal returns (uint256) {
    token.set(address(subsidy), type(uint128).max, _r.fresh ? 0 : 1);
    StablecoinWithdrawalSubsidy.Meter memory meter;
    meter.frameGas = _r.frameGas;
    meter.calldataGas = _r.calldataGas;
    meter.executorHeadGas = _r.headGas;
    meter.executorStartedEmpty = _r.startedEmpty;
    meter.exitExecutorStartedEmpty = _r.exitStartedEmpty;
    meter.ceiling = _ceiling;
    return subsidy.exposedPricedGas(meter);
  }

  function testFuzz_GivenAnUnclippedRelay_ThenThePricedGasIsTheGrossGasLessTheProtocolRefunds(
    uint256 _frame,
    uint256 _calldata,
    uint256 _head
  ) external {
    for (uint256 category = 0; category < CATEGORIES; category++) {
      Relay memory r = _relay(_frame, _calldata, _head, category);
      uint256 gross = _gross(r);
      assertEq(
        _priced(r, NO_CEILING),
        gross - Math.min(_protocolRefund(r), gross / 5),
        "the priced gas is not the gross gas less the EIP-3529 refunds of the relay"
      );
    }
  }

  function test_GivenARefundAboveAFifthOfTheGross_ThenAFifthOfTheGrossIsSubtracted() external {
    for (uint256 category = 0; category < CATEGORIES; category++) {
      Relay memory r = _relay(0, 0, 0, category);
      uint256 gross = _gross(r);
      bool anyStartedEmpty = r.startedEmpty || r.exitStartedEmpty;
      assertEq(_protocolRefund(r) > gross / 5, anyStartedEmpty, "the case does not saturate the refund cap");
      if (anyStartedEmpty) {
        assertEq(_priced(r, NO_CEILING), gross - gross / 5, "a saturated refund is not capped at a fifth of the gross");
      }
    }
  }

  function test_GivenARefundAtAFifthOfTheGross_ThenTheRefundIsSubtractedWhole() external {
    Relay memory r = _relay(0, 0, 0, 3);
    uint256 refund = _protocolRefund(r);
    r.frameGas = 5 * refund - _gross(r);
    assertEq(_gross(r), 5 * refund, "the case is not at the refund cap");
    assertEq(_priced(r, NO_CEILING), 4 * refund, "at the cap the whole refund is subtracted");
    r.frameGas += 5;
    assertEq(_priced(r, NO_CEILING), 4 * refund + 5, "above the cap the whole refund is subtracted");
    r.frameGas -= 10;
    assertEq(_priced(r, NO_CEILING), 4 * refund - 4, "below the cap a fifth of the gross is subtracted");
  }

  function testFuzz_GivenSoundGasBounds_ThenThePricedGasIsAtMostTheChargedGas(
    uint256 _frame,
    uint256 _calldata,
    uint256 _head,
    uint256 _ceiling,
    uint256[3] memory _actual
  ) external {
    for (uint256 category = 0; category < CATEGORIES; category++) {
      Relay memory r = _relay(_frame, _calldata, _head, category);
      uint256 grossActual = _gross(r) + bound(_actual[0], 0, 2 ** 24);
      uint256 refundActual = bound(_actual[1], 0, _protocolRefund(r));
      uint256 calldataFloor = bound(_actual[2], 0, 2 ** 25);
      assertLe(
        _priced(r, bound(_ceiling, 0, 2 ** 24)),
        SubsidyMath.charged(grossActual, refundActual, calldataFloor),
        "the subsidy prices more gas than the transaction is charged: a self-relay farms it"
      );
    }
  }

  function testFuzz_GivenAnUnpricedRefund_ThenTheOverpricingIsAtMostThatRefund(
    uint256 _frame,
    uint256 _calldata,
    uint256 _head,
    uint256 _unpricedRefund
  ) external {
    uint256 unpricedRefund = bound(_unpricedRefund, 0, 2 ** 20);
    for (uint256 category = 0; category < CATEGORIES; category++) {
      Relay memory r = _relay(_frame, _calldata, _head, category);
      uint256 gross = _gross(r);
      assertLe(
        _priced(r, NO_CEILING),
        SubsidyMath.charged(gross, _protocolRefund(r) + unpricedRefund, 0) + unpricedRefund,
        "the overpricing is more than the refund that the meter does not price"
      );
    }
  }

  function test_GivenAnUnpricedRefund_ThenThePricedGasIsAboveTheChargedGas() external {
    Relay memory r = _relay(300_000, 0, 0, 0);
    uint256 gross = _gross(r);
    uint256 charged = SubsidyMath.charged(gross, _protocolRefund(r) + CLEARED_SLOT, 0);
    uint256 priced = _priced(r, NO_CEILING);
    assertGt(priced, charged, "the counterexample with an unpriced refund moved");
    assertEq(priced - charged, CLEARED_SLOT, "the overpricing is the unpriced refund");
  }

  function testFuzz_GivenACeiling_ThenThePricedGasIsAtMostTheCeilingPlusTheFreshBalanceGas(
    uint256 _frame,
    uint256 _calldata,
    uint256 _head,
    uint256 _ceiling
  ) external {
    uint256 ceiling = bound(_ceiling, 0, 2 ** 24);
    for (uint256 category = 0; category < CATEGORIES; category++) {
      Relay memory r = _relay(_frame, _calldata, _head, category);
      uint256 allowance = r.fresh ? subsidy.FRESH_BALANCE_GAS() : 0;
      uint256 priced = _priced(r, ceiling);
      assertLe(priced, ceiling + allowance, "the subsidy prices gas over the ceiling");
      uint256 gross = _gross(r);
      assertEq(
        priced,
        Math.min(gross - Math.min(_protocolRefund(r), gross / 5), ceiling + allowance),
        "the ceiling does not clip the priced gas"
      );
    }
  }

  function testFuzz_GivenARelayerTransaction_ThenTheMeterKeepsTheExecutorContext(
    uint256 _startGas,
    uint256 _headGas,
    bool _startedEmpty,
    bool _exitStartedEmpty
  ) external {
    uint256 headGas = bound(_headGas, 0, type(uint128).max);
    token.set(address(subsidy), type(uint128).max, _exitStartedEmpty ? 0 : 1);
    executor.set(true, _startedEmpty, address(token), headGas);
    vm.prank(address(executor));
    StablecoinWithdrawalSubsidy.Meter memory meter = subsidy.exposedOpenMeter(_startGas, _payload(ROUTE_DAI, 0));

    assertTrue(meter.relayerTransaction, "the meter does not mark a relayer transaction");
    assertEq(meter.startGas, _startGas, "the meter loses its start gas");
    assertEq(meter.executorHeadGas, headGas, "the meter loses the executor's head gas");
    assertEq(meter.executorStartedEmpty, _startedEmpty, "the meter loses the executor's start balance");
    assertEq(meter.exitExecutorStartedEmpty, _exitStartedEmpty, "the meter loses the exit executor's balance");
    assertEq(meter.ceiling, subsidy.WITHDRAWAL_GAS_CEILING(), "the meter has the wrong ceiling");
    assertGt(meter.calldataGas, 0, "the meter prices no calldata");
  }

  function test_GivenEachRouteRecipientGasShareAndCode_ThenTheMeterRefusesOnlyARecipientThatChangesTheGasAfterIt()
    external
  {
    _mockTheRouteBalances();
    address[RECIPIENTS] memory recipients =
      [RECIPIENT, RELAYER, address(subsidy), LITE_PSM_USDC_POCKET, address(THREE_POOL)];
    for (uint256 code = 0; code < 2; code++) {
      for (uint256 i = 0; i < RECIPIENTS; i++) {
        address recipient = recipients[i];
        if (code == 1 && recipient.code.length == 0) {
          vm.etch(recipient, hex"00");
        }
        for (uint8 route = 0; route < ROUTES; route++) {
          bool aliasesASlot = route == ROUTE_USDC
            ? recipient == LITE_PSM_USDC_POCKET
            : route == ROUTE_USDT
              ? recipient == address(THREE_POOL)
              : recipient == RELAYER || recipient == address(subsidy);
          for (uint256 daiForGas = 0; daiForGas < 2; daiForGas++) {
            bool runsCode = daiForGas > 0 && recipient.code.length > 0;
            assertEq(
              _opens(route, recipient, daiForGas),
              !aliasesASlot && !runsCode,
              "the meter prices a recipient that changes the gas after it, or refuses one that does not"
            );
          }
        }
      }
    }
  }

  function testFuzz_GivenAnyCalldata_ThenTheMeterPricesItAtTheEvmCost(
    bytes memory _suffix,
    uint256 _zeros,
    uint256 _ones
  ) external {
    bytes memory suffix = bytes.concat(_suffix, new bytes(bound(_zeros, 0, 2048)), _filled(bound(_ones, 0, 2048)));
    assertEq(
      _openedCalldataGas(suffix),
      RelayerTransaction.calldataGas(_openMeterCall(suffix)),
      "the meter prices calldata at another cost than the EVM charges"
    );
  }

  function test_GivenEachLengthOfAPartialWord_ThenTheMeterPricesTheCalldataAtTheEvmCost() external {
    for (uint256 length = 0; length <= 64; length++) {
      bytes memory suffix = new bytes(length);
      for (uint256 i = 0; i < length; i += 3) {
        suffix[i] = 0xff;
      }
      assertEq(
        _openedCalldataGas(suffix),
        RelayerTransaction.calldataGas(_openMeterCall(suffix)),
        "the meter prices a partial word of calldata at another cost than the EVM charges"
      );
    }
  }

  function test_GivenZeroPaddedCalldata_ThenTheMeterPricesEachZeroByteAtTheEvmCost() external {
    bytes memory suffix = bytes.concat(new bytes(1024), _filled(1024));
    assertEq(
      _openedCalldataGas(suffix),
      RelayerTransaction.calldataGas(_openMeterCall(suffix)),
      "the meter prices zero-padded calldata at another cost than the EVM charges"
    );
  }

  function test_GivenEachRouteAndGasShare_ThenTheMeterTakesTheCeilingOfTheRoute() external view {
    uint256 dai = subsidy.WITHDRAWAL_GAS_CEILING();
    uint256 usdc = subsidy.USDC_ROUTE_GAS_CEILING();
    uint256 usdt = subsidy.USDT_ROUTE_GAS_CEILING();
    uint256 share = subsidy.GAS_SHARE_GAS_CEILING();
    assertEq(subsidy.exposedRouteGasCeiling(_payload(ROUTE_DAI, 0)), dai, "DAI");
    assertEq(subsidy.exposedRouteGasCeiling(_payload(ROUTE_USDC, 0)), usdc, "USDC");
    assertEq(subsidy.exposedRouteGasCeiling(_payload(ROUTE_USDT, 0)), usdt, "USDT");
    assertEq(subsidy.exposedRouteGasCeiling(_payload(ROUTE_DAI, 1)), dai + share, "DAI, gas share");
    assertEq(subsidy.exposedRouteGasCeiling(_payload(ROUTE_USDC, 15 ether)), usdc + share, "USDC, gas share");
    assertEq(subsidy.exposedRouteGasCeiling(_payload(ROUTE_USDT, 50 ether)), usdt + share, "USDT, gas share");
    assertLt(dai, usdc, "the DAI route swaps nothing, so it gets the smallest ceiling");
    assertLt(usdc, usdt, "the PSM swap costs less gas than the 3pool swap");
  }

  function testFuzz_GivenAnyPayload_ThenTheCeilingFollowsItsRouteAndGasShare(uint8 _route, uint128 _daiForGas)
    external
    view
  {
    uint256 base = _route == ROUTE_USDC
      ? subsidy.USDC_ROUTE_GAS_CEILING()
      : _route == ROUTE_USDT ? subsidy.USDT_ROUTE_GAS_CEILING() : subsidy.WITHDRAWAL_GAS_CEILING();
    uint256 share = _daiForGas > 0 ? subsidy.GAS_SHARE_GAS_CEILING() : 0;
    assertEq(subsidy.exposedRouteGasCeiling(_payload(_route, _daiForGas)), base + share, "the wrong ceiling");
  }

  function testFuzz_GivenAPayloadOfAnotherLength_ThenTheMeterReverts(uint256 _length) external {
    uint256 length = bound(_length, 0, 300);
    if (length == 101) length = 102;
    vm.expectRevert(Errors.StablecoinWithdrawalExecutor__InvalidUserPayload.selector);
    subsidy.exposedRouteGasCeiling(new bytes(length));
  }

  function testFuzz_GivenEachRouteAndBalance_ThenTheRouteRefundIsTheSlotsThatTheRouteRestores(
    uint128 _daiForGas,
    uint256 _usdtBalance
  ) external {
    uint256 usdtBalance = bound(_usdtBalance, 0, 1);
    _mockExitExecutorBalance(address(USDT), usdtBalance);
    uint256 usdtSlot = usdtBalance == 0 ? RESTORED_ZERO_SLOT : RESTORED_SLOT;

    assertEq(subsidy.exposedRouteRefund(_payload(ROUTE_DAI, _daiForGas)), 0, "the DAI route restores a slot");
    assertEq(
      subsidy.exposedRouteRefund(_payload(ROUTE_USDC, _daiForGas)),
      RESTORED_ZERO_SLOT,
      "the USDC route does not restore the PSM allowance"
    );
    assertEq(
      subsidy.exposedRouteRefund(_payload(ROUTE_USDT, _daiForGas)),
      2 * RESTORED_ZERO_SLOT + usdtSlot,
      "the USDT route does not restore the 3pool allowance, the 3pool lock and the executor's USDT balance"
    );
  }

  function testFuzz_GivenAnyGasShare_ThenTheGasShareRefundFollowsThePaymentOfTheShare(
    uint256 _balanceBefore,
    uint256 _paid,
    uint256 _wethBalance
  ) external {
    uint256 balanceBefore = bound(_balanceBefore, 0, type(uint128).max);
    uint256 paid = bound(_paid, 0, type(uint128).max);
    uint256 wethBalance = bound(_wethBalance, 0, 1);
    _mockExitExecutorBalance(address(WETH), wethBalance);
    vm.deal(RECIPIENT, balanceBefore + paid);
    uint256 paidShare = (wethBalance == 0 ? RESTORED_ZERO_SLOT : RESTORED_SLOT) + RESTORED_SLOT;

    assertEq(
      subsidy.exposedGasShareRefund(_gasShareMeter(true, balanceBefore)),
      paid > 0 ? paidShare : 0,
      "the gas-share refund does not follow the ETH that the recipient got"
    );
    assertEq(
      subsidy.exposedGasShareRefund(_gasShareMeter(false, balanceBefore)),
      0,
      "a withdrawal with no gas share subtracts a gas-share refund"
    );
  }

  function test_GivenAPaidGasShare_ThenTheGasShareRefundIsTheWethBalanceAndThePairLock() external {
    vm.deal(RECIPIENT, 1);
    _mockExitExecutorBalance(address(WETH), 0);
    assertEq(subsidy.exposedGasShareRefund(_gasShareMeter(true, 0)), 22_700, "the gas share refunds 22,700");
    _mockExitExecutorBalance(address(WETH), 1);
    assertEq(
      subsidy.exposedGasShareRefund(_gasShareMeter(true, 0)),
      5600,
      "the gas share of an executor that holds WETH refunds 5,600"
    );
  }

  function test_GivenASkippedGasShare_ThenTheGasShareRefundIsZeroAndTheWethBalanceIsNotRead() external {
    vm.deal(RECIPIENT, 1 ether);
    assertEq(address(WETH).code.length, 0, "a read of the WETH balance must revert in this test");
    assertEq(subsidy.exposedGasShareRefund(_gasShareMeter(true, 1 ether)), 0, "a skipped gas share makes no refund");
  }

  function test_GivenNoGasShareAndAZeroAddressThatHoldsEth_ThenTheGasShareRefundIsZero() external {
    vm.deal(address(0), 1 ether);
    StablecoinWithdrawalSubsidy.Meter memory meter;
    assertEq(subsidy.exposedGasShareRefund(meter), 0, "the ETH of the zero address reads as a paid gas share");
  }

  function test_GivenAGasShare_ThenTheMeterRecordsTheRecipientAndItsEthBalance() external {
    vm.deal(RECIPIENT, 7);
    StablecoinWithdrawalSubsidy.Meter memory meter = _opened(_payload(ROUTE_DAI, 1));
    assertTrue(meter.gasShare, "the meter does not mark the gas share");
    assertEq(meter.gasShareRecipient, RECIPIENT, "the meter loses the recipient of the gas share");
    assertEq(meter.gasShareRecipientBalance, 7, "the meter loses the ETH balance of the recipient");
    assertEq(meter.routeRefund, 0, "the meter subtracts a gas-share refund before the withdrawal");

    meter = _opened(_payload(ROUTE_DAI, 0));
    assertFalse(meter.gasShare, "the meter marks a gas share that the payload does not have");
    assertEq(meter.gasShareRecipient, address(0), "the meter records a recipient with no gas share");
    assertEq(meter.gasShareRecipientBalance, 0, "the meter records an ETH balance with no gas share");
  }

  function testFuzz_GivenARouteRefund_ThenThePricedGasSubtractsItWithTheProtocolRefunds(
    uint256 _frame,
    uint256 _calldata,
    uint256 _head,
    uint256 _routeRefund
  ) external {
    uint256 routeRefund = bound(_routeRefund, 0, 4 * RESTORED_ZERO_SLOT);
    for (uint256 category = 0; category < CATEGORIES; category++) {
      Relay memory r = _relay(_frame, _calldata, _head, category);
      token.set(address(subsidy), type(uint128).max, r.fresh ? 0 : 1);
      StablecoinWithdrawalSubsidy.Meter memory meter;
      meter.frameGas = r.frameGas;
      meter.calldataGas = r.calldataGas;
      meter.executorHeadGas = r.headGas;
      meter.executorStartedEmpty = r.startedEmpty;
      meter.exitExecutorStartedEmpty = r.exitStartedEmpty;
      meter.ceiling = NO_CEILING;
      meter.routeRefund = routeRefund;
      uint256 gross = _gross(r);
      assertEq(
        subsidy.exposedPricedGas(meter),
        gross - Math.min(_protocolRefund(r) + routeRefund, gross / 5),
        "the priced gas does not subtract the refunds of the route"
      );
    }
  }

  function _mockTheRouteBalances() internal {
    _mockExitExecutorBalance(address(USDT), 0);
  }

  function _opens(uint8 _route, address _recipient, uint256 _daiForGas) internal returns (bool) {
    return _opened(_payloadTo(_route, _recipient, _daiForGas)).relayerTransaction;
  }

  function _opened(bytes memory _userPayload) internal returns (StablecoinWithdrawalSubsidy.Meter memory) {
    executor.set(true, false, address(token), 0);
    vm.prank(address(executor), RELAYER);
    return subsidy.exposedOpenMeter(0, _userPayload);
  }

  function _gasShareMeter(bool _gasShare, uint256 _balanceBefore)
    internal
    pure
    returns (StablecoinWithdrawalSubsidy.Meter memory meter)
  {
    meter.gasShare = _gasShare;
    meter.gasShareRecipient = RECIPIENT;
    meter.gasShareRecipientBalance = _balanceBefore;
  }

  function _mockExitExecutorBalance(address _token, uint256 _balance) internal {
    vm.etch(_token, hex"00");
    vm.mockCall(_token, abi.encodeWithSelector(USDT.balanceOf.selector, EXIT_EXECUTOR), abi.encode(_balance));
  }

  function _filled(uint256 _length) internal pure returns (bytes memory data) {
    data = new bytes(_length);
    for (uint256 i = 0; i < _length; i++) {
      data[i] = 0xff;
    }
  }

  function _openMeterCall(bytes memory _suffix) internal pure returns (bytes memory) {
    return bytes.concat(
      abi.encodeCall(StablecoinWithdrawalSubsidyHarness.exposedOpenMeter, (0, _payload(ROUTE_DAI, 0))), _suffix
    );
  }

  function _openedCalldataGas(bytes memory _suffix) internal returns (uint256) {
    executor.set(true, false, address(token), 0);
    vm.prank(address(executor));
    (bool ok, bytes memory ret) = address(subsidy).call(_openMeterCall(_suffix));
    require(ok, "the meter did not open");
    return abi.decode(ret, (StablecoinWithdrawalSubsidy.Meter)).calldataGas;
  }

  function _payload(uint8 _route, uint256 _daiForGas) internal pure returns (bytes memory) {
    return _payloadTo(_route, RECIPIENT, _daiForGas);
  }

  function _payloadTo(uint8 _route, address _recipient, uint256 _daiForGas) internal pure returns (bytes memory) {
    return
      abi.encodePacked(_route, _recipient, uint128(_daiForGas), uint128(1), keccak256("recovery"), uint128(0.1 ether));
  }
}
