// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Script} from "forge-std/Script.sol";
import {console} from "forge-std/console.sol";

import {OperationExecutor} from "@periphery/OperationExecutor.sol";
import {Pool} from "@periphery/Pool.sol";
import {DepositSubsidyManager} from "@periphery/DepositSubsidyManager.sol";
import {DEPOSIT_FEE} from "@periphery/DepositFeeStore.sol";
import {AggregatorV3Interface} from "@periphery/interfaces/AggregatorV3Interface.sol";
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
    IERC20 token;
    ICertManager certManager;
    INitroValidator nitroValidator;
    IRegistry registry;
    uint256 rollupVersion;
    uint256 rate;
    uint256 globalLimit;
    AggregatorV3Interface priceFeed;
  }

  function _readInputs() internal view returns (PortalInputs memory i) {
    // Owner must be non-zero (OZ Ownable rejects the zero owner).
    i.owner = vm.envOr("OXIDE_OWNER", address(0xA11CE));
    i.token = IERC20(vm.envOr("OXIDE_TOKEN", address(0x70CE)));
    i.certManager = ICertManager(vm.envOr("OXIDE_CERT_MANAGER", address(0xCE27)));
    i.nitroValidator = INitroValidator(vm.envOr("OXIDE_NITRO_VALIDATOR", address(0x07A1)));
    // No placeholders: the registry must resolve this exact version at construction.
    i.registry = IRegistry(vm.envAddress("OXIDE_REGISTRY"));
    i.rollupVersion = vm.envUint("OXIDE_ROLLUP_VERSION");
    // Production caps from the current TS deploy: no rate-limit, effectively-unbounded caps.
    i.rate = vm.envOr("OXIDE_RATE", uint256(0));
    i.globalLimit = vm.envOr("OXIDE_GLOBAL_LIMIT", uint256(10 ** 27));
    // The network's Chainlink ETH/USD feed is required — DepositSubsidyManager rejects a codeless one.
    i.priceFeed = AggregatorV3Interface(vm.envAddress("OXIDE_PRICE_FEED"));
  }

  function run()
    external
    returns (
      OxidePortal portal,
      address pool,
      address depositSubsidyManager,
      address frozenNotesVerifier,
      address frozenDepositVerifier,
      address unprocessedDepositVerifier,
      address operationExecutor
    )
  {
    PortalInputs memory i = _readInputs();

    IRollup rollup = IRollup(address(i.registry.getRollup(i.rollupVersion)));

    vm.startBroadcast();

    Pool poolContract = new Pool(rollup, i.owner);
    operationExecutor = address(new OperationExecutor());
    FrozenNotesRefundVerifier notesVerifier = new FrozenNotesRefundVerifier();
    FrozenDepositRefundVerifier depositVerifier = new FrozenDepositRefundVerifier();
    UnprocessedDepositRefundVerifier unprocessedVerifier = new UnprocessedDepositRefundVerifier();

    portal = new OxidePortal(
      i.owner,
      address(poolContract),
      i.certManager,
      i.nitroValidator,
      i.token,
      i.registry,
      i.rollupVersion,
      OxidePortal.RefundVerifiers({
        frozenNotes: IVerifier(address(notesVerifier)),
        frozenDeposit: IVerifier(address(depositVerifier)),
        unprocessedDeposit: IVerifier(address(unprocessedVerifier))
      }),
      i.rate,
      i.globalLimit
    );
    DepositSubsidyManager depositSubsidyManagerContract =
      new DepositSubsidyManager(i.owner, address(portal), i.priceFeed);
    // Set with the deploy so the relayer's profitability floor is live from block one (18-dec USD).
    {
      uint256 depositMinProfit = vm.envOr("OXIDE_DEPOSIT_MIN_PROFIT", uint256(0.1e18));
      depositSubsidyManagerContract.setDepositConfig(
        uint128(depositMinProfit),
        uint128(vm.envOr("OXIDE_DEPOSIT_MAX", uint256(0.5e18))),
        // Fee floor defaults to the sender-funded deposit fee, above the profit target so a below-fee deposit
        // draws no subsidy.
        uint128(vm.envOr("OXIDE_DEPOSIT_MIN_FEE", DEPOSIT_FEE))
      );
    }

    poolContract.registerPortal(ITippedPortal(address(portal)));

    vm.stopBroadcast();

    pool = address(poolContract);
    depositSubsidyManager = address(depositSubsidyManagerContract);
    frozenNotesVerifier = address(notesVerifier);
    frozenDepositVerifier = address(depositVerifier);
    unprocessedDepositVerifier = address(unprocessedVerifier);

    console.log("DepositSubsidyManager            ", depositSubsidyManager);
    console.log("Pool                             ", pool);
    console.log("FrozenNotesRefundVerifier        ", frozenNotesVerifier);
    console.log("FrozenDepositRefundVerifier      ", frozenDepositVerifier);
    console.log("UnprocessedDepositRefundVerifier ", unprocessedDepositVerifier);
    console.log("OperationExecutor                ", operationExecutor);
    console.log("OxidePortal                        ", address(portal));

    _writeManifest(
      address(portal),
      pool,
      depositSubsidyManager,
      frozenNotesVerifier,
      frozenDepositVerifier,
      unprocessedDepositVerifier,
      operationExecutor
    );
  }

  function _writeManifest(
    address _portal,
    address _pool,
    address _depositSubsidyManager,
    address _frozenNotes,
    address _frozenDeposit,
    address _unprocessedDeposit,
    address _operationExecutor
  ) internal {
    string memory manifestPath = vm.envOr("OXIDE_MANIFEST_PATH", string("out/oxide-deploy-manifest.json"));
    string memory obj = "oxideDeployManifest";
    vm.serializeAddress(obj, "portal", _portal);
    vm.serializeAddress(obj, "pool", _pool);
    vm.serializeAddress(obj, "depositSubsidyManager", _depositSubsidyManager);
    vm.serializeAddress(obj, "frozenNotes", _frozenNotes);
    vm.serializeAddress(obj, "frozenDeposit", _frozenDeposit);
    vm.serializeAddress(obj, "unprocessedDeposit", _unprocessedDeposit);
    string memory json = vm.serializeAddress(obj, "operationExecutor", _operationExecutor);
    vm.writeJson(json, manifestPath);
  }
}
