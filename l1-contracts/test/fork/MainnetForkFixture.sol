// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {OxidePortalBase} from "@test/core/OxidePortalBase.t.sol";

/// @notice Base for the `test/fork/*` suites: puts the mainnet state the tests touch (the Curve 3pool, DAI/USDC/USDT,
///         the Chainlink ETH/USD feed, the Uniswap v3/v4 route, the Aztec deployment) at block `FORK_BLOCK` into the
///         local EVM, with no live RPC.
///
///         Default path is offline: `vm.loadAllocs` seeds the committed genesis-allocs fixture and the block env is
///         pinned from the sidecar, both produced from a foundry fork cache by `test/fork/repin.sh`. Set
///         `MAINNET_FORK_RPC_URL` to fork a live archive endpoint at the same block instead — used by `repin.sh`
///         to regenerate the fixtures and to spot-check parity.
abstract contract MainnetForkFixture is OxidePortalBase {
  uint256 internal constant FORK_BLOCK = 25_600_000;

  /// @dev Call first in `setUp`, before `super.setUp()` deploys the mocks on top of the seeded state.
  function _selectMainnetFork() internal {
    string memory rpc = vm.envOr("MAINNET_FORK_RPC_URL", string(""));
    if (bytes(rpc).length != 0) {
      vm.createSelectFork(rpc, FORK_BLOCK);
      return;
    }

    string memory stem = string.concat("test/fixtures/fork/mainnet_", vm.toString(FORK_BLOCK));
    vm.loadAllocs(string.concat(stem, "_allocs.json"));

    string memory env = vm.readFile(string.concat(stem, "_env.json"));
    vm.chainId(1);
    vm.roll(vm.parseJsonUint(env, ".number"));
    vm.warp(vm.parseJsonUint(env, ".timestamp"));
    vm.fee(vm.parseJsonUint(env, ".basefee"));
    vm.coinbase(vm.parseJsonAddress(env, ".coinbase"));
    vm.prevrandao(vm.parseJsonBytes32(env, ".prevrandao"));
  }
}
