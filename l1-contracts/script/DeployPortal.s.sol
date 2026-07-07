// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Script} from "forge-std/Script.sol";
import {console} from "forge-std/console.sol";

import {Pool} from "@periphery/Pool.sol";
import {SubsidyManager} from "@periphery/SubsidyManager.sol";
import {AggregatorV3Interface} from "@periphery/interfaces/AggregatorV3Interface.sol";
import {ITippedPortal} from "@core/interfaces/ITippedPortal.sol";
import {OxidePortal} from "@core/OxidePortal.sol";
import {ICertManager} from "@nitro-validator/ICertManager.sol";
import {INitroValidator} from "@core/lib/TEERegistrationLib.sol";

import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {IInbox} from "@aztec/core/interfaces/messagebridge/IInbox.sol";
import {IOutbox} from "@aztec/core/interfaces/messagebridge/IOutbox.sol";
import {IRollup} from "@aztec/core/interfaces/IRollup.sol";
import {IRegistry} from "@aztec/governance/interfaces/IRegistry.sol";
import {IVerifier} from "@aztec/core/interfaces/IVerifier.sol";

// All three generated files declare a `HonkVerifier`; alias them apart.
import {HonkVerifier as FrozenNotesRefundVerifier} from "@generated/FrozenNotesRefundVerifier.sol";
import {HonkVerifier as FrozenDepositRefundVerifier} from "@generated/FrozenDepositRefundVerifier.sol";
import {HonkVerifier as UnprocessedDepositRefundVerifier} from "@generated/UnprocessedDepositRefundVerifier.sol";

/**
 * @title DeployPortal
 * @notice Deploy ONE version's L1 tuple — the three refund verifiers plus the `OxidePortal` —
 *         entirely in forge. The per-version deploy's l1 step (steps/l1.ts) drives this script
 *         and reads the deployed addresses back from the manifest JSON this writes (see `run`).
 *
 * @dev Layering:
 *      - Shared, version-independent deps are INPUTS, not deployed here: the test token
 *        (`OXIDE_TOKEN`), `OXIDE_CERT_MANAGER`, `OXIDE_NITRO_VALIDATOR`. The shared-L1 forge script
 *        deploys those once per account and publishes them to SSM; the l1 step reads them back as
 *        env vars.
 *      - The refund verifiers ARE per-version (bound to the version's circuit/VK build), so
 *        they are deployed here and fed into the portal's `AztecWiring`.
 *      - The Aztec L1 wiring (`OXIDE_INBOX/OUTBOX/ROLLUP/REGISTRY` + `OXIDE_ROLLUP_VERSION`) is
 *        per-version: it is the rollup contract set of the targeted Aztec network. These are
 *        discovered live from the version's Aztec node by deploy/resolve_aztec_wiring.ts and
 *        exported into this script's environment — note that node URL is the Aztec (L2) RPC,
 *        distinct from the Ethereum L1 `--rpc-url` forge broadcasts to.
 *
 *      Real deploy:
 *        OXIDE_OWNER=0x.. OXIDE_TOKEN=0x.. OXIDE_CERT_MANAGER=0x.. OXIDE_NITRO_VALIDATOR=0x.. \
 *        OXIDE_INBOX=0x.. OXIDE_OUTBOX=0x.. OXIDE_ROLLUP=0x.. \
 *        OXIDE_REGISTRY=0x.. OXIDE_ROLLUP_VERSION=N \
 *        forge script script/DeployPortal.s.sol:DeployPortal \
 *          --rpc-url "$L1_RPC_URL" --account oxide-deployer --broadcast
 *
 *      Local simulation (no env, no network): every unset input falls back to a non-zero
 *      placeholder. The portal constructor only *stores* these addresses (no external calls), so
 *      placeholders are sufficient to prove the wiring deploys; the verifiers are genuinely
 *      deployed, which also confirms the generated Honk verifiers fit under EIP-170.
 *        forge script script/DeployPortal.s.sol:DeployPortal
 */
