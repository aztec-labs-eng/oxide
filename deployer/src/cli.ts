import { spawnSync } from 'node:child_process';
import path from 'node:path';

import {
  checkBridgePlan,
  fetchBridgeReceipt,
  publishBridgeReceipt,
  writeBridgeCurrent,
} from './bridge/bridge_receipt.js';
import { buildBridgeL1Contracts } from './bridge/build_bridge_l1_contracts.js';
import { buildL2Token } from './bridge/build_l2_token.js';
import { buildRefundVerifiers } from './bridge/build_refund_verifiers.js';
import { checkCheckpointedL2Token } from './bridge/check_checkpointed_l2_token.js';
import { prepareBridgeInputs } from './bridge/prepare_bridge_inputs.js';
import { publishL2TokenArtifact } from './bridge/publish_l2_token_artifact.js';
import { publishSeed } from './bridge/publish_seed.js';
import { runCmdWithBridgeParams } from './bridge/run_cmd_with_bridge_params.js';
import { buildL1OperationExecutorContract } from './channel/build_l1_operation_executor_contract.js';
import { buildL2Broadcaster } from './channel/build_l2_broadcaster.js';
import { publishChannel } from './channel/publish_channel.js';
import { composeDeployment } from './composer/compose_deployment.js';
import { publishDeploymentManifest } from './composer/publish_deployment_manifest.js';
import { checkContractConstants } from './contracts/check_contract_constants.js';
import { generateL1Abis } from './contracts/generate_l1_abis.js';
import { setupL1Dependencies } from './contracts/setup_l1_dependencies.js';
import { root } from './lib/commands.js';
import { fetchCatalogObject, publishCatalogArtifact } from './lib/s3_catalog_store.js';
import { unitIdCommand } from './lib/unit_id.js';
import { loadAwsParams } from './load_aws_params.js';
import {
  checkRelayer,
  checkRelayerInputs,
  checkRelayerSecrets,
  prepareRelayer,
  publishDeployedRelayer,
  publishRelayerImage,
  publishVerifiedRelayer,
  restartRelayer,
  startRelayer,
  writeRelayerCurrentRefs,
} from './relayer/relayer.js';
import { buildL1NameRegistrationContracts } from './resolver/build_l1_name_registration_contracts.js';
import { buildL1ResolverContracts } from './resolver/build_l1_resolver_contracts.js';
import { buildL1StealthDepositContracts } from './resolver/build_l1_stealth_deposit_contracts.js';
import { checkResolverBootstrap } from './resolver/check_resolver_bootstrap.js';
import { checkResolverPreRelayer } from './resolver/check_resolver_pre_relayer.js';
import { checkResolverWatcherAccount } from './resolver/check_resolver_watcher_account.js';
import { nameStackInputs } from './resolver/name_stack_inputs.js';
import {
  activateNameStack,
  publishNameStackBootstrap,
  publishNameStackImage,
  publishNameStackPlan,
  publishProvisionedNameStack,
  verifyCurrentNameStack,
  verifyNameStackBootstrap,
} from './resolver/name_stack_receipt.js';
import { nameStackSmoke } from './resolver/name_stack_smoke.js';
import { prepareNameStack } from './resolver/prepare_name_stack.js';
import { publishResolverImage } from './resolver/publish_resolver_image.js';
import { reviewNameStackPlan, verifyNameStackRepeatPlan } from './resolver/review_name_stack_plan.js';
import { writeResolverDbUrl } from './resolver/write_resolver_db_url.js';
import { seedAwsParams } from './seed_aws_params.js';
import { buildHostBundle } from './tee/build_tee_host_bundle.js';
import { buildProxyBundle } from './tee/build_tee_proxy_bundle.js';
import { publishHostRelease } from './tee/host_release.js';
import { prepareFleet } from './tee/prepare_fleet.js';
import { publishFleet } from './tee/publish_fleet.js';
import { publishHostBundles } from './tee/publish_tee_host_bundles.js';
import { resolveTeeHostAmiCommand } from './tee/resolve_tee_host_ami.js';
import { buildTeeServiceImage, publishServiceRecord, publishTeeServiceImage } from './tee/tee_service_image.js';

