import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { buildHostBundle } from './build_tee_host_bundle.js';
import { buildProxyBundle } from './build_tee_proxy_bundle.js';
import { buildL1Contracts } from './build_l1_contracts.js';
import { buildL1NameRegistrationContracts } from './build_l1_name_registration_contracts.js';
import { buildL1OperationExecutorContract } from './build_l1_operation_executor_contract.js';
import { buildL1ResolverContracts } from './build_l1_resolver_contracts.js';
import { buildL1StealthDepositContracts } from './build_l1_stealth_deposit_contracts.js';
import { buildResolverL1Abis } from './build_resolver_l1_abis.js';
import { buildL2Contracts } from './build_l2_contracts.js';
import { buildL2Broadcaster } from './build_l2_broadcaster.js';
import { buildRefundVerifiers } from './build_refund_verifiers.js';
import { checkContractConstants } from './check_contract_constants.js';
import { composeDeployment } from './compose_deployment.js';
import { publishDeploymentManifest } from './publish_deployment_manifest.js';
import { checkCheckpointedL2Token } from './check_checkpointed_l2_token.js';
import { checkCorePlan, fetchCoreReceipt, publishCoreReceipt, writeCoreCurrent } from './core_receipt.js';
import { checkResolverBootstrap } from './check_resolver_bootstrap.js';
import { checkResolverPreRelayer } from './check_resolver_pre_relayer.js';
import { writeResolverDbUrl } from './configure_resolver_db_url.js';
import { root } from './lib/commands.js';
import { unitIdCommand } from './lib/unit_id.js';
import { nameStackInputs } from './name_stack_inputs.js';
import { nameStackSmoke } from './name_stack_smoke.js';
import { publishResolverImage } from './publish_resolver_image.js';
import { checkRelayer, checkRelayerInputs, checkRelayerSecrets, prepareRelayer, publishDeployedRelayer, publishRelayerImage, publishVerifiedRelayer, restartRelayer, startRelayer, writeRelayerCurrentRefs } from './relayer.js';
import { publishHostBundles } from './publish_tee_host_bundles.js';
import { publishL2TokenArtifact } from './publish_l2_token_artifact.js';
import { publishSeed } from './seed_catalog.js';
import { checkResolverWatcherAccount } from './check_resolver_watcher_account.js';
import { reviewNameStackPlan, verifyNameStackRepeatPlan } from './review_name_stack_plan.js';
import { prepareNameStack } from './name_stack_catalog.js';
import { publishChannel } from './channel_catalog.js';
import { activateNameStack, publishNameStackBootstrap, publishNameStackImage, publishNameStackPlan, publishProvisionedNameStack, verifyCurrentNameStack, verifyNameStackBootstrap } from './name_stack_receipt.js';
import { fetchCatalogObject, publishCatalogArtifact } from './catalog.js';
import { publishHostRelease } from './host_release.js';
import { prepareFleet, publishFleet } from './fleet_catalog.js';
import { setupL1Dependencies } from './setup_l1_dependencies.js';
import { buildTeeServiceImage, publishServiceRecord, publishTeeServiceImage } from './tee_service_image.js';

const commands: Record<string, (args: string[]) => unknown | Promise<unknown>> = {
  build_l1_contracts: buildL1Contracts,
  build_l1_name_registration_contracts: buildL1NameRegistrationContracts,
  build_l1_operation_executor_contract: buildL1OperationExecutorContract,
  build_l1_resolver_contracts: buildL1ResolverContracts,
  build_l1_stealth_deposit_contracts: buildL1StealthDepositContracts,
  build_resolver_l1_abis: buildResolverL1Abis,
  build_l2_contracts: buildL2Contracts,
  build_l2_broadcaster: buildL2Broadcaster,
  build_refund_verifiers: buildRefundVerifiers,
  build_tee_host_bundle: buildHostBundle,
  build_tee_proxy_bundle: buildProxyBundle,
  build_tee_service_image: buildTeeServiceImage,
  check_contract_constants: checkContractConstants,
  check_core_plan: checkCorePlan,
  check_checkpointed_l2_token: checkCheckpointedL2Token,
  check_resolver_bootstrap: checkResolverBootstrap,
  check_resolver_pre_relayer: checkResolverPreRelayer,
  compose_deployment: composeDeployment,
  publish_deployment_manifest: publishDeploymentManifest,
  core_current: writeCoreCurrent,
  write_resolver_db_url: writeResolverDbUrl,
  deploy_l2_token: async args => (await import('./deploy_l2_token.js')).deployL2Token(args),
  deploy_l2_broadcaster: async args => (await import('./deploy_l2_broadcaster.js')).deployL2Broadcaster(args),
  derive_claim_fpc_address: async args => (await import('./derive_claim_fpc_address.js')).deriveClaimFpcAddressCommand(args),
  fetch_core_receipt: fetchCoreReceipt,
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
  publish_core_receipt: publishCoreReceipt,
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
  const script = path.join(root, 'tools/deploy/bash', group, `${command}.sh`);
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
