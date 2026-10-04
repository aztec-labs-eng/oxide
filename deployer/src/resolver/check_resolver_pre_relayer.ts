import { readFileSync } from 'node:fs';

import { address, bytes32, parseJson, record, requireValue, run, stringField } from '../lib/commands.js';

function terraformValue(outputs: Record<string, unknown>, name: string): unknown {
  return record(outputs[name], `${name} output`).value;
}

function equalAddress(actual: string, expected: string, name: string): void {
  requireValue(actual.toLowerCase() === expected.toLowerCase(), `${name} does not match the deployed contracts`);
}

function call(rpcUrl: string, contractAddress: string, signature: string, args: string[] = []): string {
  return stringField(
    run('cast', ['call', contractAddress, signature, ...args, '--rpc-url', rpcUrl]).stdout.trim(),
    signature,
    address,
  );
}

async function publicHealth(url: string): Promise<void> {
  for (let attempt = 0; attempt < 12; attempt++) {
    try {
      const response = await fetch(new URL('/health', url), { signal: AbortSignal.timeout(10_000) });
      if (response.ok) {
        const body = record(await response.json(), 'gateway health response');
        requireValue(body.status === 'ok', 'gateway health response is not ready');
        return;
      }
    } catch {
      // CloudFront and Lambda can take time to become reachable after apply.
    }
    await new Promise(resolve => setTimeout(resolve, 15_000));
  }
  throw new Error(`gateway health did not become reachable at ${url}`);
}

function watcherHealth(instance: string): void {
  const parameters = JSON.stringify({
    commands: [
      'set -e',
      'mountpoint -q /var/lib/oxide-resolver',
      'systemctl is-active --quiet oxide-resolver-watcher.service',
      'for attempt in $(seq 1 12); do curl -fsS http://127.0.0.1:8081/health >/dev/null && break; sleep 5; done',
      'curl -fsS http://127.0.0.1:8081/health >/dev/null',
      'python3 /usr/local/bin/oxide-resolver-probe.py',
    ],
  });
  const commandId = run('aws', [
    'ssm',
    'send-command',
    '--instance-ids',
    instance,
    '--document-name',
    'AWS-RunShellScript',
    '--parameters',
    parameters,
    '--query',
    'Command.CommandId',
    '--output',
    'text',
    '--no-cli-pager',
  ]).stdout.trim();
  run('aws', ['ssm', 'wait', 'command-executed', '--command-id', commandId, '--instance-id', instance], {
    toStderr: true,
  });
  const invocation = record(
    parseJson(
      run('aws', [
        'ssm',
        'get-command-invocation',
        '--command-id',
        commandId,
        '--instance-id',
        instance,
        '--output',
        'json',
        '--no-cli-pager',
      ]).stdout,
      'watcher check',
    ),
    'watcher check',
  );
  requireValue(invocation.Status === 'Success', `watcher check failed: ${String(invocation.Status)}`);
}

