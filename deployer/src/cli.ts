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
import { portalPins } from './bridge/portal_pins.js';
import { awaitBridgeFactory, prepareBridgeInputs } from './bridge/prepare_bridge_inputs.js';
import { publishL2TokenArtifact } from './bridge/publish_l2_token_artifact.js';
import { publishSeed } from './bridge/publish_seed.js';
import { runCmdWithBridgeParams } from './bridge/run_cmd_with_bridge_params.js';
import { checkWithdrawalExecutorPlan, withdrawalExecutorPinsCommand } from './bridge/withdrawal_executor_pins.js';
import {
  checkBridgeFactoryPlan,
  fetchBridgeFactory,
  publishBridgeFactory,
  publishBridgeFactorySeed,
  writeBridgeFactoryCurrent,
} from './bridge_factory/bridge_factory_receipt.js';
import { predictBridgeFactory } from './bridge_factory/predict_bridge_factory.js';
import { prepareBridgeFactoryInputs } from './bridge_factory/prepare_bridge_factory_inputs.js';
import { buildL1OperationExecutorContract } from './channel/build_l1_operation_executor_contract.js';
import { buildL2Broadcaster } from './channel/build_l2_broadcaster.js';
import { publishChannel } from './channel/publish_channel.js';
import { backfillLegacyRelease } from './composer/backfill_legacy_release.js';
import { composeDeployment } from './composer/compose_deployment.js';
import { publishDeploymentManifest } from './composer/publish_deployment_manifest.js';
import { checkContractConstants } from './contracts/check_contract_constants.js';
import { generateL1Abis } from './contracts/generate_l1_abis.js';
import { setupL1Dependencies } from './contracts/setup_l1_dependencies.js';
import { prepareDeploymentBundle } from './etherplan/deployment_bundle.js';
import { recoverDeploymentRoot, verifyDeploymentRoot } from './etherplan/deployment_root.js';
import { recordReceiptWaits } from './etherplan/receipt_waits.js';
import { verifyRootUnit } from './etherplan/root_verification.js';
import { printUnitOutput } from './etherplan/unit_output.js';
import { requireUnitWriter } from './etherplan/unit_writer.js';
import { withKeyLease } from './etherplan/with_key_lease.js';
import { buildFeatureL1Contracts, checkFeaturePlan, featurePinsCommand } from './feature/feature_pins.js';
import { currentFeatureRefs, publishFeature } from './feature/feature_record.js';
import { prepareFeatureInputs, waitFeatureBridges } from './feature/prepare_feature_inputs.js';
import {
  currentBridgeRefs,
  prepareForwardingTable,
  publishForwardingTable,
  setForwardingRows,
} from './forwarding_table/forwarding_table.js';
import { root } from './lib/commands.js';
import { selectL2 } from './lib/l2.js';
import { fundL1Key, fundL2Account } from './lib/operations_funder.js';
import { fetchCatalogObject, publishCatalogArtifact } from './lib/s3_catalog_store.js';
import { unitIdCommand } from './lib/unit_id.js';
import { loadAwsParams } from './load_aws_params.js';
import { prepareAccounts, publishAccounts } from './names/accounts.js';
import { namesPlanInputs, namesResumedPlanInputs, publishNamesPlan, reviewNamesPlan, verifyNamesRepeatPlan } from './names/common.js';
import { importLegacyKeys } from './names/import_legacy_keys.js';
import { prepareNameCore, publishNameCore } from './names/name_core.js';
import { namesSmoke } from './names/names_smoke.js';
import { ensCutover } from './operations/ens_cutover.js';
import { freezePortals } from './operations/freeze_portals.js';
import { fundMigrationSubsidies } from './operations/fund_migration_subsidies.js';
import { verifyEtherscan } from './operations/verify_etherscan.js';
import { checkRelayerInputs, prepareRelayer } from './relayer/prepare_relayer.js';
import { publishVerifiedRelayer } from './relayer/publish_relayer.js';
import { publishRelayerImage } from './relayer/publish_relayer_image.js';
import { checkRelayer, checkRelayerSecrets, startRelayer } from './relayer/relayer_runtime.js';
import { buildL1NameRegistrationContracts } from './resolver/build_l1_name_registration_contracts.js';
import { buildL1ResolverContracts } from './resolver/build_l1_resolver_contracts.js';
import { buildL1StealthDepositContracts } from './resolver/build_l1_stealth_deposit_contracts.js';
import { checkOperatorRuntimeCommand } from './resolver/check_operator_runtime.js';
import { checkResolverBootstrap } from './resolver/check_resolver_bootstrap.js';
import { checkResolverWatcherAccount } from './resolver/check_resolver_watcher_account.js';
import {
  prepareFoundation,
  prepareOperator,
  publishOperator,
  publishOperatorBootstrap,
  publishOperatorImage,
  readOperatorImage,
  setOperatorEntry,
  verifyOperatorBootstrap,
} from './resolver/operator.js';
import { publishResolverImage } from './resolver/publish_resolver_image.js';
import { writeResolverDbUrl } from './resolver/write_resolver_db_url.js';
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
  prepare_deployment_bundle: prepareDeploymentBundle,
  verify_root_unit: verifyRootUnit,
  unit_output: printUnitOutput,
  require_unit_writer: requireUnitWriter,
  verify_deployment_root: verifyDeploymentRoot,
  recover_deployment_root: recoverDeploymentRoot,
  record_receipt_waits: recordReceiptWaits,
  freeze_portals: freezePortals,
  ens_cutover: ensCutover,
  fund_migration_subsidies: fundMigrationSubsidies,
  verify_etherscan: verifyEtherscan,
  load_aws_params: loadAwsParams,
  seed_aws_params: seedAwsParams,
  run_cmd_with_bridge_params: runCmdWithBridgeParams,
  prepare_bridge_inputs: prepareBridgeInputs,
  prepare_bridge_factory_inputs: prepareBridgeFactoryInputs,
  resolve_tee_host_ami: resolveTeeHostAmiCommand,
  build_bridge_l1_contracts: buildBridgeL1Contracts,
  build_feature_l1_contracts: buildFeatureL1Contracts,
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
  check_feature_plan: checkFeaturePlan,
  check_bridge_factory_plan: checkBridgeFactoryPlan,
  check_withdrawal_executor_plan: checkWithdrawalExecutorPlan,
  check_checkpointed_l2_token: checkCheckpointedL2Token,
  check_resolver_bootstrap: checkResolverBootstrap,
  check_operator_runtime: checkOperatorRuntimeCommand,
  compose_deployment: composeDeployment,
  publish_deployment_manifest: publishDeploymentManifest,
  backfill_legacy_release: backfillLegacyRelease,
  bridge_current: writeBridgeCurrent,
  bridge_factory_current: writeBridgeFactoryCurrent,
  write_resolver_db_url: writeResolverDbUrl,
  deploy_l2_token: async args => (await import('./bridge/deploy_l2_token.js')).deployL2Token(args),
  plan_nightly_ids: async args => (await import('./nightly/plan_nightly_ids.js')).planNightlyIdsCommand(args),
  deploy_l2_broadcaster: async args => (await import('./channel/deploy_l2_broadcaster.js')).deployL2Broadcaster(args),
  derive_claim_fpc_address: async args =>
    (await import('./bridge/derive_claim_fpc_address.js')).deriveClaimFpcAddressCommand(args),
  claim_fpc_password_hash: async args =>
    (await import('./bridge/derive_claim_fpc_address.js')).claimFpcPasswordHashCommand(args),
  fetch_bridge_receipt: fetchBridgeReceipt,
  fetch_bridge_factory: fetchBridgeFactory,
  names_plan_inputs: namesPlanInputs,
  names_resumed_plan_inputs: namesResumedPlanInputs,
  names_smoke: namesSmoke,
  publish_tee_host_bundles: publishHostBundles,
  prepare_public_tee_artifacts: preparePublicTeeArtifacts,
  publish_public_tee_artifacts: publishPublicTeeArtifacts,
  publish_l2_token_artifact: publishL2TokenArtifact,
  publish_seed: publishSeed,
  check_resolver_watcher_account: checkResolverWatcherAccount,
  review_names_plan: reviewNamesPlan,
  verify_names_repeat_plan: verifyNamesRepeatPlan,
  publish_names_plan: publishNamesPlan,
  prepare_accounts: prepareAccounts,
  publish_accounts: publishAccounts,
  import_legacy_keys: importLegacyKeys,
  prepare_name_core: prepareNameCore,
  publish_name_core: publishNameCore,
  current_bridge_refs: currentBridgeRefs,
  current_feature_refs: currentFeatureRefs,
  feature_pins: featurePinsCommand,
  prepare_feature_inputs: prepareFeatureInputs,
  publish_feature: publishFeature,
  prepare_forwarding_table: prepareForwardingTable,
  set_forwarding_rows: setForwardingRows,
  publish_forwarding_table: publishForwardingTable,
  prepare_operator: prepareOperator,
  prepare_foundation: prepareFoundation,
  read_operator_image: readOperatorImage,
  set_operator_entry: setOperatorEntry,
  publish_operator: publishOperator,
  publish_operator_image: publishOperatorImage,
  publish_operator_bootstrap: publishOperatorBootstrap,
  verify_operator_bootstrap: verifyOperatorBootstrap,
  publish_channel: publishChannel,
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
  publish_bridge_receipt: publishBridgeReceipt,
  publish_bridge_factory: publishBridgeFactory,
  publish_bridge_factory_seed: publishBridgeFactorySeed,
  publish_resolver_image: publishResolverImage,
  relayer_prepare: prepareRelayer,
  relayer_check_inputs: checkRelayerInputs,
  relayer_check_secrets: checkRelayerSecrets,
  relayer_publish_image: publishRelayerImage,
  relayer_publish_verified: publishVerifiedRelayer,
  relayer_start: startRelayer,
  relayer_check: checkRelayer,
  select_l2: selectL2,
  portal_pins: portalPins,
  await_bridge_factory: awaitBridgeFactory,
  predict_bridge_factory: predictBridgeFactory,
  wait_feature_bridges: waitFeatureBridges,
  with_key_lease: withKeyLease,
  setup_l1_dependencies: setupL1Dependencies,
  unit_id: unitIdCommand,
  withdrawal_executor_pins: withdrawalExecutorPinsCommand,
};

