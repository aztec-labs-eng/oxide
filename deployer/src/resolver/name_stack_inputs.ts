import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { address, bytes32, output, parseJson, record, requireValue, root, stringField } from '../lib/commands.js';
import { deployEnvironment } from '../lib/environment.js';
import { etherplanMixer, parseUnitId } from '../lib/unit_id.js';
import { computeAccountFactoryPins } from './account_factory_pins.js';

type Release = 'stealth-deposit' | 'name-registration' | 'resolver';
type Addresses = Record<string, string>;
type ReleaseOutput = { chainId: number; genesisHash: string; addresses: Addresses };

function releaseAddresses(release: Release, workspace: string, rpcUrl: string): ReleaseOutput {
  const project = path.join(root, 'etherplan', release);
  const etherplan = path.join(root, 'node_modules/etherplan/dist/cli.js');
  const backend = output('bash', [
    path.join(root, 'deployer/bash/etherplan/etherplan_backend_config.sh'),
    release,
    workspace,
  ]);
  if (backend) process.env.AWS_REGION = output('jq', ['-er', '.region', backend]);
  const raw = output(
    process.execPath,
    [etherplan, 'output', '--workspace', workspace, ...(backend ? ['--backend', backend] : [])],
    project,
  );
  const result = record(parseJson(raw, `${release} output`), `${release} output`);
  const chain = record(result.chain, `${release} chain`);
  const chainId = Number(chain.id);
  const genesisHash = stringField(chain.genesisHash, `${release} genesis hash`, bytes32);
  const rawAddresses = record(result.addresses, `${release} addresses`);
  const addresses: Addresses = {};

  for (const [id, value] of Object.entries(rawAddresses)) {
    addresses[id] = stringField(value, `${release} ${id}`, address);
  }

  const liveChainId = Number(output('cast', ['chain-id', '--rpc-url', rpcUrl]));
  const liveGenesisHash = stringField(
    output('cast', ['block', '0', '--field', 'hash', '--rpc-url', rpcUrl]),
    'live L1 genesis hash',
    bytes32,
  );
  requireValue(Number.isInteger(chainId) && chainId === liveChainId, `${release} state belongs to another L1 chain`);
  requireValue(
    genesisHash.toLowerCase() === liveGenesisHash.toLowerCase(),
    `${release} state belongs to another L1 genesis block`,
  );

  return { chainId, genesisHash, addresses };
}

function contract(addresses: Addresses, id: string): string {
  return stringField(addresses[`contract:${id}`], `contract:${id}`, address);
}

function codeHash(contractAddress: string, rpcUrl: string): string {
  const value = output('cast', ['codehash', contractAddress, '--rpc-url', rpcUrl]);
  return stringField(value, `code hash for ${contractAddress}`, bytes32);
}

function writeOutput(file: string, contents: string): void {
  mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  writeFileSync(file, contents, { mode: 0o600 });
}

function variable(name: string, value: string): string {
  return `${name} = "${value}"`;
}

