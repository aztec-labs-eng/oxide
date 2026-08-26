// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Script} from "forge-std/Script.sol";
import {console} from "forge-std/console.sol";

import {FirstProverProofSubmitter} from "@periphery/FirstProverProofSubmitter.sol";
import {FPCFunderDAI} from "@periphery/fpc_funder/FPCFunderDAI.sol";
import {FPCFunderTestnet} from "@test/mocks/FPCFunderTestnet.sol";
import {OperationExecutor} from "@periphery/OperationExecutor.sol";
import {PlainWithdrawalExecutor} from "@periphery/PlainWithdrawalExecutor.sol";
import {DepositRouter} from "@periphery/DepositRouter.sol";
import {Curve3PoolDepositSwapHelper, DAI} from "@periphery/Curve3PoolDepositSwapHelper.sol";
import {DepositSubsidyManager} from "@periphery/DepositSubsidyManager.sol";
import {FeeLib} from "@periphery/FeeLib.sol";
import {AggregatorV3Interface} from "@periphery/interfaces/AggregatorV3Interface.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {IFirstProverCapture} from "@core/interfaces/IFirstProverCapture.sol";
import {OxidePortal} from "@core/OxidePortal.sol";
import {CertManager} from "@core/lib/CertManager.sol";
import {NitroValidator} from "@core/lib/NitroValidator.sol";
import {ICertManager} from "@nitro-validator/ICertManager.sol";
import {INitroValidator} from "@core/lib/TEERegistrationLib.sol";

import {TestERC20} from "@aztec/mock/TestERC20.sol";

import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {IRollup} from "@aztec/core/interfaces/IRollup.sol";
import {IRegistry} from "@aztec/governance/interfaces/IRegistry.sol";
import {IVerifier} from "@aztec/core/interfaces/IVerifier.sol";

// All three generated files declare a `HonkVerifier`; alias them apart.
import {HonkVerifier as FrozenNotesRefundVerifier} from "@generated/FrozenNotesRefundVerifier.sol";
import {HonkVerifier as FrozenDepositRefundVerifier} from "@generated/FrozenDepositRefundVerifier.sol";
import {HonkVerifier as UnprocessedDepositRefundVerifier} from "@generated/UnprocessedDepositRefundVerifier.sol";

