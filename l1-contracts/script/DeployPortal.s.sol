// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Script} from "forge-std/Script.sol";
import {console} from "forge-std/console.sol";

import {TEEPortal} from "@oxide/TEEPortal.sol";
import {IPredicate} from "@oxide/IPredicate.sol";
import {ICertManager} from "@nitro-validator/ICertManager.sol";
import {INitroValidator} from "@oxide/lib/TEERegistrationLib.sol";

import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {IInbox} from "@aztec/core/interfaces/messagebridge/IInbox.sol";
import {IOutbox} from "@aztec/core/interfaces/messagebridge/IOutbox.sol";
import {IRollup} from "@aztec/core/interfaces/IRollup.sol";
import {IRegistry} from "@aztec/governance/interfaces/IRegistry.sol";
import {IVerifier} from "@aztec/core/interfaces/IVerifier.sol";

// All three generated files declare a `HonkVerifier`; alias them apart.
import {HonkVerifier as FrozenNotesEscapeDoorVerifier} from "@oxide/generated/FrozenNotesEscapeDoorVerifier.sol";
import {HonkVerifier as FrozenMessageEscapeDoorVerifier} from "@oxide/generated/FrozenMessageEscapeDoorVerifier.sol";
import {
  HonkVerifier as UnprocessedMessageEscapeDoorVerifier
} from "@oxide/generated/UnprocessedMessageEscapeDoorVerifier.sol";

