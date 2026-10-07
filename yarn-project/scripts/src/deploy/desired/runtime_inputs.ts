import type { RuntimeInputs } from '@oxide/deploy-lib/runtime_inputs.js';

import type { DesiredContext } from './context.js';
import type { addL2Resources } from './l2_resources.js';
import type { ResolvedLabel } from './resolve.js';

export async function runtimeInputs(
  context: DesiredContext,
  label: ResolvedLabel,
  l2: Awaited<ReturnType<typeof addL2Resources>>,
): Promise<RuntimeInputs> {
  const { spec } = context;
  const prefix = `/oxide/${spec.environment}`;
  const version = `${prefix}/versions/${label.version}`;
  const a = label.predicted.addresses;
  const values = Object.fromEntries(
    Object.entries({
      portal: a.portal,
      'tee-registry': label.teeRegistry.address,
      'operation-executor': a.operationExecutor,
      'first-prover-proof-submitter': a.firstProverProofSubmitter,
      'deposit-sipa-implementation': a.depositSIPAImplementation,
      'registration-sipa-implementation': a.registrationSIPAImplementation,
      'update-metadata-sipa-implementation': a.updateMetadataSIPAImplementation,
      'deposit-subsidy': a.depositSubsidy,
      'withdrawal-subsidy': a.withdrawalSubsidy,
      'prover-subsidy': a.proverSubsidy,
      'plain-withdrawal-executor': a.plainWithdrawalExecutor,
      'fpc-funder': a.fpcFunder,
      'fpc-beneficiary': label.inputs.fpcBeneficiary,
      'fpc-beneficiary-salt': label.config.claimFpc.salt,
      'aztec-node-url': label.config.aztecNodeUrl,
      'rollup-version': label.config.rollupVersion,
      'aztec-deployment': JSON.stringify({
        registry: label.inputs.registry,
        rollupVersion: label.config.rollupVersion,
      }),
      'l2-token': label.l2.token.instance.address,
      'l2-broadcaster': label.l2.broadcaster.instance.address,
      'l2-operator-account': l2.accounts.get('operator')!.address.toString(),
      'l2-resolver-account': l2.accounts.get('resolver')!.address.toString(),
      ...(label.config.relayer?.signer ? { 'relayer-address': label.config.relayer.signer.address } : {}),
      verifiers: JSON.stringify({
        frozenNotes: a.frozenNotes,
        frozenDeposit: a.frozenDeposit,
        unprocessedDeposit: a.unprocessedDeposit,
      }),
      ...(label.config.swapEscrowFactory ? { 'swap-escrow-factory': label.config.swapEscrowFactory } : {}),
      ...(label.config.swapEscrowFactoryV2 ? { 'swap-escrow-factory-v2': label.config.swapEscrowFactoryV2 } : {}),
    }).map(([name, value]) => [`${version}/${name}`, value]),
  );
  for (const [name, value] of Object.entries({
    'chain-id': spec.l1.chainId,
    'token-address': spec.l1.token.address,
    'cert-manager': spec.l1.certManager.address,
    'nitro-validator': spec.l1.nitroValidator.address,
    'price-feed': spec.l1.priceFeed.address,
  })) {
    values[`${prefix}/l1/${name}`] = value;
  }
  const ref = async (value: Parameters<DesiredContext['secret']>[0]) => (await context.secret(value)).identity;
  const secrets: RuntimeInputs['secrets'] = {
    [`oxide/${spec.environment}/l1-rpc-url`]: await ref(spec.l1.rpc),
    [`oxide/${spec.environment}/tee-registrar-key`]: await ref(label.config.registrar.key),
  };
  if (label.config.relayer?.signer) {
    secrets[`${version}/relayer-key`] = await ref(label.config.relayer.signer.key);
  }
  if (label.config.aztecNodeApiKey) {
    secrets[`oxide/${spec.environment}/aztec-node-api-key`] = await ref(label.config.aztecNodeApiKey);
  } else {
    values[`oxide/${spec.environment}/aztec-node-api-key`] = '';
  }
  for (const role of ['operator', 'resolver'] as const) {
    secrets[`${version}/l2-${role}-account-secret`] = {
      ...(await ref(label.config[role].key)),
      accountSalt: label.config[role].salt,
    };
  }
  return { schema: 1, environment: spec.environment, version: label.version, values, secrets };
}
