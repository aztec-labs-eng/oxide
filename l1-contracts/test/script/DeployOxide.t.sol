// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {DeployOxide} from "../../script/DeployOxide.s.sol";
import {OxideScript} from "../../script/OxideScript.sol";
import {DepositSubsidyManager} from "@periphery/DepositSubsidyManager.sol";
import {SIPABase} from "@periphery/SIPABase.sol";
import {DEPOSIT_FEE} from "@periphery/DepositSIPA.sol";
import {REGISTRATION_SWEEP_FEE} from "@periphery/RegistrationSIPA.sol";
import {FirstProverProofSubmitter} from "@periphery/FirstProverProofSubmitter.sol";
import {IFPCFunder} from "@periphery/interfaces/IFPCFunder.sol";
import {OxidePortal} from "@core/OxidePortal.sol";
import {Pool} from "@periphery/Pool.sol";
import {ITippedPortal} from "@core/interfaces/ITippedPortal.sol";
import {MockV3Aggregator} from "@test/mocks/MockV3Aggregator.sol";
import {IFeeJuicePortal} from "@aztec/core/interfaces/IFeeJuicePortal.sol";
import {TestERC20} from "@aztec/mock/TestERC20.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";

import {OxidePortalBase} from "../core/OxidePortalBase.t.sol";
import {FakeEnv} from "../helpers/FakeEnv.sol";

contract DeployOxideHarness is DeployOxide, FakeEnv {
  function _envRaw(string memory _name) internal view override(OxideScript, FakeEnv) returns (bool, string memory) {
    return FakeEnv._envRaw(_name);
  }
}

