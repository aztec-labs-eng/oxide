// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {DeployOxide} from "../../script/DeployOxide.s.sol";
import {DepositGateway} from "@periphery/DepositGateway.sol";
import {DepositSubsidyManager} from "@periphery/DepositSubsidyManager.sol";
import {FirstProverProofSubmitter} from "@periphery/FirstProverProofSubmitter.sol";
import {PlainWithdrawalExecutor} from "@periphery/PlainWithdrawalExecutor.sol";
import {MockV3Aggregator} from "@test/mocks/MockV3Aggregator.sol";
import {IFeeJuicePortal} from "@aztec/core/interfaces/IFeeJuicePortal.sol";
import {TestERC20} from "@aztec/mock/TestERC20.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {OxidePortalBase} from "@test/core/OxidePortalBase.t.sol";

contract DeployOxideTest is OxidePortalBase {
  function _prepareRun() internal {
    vm.setEnv("OXIDE_OWNER", vm.toString(DEFAULT_SENDER));
    vm.setEnv("OXIDE_TOKEN", vm.toString(address(underlying)));
    vm.setEnv("OXIDE_CERT_MANAGER", vm.toString(address(certManager)));
    vm.setEnv("OXIDE_NITRO_VALIDATOR", vm.toString(address(nitroValidator)));
    vm.setEnv("OXIDE_REGISTRY", vm.toString(address(registry)));
    vm.setEnv("OXIDE_ROLLUP_VERSION", vm.toString(ROLLUP_VERSION));
    vm.setEnv("OXIDE_ACCOUNT_REGISTRY", vm.toString(address(accountRegistry)));
    vm.setEnv("OXIDE_PRICE_FEED", vm.toString(address(new MockV3Aggregator(8, 2500e8))));
    vm.setEnv("OXIDE_MANIFEST_PATH", "out/test-oxide-deploy-manifest.json");
    vm.setEnv("OXIDE_FPC_BENEFICIARY", vm.toString(bytes32(uint256(0xFBC))));
    TestERC20 feeAsset = new TestERC20("Fee", "FEE", address(this));
    rollup.setFeeAsset(IERC20(address(feeAsset)));
    rollup.setFeeAssetPortal(IFeeJuicePortal(address(0xFEEB)));
  }

  function testRunWiresPortalGatewaySubsidyAndSubmitter() external {
    _prepareRun();
    DeployOxide.Deployment memory d = new DeployOxide().run();
    DepositGateway gateway = DepositGateway(d.depositGateway);
    assertEq(address(gateway.PORTAL()), d.portal);
    assertEq(address(gateway.UNDERLYING()), address(underlying));
    assertEq(gateway.ACCOUNT_REGISTRY(), address(accountRegistry));
    assertEq(DepositSubsidyManager(d.depositSubsidyManager).GATEWAY(), d.depositGateway);
    assertEq(address(FirstProverProofSubmitter(d.firstProverProofSubmitter).PORTAL()), d.portal);
    assertEq(address(FirstProverProofSubmitter(d.firstProverProofSubmitter).ROLLUP()), address(rollup));
    assertEq(PlainWithdrawalExecutor(d.plainWithdrawalExecutor).PORTAL(), d.portal);
    assertEq(address(PlainWithdrawalExecutor(d.plainWithdrawalExecutor).ASSET()), address(underlying));
  }
}
