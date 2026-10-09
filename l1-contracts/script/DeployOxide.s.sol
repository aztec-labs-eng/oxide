// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {SafeCast} from "@oz/utils/math/SafeCast.sol";
import {OxideScript} from "./OxideScript.sol";
import {console} from "forge-std/console.sol";

import {FirstProverProofSubmitter} from "@periphery/FirstProverProofSubmitter.sol";
import {FPCFunderDAI} from "@periphery/fpc_funder/FPCFunderDAI.sol";
import {FPCFunderTestnet} from "@test/mocks/FPCFunderTestnet.sol";
import {OperationExecutor} from "@periphery/OperationExecutor.sol";
import {PlainWithdrawalExecutor} from "@periphery/PlainWithdrawalExecutor.sol";
import {DepositSubsidy} from "@periphery/DepositSubsidy.sol";
import {DepositSIPA} from "@periphery/DepositSIPA.sol";
import {ForwardingTable} from "@periphery/ForwardingTable.sol";
import {IForwardingTable} from "@periphery/interfaces/IForwardingTable.sol";
import {AggregatorV3Interface} from "@periphery/interfaces/AggregatorV3Interface.sol";
import {UpdateMetadataSIPA} from "@periphery/UpdateMetadataSIPA.sol";
import {SIPAFactory} from "@periphery/SIPAFactory.sol";
import {SIPACore} from "@periphery/SIPACore.sol";
import {INameRegistry} from "@periphery/interfaces/INameRegistry.sol";
import {RegistrationSIPA, REGISTRATION_SWEEP_FEE} from "@periphery/RegistrationSIPA.sol";
import {PortalFactory} from "@core/PortalFactory.sol";
import {OxidePortal} from "@core/OxidePortal.sol";
import {ITeeRegistry} from "@core/interfaces/ITeeRegistry.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {CertManager} from "@core/lib/CertManager.sol";
import {NitroValidator} from "@core/lib/NitroValidator.sol";
import {ICertManager} from "@nitro-validator/ICertManager.sol";

import {TestERC20} from "@aztec/mock/TestERC20.sol";

import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {IRollup} from "@aztec/core/interfaces/IRollup.sol";
import {IRegistry} from "@aztec/governance/interfaces/IRegistry.sol";
import {IVerifier} from "@aztec/core/interfaces/IVerifier.sol";

import {HonkVerifier as FrozenNotesRefundVerifier} from "@generated/FrozenNotesRefundVerifier.sol";
import {HonkVerifier as FrozenDepositRefundVerifier} from "@generated/FrozenDepositRefundVerifier.sol";
import {HonkVerifier as UnprocessedDepositRefundVerifier} from "@generated/UnprocessedDepositRefundVerifier.sol";

uint256 constant DEFAULT_TX_AMOUNT_CAP = 2583e18;
uint256 constant DEFAULT_DEPOSIT_TIP = 25e16;

