// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Vm} from "forge-std/Vm.sol";
import {Math} from "@oz/utils/math/Math.sol";

import {RelayerCoverRule} from "@test/subsidy-check/fork/RelayerCoverRule.sol";

library SettlementRules {
  Vm private constant VM = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

  function assertSent(bool _sent, uint256 _simulatedPayout, uint256 _payout, uint256 _quoted) internal pure {
    VM.assertTrue(_sent, "the relayer defers this flow at the fork's ETH price");
    VM.assertGe(_simulatedPayout, _quoted + 1, "the payout does not clear the relayer's cost by 1 token-wei");
    VM.assertGe(_payout, _quoted + 1, "the submitted payout does not clear the relayer's cost by 1 token-wei");
  }

  function assertSentAsStated(bool _stated, bool _sent, uint256 _simulatedPayout, uint256 _payout, uint256 _quoted)
    internal
    pure
  {
    if (_stated) {
      assertSent(_sent, _simulatedPayout, _payout, _quoted);
    } else {
      VM.assertFalse(_sent, "the relayer sends a flow that flows.DEFERRED_GAP_FLOWS says it defers");
    }
  }

  function capGasPrice(
    uint256 _startPriceWei,
    uint256 _gasCostAtTheCap,
    uint256 _pricedGas,
    uint256 _tokenWeiPerEth,
    uint256 _priorityFee
  ) internal pure returns (uint256 price) {
    price = _startPriceWei + Math.ceilDiv(_gasCostAtTheCap * 1e18, _pricedGas * _tokenWeiPerEth);
    VM.assertGt(price, _priorityFee, "the farming gas price is below the priority fee");
  }

  function relayAt(uint256 _gasPrice, uint256 _priorityFee) internal {
    VM.fee(_gasPrice - _priorityFee);
    VM.txGasPrice(_gasPrice);
  }

  function farmingGain(uint256 _paid, uint256 _tokenUsd18, uint256 _txGas, uint256 _gasPrice, uint256 _ethUsd18)
    internal
    pure
    returns (int256)
  {
    return int256(_paid * _tokenUsd18 / 1e18) - int256(_txGas * _gasPrice * _ethUsd18 / 1e18);
  }

  function assertGainsNothingAtTheCap(int256 _gain, uint256 _paid, uint256 _cap) internal pure {
    VM.assertGt(_cap, 0, "the cap is 0, so the farming test tests nothing");
    VM.assertEq(_paid, _cap, "the farmer's relay at its cap price is not paid the cap");
    VM.assertLe(_gain, 0, "a relayer that holds the token gains from relaying its own flow");
  }

  function assertFarmsAtTheCap(int256 _gain, uint256 _paid, uint256 _cap) internal pure {
    VM.assertEq(_paid, _cap, "the farmer's relay at its cap price is not paid the cap");
    VM.assertGt(_gain, 0, "a known farming gap gains nothing: remove it from flows.FARMING_GAP_FLOWS");
  }

  function firstLimitCover(string memory _gasRows, uint256 _zeroCoverGas, uint256 _simulatedGas)
    internal
    pure
    returns (uint256)
  {
    uint256 limit = RelayerCoverRule.submissionLimit(RelayerCoverRule.confirmationLimit(_simulatedGas));
    return Math.max(
      _zeroCoverGas + VM.parseJsonUint(_gasRows, ".relayerCalldataPadding"),
      RelayerCoverRule.gasToCover(_simulatedGas, limit)
    );
  }

  function assertInsideTheGasRow(
    string memory _row,
    string memory _gasRows,
    uint256 _zeroCoverGas,
    uint256 _simulatedGas,
    uint256 _priced
  ) internal pure {
    string memory key = string.concat(".rows.", _row);
    uint256 cover = firstLimitCover(_gasRows, _zeroCoverGas, _simulatedGas);
    uint256 unpriced = cover > _priced ? cover - _priced : 0;
    VM.assertLe(
      cover,
      VM.parseJsonUint(_gasRows, string.concat(key, ".coverGas")),
      string.concat(_row, ": the settlement covers more gas than the coverGas of its row")
    );
    VM.assertLe(
      unpriced,
      VM.parseJsonUint(_gasRows, string.concat(key, ".unpricedGas")),
      string.concat(_row, ": the settlement leaves more gas unpriced than the unpricedGas of its row")
    );
  }
}