contract DeployPortal is Script {
  struct PortalInputs {
    address owner;
    IERC20 token;
    ICertManager certManager;
    INitroValidator nitroValidator;
    IInbox inbox;
    IOutbox outbox;
    IRollup rollup;
    IRegistry registry;
    uint256 rollupVersion;
    uint256 rate;
    uint256 globalLimit;
    uint256 sweepGas;
    AggregatorV3Interface priceFeed;
  }

  function _readInputs() internal view returns (PortalInputs memory i) {
    // Owner must be non-zero (OZ Ownable rejects the zero owner).
    i.owner = vm.envOr("OXIDE_OWNER", address(0xA11CE));
    i.token = IERC20(vm.envOr("OXIDE_TOKEN", address(0x70CE)));
    i.certManager = ICertManager(vm.envOr("OXIDE_CERT_MANAGER", address(0xCE27)));
    i.nitroValidator = INitroValidator(vm.envOr("OXIDE_NITRO_VALIDATOR", address(0x07A1)));
    i.inbox = IInbox(vm.envOr("OXIDE_INBOX", address(0x1B)));
    i.outbox = IOutbox(vm.envOr("OXIDE_OUTBOX", address(0x0B)));
    i.rollup = IRollup(vm.envOr("OXIDE_ROLLUP", address(0x401)));
    i.registry = IRegistry(vm.envOr("OXIDE_REGISTRY", address(0x4E6)));
    i.rollupVersion = vm.envOr("OXIDE_ROLLUP_VERSION", uint256(1));
    // Production caps from the current TS deploy: no rate-limit, effectively-unbounded caps.
    i.rate = vm.envOr("OXIDE_RATE", uint256(0));
    i.globalLimit = vm.envOr("OXIDE_GLOBAL_LIMIT", uint256(10 ** 27));
    // SubsidyManager deposit-model immutables: gas charged per sweep (from the SIPA gas harness) and the
    // network's Chainlink ETH/USD feed; the zero-feed default keeps the gas leg of the subsidy at zero.
    i.sweepGas = vm.envOr("OXIDE_SWEEP_GAS", uint256(400_000));
    i.priceFeed = AggregatorV3Interface(vm.envOr("OXIDE_PRICE_FEED", address(0)));
  }

  function run()
    external
    returns (
      OxidePortal portal,
      address pool,
      address subsidyManager,
      address frozenNotesVerifier,
      address frozenDepositVerifier,
      address unprocessedDepositVerifier
    )
  {
    PortalInputs memory i = _readInputs();

    vm.startBroadcast();

    Pool poolContract = new Pool(i.rollup, i.owner);
    FrozenNotesRefundVerifier notesVerifier = new FrozenNotesRefundVerifier();
    FrozenDepositRefundVerifier depositVerifier = new FrozenDepositRefundVerifier();
    UnprocessedDepositRefundVerifier unprocessedVerifier = new UnprocessedDepositRefundVerifier();

    portal = new OxidePortal(
      i.owner,
      address(poolContract),
      i.certManager,
      i.nitroValidator,
      i.token,
      OxidePortal.AztecWiring({
        inbox: i.inbox,
        outbox: i.outbox,
        rollup: i.rollup,
        registry: i.registry,
        frozenNotesRefundVerifier: IVerifier(address(notesVerifier)),
        frozenDepositRefundVerifier: IVerifier(address(depositVerifier)),
        unprocessedDepositRefundVerifier: IVerifier(address(unprocessedVerifier)),
        rollupVersion: i.rollupVersion
      }),
      i.rate,
      i.globalLimit
    );
    SubsidyManager subsidyManagerContract = new SubsidyManager(i.owner, address(portal), i.sweepGas, i.priceFeed);

    poolContract.registerPortal(ITippedPortal(address(portal)));

    vm.stopBroadcast();

    pool = address(poolContract);
    subsidyManager = address(subsidyManagerContract);
    frozenNotesVerifier = address(notesVerifier);
    frozenDepositVerifier = address(depositVerifier);
    unprocessedDepositVerifier = address(unprocessedVerifier);

    console.log("SubsidyManager                   ", subsidyManager);
    console.log("Pool                             ", pool);
    console.log("FrozenNotesRefundVerifier        ", frozenNotesVerifier);
    console.log("FrozenDepositRefundVerifier      ", frozenDepositVerifier);
    console.log("UnprocessedDepositRefundVerifier ", unprocessedDepositVerifier);
    console.log("OxidePortal                        ", address(portal));

    _writeManifest(
      address(portal), pool, subsidyManager, frozenNotesVerifier, frozenDepositVerifier, unprocessedDepositVerifier
    );
  }

  /// @dev Write the deploy manifest in a separate function so `run` stays under solc's stack-depth
  ///      limit. The orchestrator reads the addresses from this file instead of grepping console
  ///      output (the three verifiers all compile to `HonkVerifier`, so an order/label-based
  ///      parse was fragile). Path is overridable for the driver's control.
  function _writeManifest(
    address _portal,
    address _pool,
    address _subsidyManager,
    address _frozenNotes,
    address _frozenDeposit,
    address _unprocessedDeposit
  ) internal {
    string memory manifestPath = vm.envOr("OXIDE_MANIFEST_PATH", string("out/oxide-deploy-manifest.json"));
    string memory obj = "oxideDeployManifest";
    vm.serializeAddress(obj, "portal", _portal);
    vm.serializeAddress(obj, "pool", _pool);
    vm.serializeAddress(obj, "subsidyManager", _subsidyManager);
    vm.serializeAddress(obj, "frozenNotes", _frozenNotes);
    vm.serializeAddress(obj, "frozenDeposit", _frozenDeposit);
    string memory json = vm.serializeAddress(obj, "unprocessedDeposit", _unprocessedDeposit);
    vm.writeJson(json, manifestPath);
  }
}
