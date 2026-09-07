// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Vm} from "forge-std/Vm.sol";

import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {Inbox} from "@aztec/core/messagebridge/Inbox.sol";
import {IInbox} from "@aztec/core/interfaces/messagebridge/IInbox.sol";
import {Constants} from "@aztec/core/libraries/ConstantsGen.sol";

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
///         (`receipt.gasUsed - 21,000`, the figure `CHEAPEST_SIPA_SWEEP_GAS = 174_000` was set from). The gap is the
///         constant below. It is an underestimate of the true correction if anything, because the remaining mocks
///         are cheaper on a cold slot than the real contracts are, which keeps every constant sized through it on
///         the safe side.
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
}