contract DeployOxideTest is OxidePortalBase {
  function _prepareRun() internal returns (DeployOxideHarness deploy, TestERC20 feeAsset) {
    deploy = new DeployOxideHarness();
    deploy.withEnv("OXIDE_OWNER", vm.toString(DEFAULT_SENDER));
    deploy.withEnv("OXIDE_TOKEN", vm.toString(address(underlying)));
    deploy.withEnv("OXIDE_CERT_MANAGER", vm.toString(address(certManager)));
    deploy.withEnv("OXIDE_NITRO_VALIDATOR", vm.toString(address(nitroValidator)));
    deploy.withEnv("OXIDE_REGISTRY", vm.toString(address(registry)));
    deploy.withEnv("OXIDE_ROLLUP_VERSION", vm.toString(ROLLUP_VERSION));
    deploy.withEnv("OXIDE_NAME_REGISTRY", vm.toString(address(nameRegistry)));
    deploy.withEnv("OXIDE_SIPA_FACTORY", vm.toString(address(sipaFactory)));
    deploy.withEnv("OXIDE_PRICE_FEED", vm.toString(address(ethUsdFeed)));
    deploy.withEnv("OXIDE_MANIFEST_PATH", "out/test-oxide-deploy-manifest.json");
    deploy.withEnv("OXIDE_FPC_BENEFICIARY", vm.toString(bytes32(uint256(0xFBC))));
    feeAsset = new TestERC20("Fee", "FEE", address(this));
    rollup.setFeeAsset(IERC20(address(feeAsset)));
    rollup.setFeeAssetPortal(IFeeJuicePortal(address(0xFEEB)));
    vm.prank(OWNER);
    sipaFactory.transferOwnership(DEFAULT_SENDER);
  }

  function test_runSetsDepositConfig() public {
    (DeployOxideHarness deploy, TestERC20 feeAsset) = _prepareRun();

    DeployOxide.Deployment memory d = deploy.run();

    assertEq(address(OxidePortal(d.portal).UNDERLYING()), address(underlying));
    assertEq(OxidePortal(d.portal).FPC_FUNDER(), d.fpcFunder);
    assertEq(OxidePortal(d.portal).FPC_FUNDING_CUT(), 10e16);
    assertEq(IFPCFunder(d.fpcFunder).L2_BENEFICIARY(), bytes32(uint256(0xFBC)));
    assertEq(address(IFPCFunder(d.fpcFunder).FEE_ASSET()), address(feeAsset));
    assertEq(address(IFPCFunder(d.fpcFunder).FEE_JUICE_PORTAL()), address(0xFEEB));
    (uint128 approximateMinProfit, uint128 max, uint128 minFee) =
      DepositSubsidyManager(d.depositSubsidyManager).$depositConfig();
    assertEq(approximateMinProfit, 0.1e18);
    assertEq(max, 12e18);
    assertEq(minFee, DEPOSIT_FEE);
    assertTrue(d.operationExecutor.code.length > 0);
    assertEq(address(FirstProverProofSubmitter(d.firstProverProofSubmitter).ROLLUP()), address(rollup));
    assertEq(address(FirstProverProofSubmitter(d.firstProverProofSubmitter).POOL()), d.pool);
  }

  function test_runMovesDepositSubsidyManagerToPostDeployOwner() public {
    (DeployOxideHarness deploy,) = _prepareRun();

    DeployOxide.Deployment memory kept = deploy.run();
    assertEq(DepositSubsidyManager(kept.depositSubsidyManager).owner(), DEFAULT_SENDER);

    address postDeployOwner = address(0xB0B);
    deploy.withEnv("OXIDE_POST_DEPLOY_OWNER", vm.toString(postDeployOwner));
    DeployOxide.Deployment memory moved = deploy.run();

    DepositSubsidyManager manager = DepositSubsidyManager(moved.depositSubsidyManager);
    assertEq(manager.owner(), postDeployOwner);
    (uint128 approximateMinProfit,,) = manager.$depositConfig();
    assertEq(approximateMinProfit, 0.1e18);
  }

  function test_runBlessesIntentImplementationsAgainstTheVersionsPool() public {
    (DeployOxideHarness deploy,) = _prepareRun();

    DeployOxide.Deployment memory d = deploy.run();

    assertTrue(sipaFactory.intentOf(d.depositSIPAImplementation) == SIPABase.Intent.Deposit);
    assertTrue(sipaFactory.intentOf(d.registrationSIPAImplementation) == SIPABase.Intent.Registration);
    assertEq(sipaFactory.implementationFor(d.pool, SIPABase.Intent.Deposit), d.depositSIPAImplementation);
    assertEq(sipaFactory.implementationFor(d.pool, SIPABase.Intent.Registration), d.registrationSIPAImplementation);

    assertEq(address(SIPABase(d.depositSIPAImplementation).DEPOSIT_POOL()), d.pool);
    assertEq(address(SIPABase(d.registrationSIPAImplementation).DEPOSIT_POOL()), d.pool);
    assertEq(SIPABase(d.depositSIPAImplementation).DEPOSIT_FEE(), DEPOSIT_FEE);
    assertEq(SIPABase(d.registrationSIPAImplementation).DEPOSIT_FEE(), REGISTRATION_SWEEP_FEE);
  }

  function test_runRegistersPortalThenRenouncesPoolOwnership() public {
    (DeployOxideHarness deploy,) = _prepareRun();

    DeployOxide.Deployment memory d = deploy.run();

    Pool pool = Pool(d.pool);
    assertEq(address(pool.$portalFor(IERC20(address(underlying)))), d.portal);
    assertEq(address(pool.$tokenOf(ITippedPortal(d.portal))), address(underlying));
    assertEq(pool.owner(), address(0));
  }

  function test_versionIndependentDeploySkipsTokenWhenGatedOff() public {
    DeployOxideHarness deploy = new DeployOxideHarness();
    deploy.withEnv("OXIDE_DEPLOY_TOKEN", "false");
    (address token, address certManagerAddr, address nitroValidatorAddr) = deploy.deployVersionIndependentContracts();
    assertEq(token, address(0));
    assertTrue(certManagerAddr.code.length > 0);
    assertTrue(nitroValidatorAddr.code.length > 0);

    deploy.withEnv("OXIDE_DEPLOY_TOKEN", "true");
    (token,,) = deploy.deployVersionIndependentContracts();
    assertTrue(token.code.length > 0);
  }
}
