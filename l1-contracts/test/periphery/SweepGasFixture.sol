// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Vm} from "forge-std/Vm.sol";

import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {Inbox} from "@aztec/core/messagebridge/Inbox.sol";
import {IInbox} from "@aztec/core/interfaces/messagebridge/IInbox.sol";
import {Constants} from "@aztec/core/libraries/ConstantsGen.sol";

import {DEPOSIT_FEE} from "@periphery/DepositSIPA.sol";

import {RegistrationTestBase} from "@test/periphery/registration/RegistrationTestBase.sol";

/// @notice Shared fixture for the suites that reason about what a sweep really costs, rather than about what the
///         manager does with the figure.
///
///         Two things separate a sweep measured here from the same sweep on chain, and both are handled rather than
///         waved at.
///
///         The Inbox is the first. The harness mock inserts a message by pushing a four-field struct into a growing
///         array, which costs a flat ~70,100 gas; the real Aztec Inbox does a frontier insert that costs 7,400 in
///         the common case and 11,700 on average over a subtree. The mock is DEARER than the thing it stands in
///         for, so a suite that keeps it measures a sweep nobody pays for. These suites wire the real Inbox.
///
///         What is left is the rollup and registry the Pool and Portal read through, and the test token — all still
///         mocks, all cheaper than the deployment. `HARNESS_TO_CHAIN` is what that is worth, measured rather than
///         assumed: on the pre-#705 deposit path this fixture reports a warm batched re-sweep at 79,507 gas, and
///         `e2e_deposit_relayer_submission` measured the same sweep against a real anvil deployment at 179,334
///         (`receipt.gasUsed - 21,000`). The gap is the constant below. It is an underestimate of the true
///         correction if anything, because the remaining mocks are cheaper on a cold slot than the real contracts
///         are, which keeps every ceiling sized through it on the safe side.
///
///         The correction applies to a COST, not to a meter reading. `sweepForSubsidy` clocks the sweep sub-call
///         with `gasleft()` deltas, and that reading is harness-local with no correction available for it: the work
///         the mocks skip happens inside the window. So a suite here can compare a payout against a harness-local
///         cost like for like, and can compare a ceiling against a chain-corrected cost, but must not compare a
///         payout against a chain-corrected cost — the two sides would be on different scales.
abstract contract SweepGasFixture is RegistrationTestBase {
  /// @notice Gas a sweep costs on chain over what it costs here. See the note above for how it was measured.
  uint256 internal constant HARNESS_TO_CHAIN = 99_827;

  /// @dev The real Inbox, sized as `RollupCore` sizes it.
  function _setupInbox() internal override {
    Inbox realInbox =
      new Inbox(address(rollup), IERC20(address(underlying)), ROLLUP_VERSION, Constants.L1_TO_L2_MSG_SUBTREE_HEIGHT, 2);
    wiredInbox = IInbox(address(realInbox));
  }

  /// @dev The real Inbox rejects any word above the BN254 field, so every commitment a test builds is reduced into
  ///      it. The resolver produces field elements already; only the fixtures' arbitrary keccaks need this.
  function _field(bytes32 _word) internal pure returns (bytes32) {
    return bytes32(uint256(_word) % Constants.MAX_FIELD_VALUE);
  }

  /// @dev EIP-2028 calldata gas: 16 per non-zero byte, 4 per zero byte.
  function _calldataGas(bytes memory _data) internal pure returns (uint256 total) {
    for (uint256 i = 0; i < _data.length; i++) {
      total += _data[i] == 0 ? 4 : 16;
    }
  }

  /// @dev What the last call really cost whoever sent it, on the basis the model competes against: the calldata it
  ///      carried, plus the gas it burnt, less the EIP-3529 refund it earns back (capped at a fifth of the burn).
  ///      The intrinsic 21,000 is left out because a relayer batches sweeps until it amortizes away.
  function _lastCallCost(bytes memory _callData) internal returns (uint256) {
    Vm.Gas memory g = vm.lastCallGas();
    uint256 burnt = uint256(g.gasTotalUsed);
    uint256 refund = uint256(int256(g.gasRefunded));
    return _calldataGas(_callData) + burnt - (refund < burnt / 5 ? refund : burnt / 5);
  }

  /// @dev The same cost, corrected onto the chain.
  function _lastCallChainCost(bytes memory _callData) internal returns (uint256) {
    return _lastCallCost(_callData) + HARNESS_TO_CHAIN;
  }

  // ── reading a quote back as gas ──
  //
  // The quote is `priced gas x rate + approximateMinProfit - fee`. Pricing the rate at exactly 1e12 and holding the
  // profit target at `PRICED_MIN_PROFIT` makes that invertible, so a test can compare a quote against a gas
  // measurement directly. The two intents charge different fees, so the fee comes back out per sweep rather than
  // being cancelled once in the config.

  /// @dev A round 4 gwei basefee, which with a 2500e8 feed answer and an 18-decimal token makes the gas leg
  ///      `priced gas * 1e13`. It is priced this high so the gas leg clears the registration sweep fee — below that
  ///      the quote clamps to zero and carries no gas figure to read back.
  uint256 internal constant PRICED_UNIT_FEE = 4e9;
  uint256 internal constant PRICED_BASEFEE = PRICED_UNIT_FEE;
  int256 internal constant PRICED_FEED_ANSWER = 2500e8;
  /// @dev Also the fee floor, which `setDepositConfig` requires it not to exceed.
  uint128 internal constant PRICED_MIN_PROFIT = uint128(DEPOSIT_FEE);

  /// @dev The gas a quote of `_quote` on a sweep charging `_fee` was priced on.
  function _pricedGas(uint256 _quote, uint256 _fee) internal pure returns (uint256) {
    require(_quote > 0, "quote clamped to zero: it carries no gas figure to read back");
    return (_quote + _fee - PRICED_MIN_PROFIT) / 1e13;
  }
}
