// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {StagingRegistrationForkTest} from "./StagingRegistrationFork.t.sol";
import {RegistrationController} from "@periphery/RegistrationController.sol";

contract ProductionRegistrationForkTest is StagingRegistrationForkTest {
  function _selectFork() internal override {
    string memory rpc = vm.envOr("PRODUCTION_FORK_RPC_URL", string(""));
    vm.skip(bytes(rpc).length == 0);
    vm.createSelectFork(rpc, vm.envUint("PRODUCTION_FORK_BLOCK"));
    assertEq(block.chainid, 1);
    LEGACY = RegistrationController(0x266BE043545FE7e80917Cbb9f7863c752722CA86);
    IMPLEMENTATION = 0x129efe21DB94d9B7004A542081b76EDb9d578642;
    ROLLUP = 4_248_422_647;
    assertEq(address(LEGACY.NAME_REGISTRY()), 0x563B928B35b1FD1Ea605cB01396Fc5EF871267f6);
    assertEq(address(LEGACY.ACCOUNT_FACTORY()), 0xF0d2584a47c57ac2Ee00fd29D419e208eb6C47Fd);
  }
}
