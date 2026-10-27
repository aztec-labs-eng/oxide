// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Math} from "@oz/utils/math/Math.sol";

library SubsidyFormulas {
  struct DepositQuoteInputs {
    uint256 fee;
    uint256 reimbursableGas;
    uint256 tokenPerEth;
    uint256 targetRelayerProfit;
    uint256 maxSubsidyPerOperation;
    uint256 pot;
    uint256 txGasPrice;
    uint256 baseFee;
  }

  function depositQuote(DepositQuoteInputs memory i) internal pure returns (uint256) {
    if ((i.reimbursableGas == 0)) {
      return 0;
    }
    uint256 gasPrice = Math.min(i.txGasPrice, (i.baseFee + 100000000));
    uint256 gasCost = Math.mulDiv((i.reimbursableGas * gasPrice), i.tokenPerEth, 1000000000000000000);
    uint256 targetPayout = (gasCost + Math.min(i.targetRelayerProfit, i.fee));
    if ((targetPayout <= i.fee)) {
      return 0;
    }
    uint256 subsidy = Math.min((targetPayout - i.fee), i.maxSubsidyPerOperation);
    return Math.min(subsidy, i.pot);
  }

  struct DepositPricedGasInputs {
    uint256 intent;
    uint256 tokenKind;
    bool deployed;
    bool relayerTransaction;
    bool executorStartedEmpty;
    bool relayerHoldsNoToken;
    uint256 frameGas;
    uint256 calldataGas;
    uint256 executorHeadGas;
  }

  function depositPricedGas(DepositPricedGasInputs memory i) internal pure returns (uint256) {
    uint256 baseCeiling = ((i.intent == 1) ? 290000 : ((i.intent == 2) ? 810000 : ((i.intent == 3) ? 740000 : 0)));
    uint256 deployCeiling = (i.deployed ? (baseCeiling + 82000) : baseCeiling);
    uint256 ceiling = ((baseCeiling == 0) ? 0 : ((i.tokenKind == 0) ? deployCeiling : ((i.tokenKind == 1) ? (deployCeiling + 132000) : ((i.tokenKind == 2) ? (deployCeiling + 136000) : 0))));
    if (((!i.relayerTransaction) || (ceiling == 0))) {
      return 0;
    }
    uint256 meteredGross = ((((i.frameGas + 21000) + i.calldataGas) + i.executorHeadGas) + 32500);
    uint256 gross = (i.relayerHoldsNoToken ? (meteredGross + 17100) : meteredGross);
    uint256 freshCeiling = (i.relayerHoldsNoToken ? (ceiling + 17100) : ceiling);
    uint256 sweepRefund = ((i.tokenKind == 0) ? 24700 : 84400);
    uint256 refundEstimate = (sweepRefund + (i.executorStartedEmpty ? 19900 : 2800));
    uint256 refund = Math.min(refundEstimate, (gross / 5));
    return Math.min((gross - refund), freshCeiling);
  }

  struct WithdrawalQuoteInputs {
    uint256 flow;
    uint256 startPriceWei;
    uint256 maxSubsidy;
    uint256 tokenPerEth;
    uint256 pot;
    uint256 txGasPrice;
    uint256 baseFee;
  }

  function withdrawalQuote(WithdrawalQuoteInputs memory i) internal pure returns (uint256) {
    uint256 gasPrice = Math.min(i.txGasPrice, (i.baseFee + 100000000));
    if ((gasPrice <= i.startPriceWei)) {
      return 0;
    }
    uint256 modeledTxGas = ((i.flow == 0) ? 125000 : ((i.flow == 1) ? 1015000 : ((i.flow == 2) ? 1005000 : 980000)));
    uint256 quoted = Math.mulDiv((modeledTxGas * (gasPrice - i.startPriceWei)), i.tokenPerEth, 1000000000000000000);
    uint256 capped = Math.min(quoted, i.maxSubsidy);
    return Math.min(i.pot, capped);
  }
}

contract SubsidyFormulasHost {
  function depositQuote(SubsidyFormulas.DepositQuoteInputs memory i) external pure returns (uint256) {
    return SubsidyFormulas.depositQuote(i);
  }

  function depositPricedGas(SubsidyFormulas.DepositPricedGasInputs memory i) external pure returns (uint256) {
    return SubsidyFormulas.depositPricedGas(i);
  }

  function withdrawalQuote(SubsidyFormulas.WithdrawalQuoteInputs memory i) external pure returns (uint256) {
    return SubsidyFormulas.withdrawalQuote(i);
  }
}
