// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;
import {DeployOxide} from "../../script/DeployOxide.s.sol";
import {OxideScript} from "../../script/OxideScript.sol";
import {DepositSubsidy} from "@periphery/DepositSubsidy.sol";
import {SIPABase} from "@periphery/SIPABase.sol";
import {DEPOSIT_TIP} from "@test/helpers/SIPAConstants.sol";
import {RegistrationSIPA, REGISTRATION_SWEEP_FEE} from "@periphery/RegistrationSIPA.sol";
import {SIPACore} from "@periphery/SIPACore.sol";
import {UpdateMetadataSIPA} from "@periphery/UpdateMetadataSIPA.sol";
import {ForwardingTable} from "@periphery/ForwardingTable.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {FirstProverProofSubmitter} from "@periphery/FirstProverProofSubmitter.sol";
import {IFPCFunder} from "@periphery/interfaces/IFPCFunder.sol";
import {OxidePortal} from "@core/OxidePortal.sol";
import {PortalFactory} from "@core/PortalFactory.sol";
import {PlainWithdrawalExecutor} from "@periphery/PlainWithdrawalExecutor.sol";
import {MockV3Aggregator} from "@test/mocks/MockV3Aggregator.sol";
import {IFeeJuicePortal} from "@aztec/core/interfaces/IFeeJuicePortal.sol";
import {TestERC20} from "@aztec/mock/TestERC20.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";

