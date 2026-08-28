// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {DeployOxide} from "../../script/DeployOxide.s.sol";
import {DepositSubsidyManager} from "@periphery/DepositSubsidyManager.sol";
import {DepositGateway} from "@periphery/DepositGateway.sol";
import {PlainWithdrawalExecutor} from "@periphery/PlainWithdrawalExecutor.sol";
import {DEPOSIT_FEE} from "@periphery/DepositFeeStore.sol";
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

/// Runs the deploy script's entrypoints against the mock Aztec fixtures, pinning the env-var
/// wiring, the token gate, the deposit config, and the portal registration the Pool renounce closes.
contract DeployOxideTest is OxidePortalBase {
  /// Env wiring and rollup fixtures every `run()` needs. Returns the fee asset the FPCFunder binds to.
  function _prepareRun() internal returns (TestERC20 feeAsset) {
    // Owner must match the broadcast sender (forge's default here) for the owner-only calls the script makes.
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
    // A real token: the funder's constructor approves the fee juice portal on it.
    feeAsset = new TestERC20("Fee", "FEE", address(this));
    rollup.setFeeAsset(IERC20(address(feeAsset)));
    rollup.setFeeAssetPortal(IFeeJuicePortal(address(0xFEEB)));
  }

  function test_runSetsDepositConfig() public {
    TestERC20 feeAsset = _prepareRun();

    DeployOxide.Deployment memory d = new DeployOxide().run();

    assertEq(address(OxidePortal(d.portal).UNDERLYING()), address(underlying));
    assertEq(OxidePortal(d.portal).FPC_FUNDER(), d.fpcFunder);
    assertEq(OxidePortal(d.portal).FPC_FUNDING_CUT(), 25e16); // defaults to 0.25 USD in an 18-dec stablecoin
    assertEq(IFPCFunder(d.fpcFunder).L2_BENEFICIARY(), bytes32(uint256(0xFBC)));
    assertEq(address(IFPCFunder(d.fpcFunder).FEE_ASSET()), address(feeAsset));
    assertEq(address(IFPCFunder(d.fpcFunder).FEE_JUICE_PORTAL()), address(0xFEEB));
    (uint128 approximateMinProfit, uint128 max, uint128 minFee) =
      DepositSubsidyManager(d.depositSubsidyManager).$depositConfig();
    assertEq(approximateMinProfit, 0.1e18);
    assertEq(max, 0.25e18);
    assertEq(minFee, DEPOSIT_FEE); // defaults to the sender-funded deposit fee
    DepositGateway gateway = DepositGateway(d.depositGateway);
    assertEq(gateway.PORTAL(), d.portal);
    assertEq(gateway.ACCOUNT_REGISTRY(), address(accountRegistry));
    assertEq(address(gateway.TOKEN()), address(underlying));
    assertEq(d.usdcToDaiAdapter, address(0));
    assertEq(d.usdtToDaiAdapter, address(0));
    assertEq(DepositSubsidyManager(d.depositSubsidyManager).GATEWAY(), d.depositGateway);
    assertTrue(d.operationExecutor.code.length > 0);
    assertTrue(d.plainWithdrawalExecutor.code.length > 0);
    assertEq(PlainWithdrawalExecutor(d.plainWithdrawalExecutor).PORTAL(), d.portal);
    assertEq(address(PlainWithdrawalExecutor(d.plainWithdrawalExecutor).ASSET()), address(underlying));
    assertEq(address(FirstProverProofSubmitter(d.firstProverProofSubmitter).ROLLUP()), address(rollup));
    assertEq(address(FirstProverProofSubmitter(d.firstProverProofSubmitter).PORTAL()), d.portal);
  }

  /// `OXIDE_POST_DEPLOY_OWNER` hands the configured DepositSubsidyManager to another account; without it the manager
  /// stays with the deploy-time owner. Both directions share one test on purpose: `vm.setEnv` writes the process
  /// environment, and forge runs the tests in a suite concurrently, so two tests over one key would race.
  function test_runMovesDepositSubsidyManagerToPostDeployOwner() public {
    _prepareRun();

    // An empty value reads as unset, and is set here rather than assumed so an exported var cannot skew the test.
    vm.setEnv("OXIDE_POST_DEPLOY_OWNER", "");
    DeployOxide.Deployment memory kept = new DeployOxide().run();
    assertEq(DepositSubsidyManager(kept.depositSubsidyManager).owner(), DEFAULT_SENDER);

    address postDeployOwner = address(0xB0B);
    vm.setEnv("OXIDE_POST_DEPLOY_OWNER", vm.toString(postDeployOwner));
    DeployOxide.Deployment memory moved = new DeployOxide().run();

    DepositSubsidyManager manager = DepositSubsidyManager(moved.depositSubsidyManager);
    assertEq(manager.owner(), postDeployOwner);
    (uint128 approximateMinProfit,,) = manager.$depositConfig();
    assertEq(approximateMinProfit, 0.1e18); // configured before the handover
  }

  /// The Portal must be bound before the script gives up the Pool ownership that binding needs.
  function test_runBindsPortalThenRenouncesPoolOwnership() public {
    _prepareRun();

    DeployOxide.Deployment memory d = new DeployOxide().run();

    Pool pool = Pool(d.pool);
    assertEq(address(pool.$portal()), d.portal);
    assertEq(address(pool.TOKEN()), address(underlying));
    assertEq(pool.owner(), address(0));
  }

  function test_versionIndependentDeploySkipsTokenWhenGatedOff() public {
    vm.setEnv("OXIDE_DEPLOY_TOKEN", "false");
    (address token, address certManagerAddr, address nitroValidatorAddr) =
      new DeployOxide().deployVersionIndependentContracts();
    assertEq(token, address(0));
    assertTrue(certManagerAddr.code.length > 0);
    assertTrue(nitroValidatorAddr.code.length > 0);

    vm.setEnv("OXIDE_DEPLOY_TOKEN", "true");
    (token,,) = new DeployOxide().deployVersionIndependentContracts();
    assertTrue(token.code.length > 0);
  }
}
