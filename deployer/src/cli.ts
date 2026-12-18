import { spawnSync } from 'node:child_process';
import path from 'node:path';

import { fetchBridgeReceipt } from './bridge/bridge_receipt.js';
import { buildBridgeL1Contracts } from './bridge/build_bridge_l1_contracts.js';
import { buildL2Token } from './bridge/build_l2_token.js';
import { buildRefundVerifiers } from './bridge/build_refund_verifiers.js';
import { checkCheckpointedL2Token } from './bridge/check_checkpointed_l2_token.js';
import { runCmdWithBridgeParams } from './bridge/run_cmd_with_bridge_params.js';
import { buildL2Verification } from './bridge_factory/verification.js';
import { fetchBridgeFactory } from './bridge_factory/bridge_factory_receipt.js';
import { composeDeployment } from './composer/compose_deployment.js';
import { publishDeploymentManifest } from './composer/publish_deployment_manifest.js';
import { checkContractConstants } from './contracts/check_contract_constants.js';
import { generateL1Abis } from './contracts/generate_l1_abis.js';
import { setupL1Dependencies } from './contracts/setup_l1_dependencies.js';
import { checkRootPlan } from './deployment/check_root_plan.js';
import {
  predictRootBindingsCommand,
  prepareRoot,
  prepareRootBindings,
  publishRootL2,
} from './deployment/prepare_root_bindings.js';
import { prepareRootInputs } from './deployment/prepare_root_inputs.js';
import { publishRootRecords } from './deployment/publish_root_records.js';
import { rootWorkspaceCommand } from './deployment/root_workspace.js';
import { runLocalBridges } from './deployment/run_local_bridges.js';
import { root, subprocesses } from './lib/commands.js';
import { selectL2 } from './lib/l2.js';
import { fundL1Key, fundL2Account } from './lib/operations_funder.js';
import { fetchCatalogObject, publishCatalogArtifact } from './lib/s3_catalog_store.js';
import { unitIdCommand } from './lib/unit_id.js';
import { rememberPointers } from './lib/unit_record.js';
import { loadAwsParams } from './load_aws_params.js';
import { seedAwsParams } from './seed_aws_params.js';
import { buildHostBundle } from './tee/build_tee_host_bundle.js';
import { buildProxyBundle } from './tee/build_tee_proxy_bundle.js';
import { findHostRelease, publishHostRelease } from './tee/host_release.js';
import { prepareFleet } from './tee/prepare_fleet.js';
import { preparePublicTeeArtifacts, publishPublicTeeArtifacts } from './tee/public_artifacts.js';
import { publishFleet } from './tee/publish_fleet.js';
import { publishHostBundles } from './tee/publish_tee_host_bundles.js';
import { fundRegistrar } from './tee/registrar_funding.js';
import { resolveTeeHostAmiCommand } from './tee/resolve_tee_host_ami.js';
import { buildTeeServiceImage, publishServiceRecord, publishTeeServiceImage } from './tee/tee_service_image.js';

const commands: Record<string, (args: string[]) => unknown | Promise<unknown>> = {
  load_aws_params: loadAwsParams,
  seed_aws_params: seedAwsParams,
  run_cmd_with_bridge_params: runCmdWithBridgeParams,
  prepare_root_inputs: prepareRootInputs,
  predict_root_bindings: predictRootBindingsCommand,
  publish_root_l2: publishRootL2,
  prepare_root_bindings: prepareRootBindings,
  prepare_root: prepareRoot,
  publish_root_records: publishRootRecords,
  run_local_bridges: runLocalBridges,
  root_workspace: rootWorkspaceCommand,
  resolve_tee_host_ami: resolveTeeHostAmiCommand,
  build_bridge_l1_contracts: buildBridgeL1Contracts,
  build_l1_contracts: buildBridgeL1Contracts,
  generate_l1_abis: generateL1Abis,
  build_l2_token: buildL2Token,
  build_l2_contracts: buildL2Token,
  build_l2_verification: buildL2Verification,
  build_refund_verifiers: buildRefundVerifiers,
  build_tee_host_bundle: buildHostBundle,
  build_tee_proxy_bundle: buildProxyBundle,
  build_tee_service_image: buildTeeServiceImage,
  check_contract_constants: checkContractConstants,
  check_root_plan: checkRootPlan,
  check_checkpointed_l2_token: checkCheckpointedL2Token,
  compose_deployment: composeDeployment,
  publish_deployment_manifest: publishDeploymentManifest,
  deploy_l2_token: async args => (await import('./bridge/deploy_l2_token.js')).deployL2Token(args),
  fetch_bridge_receipt: fetchBridgeReceipt,
  fetch_bridge_factory: fetchBridgeFactory,
  publish_tee_host_bundles: publishHostBundles,
  prepare_public_tee_artifacts: preparePublicTeeArtifacts,
  publish_public_tee_artifacts: publishPublicTeeArtifacts,
  fetch_catalog_object: fetchCatalogObject,
  publish_catalog_artifact: publishCatalogArtifact,
  publish_host_release: publishHostRelease,
  fund_l1_key: fundL1Key,
  fund_l2_account: fundL2Account,
  fund_registrar: fundRegistrar,
  find_host_release: findHostRelease,
  prepare_fleet: prepareFleet,
  publish_fleet: publishFleet,
  publish_tee_service_image: publishTeeServiceImage,
  publish_service_record: publishServiceRecord,
  select_l2: selectL2,
  setup_l1_dependencies: setupL1Dependencies,
  unit_id: unitIdCommand,
};

const shellCommands: Record<string, { interpreter: 'bash' | 'sh'; group: string }> = {
  build_enclave: { interpreter: 'bash', group: 'tee' },
  check_tee_eif: { interpreter: 'bash', group: 'tee' },
  publish_enclave: { interpreter: 'bash', group: 'tee' },
  run_deployment_root: { interpreter: 'bash', group: 'etherplan' },
  run_etherplan: { interpreter: 'bash', group: 'etherplan' },
};

const available = [...Object.keys(commands), ...Object.keys(shellCommands)].sort().join(', ');

const [command, ...args] = process.argv.slice(2);
if (command === 'help' && args.length === 0) {
  console.log(`usage: corepack yarn deploy COMMAND [ARGS]\ncommands: ${available}`);
} else if (!command || (!commands[command] && !shellCommands[command])) {
  console.error(`usage: corepack yarn deploy COMMAND [ARGS]\ncommands: ${available}`);
  process.exitCode = 2;
} else if (shellCommands[command]) {
  const { group, interpreter } = shellCommands[command];
  const script = path.join(root, 'deployer/bash', group, `${command}.sh`);
  const result = spawnSync(interpreter, [script, ...args], { cwd: root, stdio: 'inherit' });
  if (result.error) console.error(`${command}: ${result.error.message}`);
  process.exitCode = result.status ?? 1;
} else {
  const started = Date.now();
  rememberPointers();
  try {
    await commands[command]!(args);
  } catch (error) {
    console.error(`${command}: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  } finally {
    // Where the time of the command went. It goes to stderr, because callers read stdout as data.
    console.error(`timing ${JSON.stringify({ command, ms: Date.now() - started, subprocesses })}`);
  }
}