/**
 * @title DeployPortal
 * @notice Deploy ONE version's L1 tuple — the three escape-door verifiers plus the `TEEPortal` —
 *         entirely in forge. The per-version deploy's l1 step (steps/l1.ts) drives this script
 *         and reads the deployed addresses back from the manifest JSON this writes (see `run`).
 *
 * @dev Layering:
 *      - Shared, version-independent deps are INPUTS, not deployed here: the test token
 *        (`OXIDE_TOKEN`), `OXIDE_CERT_MANAGER`, `OXIDE_NITRO_VALIDATOR`, `OXIDE_PREDICATE`. The
 *        shared-L1 forge script deploys those once per account and publishes them to SSM; the l1
 *        step reads them back as env vars.
 *      - The escape-door verifiers ARE per-version (bound to the version's circuit/VK build), so
 *        they are deployed here and fed into the portal's `AztecWiring`.
 *      - The Aztec L1 wiring (`OXIDE_INBOX/OUTBOX/ROLLUP/REGISTRY` + `OXIDE_ROLLUP_VERSION`) is
 *        per-version: it is the rollup contract set of the targeted Aztec network. These are
 *        discovered live from the version's Aztec node by deploy/resolve_aztec_wiring.ts and
 *        exported into this script's environment — note that node URL is the Aztec (L2) RPC,
 *        distinct from the Ethereum L1 `--rpc-url` forge broadcasts to.
 *
 *      Real deploy:
 *        OXIDE_OWNER=0x.. OXIDE_TOKEN=0x.. OXIDE_CERT_MANAGER=0x.. OXIDE_NITRO_VALIDATOR=0x.. \
 *        OXIDE_PREDICATE=0x.. OXIDE_INBOX=0x.. OXIDE_OUTBOX=0x.. OXIDE_ROLLUP=0x.. \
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
    IPredicate predicate;
    IInbox inbox;
    IOutbox outbox;
    IRollup rollup;
    IRegistry registry;
    uint256 rollupVersion;
    uint256 rate;
    uint256 globalLimit;
    uint256 txLimit;
  }

  function _readInputs() internal view returns (PortalInputs memory i) {
    // Owner must be non-zero (OZ Ownable rejects the zero owner).
    i.owner = vm.envOr("OXIDE_OWNER", address(0xA11CE));
    i.token = IERC20(vm.envOr("OXIDE_TOKEN", address(0x70CE)));
    i.certManager = ICertManager(vm.envOr("OXIDE_CERT_MANAGER", address(0xCE27)));
    i.nitroValidator = INitroValidator(vm.envOr("OXIDE_NITRO_VALIDATOR", address(0x07A1)));
    i.predicate = IPredicate(vm.envOr("OXIDE_PREDICATE", address(0x9DEC)));
    i.inbox = IInbox(vm.envOr("OXIDE_INBOX", address(0x1B)));
    i.outbox = IOutbox(vm.envOr("OXIDE_OUTBOX", address(0x0B)));
    i.rollup = IRollup(vm.envOr("OXIDE_ROLLUP", address(0x401)));
    i.registry = IRegistry(vm.envOr("OXIDE_REGISTRY", address(0x4E6)));
    i.rollupVersion = vm.envOr("OXIDE_ROLLUP_VERSION", uint256(1));
    // Production caps from the current TS deploy: no rate-limit, effectively-unbounded caps.
    i.rate = vm.envOr("OXIDE_RATE", uint256(0));
    i.globalLimit = vm.envOr("OXIDE_GLOBAL_LIMIT", uint256(10 ** 27));
    i.txLimit = vm.envOr("OXIDE_TX_LIMIT", uint256(10 ** 27));
  }

  function run()
    external
    returns (
      TEEPortal portal,
      address frozenNotesVerifier,
      address frozenMessageVerifier,
      address unprocessedMessageVerifier
    )
  {
    PortalInputs memory i = _readInputs();

    vm.startBroadcast();

    FrozenNotesEscapeDoorVerifier notesVerifier = new FrozenNotesEscapeDoorVerifier();
    FrozenMessageEscapeDoorVerifier messageVerifier = new FrozenMessageEscapeDoorVerifier();
    UnprocessedMessageEscapeDoorVerifier unprocessedVerifier = new UnprocessedMessageEscapeDoorVerifier();

    portal = new TEEPortal(
      i.owner,
      i.certManager,
      i.nitroValidator,
      i.predicate,
      i.token,
      TEEPortal.AztecWiring({
        inbox: i.inbox,
        outbox: i.outbox,
        rollup: i.rollup,
        registry: i.registry,
        frozenNotesEscapeDoorVerifier: IVerifier(address(notesVerifier)),
        frozenMessageEscapeDoorVerifier: IVerifier(address(messageVerifier)),
        unprocessedMessageEscapeDoorVerifier: IVerifier(address(unprocessedVerifier)),
        rollupVersion: i.rollupVersion
      }),
      i.rate,
      i.globalLimit,
      i.txLimit
    );

    vm.stopBroadcast();

    frozenNotesVerifier = address(notesVerifier);
    frozenMessageVerifier = address(messageVerifier);
    unprocessedMessageVerifier = address(unprocessedVerifier);

    console.log("FrozenNotesEscapeDoorVerifier        ", frozenNotesVerifier);
    console.log("FrozenMessageEscapeDoorVerifier      ", frozenMessageVerifier);
    console.log("UnprocessedMessageEscapeDoorVerifier ", unprocessedMessageVerifier);
    console.log("TEEPortal                            ", address(portal));

    // Write a typed deploy manifest keyed by role, so the orchestrator reads the addresses from a
    // file instead of grepping console output (the three verifiers all compile to `HonkVerifier`, so
    // an order/label-based parse was fragile). Path is overridable for the driver's control.
    string memory manifestPath = vm.envOr("OXIDE_MANIFEST_PATH", string("out/oxide-deploy-manifest.json"));
    string memory obj = "oxideDeployManifest";
    vm.serializeAddress(obj, "portal", address(portal));
    vm.serializeAddress(obj, "frozenNotes", frozenNotesVerifier);
    vm.serializeAddress(obj, "frozenMessage", frozenMessageVerifier);
    string memory json = vm.serializeAddress(obj, "unprocessedMessage", unprocessedMessageVerifier);
    vm.writeJson(json, manifestPath);
  }
}