contract DeployOxide is Script {
  /**
   * @notice Deploys the version-independent contracts every oxide version's portal references.
   *         OXIDE_DEPLOY_TOKEN=false skips the TestERC20 (envs binding to a seeded mainnet ERC20).
   */
  function deployVersionIndependentContracts()
    external
    returns (address token, address certManager, address nitroValidator)
  {
    vm.startBroadcast();

    // Read inside the broadcast so msg.sender resolves to the --sender EOA, not forge's keyless default.
    address owner = vm.envOr("OXIDE_OWNER", msg.sender);

    if (vm.envOr("OXIDE_DEPLOY_TOKEN", true)) {
      token = address(new TestERC20("Test", "TST", owner));
    }
    CertManager cm = new CertManager();
    NitroValidator nv = new NitroValidator(ICertManager(address(cm)));

    vm.stopBroadcast();

    certManager = address(cm);
    nitroValidator = address(nv);
  }

  struct PortalInputs {
    address owner;
    address postDeployOwner;
    IERC20 token;
    ICertManager certManager;
    INitroValidator nitroValidator;
    IRegistry registry;
    uint256 rollupVersion;
    address accountRegistry;
    uint256 rate;
    uint256 globalLimit;
    uint256 depositFee;
    AggregatorV3Interface priceFeed;
    bytes32 fpcBeneficiary;
    uint256 fpcFundingCut;
  }

  function _readInputs() internal view returns (PortalInputs memory i) {
    // Owner must be non-zero (OZ Ownable rejects the zero owner).
    i.owner = vm.envOr("OXIDE_OWNER", address(0xA11CE));
    // Account the DepositSubsidyManager moves to once this script loads its config: the long-term owner, which can
    // retune the deposit config and defund the manager. Defaults to `OXIDE_OWNER`, which keeps the manager where the
    // deploy left it.
    i.postDeployOwner = vm.envOr("OXIDE_POST_DEPLOY_OWNER", i.owner);
    i.token = IERC20(vm.envOr("OXIDE_TOKEN", address(0x70CE)));
    i.certManager = ICertManager(vm.envOr("OXIDE_CERT_MANAGER", address(0xCE27)));
    i.nitroValidator = INitroValidator(vm.envOr("OXIDE_NITRO_VALIDATOR", address(0x07A1)));
    // No placeholders: the registry must resolve this exact version at construction.
    i.registry = IRegistry(vm.envAddress("OXIDE_REGISTRY"));
    i.rollupVersion = vm.envUint("OXIDE_ROLLUP_VERSION");
    i.accountRegistry = vm.envAddress("OXIDE_ACCOUNT_REGISTRY");
    // Production deposit caps: a $50k token bucket that refills over one day. Devnets lift the cap with the env vars.
    i.rate = vm.envOr("OXIDE_RATE", uint256(50_000e18) / 86_400);
    i.globalLimit = vm.envOr("OXIDE_GLOBAL_LIMIT", uint256(50_000e18));
    i.depositFee = vm.envOr("OXIDE_DEPOSIT_FEE", FeeLib.DEPOSIT_FEE);
    // The network's Chainlink ETH/USD feed is required — DepositSubsidyManager rejects a codeless one.
    i.priceFeed = AggregatorV3Interface(vm.envAddress("OXIDE_PRICE_FEED"));
    // No placeholder: the FPCFunder rejects a zero beneficiary.
    i.fpcBeneficiary = vm.envBytes32("OXIDE_FPC_BENEFICIARY");
    // 0.25 USD in an 18-decimal stablecoin.
    i.fpcFundingCut = vm.envOr("OXIDE_FPC_FUNDING_CUT", uint256(25e16));
  }

  /**
   * The addresses `run` deploys; also written as the JSON manifest the TS deploy step reads back.
   */
  struct Deployment {
    address portal;
    address depositRouter;
    address depositSwapHelper;
    uint256 depositFee;
    address depositSubsidyManager;
    address frozenNotes;
    address frozenDeposit;
    address unprocessedDeposit;
    address operationExecutor;
    address plainWithdrawalExecutor;
    address firstProverProofSubmitter;
    address fpcFunder;
  }

  function run() external returns (Deployment memory d) {
    PortalInputs memory i = _readInputs();

    IRollup rollup = IRollup(address(i.registry.getRollup(i.rollupVersion)));

    vm.startBroadcast();

    d.operationExecutor = address(new OperationExecutor());
    d.plainWithdrawalExecutor = address(new PlainWithdrawalExecutor());
    d.frozenNotes = address(new FrozenNotesRefundVerifier());
    d.frozenDeposit = address(new FrozenDepositRefundVerifier());
    d.unprocessedDeposit = address(new UnprocessedDepositRefundVerifier());
    d.fpcFunder = _deployFpcFunder(i);

    d.portal = address(
      new OxidePortal(
        i.owner,
        OxidePortal.FpcFunding({funder: d.fpcFunder, cut: i.fpcFundingCut}),
        i.certManager,
        i.nitroValidator,
        i.token,
        i.registry,
        i.rollupVersion,
        OxidePortal.RefundVerifiers({
          frozenNotes: IVerifier(d.frozenNotes),
          frozenDeposit: IVerifier(d.frozenDeposit),
          unprocessedDeposit: IVerifier(d.unprocessedDeposit)
        }),
        i.rate,
        i.globalLimit
      )
    );
    d.depositSwapHelper = _deployDepositSwapHelper(i.token);
    d.depositFee = i.depositFee;
    DepositRouter depositRouterContract =
      new DepositRouter(rollup, i.accountRegistry, IOxidePortal(d.portal), d.depositFee);
    d.depositRouter = address(depositRouterContract);
    d.firstProverProofSubmitter = address(new FirstProverProofSubmitter(rollup, IFirstProverCapture(d.portal)));
    {
      DepositSubsidyManager depositSubsidyManagerContract =
        new DepositSubsidyManager(i.owner, d.depositRouter, d.portal, i.priceFeed);
      // Set with the deploy so the relayer's profitability floor is live from block one (18-dec USD).
      depositSubsidyManagerContract.setDepositConfig(
        uint128(vm.envOr("OXIDE_DEPOSIT_MIN_PROFIT", uint256(0.1e18))),
        uint128(vm.envOr("OXIDE_DEPOSIT_MAX", uint256(0.25e18))),
        // Fee floor defaults to the sender-funded deposit fee, above the profit target so a below-fee deposit
        // draws no subsidy.
        uint128(vm.envOr("OXIDE_DEPOSIT_MIN_FEE", d.depositFee))
      );
      // Config first: `setDepositConfig` is owner-only, so the manager can only move after it is configured.
      if (i.postDeployOwner != i.owner) {
        depositSubsidyManagerContract.transferOwnership(i.postDeployOwner);
      }
      d.depositSubsidyManager = address(depositSubsidyManagerContract);
    }

    vm.stopBroadcast();

    console.log("DepositSubsidyManager            ", d.depositSubsidyManager);
    console.log("  owner                          ", i.postDeployOwner);
    console.log("DepositRouter                             ", d.depositRouter);
    console.log("DepositSwapHelper                         ", d.depositSwapHelper);
    console.log("DepositFee                                ", d.depositFee);
    console.log("FrozenNotesRefundVerifier        ", d.frozenNotes);
    console.log("FrozenDepositRefundVerifier      ", d.frozenDeposit);
    console.log("UnprocessedDepositRefundVerifier ", d.unprocessedDeposit);
    console.log("OperationExecutor                ", d.operationExecutor);
    console.log("PlainWithdrawalExecutor         ", d.plainWithdrawalExecutor);
    console.log("FirstProverProofSubmitter        ", d.firstProverProofSubmitter);
    console.log("FPCFunder                        ", d.fpcFunder);
    console.log("OxidePortal                        ", d.portal);

    _writeManifest(d);
  }

  /// @dev Mainnet gets the fully code-fixed DAI route (`FPCFunderDAI`); every other chain gets the single-pool
  ///      `FPCFunderTestnet` from the portal underlying to the fee asset, with the router and pool key hardcoded
  ///      in the contract.
  function _deployFpcFunder(PortalInputs memory i) internal returns (address) {
    if (block.chainid == 1) {
      return address(new FPCFunderDAI(i.registry, i.rollupVersion, i.fpcBeneficiary));
    }
    return address(new FPCFunderTestnet(i.registry, i.rollupVersion, i.fpcBeneficiary, i.token));
  }

  function _deployDepositSwapHelper(IERC20 token) internal returns (address) {
    address configured = vm.envOr("OXIDE_DEPOSIT_SWAP_HELPER", address(0));
    if (configured != address(0)) {
      return configured;
    }
    if (block.chainid == 1 && token == DAI) {
      return address(new Curve3PoolDepositSwapHelper());
    }
    return address(0);
  }

  function _writeManifest(Deployment memory d) internal {
    string memory manifestPath = vm.envOr("OXIDE_MANIFEST_PATH", string("out/oxide-deploy-manifest.json"));
    string memory obj = "oxideDeployManifest";
    vm.serializeAddress(obj, "portal", d.portal);
    vm.serializeAddress(obj, "depositRouter", d.depositRouter);
    vm.serializeAddress(obj, "depositSwapHelper", d.depositSwapHelper);
    vm.serializeAddress(obj, "depositSubsidyManager", d.depositSubsidyManager);
    vm.serializeAddress(obj, "frozenNotes", d.frozenNotes);
    vm.serializeAddress(obj, "frozenDeposit", d.frozenDeposit);
    vm.serializeAddress(obj, "unprocessedDeposit", d.unprocessedDeposit);
    vm.serializeAddress(obj, "operationExecutor", d.operationExecutor);
    vm.serializeAddress(obj, "plainWithdrawalExecutor", d.plainWithdrawalExecutor);
    vm.serializeAddress(obj, "fpcFunder", d.fpcFunder);
    vm.serializeAddress(obj, "firstProverProofSubmitter", d.firstProverProofSubmitter);
    string memory json = vm.serializeString(obj, "depositFee", vm.toString(d.depositFee));
    vm.writeJson(json, manifestPath);
  }
}
