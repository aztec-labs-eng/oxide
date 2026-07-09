// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Script} from "forge-std/Script.sol";
import {console} from "forge-std/console.sol";

import {TestERC20} from "@aztec/mock/TestERC20.sol";
import {CertManager} from "@core/lib/CertManager.sol";
import {NitroValidator} from "@core/lib/NitroValidator.sol";
import {ICertManager} from "@nitro-validator/ICertManager.sol";

contract DeploySharedL1 is Script {
  function run() external returns (address token, address certManager, address nitroValidator) {
    vm.startBroadcast();

    address owner = vm.envOr("OXIDE_OWNER", msg.sender);

    TestERC20 t = new TestERC20("Test", "TST", owner);
    CertManager cm = new CertManager();
    NitroValidator nv = new NitroValidator(ICertManager(address(cm)));

    vm.stopBroadcast();

    token = address(t);
    certManager = address(cm);
    nitroValidator = address(nv);

    // Stable sentinels infra/scripts/shared-l1.sh greps to map each address to its SSM handle.
    console.log("::oxide-shared-l1:: token", token);
    console.log("::oxide-shared-l1:: cert-manager", certManager);
    console.log("::oxide-shared-l1:: nitro-validator", nitroValidator);
  }
}
