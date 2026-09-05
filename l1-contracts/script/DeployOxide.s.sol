// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Script} from "forge-std/Script.sol";
import {console} from "forge-std/console.sol";

import {FirstProverProofSubmitter} from "@periphery/FirstProverProofSubmitter.sol";
import {FPCFunderDAI} from "@periphery/fpc_funder/FPCFunderDAI.sol";
import {FPCFunderTestnet} from "@test/mocks/FPCFunderTestnet.sol";
import {OperationExecutor} from "@periphery/OperationExecutor.sol";
import {Pool} from "@periphery/Pool.sol";
import {DepositSubsidyManager} from "@periphery/DepositSubsidyManager.sol";
import {DEPOSIT_FEE} from "@periphery/DepositFeeStore.sol";
import {AggregatorV3Interface} from "@periphery/interfaces/AggregatorV3Interface.sol";
import {SIPAFactory} from "@periphery/SIPAFactory.sol";
import {DepositSIPA} from "@periphery/DepositSIPA.sol";
import {RegistrationSIPA} from "@periphery/RegistrationSIPA.sol";
import {IDepositPool} from "@periphery/interfaces/IDepositPool.sol";
import {ITippedPortal} from "@core/interfaces/ITippedPortal.sol";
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
    address nameRegistry;
    address sipaFactory;
    address depositFeeStore;
    uint256 rate;
    uint256 globalLimit;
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
    i.nameRegistry = vm.envAddress("OXIDE_NAME_REGISTRY");
    // The permanent factory and the deployment's fee store; this script deploys the version's intent
    // implementations against them and blesses the pair.
    i.sipaFactory = vm.envAddress("OXIDE_SIPA_FACTORY");
    i.depositFeeStore = vm.envAddress("OXIDE_DEPOSIT_FEE_STORE");
    // Production deposit caps: a $50k token bucket that refills over one day. Devnets lift the cap with the env vars.
    i.rate = vm.envOr("OXIDE_RATE", uint256(50_000e18) / 86_400);
    i.globalLimit = vm.envOr("OXIDE_GLOBAL_LIMIT", uint256(50_000e18));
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
    address pool;
    address depositSubsidyManager;
    address frozenNotes;
    address frozenDeposit;
    address unprocessedDeposit;
    address operationExecutor;
    address firstProverProofSubmitter;
    address fpcFunder;
    address depositSIPAImplementation;
    address registrationSIPAImplementation;
  }

  /**
   * @notice Deploys one rollup version's L1 tuple against the environment's permanent handles.
   *
   *         Order matters at the head: the Pool pins the environment's DepositFeeStore
   *         (`OXIDE_DEPOSIT_FEE_STORE`), then the two intent implementations bind that Pool and the same fee store,
   *         then both are blessed on the permanent factory (`OXIDE_SIPA_FACTORY`). Nothing is circular: the factory
   *         constructs no implementation, so it can predate every version it serves.
   *
   *         `bless` is owner-gated on the factory, so the broadcast key must be the factory owner — the same
   *         `portal-deployer-key` the environment deploy used. It also refuses an implementation whose fee store
   *         disagrees with its pool's, which is why both read the one `i.depositFeeStore` here.
   */
  function run() external returns (Deployment memory d) {
    PortalInputs memory i = _readInputs();

    IRollup rollup = IRollup(address(i.registry.getRollup(i.rollupVersion)));

    vm.startBroadcast();

    Pool poolContract = new Pool(rollup, i.owner, i.nameRegistry, i.depositFeeStore);
    d.pool = address(poolContract);

    // The intent implementations carry this version's pool and the deployment's fee store as immutables, so every
    // clone of them settles there and no SIPA names either. That is what makes them version-scoped: they follow the
    // pool, and the factory they are blessed on is the environment's permanent one. Blessing is add-only, so a SIPA
    // funded against an earlier version's implementations stays sweepable after this one lands.
    d.depositSIPAImplementation = address(new DepositSIPA(IDepositPool(d.pool), i.depositFeeStore));
    d.registrationSIPAImplementation = address(new RegistrationSIPA(IDepositPool(d.pool), i.depositFeeStore));
    SIPAFactory(i.sipaFactory).bless(d.depositSIPAImplementation);
    SIPAFactory(i.sipaFactory).bless(d.registrationSIPAImplementation);

    d.firstProverProofSubmitter = address(new FirstProverProofSubmitter(rollup, poolContract));
    d.operationExecutor = address(new OperationExecutor());
    d.frozenNotes = address(new FrozenNotesRefundVerifier());
    d.frozenDeposit = address(new FrozenDepositRefundVerifier());
    d.unprocessedDeposit = address(new UnprocessedDepositRefundVerifier());
    d.fpcFunder = _deployFpcFunder(i);

    d.portal = address(
      new OxidePortal(
        i.owner,
        d.pool,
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
    {
      DepositSubsidyManager depositSubsidyManagerContract =
        new DepositSubsidyManager(i.owner, d.portal, i.priceFeed, SIPAFactory(i.sipaFactory));
      // Set with the deploy so the relayer's profitability floor is live from block one (18-dec USD).
      depositSubsidyManagerContract.setDepositConfig(
        uint128(vm.envOr("OXIDE_DEPOSIT_MIN_PROFIT", uint256(0.1e18))),
        // Sized on the dearest sweep the deposit path runs, a registration. Measured on chain at 758,812 gas,
        // which after the refund it earns back and the intrinsic and calldata the model does not price is some
        // 709,000 of modeled gas. At 5 gwei and ETH at 3,000 USD that pays out 10.58 USD, so 12 clears it, and the
        // ceiling starts clipping at about 5.67 gwei; above that a registration defers until gas calms down, as
        // expensive sweeps always have.
        //
        // It is not sized higher because it is also the bound on a bad-but-valid price-feed answer: the staleness
        // and negative-answer guards reject a broken feed, but an inflated one would otherwise convert real gas
        // into an arbitrarily large payout, and this is what stops that. Sizing it for a registration at a
        // congested basefee would give up that second job.
        uint128(vm.envOr("OXIDE_DEPOSIT_MAX", uint256(12e18))),
        // Fee floor defaults to the sender-funded deposit fee, above the profit target so a below-fee deposit
        // draws no subsidy.
        uint128(vm.envOr("OXIDE_DEPOSIT_MIN_FEE", DEPOSIT_FEE)),
        // The quote pays for gas at this much under what the relayer pays for it, so burning gas to inflate the
        // measurement always loses money — including for a relayer that gets its own priority fee back, which is the
        // only margin left now that the quote prices no tip at all. 0.01 gwei costs a registration sweep about 0.017
        // USD at 3,000 USD/ETH; a floor large enough to read as a headline number (0.05 gwei and up) takes a
        // registration below break-even at every basefee.
        uint128(vm.envOr("OXIDE_DEPOSIT_START_PRICE_WEI", uint256(0.01 gwei)))
      );
      // Config first: `setDepositConfig` is owner-only, so the manager can only move after it is configured.
      if (i.postDeployOwner != i.owner) {
        depositSubsidyManagerContract.transferOwnership(i.postDeployOwner);
      }
      d.depositSubsidyManager = address(depositSubsidyManagerContract);
    }

    poolContract.registerPortal(ITippedPortal(d.portal));
    // We currently only support one portal, so we can renounce ownership after setting it up.
    poolContract.renounceOwnership();

    vm.stopBroadcast();

    console.log("DepositSubsidyManager            ", d.depositSubsidyManager);
    console.log("  owner                          ", i.postDeployOwner);
    console.log("Pool                             ", d.pool);
    console.log("FrozenNotesRefundVerifier        ", d.frozenNotes);
    console.log("FrozenDepositRefundVerifier      ", d.frozenDeposit);
    console.log("UnprocessedDepositRefundVerifier ", d.unprocessedDeposit);
    console.log("OperationExecutor                ", d.operationExecutor);
    console.log("FirstProverProofSubmitter        ", d.firstProverProofSubmitter);
    console.log("FPCFunder                        ", d.fpcFunder);
    console.log("DepositSIPA implementation       ", d.depositSIPAImplementation);
    console.log("RegistrationSIPA implementation  ", d.registrationSIPAImplementation);
    console.log("OxidePortal                        ", d.portal);

    _writeManifest(d);
  }

  /// @dev Mainnet gets the fully code-fixed DAI route (`FPCFunderDAI`); every other chain gets the single-pool
  ///      `FPCFunderTestnet` from the portal underlying to the fee asset, with the router and pool key hardcoded
  ///      in the contract.
  function _deployFpcFunder(PortalInputs memory i) internal returns (address) {
    if (block.chainid == 1) {
      return address(new FPCFunderDAI(i.registry, i.rollupVersion, i.fpcBeneficiary, i.priceFeed));
    }
    return address(new FPCFunderTestnet(i.registry, i.rollupVersion, i.fpcBeneficiary, i.token));
  }

  function _writeManifest(Deployment memory d) internal {
    string memory manifestPath = vm.envOr("OXIDE_MANIFEST_PATH", string("out/oxide-deploy-manifest.json"));
    string memory obj = "oxideDeployManifest";
    vm.serializeAddress(obj, "portal", d.portal);
    vm.serializeAddress(obj, "pool", d.pool);
    vm.serializeAddress(obj, "depositSubsidyManager", d.depositSubsidyManager);
    vm.serializeAddress(obj, "frozenNotes", d.frozenNotes);
    vm.serializeAddress(obj, "frozenDeposit", d.frozenDeposit);
    vm.serializeAddress(obj, "unprocessedDeposit", d.unprocessedDeposit);
    vm.serializeAddress(obj, "operationExecutor", d.operationExecutor);
    vm.serializeAddress(obj, "fpcFunder", d.fpcFunder);
    vm.serializeAddress(obj, "depositSIPAImplementation", d.depositSIPAImplementation);
    vm.serializeAddress(obj, "registrationSIPAImplementation", d.registrationSIPAImplementation);
    string memory json = vm.serializeAddress(obj, "firstProverProofSubmitter", d.firstProverProofSubmitter);
    vm.writeJson(json, manifestPath);
  }
}