contract DeployOxide is OxideScript {
  error DeployOxide__PortalMismatch(address portal, address predictedPortal);
  error DeployOxide__PortalFactoryMismatch(address portalFactory);

  function deployVersionIndependentContracts()
    external
    returns (address token, address certManager, address nitroValidator)
  {
    vm.startBroadcast();

    address owner = _envOr("OXIDE_OWNER", msg.sender);

    if (_envOr("OXIDE_DEPLOY_TOKEN", true)) {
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
    ITeeRegistry teeRegistry;
    IRegistry registry;
    uint256 rollupVersion;
    address nameRegistry;
    address sipaFactory;
    uint128 txAmountCap;
    uint256 rate;
    uint256 globalLimit;
    AggregatorV3Interface priceFeed;
    bytes32 fpcBeneficiary;
    uint128 depositTip;
    uint128 depositFee;
  }

  function _readInputs() internal view returns (PortalInputs memory i) {
    i.owner = _envOr("OXIDE_OWNER", address(0xA11CE));
    i.postDeployOwner = _envOr("OXIDE_POST_DEPLOY_OWNER", i.owner);
    i.token = IERC20(_envOr("OXIDE_TOKEN", address(0x70CE)));
    i.teeRegistry = ITeeRegistry(_envAddress("OXIDE_TEE_REGISTRY"));
    i.registry = IRegistry(_envAddress("OXIDE_REGISTRY"));
    i.rollupVersion = _envUint("OXIDE_ROLLUP_VERSION");
    i.nameRegistry = _envAddress("OXIDE_NAME_REGISTRY");
    i.sipaFactory = _envAddress("OXIDE_SIPA_FACTORY");
    i.txAmountCap = SafeCast.toUint128(_envOr("OXIDE_TX_AMOUNT_CAP", DEFAULT_TX_AMOUNT_CAP));
    i.rate = _envOr("OXIDE_RATE", uint256(50_000e18) / 86_400);
    i.globalLimit = _envOr("OXIDE_GLOBAL_LIMIT", uint256(50_000e18));
    i.priceFeed = AggregatorV3Interface(_envAddress("OXIDE_PRICE_FEED"));
    i.fpcBeneficiary = _envBytes32("OXIDE_FPC_BENEFICIARY");
    i.depositTip = SafeCast.toUint128(_envOr("OXIDE_DEPOSIT_TIP", DEFAULT_DEPOSIT_TIP));
    i.depositFee = SafeCast.toUint128(_envOr("OXIDE_DEPOSIT_FEE", uint256(0)));
  }

  struct Deployment {
    address portalFactory;
    address portal;
    address depositSubsidy;
    address frozenNotes;
    address frozenDeposit;
    address unprocessedDeposit;
    address operationExecutor;
    address plainWithdrawalExecutor;
    address firstProverProofSubmitter;
    address fpcFunder;
    address forwardingTable;
    address depositSIPAImplementation;
    address registrationSIPAImplementation;
    address updateMetadataSIPAImplementation;
  }

  function deployPortalFactory() external returns (address portalFactory, address predictedPortal) {
    PortalInputs memory i = _readInputs();

    vm.startBroadcast();
    PortalFactory factory = new PortalFactory(
      i.owner,
      i.teeRegistry,
      i.registry,
      i.rollupVersion,
      OxidePortal.RefundVerifiers({
        frozenNotes: IVerifier(address(new FrozenNotesRefundVerifier())),
        frozenDeposit: IVerifier(address(new FrozenDepositRefundVerifier())),
        unprocessedDeposit: IVerifier(address(new UnprocessedDepositRefundVerifier()))
      })
    );
    vm.stopBroadcast();

    portalFactory = address(factory);
    predictedPortal = factory.predictPortalAddress(i.token, _caps(i));
    console.log("PortalFactory                    ", portalFactory);
    console.log("OxidePortal (predicted)          ", predictedPortal);
  }

  function run() external returns (Deployment memory d) {
    PortalInputs memory i = _readInputs();
    PortalFactory portalFactory = PortalFactory(_envAddress("OXIDE_PORTAL_FACTORY"));
    require(
      address(portalFactory.REGISTRY()) == address(i.registry) && portalFactory.ROLLUP_VERSION() == i.rollupVersion
        && address(portalFactory.TEE_REGISTRY()) == address(i.teeRegistry),
      DeployOxide__PortalFactoryMismatch(address(portalFactory))
    );
    address predictedPortal = _envAddress("OXIDE_PORTAL");
    address portal = portalFactory.predictPortalAddress(i.token, _caps(i));
    require(portal == predictedPortal, DeployOxide__PortalMismatch(portal, predictedPortal));

    IRollup rollup = IRollup(address(i.registry.getRollup(i.rollupVersion)));

    vm.startBroadcast();

    d.operationExecutor = address(new OperationExecutor());
    d.frozenNotes = address(portalFactory.FROZEN_NOTES_REFUND_VERIFIER());
    d.frozenDeposit = address(portalFactory.FROZEN_DEPOSIT_REFUND_VERIFIER());
    d.unprocessedDeposit = address(portalFactory.UNPROCESSED_DEPOSIT_REFUND_VERIFIER());
    d.fpcFunder = _deployFpcFunder(i);

    d.portalFactory = address(portalFactory);
    d.portal = address(portalFactory.deployPortal(i.token, _envBytes32("OXIDE_L2_TOKEN"), _caps(i)));
    if (i.postDeployOwner != i.owner) {
      portalFactory.transferOwnership(i.postDeployOwner);
    }
    d.plainWithdrawalExecutor = address(new PlainWithdrawalExecutor(d.portal));
    {
      d.forwardingTable = _deployForwardingTable(i, d);
      SIPAFactory sipaFactory = SIPAFactory(i.sipaFactory);
      d.depositSIPAImplementation = sipaFactory.tableImplementationFor(SIPACore.Intent.Deposit);
      if (d.depositSIPAImplementation == address(0)) {
        d.depositSIPAImplementation = address(new DepositSIPA());
        sipaFactory.bless(d.depositSIPAImplementation);
      }
      d.updateMetadataSIPAImplementation = sipaFactory.tableImplementationFor(SIPACore.Intent.UpdateMetadata);
      if (d.updateMetadataSIPAImplementation == address(0)) {
        d.updateMetadataSIPAImplementation = address(new UpdateMetadataSIPA(INameRegistry(i.nameRegistry)));
        sipaFactory.bless(d.updateMetadataSIPAImplementation);
      }
      d.registrationSIPAImplementation =
        address(new RegistrationSIPA(IOxidePortal(d.portal), INameRegistry(i.nameRegistry), REGISTRATION_SWEEP_FEE));
      sipaFactory.bless(d.registrationSIPAImplementation);
      d.firstProverProofSubmitter = address(new FirstProverProofSubmitter(rollup));
      DepositSubsidy depositSubsidyContract =
        new DepositSubsidy(i.owner, d.portal, i.priceFeed, SIPAFactory(i.sipaFactory));
      depositSubsidyContract.setDepositConfig(
        uint128(_envOr("OXIDE_DEPOSIT_MIN_PROFIT", uint256(0.1e18))),
        uint128(_envOr("OXIDE_DEPOSIT_MAX", uint256(12e18))),
        uint128(_envOr("OXIDE_DEPOSIT_MIN_FEE", uint256(i.depositTip))),
        uint128(_envOr("OXIDE_DEPOSIT_MIN_CREDITED_AMOUNT", uint256(1e18))),
        uint128(_envOr("OXIDE_DEPOSIT_OVERHEAD_GAS", uint256(0)))
      );
      depositSubsidyContract.setTableAllowed(d.forwardingTable, true);
      if (i.postDeployOwner != i.owner) {
        depositSubsidyContract.transferOwnership(i.postDeployOwner);
      }
      d.depositSubsidy = address(depositSubsidyContract);
    }

    vm.stopBroadcast();

    console.log("DepositSubsidy                   ", d.depositSubsidy);
    console.log("  owner                          ", i.postDeployOwner);
    console.log("FrozenNotesRefundVerifier        ", d.frozenNotes);
    console.log("FrozenDepositRefundVerifier      ", d.frozenDeposit);
    console.log("UnprocessedDepositRefundVerifier ", d.unprocessedDeposit);
    console.log("OperationExecutor                ", d.operationExecutor);
    console.log("PlainWithdrawalExecutor          ", d.plainWithdrawalExecutor);
    console.log("FirstProverProofSubmitter        ", d.firstProverProofSubmitter);
    console.log("FPCFunder                        ", d.fpcFunder);
    console.log("ForwardingTable                  ", d.forwardingTable);
    console.log("DepositSIPA implementation       ", d.depositSIPAImplementation);
    console.log("RegistrationSIPA implementation  ", d.registrationSIPAImplementation);
    console.log("PortalFactory                    ", d.portalFactory);
    console.log("OxidePortal                        ", d.portal);

    _writeManifest(d);
  }

  function _caps(PortalInputs memory i) internal pure returns (PortalFactory.PortalCaps memory) {
    return PortalFactory.PortalCaps({txAmountCap: i.txAmountCap, rate: i.rate, globalLimit: i.globalLimit});
  }

  function _deployForwardingTable(PortalInputs memory i, Deployment memory d) internal returns (address) {
    IForwardingTable.InitialRow[] memory rows = new IForwardingTable.InitialRow[](0);
    ForwardingTable table = new ForwardingTable(i.owner, i.rollupVersion, d.fpcFunder, rows);
    table.setRow(address(i.token), IOxidePortal(d.portal), i.depositTip, i.depositFee);
    if (i.postDeployOwner != i.owner) {
      table.transferOwnership(i.postDeployOwner);
    }
    return address(table);
  }

  function _deployFpcFunder(PortalInputs memory i) internal returns (address) {
    if (block.chainid == 1) {
      return address(new FPCFunderDAI(i.registry, i.rollupVersion, i.fpcBeneficiary, i.priceFeed));
    }
    return address(new FPCFunderTestnet(i.registry, i.rollupVersion, i.fpcBeneficiary, i.token));
  }

  function _writeManifest(Deployment memory d) internal {
    string memory manifestPath = _envOr("OXIDE_MANIFEST_PATH", string("out/oxide-deploy-manifest.json"));
    string memory obj = "oxideDeployManifest";
    vm.serializeAddress(obj, "portalFactory", d.portalFactory);
    vm.serializeAddress(obj, "portal", d.portal);
    vm.serializeAddress(obj, "depositSubsidy", d.depositSubsidy);
    vm.serializeAddress(obj, "frozenNotes", d.frozenNotes);
    vm.serializeAddress(obj, "frozenDeposit", d.frozenDeposit);
    vm.serializeAddress(obj, "unprocessedDeposit", d.unprocessedDeposit);
    vm.serializeAddress(obj, "operationExecutor", d.operationExecutor);
    vm.serializeAddress(obj, "plainWithdrawalExecutor", d.plainWithdrawalExecutor);
    vm.serializeAddress(obj, "fpcFunder", d.fpcFunder);
    vm.serializeAddress(obj, "forwardingTable", d.forwardingTable);
    vm.serializeAddress(obj, "depositSIPAImplementation", d.depositSIPAImplementation);
    vm.serializeAddress(obj, "registrationSIPAImplementation", d.registrationSIPAImplementation);
    vm.serializeAddress(obj, "updateMetadataSIPAImplementation", d.updateMetadataSIPAImplementation);
    string memory json = vm.serializeAddress(obj, "firstProverProofSubmitter", d.firstProverProofSubmitter);
    vm.writeJson(json, manifestPath);
  }
}