const commands: Record<string, (args: string[]) => unknown | Promise<unknown>> = {
  load_aws_params: loadAwsParams,
  seed_aws_params: seedAwsParams,
  run_cmd_with_bridge_params: runCmdWithBridgeParams,
  prepare_bridge_inputs: prepareBridgeInputs,
  resolve_tee_host_ami: resolveTeeHostAmiCommand,
  build_bridge_l1_contracts: buildBridgeL1Contracts,
  build_l1_contracts: buildBridgeL1Contracts,
  build_l1_name_registration_contracts: buildL1NameRegistrationContracts,
  build_l1_operation_executor_contract: buildL1OperationExecutorContract,
  build_l1_resolver_contracts: buildL1ResolverContracts,
  build_l1_stealth_deposit_contracts: buildL1StealthDepositContracts,
  generate_l1_abis: generateL1Abis,
  build_resolver_l1_abis: generateL1Abis,
  build_l2_token: buildL2Token,
  build_l2_contracts: buildL2Token,
  build_l2_broadcaster: buildL2Broadcaster,
  build_refund_verifiers: buildRefundVerifiers,
  build_tee_host_bundle: buildHostBundle,
  build_tee_proxy_bundle: buildProxyBundle,
  build_tee_service_image: buildTeeServiceImage,
  check_contract_constants: checkContractConstants,
  check_bridge_plan: checkBridgePlan,
  check_checkpointed_l2_token: checkCheckpointedL2Token,
  check_resolver_bootstrap: checkResolverBootstrap,
  check_resolver_pre_relayer: checkResolverPreRelayer,
  compose_deployment: composeDeployment,
  publish_deployment_manifest: publishDeploymentManifest,
  bridge_current: writeBridgeCurrent,
  write_resolver_db_url: writeResolverDbUrl,
  deploy_l2_token: async args => (await import('./bridge/deploy_l2_token.js')).deployL2Token(args),
  deploy_l2_broadcaster: async args => (await import('./channel/deploy_l2_broadcaster.js')).deployL2Broadcaster(args),
  derive_claim_fpc_address: async args =>
    (await import('./bridge/derive_claim_fpc_address.js')).deriveClaimFpcAddressCommand(args),
  fetch_bridge_receipt: fetchBridgeReceipt,
  name_stack_inputs: nameStackInputs,
  name_stack_smoke: nameStackSmoke,
  publish_tee_host_bundles: publishHostBundles,
  publish_l2_token_artifact: publishL2TokenArtifact,
  publish_seed: publishSeed,
  check_resolver_watcher_account: checkResolverWatcherAccount,
  review_name_stack_plan: reviewNameStackPlan,
  verify_name_stack_repeat_plan: verifyNameStackRepeatPlan,
  prepare_name_stack: prepareNameStack,
  publish_channel: publishChannel,
  publish_name_stack_provisioned: publishProvisionedNameStack,
  publish_name_stack_plan: publishNameStackPlan,
  publish_name_stack_image: publishNameStackImage,
  publish_name_stack_bootstrap: publishNameStackBootstrap,
  verify_name_stack_bootstrap: verifyNameStackBootstrap,
  verify_name_stack_current: verifyCurrentNameStack,
  activate_name_stack: activateNameStack,
  fetch_catalog_object: fetchCatalogObject,
  publish_catalog_artifact: publishCatalogArtifact,
  publish_host_release: publishHostRelease,
  prepare_fleet: prepareFleet,
  publish_fleet: publishFleet,
  publish_tee_service_image: publishTeeServiceImage,
  publish_service_record: publishServiceRecord,
  publish_bridge_receipt: publishBridgeReceipt,
  publish_resolver_image: publishResolverImage,
  relayer_prepare: prepareRelayer,
  relayer_current_refs: writeRelayerCurrentRefs,
  relayer_check_inputs: checkRelayerInputs,
  relayer_check_secrets: checkRelayerSecrets,
  relayer_publish_image: publishRelayerImage,
  relayer_publish_deployed: publishDeployedRelayer,
  relayer_publish_verified: publishVerifiedRelayer,
  relayer_start: startRelayer,
  relayer_restart: restartRelayer,
  relayer_check: checkRelayer,
  setup_l1_dependencies: setupL1Dependencies,
  unit_id: unitIdCommand,
};

const shellCommands: Record<string, { interpreter: 'bash' | 'sh'; group: string }> = {
  apply_name_stack_release: { interpreter: 'bash', group: 'resolver' },
  bootstrap_resolver_foundation: { interpreter: 'bash', group: 'resolver' },
  apply_resolver_foundation: { interpreter: 'bash', group: 'resolver' },
  apply_resolver_runtime: { interpreter: 'bash', group: 'resolver' },
  configure_resolver_db_url: { interpreter: 'bash', group: 'resolver' },
  build_enclave: { interpreter: 'bash', group: 'tee' },
  build_resolver_image: { interpreter: 'bash', group: 'resolver' },
  check_tee_eif: { interpreter: 'bash', group: 'tee' },
  check_tee_pcr0: { interpreter: 'bash', group: 'tee' },
  deploy_bridge: { interpreter: 'bash', group: 'bridge' },
  initialize_portal: { interpreter: 'sh', group: 'bridge' },
  publish_enclave: { interpreter: 'bash', group: 'tee' },
  run_etherplan: { interpreter: 'bash', group: 'etherplan' },
  run_l1_operations: { interpreter: 'bash', group: 'etherplan' },
  start_resolver_watcher: { interpreter: 'bash', group: 'resolver' },
  tee_pcr0_approval: { interpreter: 'bash', group: 'tee' },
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
  try {
    await commands[command]!(args);
  } catch (error) {
    console.error(`${command}: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