import {OxidePortalBase} from "@test/core/OxidePortalBase.t.sol";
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
    deploy.withEnv("OXIDE_TEE_REGISTRY", vm.toString(address(teeRegistry)));
    deploy.withEnv("OXIDE_REGISTRY", vm.toString(address(registry)));
    deploy.withEnv("OXIDE_ROLLUP_VERSION", vm.toString(ROLLUP_VERSION));
    deploy.withEnv("OXIDE_L2_TOKEN", vm.toString(L2_TOKEN));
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

  function test_deployPortalFactoryPredictsThePortalThatRunDeploys() public {
    (DeployOxideHarness deploy,) = _prepareRun();

    (address portalFactory, address predictedPortal) = deploy.deployPortalFactory();
    deploy.withEnv("OXIDE_PORTAL_FACTORY", vm.toString(portalFactory));
    deploy.withEnv("OXIDE_PORTAL", vm.toString(predictedPortal));
    DeployOxide.Deployment memory d = deploy.run();

    assertEq(d.portalFactory, portalFactory);
    assertEq(d.portal, predictedPortal);
  }

  function test_runRevertsWhenTheCapsChangedAfterThePrediction() public {
    (DeployOxideHarness deploy,) = _prepareRun();
    (address portalFactory, address predictedPortal) = deploy.deployPortalFactory();
    deploy.withEnv("OXIDE_PORTAL_FACTORY", vm.toString(portalFactory));
    deploy.withEnv("OXIDE_PORTAL", vm.toString(predictedPortal));
    deploy.withEnv("OXIDE_GLOBAL_LIMIT", vm.toString(uint256(1e18)));

    vm.expectPartialRevert(DeployOxide.DeployOxide__PortalMismatch.selector);
    deploy.run();
  }

  function test_runSetsDepositConfig() public {
    (DeployOxideHarness deploy, TestERC20 feeAsset) = _prepareRun();

    DeployOxide.Deployment memory d = _run(deploy);

    assertEq(address(OxidePortal(d.portal).UNDERLYING()), address(underlying));
    assertEq(IFPCFunder(d.fpcFunder).L2_BENEFICIARY(), bytes32(uint256(0xFBC)));
    assertEq(address(IFPCFunder(d.fpcFunder).FEE_ASSET()), address(feeAsset));
    assertEq(address(IFPCFunder(d.fpcFunder).FEE_JUICE_PORTAL()), address(0xFEEB));
    (uint128 approximateMinProfit, uint128 max, uint128 minFee, uint128 minCreditedAmount, uint128 overheadGas) =
      DepositSubsidy(d.depositSubsidy).$depositConfig();
    assertEq(approximateMinProfit, 0.1e18);
    assertEq(max, 12e18);
    assertEq(minFee, DEPOSIT_TIP);
    assertEq(minCreditedAmount, 1e18);
    assertEq(overheadGas, 0);
    assertTrue(d.operationExecutor.code.length > 0);
    assertEq(address(FirstProverProofSubmitter(d.firstProverProofSubmitter).ROLLUP()), address(rollup));
  }

  function test_runRevertsWhenThePortalFactoryIsForAnotherRollupVersion() public {
    (DeployOxideHarness deploy,) = _prepareRun();
    (address portalFactory, address predictedPortal) = deploy.deployPortalFactory();
    deploy.withEnv("OXIDE_PORTAL_FACTORY", vm.toString(portalFactory));
    deploy.withEnv("OXIDE_PORTAL", vm.toString(predictedPortal));
    vm.mockCall(portalFactory, abi.encodeWithSignature("ROLLUP_VERSION()"), abi.encode(ROLLUP_VERSION + 1));

    vm.expectRevert(abi.encodeWithSelector(DeployOxide.DeployOxide__PortalFactoryMismatch.selector, portalFactory));
    deploy.run();
  }

  function test_runRevertsWhenThePortalFactoryUsesAnotherTeeRegistry() public {
    (DeployOxideHarness deploy,) = _prepareRun();
    (address portalFactory, address predictedPortal) = deploy.deployPortalFactory();
    deploy.withEnv("OXIDE_PORTAL_FACTORY", vm.toString(portalFactory));
    deploy.withEnv("OXIDE_PORTAL", vm.toString(predictedPortal));
    vm.mockCall(portalFactory, abi.encodeWithSignature("TEE_REGISTRY()"), abi.encode(address(0xDEAD)));

    vm.expectRevert(abi.encodeWithSelector(DeployOxide.DeployOxide__PortalFactoryMismatch.selector, portalFactory));
    deploy.run();
  }

  function test_runMovesOwnedContractsToPostDeployOwner() public {
    (DeployOxideHarness deploy,) = _prepareRun();

    DeployOxide.Deployment memory kept = _run(deploy);
    assertEq(DepositSubsidy(kept.depositSubsidy).owner(), DEFAULT_SENDER);
    assertEq(PortalFactory(kept.portalFactory).owner(), DEFAULT_SENDER);

    address postDeployOwner = address(0xB0B);
    deploy.withEnv("OXIDE_POST_DEPLOY_OWNER", vm.toString(postDeployOwner));
    DeployOxide.Deployment memory moved = _run(deploy);

    DepositSubsidy depositSubsidy = DepositSubsidy(moved.depositSubsidy);
    assertEq(depositSubsidy.owner(), postDeployOwner);
    assertEq(PortalFactory(moved.portalFactory).owner(), postDeployOwner);
    assertEq(ForwardingTable(moved.forwardingTable).owner(), postDeployOwner);
    (uint128 approximateMinProfit,,,,) = depositSubsidy.$depositConfig();
    assertEq(approximateMinProfit, 0.1e18);
  }

  function test_runReadsTheMinimumCreditedAmountFromTheEnvironment() public {
    (DeployOxideHarness deploy,) = _prepareRun();
    deploy.withEnv("OXIDE_DEPOSIT_MIN_CREDITED_AMOUNT", "5000000000000000000");

    DeployOxide.Deployment memory d = _run(deploy);

    (,,, uint128 minCreditedAmount,) = DepositSubsidy(d.depositSubsidy).$depositConfig();
    assertEq(minCreditedAmount, 5e18);
  }

  function test_runReadsTheOverheadGasFromTheEnvironment() public {
    (DeployOxideHarness deploy,) = _prepareRun();
    deploy.withEnv("OXIDE_DEPOSIT_OVERHEAD_GAS", "30000");

    DeployOxide.Deployment memory d = _run(deploy);

    (,,,, uint128 storedOverheadGas) = DepositSubsidy(d.depositSubsidy).$depositConfig();
    assertEq(storedOverheadGas, 30_000);
  }

  function test_runBlessesIntentImplementations() public {
    (DeployOxideHarness deploy,) = _prepareRun();

    DeployOxide.Deployment memory d = _run(deploy);

    assertTrue(sipaFactory.intentOf(d.depositSIPAImplementation) == SIPACore.Intent.Deposit);
    assertTrue(sipaFactory.intentOf(d.registrationSIPAImplementation) == SIPACore.Intent.Registration);
    assertTrue(sipaFactory.intentOf(d.updateMetadataSIPAImplementation) == SIPACore.Intent.UpdateMetadata);
    assertEq(sipaFactory.tableImplementationFor(SIPACore.Intent.Deposit), d.depositSIPAImplementation);
    assertEq(sipaFactory.tableImplementationFor(SIPACore.Intent.UpdateMetadata), d.updateMetadataSIPAImplementation);
    assertEq(sipaFactory.implementationFor(d.portal, SIPACore.Intent.Registration), d.registrationSIPAImplementation);

    assertEq(address(SIPABase(d.registrationSIPAImplementation).PORTAL()), d.portal);
    assertEq(SIPABase(d.registrationSIPAImplementation).DEPOSIT_FEE(), REGISTRATION_SWEEP_FEE);
    assertEq(address(UpdateMetadataSIPA(d.updateMetadataSIPAImplementation).NAME_REGISTRY()), address(nameRegistry));
  }

  function test_runReusesTheTableImplementationsOfTheFactory() public {
    (DeployOxideHarness deploy,) = _prepareRun();

    DeployOxide.Deployment memory first = _run(deploy);
    deploy.withEnv("OXIDE_GLOBAL_LIMIT", vm.toString(uint256(60_000e18)));
    DeployOxide.Deployment memory second = _run(deploy);

    assertEq(second.depositSIPAImplementation, first.depositSIPAImplementation);
    assertEq(second.updateMetadataSIPAImplementation, first.updateMetadataSIPAImplementation);
  }

  function test_runListsThePortalInTheForwardingTable() public {
    (DeployOxideHarness deploy,) = _prepareRun();
    deploy.withEnv("OXIDE_DEPOSIT_FEE", "1000000000000000");

    DeployOxide.Deployment memory d = _run(deploy);

    ForwardingTable table = ForwardingTable(d.forwardingTable);
    (IOxidePortal rowPortal, uint128 tip, uint128 depositFee, address beneficiary) = table.rowFor(address(underlying));
    assertEq(address(rowPortal), d.portal);
    assertEq(tip, DEPOSIT_TIP);
    assertEq(depositFee, 1e15);
    assertEq(beneficiary, d.fpcFunder);
    assertEq(table.ROLLUP_VERSION(), ROLLUP_VERSION);
    assertTrue(DepositSubsidy(d.depositSubsidy).$allowedTables(d.forwardingTable));
  }

  function test_runWiresPortalSubsidyAndSubmitter() public {
    (DeployOxideHarness deploy,) = _prepareRun();

    DeployOxide.Deployment memory d = _run(deploy);

    assertEq(address(RegistrationSIPA(d.registrationSIPAImplementation).NAME_REGISTRY()), address(nameRegistry));
    assertEq(OxidePortal(d.portal).ROLLUP_VERSION(), ROLLUP_VERSION);
    assertEq(OxidePortal(d.portal).L2_TOKEN(), L2_TOKEN);
    assertEq(DepositSubsidy(d.depositSubsidy).PORTAL(), d.portal);
    assertEq(address(DepositSubsidy(d.depositSubsidy).SIPA_FACTORY()), address(sipaFactory));
    assertEq(address(FirstProverProofSubmitter(d.firstProverProofSubmitter).ROLLUP()), address(rollup));
    assertEq(PlainWithdrawalExecutor(d.plainWithdrawalExecutor).PORTAL(), d.portal);
    assertEq(address(PlainWithdrawalExecutor(d.plainWithdrawalExecutor).ASSET()), address(underlying));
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

  function _run(DeployOxideHarness _deploy) internal returns (DeployOxide.Deployment memory) {
    (address portalFactory, address predictedPortal) = _deploy.deployPortalFactory();
    _deploy.withEnv("OXIDE_PORTAL_FACTORY", vm.toString(portalFactory));
    _deploy.withEnv("OXIDE_PORTAL", vm.toString(predictedPortal));
    return _deploy.run();
  }
}