export async function nameStackInputs(args: string[]): Promise<void> {
  const [stage, workspace, file, ...extra] = args;
  requireValue(
    stage && workspace && file && extra.length === 0,
    'usage: name_stack_inputs {registration|resolver|runtime} WORKSPACE OUTPUT_FILE; registration also writes account-factory-pins.json beside OUTPUT_FILE',
  );
  requireValue(
    stage === 'registration' || stage === 'resolver' || stage === 'runtime',
    'stage must be registration, resolver, or runtime',
  );
  requireValue(/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(workspace), 'invalid Etherplan workspace');
  const rpcUrl = stringField(process.env.ETH_RPC_URL, 'ETH_RPC_URL');
  requireValue(rpcUrl.length > 0, 'ETH_RPC_URL is required');

  const stealth = releaseAddresses('stealth-deposit', workspace, rpcUrl);
  const factory = contract(stealth.addresses, 'sipaFactory');

  if (stage === 'registration') {
    // The account factory pins follow from the job's build, the chain, and the name stack's Etherplan mixer.
    const environment = deployEnvironment().name;
    const id = parseUnitId('nameStack', process.env.NAMESTACK_ID, 'NAMESTACK_ID');
    requireValue(workspace === `${environment}__${id}`, 'NAMESTACK_ID differs from the Etherplan workspace');
    const pins = await computeAccountFactoryPins(stealth.chainId, etherplanMixer(environment, 'nameStack', id));
    writeOutput(
      file,
      [
        variable('sipaFactoryAddress', factory),
        variable('sipaFactoryCodeHash', codeHash(factory, rpcUrl)),
        variable('accountFactoryCodeHash', pins.accountFactoryCodeHash),
        variable('accountImplementationCodeHash', pins.accountImplementationCodeHash),
        '',
      ].join('\n'),
    );
    writeOutput(path.join(path.dirname(file), 'account-factory-pins.json'), `${JSON.stringify(pins, null, 2)}\n`);
    return;
  }

  const registration = releaseAddresses('name-registration', workspace, rpcUrl);
  requireValue(
    registration.genesisHash === stealth.genesisHash,
    'registration and stealth state belong to different L1 genesis blocks',
  );
  requireValue(
    contract(registration.addresses, 'sipaFactory').toLowerCase() === factory.toLowerCase(),
    'registration is attached to another SIPAFactory',
  );
  const registrationPortal = stringField(registration.addresses['external:portal'], 'registration Portal', address);
  const stealthPortal = stringField(stealth.addresses['external:portal'], 'stealth Portal', address);
  requireValue(
    registrationPortal.toLowerCase() === stealthPortal.toLowerCase(),
    'registration is attached to another Portal',
  );

  const registry = contract(registration.addresses, 'nameRegistry');
  const metadata = contract(registration.addresses, 'accountMetadataRegistry');
  const controller = contract(registration.addresses, 'registrationController');

  if (stage === 'resolver') {
    writeOutput(
      file,
      [
        variable('nameRegistryAddress', registry),
        variable('nameRegistryCodeHash', codeHash(registry, rpcUrl)),
        variable('accountMetadataRegistryAddress', metadata),
        variable('registrationControllerAddress', controller),
        variable('sipaFactoryAddress', factory),
        variable('sipaFactoryCodeHash', codeHash(factory, rpcUrl)),
        '',
      ].join('\n'),
    );
    return;
  }

  const resolver = releaseAddresses('resolver', workspace, rpcUrl);
  requireValue(
    resolver.genesisHash === stealth.genesisHash,
    'resolver and stealth state belong to different L1 genesis blocks',
  );
  requireValue(
    contract(resolver.addresses, 'sipaFactory').toLowerCase() === factory.toLowerCase(),
    'resolver is attached to another SIPAFactory',
  );
  requireValue(
    contract(resolver.addresses, 'nameRegistry').toLowerCase() === registry.toLowerCase(),
    'resolver is attached to another NameRegistry',
  );

  writeOutput(
    file,
    `${JSON.stringify(
      {
        chainId: stealth.chainId,
        genesisHash: stealth.genesisHash,
        portalAddress: stealthPortal,
        sipaFactoryAddress: factory,
        depositSIPAAddress: contract(stealth.addresses, 'depositSIPA'),
        depositSubsidyAddress: stealth.addresses['contract:depositSubsidy']
          ? contract(stealth.addresses, 'depositSubsidy')
          : null,
        nameRegistryAddress: registry,
        registryResolverPointerBefore: stringField(
          output('cast', ['call', registry, 'resolver()(address)', '--rpc-url', rpcUrl]),
          'NameRegistry resolver pointer',
          address,
        ),
        accountMetadataRegistryAddress: metadata,
        registrationControllerAddress: controller,
        registrationSIPAAddress: contract(registration.addresses, 'registrationSIPA'),
        updateMetadataSIPAAddress: contract(registration.addresses, 'updateMetadataSIPA'),
        namePortalAddress: contract(registration.addresses, 'namePortal'),
        // A compile-time constant of RegistrationController, not a deployment output.
        entryPointAddress: stringField(
          output('cast', ['call', controller, 'ENTRY_POINT()(address)', '--rpc-url', rpcUrl]),
          'RegistrationController EntryPoint',
          address,
        ),
        resolverAddress: contract(resolver.addresses, 'resolver'),
        resolverVerifierAddress: contract(resolver.addresses, 'resolverVerifier'),
        resolverTranscriptAddress: contract(resolver.addresses, 'resolverTranscript'),
      },
      null,
      2,
    )}\n`,
  );
}