export async function checkResolverPreRelayer(args: string[]): Promise<Record<string, unknown>> {
  const [contractsFile, runtimeFile, mode, ...extra] = args;
  requireValue(
    contractsFile && runtimeFile && (mode === 'static' || mode === 'live') && extra.length === 0,
    'usage: check_resolver_pre_relayer CONTRACTS_JSON RUNTIME_OUTPUT_JSON {static|live}',
  );
  const rpcUrl = stringField(process.env.ETH_RPC_URL, 'ETH_RPC_URL');
  requireValue(rpcUrl.length > 0, 'ETH_RPC_URL is required');

  const contracts = record(parseJson(readFileSync(contractsFile), 'name-stack contracts'), 'name-stack contracts');
  const runtime = record(parseJson(readFileSync(runtimeFile), 'resolver runtime outputs'), 'resolver runtime outputs');
  const registry = stringField(contracts.nameRegistryAddress, 'NameRegistry', address);
  const factory = stringField(contracts.sipaFactoryAddress, 'SIPAFactory', address);
  const resolver = stringField(contracts.resolverAddress, 'Resolver', address);
  const portal = stringField(contracts.portalAddress, 'Portal', address);

  requireValue(
    Number(run('cast', ['chain-id', '--rpc-url', rpcUrl]).stdout.trim()) === contracts.chainId,
    'L1 chain ID changed since contract deployment',
  );
  const liveGenesisHash = run('cast', ['block', '0', '--field', 'hash', '--rpc-url', rpcUrl]).stdout.trim();
  requireValue(
    liveGenesisHash.toLowerCase() ===
      stringField(contracts.genesisHash, 'name-stack L1 genesis hash', bytes32).toLowerCase(),
    'L1 genesis block changed since contract deployment',
  );
  equalAddress(
    call(rpcUrl, registry, 'accountMetadataRegistry()(address)'),
    stringField(contracts.accountMetadataRegistryAddress, 'metadata registry', address),
    'metadata registry',
  );
  const controller = stringField(contracts.registrationControllerAddress, 'registration controller', address);
  equalAddress(call(rpcUrl, registry, 'registrationController()(address)'), controller, 'registration controller');
  equalAddress(
    call(rpcUrl, controller, 'NAME_PORTAL()(address)'),
    stringField(contracts.namePortalAddress, 'NamePortal', address),
    'NamePortal',
  );
  equalAddress(
    call(rpcUrl, controller, 'ENTRY_POINT()(address)'),
    stringField(contracts.entryPointAddress, 'EntryPoint', address),
    'EntryPoint',
  );
  stringField(contracts.resolverTranscriptAddress, 'resolver transcript library', address);
  equalAddress(
    call(rpcUrl, factory, 'implementationFor(address,uint8)(address)', [portal, '1']),
    stringField(contracts.depositSIPAAddress, 'DepositSIPA', address),
    'deposit blessing',
  );
  equalAddress(
    call(rpcUrl, factory, 'implementationFor(address,uint8)(address)', [portal, '2']),
    stringField(contracts.registrationSIPAAddress, 'RegistrationSIPA', address),
    'registration blessing',
  );
  equalAddress(
    call(rpcUrl, factory, 'implementationFor(address,uint8)(address)', [portal, '3']),
    stringField(contracts.updateMetadataSIPAAddress, 'UpdateMetadataSIPA', address),
    'metadata blessing',
  );
  if (contracts.depositSubsidyAddress !== null && contracts.depositSubsidyAddress !== undefined) {
    const subsidy = stringField(contracts.depositSubsidyAddress, 'DepositSubsidy', address);
    equalAddress(call(rpcUrl, subsidy, 'PORTAL()(address)'), portal, 'deposit subsidy Portal');
    equalAddress(call(rpcUrl, subsidy, 'SIPA_FACTORY()(address)'), factory, 'deposit subsidy factory');
  }
  equalAddress(call(rpcUrl, resolver, 'NAME_REGISTRY()(address)'), registry, 'Resolver registry');
  equalAddress(call(rpcUrl, resolver, 'SIPA_FACTORY()(address)'), factory, 'Resolver factory');
  equalAddress(
    call(rpcUrl, resolver, 'VERIFIER()(address)'),
    stringField(contracts.resolverVerifierAddress, 'verifier', address),
    'Resolver verifier',
  );

  stringField(terraformValue(runtime, 'public_url'), 'public gateway URL');
  stringField(terraformValue(runtime, 'watcher_instance_id'), 'watcher instance ID');
  const resolverPointer = call(rpcUrl, registry, 'resolver()(address)');
  if (contracts.registryResolverPointerBefore !== undefined) {
    equalAddress(
      resolverPointer,
      stringField(contracts.registryResolverPointerBefore, 'prior resolver pointer', address),
      'NameRegistry resolver pointer',
    );
  }
  console.error(`Contract links verified. Registry resolver pointer: ${resolverPointer}`);

  const observed = {
    resolverPointer,
    registry,
    resolver,
    factory,
    publicUrl: stringField(terraformValue(runtime, 'public_url'), 'public gateway URL'),
    watcherInstanceId: stringField(terraformValue(runtime, 'watcher_instance_id'), 'watcher instance ID'),
    live: mode === 'live',
  };
  if (mode === 'static') return observed;

  await publicHealth(stringField(terraformValue(runtime, 'public_url'), 'public gateway URL'));
  watcherHealth(stringField(terraformValue(runtime, 'watcher_instance_id'), 'watcher instance ID'));
  console.error('Gateway health and watcher probe passed. Funded sweep remains for the relayer stage.');
  return observed;
}
