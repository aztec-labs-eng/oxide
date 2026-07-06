// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Script} from "forge-std/Script.sol";
import {console} from "forge-std/console.sol";

import {OxideTestERC20} from "@periphery/OxideTestERC20.sol";
import {CertManager} from "@core/lib/CertManager.sol";
import {NitroValidator} from "@core/lib/NitroValidator.sol";
import {ICertManager} from "@nitro-validator/ICertManager.sol";

/**
 * @title DeploySharedL1
 * @notice Deploys the shared, version-independent L1 contracts that every oxide version's portal
 *         references: the bridge underlying token and the AWS-Nitro cert manager + validator. Run
 *         once per account; `infra/scripts/shared-l1.sh` captures the emitted addresses and publishes them
 *         to `/oxide/<env>/l1/{test-token-address,cert-manager,nitro-validator}`.
 *
 * @dev These three are version-independent (they validate AWS Nitro attestations and bridge an ERC20,
 *      neither of which is tied to a rollup version), so all versions share one set. The per-version
 *      tuple — escape-door verifiers, OxidePortal, L2 token — is deployed separately from each oxide
 *      version branch and reads these addresses back from SSM.
 *
 *      `CertManager` is the Jacobian-path fork: the AWS Nitro root is baked into its constructor as
 *      compile-time constants, so it needs no args and no post-deploy root seeding. `NitroValidator`
 *      binds to it.
 *
 *      Real deploy (key + RPC supplied by infra/scripts/shared-l1.sh):
 *        forge script script/DeploySharedL1.s.sol:DeploySharedL1 \
 *          --rpc-url "$L1_RPC_URL" --account oxide-deployer --broadcast --verify
 *
 *      Local simulation (no env, no network): runs against an in-memory EVM, proving the three deploy
 *      and fit under EIP-170.
 *        forge script script/DeploySharedL1.s.sol:DeploySharedL1
 */
contract DeploySharedL1 is Script {
  function run() external returns (address token, address certManager, address nitroValidator) {
    vm.startBroadcast();

    // Token owner / mint authority = the broadcasting EOA. `msg.sender` must be read inside the
    // broadcast (with shared-l1.sh passing `--sender`) to resolve to the keystore deployer; read
    // before `startBroadcast` it would be forge's keyless default sender, leaving the token's sole
    // minter an address no one can ever sign for. Set OXIDE_OWNER to hand mint rights elsewhere.
    address owner = vm.envOr("OXIDE_OWNER", msg.sender);

    OxideTestERC20 t = new OxideTestERC20("Test", "TST", owner);
    CertManager cm = new CertManager();
    NitroValidator nv = new NitroValidator(ICertManager(address(cm)));

    vm.stopBroadcast();

    token = address(t);
    certManager = address(cm);
    nitroValidator = address(nv);

    // Stable sentinels infra/scripts/shared-l1.sh greps to map each address to its SSM handle.
    console.log("::oxide-shared-l1:: token", token);
    console.log("::oxide-shared-l1:: cert-manager", certManager);
    console.log("::oxide-shared-l1:: nitro-validator", nitroValidator);
  }
}
