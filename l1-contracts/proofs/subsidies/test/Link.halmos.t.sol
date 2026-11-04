// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test} from "forge-std/Test.sol";
import {Math} from "@oz/utils/math/Math.sol";
import {IExecutor} from "@core/interfaces/IExecutor.sol";
import {DepositSubsidy} from "@periphery/DepositSubsidy.sol";
import {Intent} from "@periphery/Intent.sol";
import {PlainWithdrawalSubsidy} from "@periphery/PlainWithdrawalSubsidy.sol";
import {DepositSubsidySetup, PlainWithdrawalSubsidySetup} from "./SubsidySetup.sol";
import {SubsidyFormulas, SubsidyFormulasHost} from "./generated/SubsidyFormulas.sol";

contract OpenZeppelinMathLemmas is Test {
  function check_lemma_minIsTheSmallerValue(uint256 _a, uint256 _b) public pure {
    assert(Math.min(_a, _b) == (_a < _b ? _a : _b));
  }

  function _mulModMax(uint256 _x, uint256 _y) internal pure returns (uint256 mm) {
    assembly {
      mm := mulmod(_x, _y, not(0))
    }
  }

  function check_lemma_mulModOfHalfWidthOperandsIsTheProduct(uint128 _x, uint128 _y) public pure {
    assert(_mulModMax(_x, _y) == uint256(_x) * uint256(_y));
  }

  function check_lemma_mulDivOfHalfWidthOperandsIsTheFloor(uint128 _x, uint128 _y, uint256 _d) public pure {
    vm.assume(_d > 0);
    uint256 product = uint256(_x) * uint256(_y);
    vm.assume(_mulModMax(_x, _y) == product);
    assert(Math.mulDiv(_x, _y, _d) == product / _d);
  }
}

contract DepositSubsidyLinkHalmosTest is DepositSubsidySetup {
  SubsidyFormulasHost internal formulas;

  function setUp() public override {
    super.setUp();
    formulas = new SubsidyFormulasHost();
  }

  function check_link_depositQuote(
    uint256 _fee,
    uint256 _gas,
    uint256 _tokenPerEth,
    uint128 _targetRelayerProfit,
    uint128 _maxSubsidy,
    uint256 _pot,
    uint256 _baseFee
  ) public {
    vm.fee(_baseFee);
    _configure(_targetRelayerProfit, _maxSubsidy);
    token.set(address(subsidy), _pot, 1);
    (bool codeOk, bytes memory codeOut) =
      address(subsidy).call(abi.encodeCall(subsidy.exposedQuote, (_fee, _gas, _tokenPerEth)));
    SubsidyFormulas.DepositQuoteInputs memory inputs = SubsidyFormulas.DepositQuoteInputs({
      fee: _fee,
      reimbursableGas: _gas,
      tokenPerEth: _tokenPerEth,
      targetRelayerProfit: _targetRelayerProfit,
      maxSubsidyPerOperation: _maxSubsidy,
      pot: _pot,
      txGasPrice: tx.gasprice,
      baseFee: block.basefee
    });
    (bool specOk, bytes memory specOut) = address(formulas).call(abi.encodeCall(formulas.depositQuote, (inputs)));
    assert(codeOk == specOk);
    if (codeOk) {
      assert(abi.decode(codeOut, (uint256)) == abi.decode(specOut, (uint256)));
    }
  }

  struct Meter {
    uint8 intent;
    uint256 baseCeiling;
    uint8 tokenChoice;
    bool deployed;
    bool relayerTransaction;
    bool executorStartedEmpty;
    bool relayerHoldsNoToken;
    uint256 frameGas;
    uint256 calldataGas;
    uint256 executorHeadGas;
  }

  function check_link_depositPricedGas(Meter memory _m) public {
    vm.assume(tx.origin != address(subsidy));
    vm.prank(OWNER);
    subsidy.setSweepGasCeiling(Intent.wrap(_m.intent), _m.baseCeiling);
    token.set(address(subsidy), type(uint128).max, _m.relayerHoldsNoToken ? 0 : 1);
    DepositSubsidy.Meter memory meter;
    meter.deployed = _m.deployed;
    meter.relayerTransaction = _m.relayerTransaction;
    meter.executorStartedEmpty = _m.executorStartedEmpty;
    meter.frameGas = _m.frameGas;
    meter.calldataGas = _m.calldataGas;
    meter.executorHeadGas = _m.executorHeadGas;
    (bool codeOk, bytes memory codeOut) = address(subsidy)
      .call(abi.encodeCall(subsidy.exposedPricedGasFor, (Intent.wrap(_m.intent), _sweepToken(_m.tokenChoice), meter)));
    SubsidyFormulas.DepositPricedGasInputs memory inputs = SubsidyFormulas.DepositPricedGasInputs({
      baseCeiling: _m.baseCeiling,
      tokenKind: _m.tokenChoice < 3 ? _m.tokenChoice : 3,
      deployed: _m.deployed,
      relayerTransaction: _m.relayerTransaction,
      executorStartedEmpty: _m.executorStartedEmpty,
      relayerHoldsNoToken: _m.relayerHoldsNoToken,
      frameGas: _m.frameGas,
      calldataGas: _m.calldataGas,
      executorHeadGas: _m.executorHeadGas
    });
    (bool specOk, bytes memory specOut) = address(formulas).call(abi.encodeCall(formulas.depositPricedGas, (inputs)));
    assert(codeOk == specOk);
    if (codeOk) {
      assert(abi.decode(codeOut, (uint256)) == abi.decode(specOut, (uint256)));
    }
  }
}

contract PlainWithdrawalSubsidyLinkHalmosTest is PlainWithdrawalSubsidySetup {
  SubsidyFormulasHost internal formulas;

  function setUp() public override {
    super.setUp();
    formulas = new SubsidyFormulasHost();
  }

  function check_link_withdrawalQuote(
    uint8 _flowChoice,
    uint256 _startPriceWei,
    uint256 _maxSubsidy,
    uint40 _usdPerEth,
    uint256 _pot,
    uint256 _baseFee
  ) public {
    vm.fee(_baseFee);
    vm.assume(_flowChoice < 4);
    IExecutor.Flow flow = IExecutor.Flow(_flowChoice);
    vm.prank(OWNER);
    subsidy.setFlowPricing(
      flow, PlainWithdrawalSubsidy.FlowPricing({startPriceWei: _startPriceWei, maxSubsidy: _maxSubsidy})
    );
    feed.set(int256(uint256(_usdPerEth)), block.timestamp);
    token.set(address(subsidy), _pot, 0);
    uint256 tokenPerEth = subsidy.exposedTokenWeiPerEth();
    (bool codeOk, bytes memory codeOut) = address(subsidy).call(abi.encodeCall(subsidy.quoteSubsidy, (flow)));
    SubsidyFormulas.WithdrawalQuoteInputs memory inputs = SubsidyFormulas.WithdrawalQuoteInputs({
      flow: _flowChoice,
      startPriceWei: _startPriceWei,
      maxSubsidy: _maxSubsidy,
      tokenPerEth: tokenPerEth,
      pot: _pot,
      txGasPrice: tx.gasprice,
      baseFee: block.basefee
    });
    (bool specOk, bytes memory specOut) = address(formulas).call(abi.encodeCall(formulas.withdrawalQuote, (inputs)));
    assert(codeOk == specOk);
    if (codeOk) {
      assert(abi.decode(codeOut, (uint256)) == abi.decode(specOut, (uint256)));
    }
  }
}