const shellCommands: Record<string, { interpreter: 'bash' | 'sh'; group: string }> = {
  apply_names_release: { interpreter: 'bash', group: 'names' },
  bootstrap_resolver_foundation: { interpreter: 'bash', group: 'resolver' },
  read_resolver_foundation: { interpreter: 'bash', group: 'resolver' },
  ensure_resolver_foundation: { interpreter: 'bash', group: 'resolver' },
  apply_resolver_runtime: { interpreter: 'bash', group: 'resolver' },
  configure_resolver_db_url: { interpreter: 'bash', group: 'resolver' },
  build_enclave: { interpreter: 'bash', group: 'tee' },
  build_resolver_image: { interpreter: 'bash', group: 'resolver' },
  check_tee_eif: { interpreter: 'bash', group: 'tee' },
  deploy_bridge: { interpreter: 'bash', group: 'bridge' },
  deploy_bridge_factory: { interpreter: 'bash', group: 'bridge_factory' },
  deploy_feature: { interpreter: 'bash', group: 'feature' },
  deploy_portal: { interpreter: 'sh', group: 'bridge' },
  publish_enclave: { interpreter: 'bash', group: 'tee' },
  run_etherplan: { interpreter: 'bash', group: 'etherplan' },
  run_l1_operations: { interpreter: 'bash', group: 'etherplan' },
  start_resolver_watcher: { interpreter: 'bash', group: 'resolver' },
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
