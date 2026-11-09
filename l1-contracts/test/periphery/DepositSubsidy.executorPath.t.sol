// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;
import {console2} from "forge-std/console2.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

import {DepositSubsidyRelayFixture, VmCooling} from "@test/subsidy-check/subsidies/DepositSubsidyRelayFixture.sol";
import {DEPOSIT_SWEEP_TIP} from "@test/helpers/ForwardingTableFixture.sol";
import {Intents} from "@periphery/Intent.sol";

contract DepositSubsidyExecutorPathTest is DepositSubsidyRelayFixture {
  function test_GivenAPayerWithNoBalance_ThenTheFreshBalanceIsPriced() external {
    (uint256 txGas, uint256 priced) =
      _relayFrom(freshPayer, address(resweepSipa), _resweepCd(address(operationExecutor), ""));
    console2.log("resweep to a fresh payer: tx gas", txGas, "priced", priced);
    _assertPricedAtTheTransactionGas(txGas, priced);
  }

  function test_GivenAPayerThatHoldsTheToken_WhenGasIsAtTheGuaranteedPrice_ThenTheRelayerTransactionExecutes()
    external
  {
    _assertExecutesAtTheGuaranteedPrice(payer);
  }

  function test_GivenAPayerWithNoBalance_WhenGasIsAtTheGuaranteedPrice_ThenTheRelayerTransactionExecutes() external {
    _assertExecutesAtTheGuaranteedPrice(freshPayer);
  }

  function _assertExecutesAtTheGuaranteedPrice(address _payer) internal {
    uint256 tokenWeiPerEth = uint256(PRICED_FEED_ANSWER) * 1e10;
    uint256 profit = Math.min(PRICED_MIN_PROFIT, DEPOSIT_SWEEP_TIP);
    uint256 gasPrice = (profit * 1e18) / ((UNDERPAY_TOLERANCE + RELAYER_CALLDATA_PADDING) * tokenWeiPerEth);
    vm.fee(gasPrice);
    vm.txGasPrice(gasPrice);
    bytes memory inner = _resweepCd(address(operationExecutor), "");

    uint256 snapshot = vm.snapshotState();
    (uint256 simulatedGas,) = _relayFrom(_payer, address(resweepSipa), inner);
    vm.revertToState(snapshot);
    uint256 gasToCover = simulatedGas + RELAYER_CALLDATA_PADDING;

    _coolAll(address(resweepSipa));
    VmCooling(address(vm)).cool(_payer);
    vm.prank(_payer, _payer);
    uint256 payout =
      operationExecutor.execute(address(sm), inner, IERC20(address(underlying)), 0, gasToCover, tokenWeiPerEth);

    uint256 gasCost = Math.mulDiv(gasToCover * gasPrice, tokenWeiPerEth, 1e18, Math.Rounding.Ceil);
    console2.log("guaranteed gas price", gasPrice, "gas to cover", gasToCover);
    assertGe(payout, gasCost, "the payout does not cover the relayer's gas at the guaranteed gas price");
  }

  function test_GivenAClippedFirstSweepToAPayerWithNoBalance_ThenTheFreshBalanceIsPaidOnTopOfTheCeiling() external {
    bytes memory padded = _deployCd(firstIntent, new bytes(16_384));
    uint256 ceiling = sm.$sweepGasCeilings(Intents.DEPOSIT) + sm.SWEEP_GAS_DEPLOY_ALLOWANCE();
    uint256 snapshot = vm.snapshotState();
    (, uint256 pricedForHolder) = _relayFrom(payer, firstSipa, padded);
    vm.revertToState(snapshot);
    (, uint256 pricedForFresh) = _relayFrom(freshPayer, firstSipa, padded);

    assertEq(pricedForHolder, ceiling, "the padded first sweep must reach the ceiling for the case to show anything");
    assertEq(pricedForFresh, ceiling + sm.FRESH_BALANCE_GAS(), "the ceiling clipped the fresh payer's balance write");
  }

  function test_GivenZeroPaddedProofs_ThenThePaddingIsPricedAtWhatItCosts() external {
    (uint256 txGas, uint256 priced) =
      _relayFrom(payer, address(resweepSipa), _resweepCd(address(operationExecutor), new bytes(1024)));
    console2.log("resweep with 1 KiB of zero proofs: tx gas", txGas, "priced", priced);
    _assertPricedAtTheTransactionGas(txGas, priced);
  }
}

contract DepositSubsidyDustedExecutorPathTest is DepositSubsidyRelayFixture {
  function setUp() public virtual override {
    super.setUp();
    underlying.mint(address(operationExecutor), 1);
  }

  function test_GivenAnExecutorHoldingDust_ThenItsSmallerRefundIsPriced() external {
    (uint256 txGas, uint256 priced) =
      _relayFrom(payer, address(resweepSipa), _resweepCd(address(operationExecutor), ""));
    console2.log("resweep through a dusted executor: tx gas", txGas, "priced", priced);
    _assertPricedAtTheTransactionGas(txGas, priced);
  }
}

contract DepositSubsidyDrainedExecutorPathTest is DepositSubsidyRelayFixture {
  function setUp() public virtual override {
    super.setUp();
    underlying.mint(address(operationExecutor), 1);
    address drainer = makeAddr("drainer");
    vm.prank(drainer, drainer);
    operationExecutor.execute(
      address(underlying), abi.encodeCall(IERC20.transfer, (drainer, 1)), IERC20(address(otherToken)), 0, 0, 0
    );
  }

  function test_GivenASeedThatAnyoneDrained_ThenTheEmptyExecutorIsPriced() external {
    assertEq(underlying.balanceOf(address(operationExecutor)), 0, "the drainer must have taken the seed out");
    (uint256 txGas, uint256 priced) =
      _relayFrom(payer, address(resweepSipa), _resweepCd(address(operationExecutor), ""));
    console2.log("resweep through a drained executor: tx gas", txGas, "priced", priced);
    _assertPricedAtTheTransactionGas(txGas, priced);
  }
}
