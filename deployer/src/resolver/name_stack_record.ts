import { AztecAddress } from '@aztec/aztec.js/addresses';

import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { type Address, createPublicClient, http, parseAbi } from 'viem';

import { type BridgeReceipt, readBridge } from '../bridge/bridge_receipt.js';
import { verifyCheckpointedL2Token } from '../bridge/check_checkpointed_l2_token.js';
import { type BridgeSeed, parseSeed } from '../bridge/parse_bridge_seed.js';
import { type ChannelReceipt, channelUnit } from '../channel/channel_record.js';
import { resolve } from '../lib/aws_param_helpers.js';
import { deploymentAztecNode } from '../lib/aztec_node.js';
import { address, parseJson, record, requireValue, root, run, stringField } from '../lib/commands.js';
import { type ChainIdentity, environmentChain, environmentName } from '../lib/environment.js';
import { type CatalogRef, sha256 } from '../lib/s3_catalog_store.js';
import { parseUnitId } from '../lib/unit_id.js';
import {
  type Requires,
  type Store,
  type UnitRecord,
  type UnitSpec,
  anchorSha256,
  dependency,
  parseRevisionRef,
  readRecord,
  requireDependency,
  sameIdentity,
} from '../lib/unit_record.js';

const decimal = /^(0|[1-9][0-9]*)$/;
const zeroAddress = `0x${'0'.repeat(40)}`;

export type ContractChoices = {
  owner: string;
  domainOwner: string;
  initialBeneficiary: string;
  depositFee: string;
  registrationMin: string;
  registrationFee: string;
  registrationDepositFee: string;
  metadataUpdateFee: string;
};

// The seed holds the fees. The addresses come from the environment and the bridge.
type SeedChoices = Omit<ContractChoices, 'owner' | 'domainOwner' | 'initialBeneficiary'>;

const contractSeedFields: (keyof SeedChoices)[] = [
  'depositFee',
  'registrationMin',
  'registrationFee',
  'registrationDepositFee',
  'metadataUpdateFee',
];

export type ContractSeed = {
  choices: ContractChoices;
  sha256: string;
};

export function readContractSeed(environment: string, id: string, bridge: { fpcFunder: string }): ContractSeed {
  stringField(environment, 'environment', environmentName);
  parseUnitId('nameStack', id);
  const file = path.join(root, 'environments/deployments/seeds', environment, 'namestacks', `${id}.json`);
  requireValue(existsSync(file), `missing checked-in name stack seed: ${file}`);
  const owner = resolve(environment, id, ['NAME_STACK_OWNER']).get('NAME_STACK_OWNER')!.value;
  return contractSeedFor(parseJson(readFileSync(file), 'name stack seed'), { owner, fpcFunder: bridge.fpcFunder });
}

// The owner is NAME_STACK_OWNER, which falls back to PORTAL_OWNER. It also approves name claims, because the pipeline
// signs both roles with the name-stack owner keystore. Registration fees go to the bridge's FPC funder, which converts
// them into ClaimFPC funding.
export function contractSeedFor(document: unknown, identities: { owner: string; fpcFunder: string }): ContractSeed {
  const seed = parseContractSeedDocument(document);
  return {
    choices: parseContractChoices({
      ...seed,
      owner: identities.owner,
      domainOwner: identities.owner,
      initialBeneficiary: identities.fpcFunder,
    }),
    sha256: sha256(Buffer.from(`${JSON.stringify(seed, null, 2)}\n`)),
  };
}

export function parseContractSeedDocument(value: unknown): SeedChoices {
  const document = record(value, 'name stack seed');
  requireValue(
    Object.keys(document).length === 1 && 'deployment' in document,
    'name stack seed must contain only deployment',
  );
  const deployment = record(document.deployment, 'name stack seed deployment');
  requireValue(
    Object.keys(deployment).length === contractSeedFields.length &&
      contractSeedFields.every(field => field in deployment),
    'name stack seed deployment has missing or unexpected fields',
  );
  return parseFees(deployment);
}

function digestFile(file: string): string {
  return sha256(readFileSync(path.join(root, file)));
}

export function resolverPins(): { circuitSha256: string; vkSha256: string; verifierSha256: string } {
  return {
    circuitSha256: digestFile('noir-projects/resolver_circuit/pinned/resolver_circuit.json'),
    vkSha256: digestFile('noir-projects/resolver_circuit/pinned/vk'),
    verifierSha256: digestFile('l1-contracts/src/pinned/PinnedResolverVerifier.sol'),
  };
}

export type ResolverPin = ReturnType<typeof resolverPins>;

function parseResolverPin(value: unknown): ResolverPin {
  const pin = record(value, 'resolver pin');
  return {
    circuitSha256: stringField(pin.circuitSha256, 'resolver circuit SHA256', /^[a-f0-9]{64}$/),
    vkSha256: stringField(pin.vkSha256, 'resolver VK SHA256', /^[a-f0-9]{64}$/),
    verifierSha256: stringField(pin.verifierSha256, 'resolver verifier SHA256', /^[a-f0-9]{64}$/),
  };
}

export type NameStackBody = Record<string, unknown> & { contractChoices: ContractChoices; resolverPin: ResolverPin };
export type NameStackReceipt = UnitRecord<NameStackBody>;

// A name stack's fixed identity is what decides which contracts it deploys: its bridge and channel, by identity,
// its contract choices and the resolver pins. The host release, the source commit and the bridge revision are
// deliberately absent, so a fleet update, a runtime-only rebuild or a bridge periphery revision keeps the name stack.
// An activated revision carries the provisioned revision's dependencies, choices and pins forward.
export const nameStackUnit: UnitSpec<NameStackBody> = {
  kind: 'nameStack',
  stages: ['provisioned', 'activated'],
  anchoredBy: ['bridge', 'channel'],
  fixed: body => ({ contractChoices: body.contractChoices, resolverPin: body.resolverPin }),
  facts: ({ sourceCommit: _commit, observed: _observed, plans: _plans, smoke: _smoke, activatedAt: _at, ...facts }) =>
    facts,
  parseBody: (r, { id, environment, stage, requires }) => {
    requireDependency(requires, 'bridge', 'bridge', 'identity');
    requireDependency(requires, 'channel', 'channel', 'identity');
    if (stage === 'activated') {
      requireDependency(requires, 'relayer', 'relayer', 'identity');
      requireValue(
        parseRevisionRef(r.provisioned, environment, 'nameStack', 'provisioned name stack').id === id,
        'activated name stack names another provisioned name stack',
      );
    }
    return {
      ...r,
      contractChoices: parseContractChoices(r.contractChoices),
      resolverPin: parseResolverPin(r.resolverPin),
    };
  },
};

// The fixed values a prepared name stack would have.
export function nameStackAnchor(
  requires: Requires,
  contractChoices: ContractChoices,
  resolverPin: ResolverPin,
): string {
  return anchorSha256(nameStackUnit, { contractChoices, resolverPin }, requires);
}

// The anchors no longer pin the source commit, so a re-provision must show that it reused every contract. A rebuilt
// contract lands at a new CREATE2 address, which needs a new name stack ID.
export function requireUnchangedContracts(
  previous: Record<string, unknown>,
  contracts: Record<string, unknown>,
  accountFactoryPins: Record<string, unknown>,
): void {
  const addresses = (value: Record<string, unknown>) =>
    JSON.stringify(
      Object.entries(value)
        .filter(([key]) => key !== 'registryResolverPointerBefore')
        .map(([key, field]) => [key, String(field).toLowerCase()])
        .sort(([a], [b]) => a!.localeCompare(b!)),
    );
  const priorPins = record(previous.accountFactoryPins, 'previous account factory pins');
  requireValue(
    addresses(record(previous.contracts, 'previous contracts')) === addresses(contracts) &&
      ['factory', 'implementation'].every(
        key => String(priorPins[key]).toLowerCase() === String(accountFactoryPins[key]).toLowerCase(),
      ),
    'name stack contracts differ from the current receipt',
  );
}

function positive(value: unknown, name: string): string {
  const text = stringField(value, name, decimal);
  requireValue(BigInt(text) > 0n, `${name} must be positive`);
  return text;
}

function parseFees(c: Record<string, unknown>): SeedChoices {
  const fees = {
    depositFee: stringField(c.depositFee, 'deposit fee', decimal),
    registrationMin: positive(c.registrationMin, 'registration minimum'),
    registrationFee: positive(c.registrationFee, 'registration fee'),
    registrationDepositFee: stringField(c.registrationDepositFee, 'registration deposit fee', decimal),
    metadataUpdateFee: stringField(c.metadataUpdateFee, 'metadata update fee', decimal),
  };
  requireValue(
    BigInt(fees.registrationFee) >= BigInt(fees.registrationDepositFee),
    'registration fee cannot be below SIPA fee',
  );
  return fees;
}

export function parseContractChoices(value: unknown): ContractChoices {
  const c = record(value, 'contract choices');
  const addresses = {
    owner: stringField(c.owner, 'name owner', address),
    domainOwner: stringField(c.domainOwner, 'domain owner', address),
    initialBeneficiary: stringField(c.initialBeneficiary, 'initial beneficiary', address),
  };
  requireValue(
    Object.values(addresses).every(a => a.toLowerCase() !== zeroAddress),
    'name stack owner and beneficiary addresses must be nonzero',
  );
  return { ...addresses, ...parseFees(c) };
}

export type ResolvedNameStack = {
  channelRef: CatalogRef;
  bridge: BridgeReceipt;
  bridgeRef: CatalogRef;
  chain: ChainIdentity;
  seed: BridgeSeed;
  channel: ChannelReceipt;
  requires: Requires;
};

// The bridge revision and channel a name stack is built on. Each record's parser checks that it is on the
// environment's chain, and a channel serves every bridge on that chain. `recorded` is the dependencies a name stack
// receipt recorded, which must still name these identities.
export function resolveNameStack(
  store: Store,
  bridgeRef: CatalogRef,
  channelRef: CatalogRef,
  id: string,
  recorded?: Requires,
): ResolvedNameStack {
  parseUnitId('nameStack', id);
  const bridge = readBridge(store, bridgeRef);
  const seed = parseSeed(store.fetch(bridge.seed));
  const channel = readRecord(store, channelUnit, channelRef);
  const requires = {
    bridge: dependency('identity', bridgeRef, bridge),
    channel: dependency('identity', channelRef, channel),
  };
  if (recorded) {
    requireValue(
      sameIdentity(recorded.bridge, bridge) && sameIdentity(recorded.channel, channel),
      'name stack dependencies differ from the records they name',
    );
  }
  return { channelRef, bridge, bridgeRef, chain: environmentChain(store.environment), seed, channel, requires };
}

function cast(rpc: string, contract: string, signature: string, args: string[] = []): string {
  return run('cast', ['call', contract, signature, ...args, '--rpc-url', rpc]).stdout.trim();
}

function equalHex(actual: string, expected: unknown, name: string): void {
  requireValue(actual.toLowerCase() === String(expected).toLowerCase(), `${name} differs from pinned inputs`);
}

function equalNumber(actual: bigint | number, expected: unknown, name: string): void {
  requireValue(BigInt(actual) === BigInt(String(expected)), `${name} differs from pinned inputs`);
}

const portalNumbers = parseAbi([
  'function ROLLUP_VERSION() view returns (uint256)',
  'function FPC_FUNDING_CUT() view returns (uint256)',
]);

export async function liveNamePreflight(
  resolved: ResolvedNameStack,
  fees: ContractChoices,
): Promise<Record<string, unknown>> {
  const { bridge, chain, seed, channel } = resolved;
  const rpc = stringField(process.env.ETH_RPC_URL, 'ETH_RPC_URL');
  const aztecUrl = stringField(process.env.AZTEC_NODE_URL, 'AZTEC_NODE_URL');
  requireValue(rpc.length > 0 && aztecUrl.length > 0, 'L1 and Aztec RPCs are required');
  // Numbers are read through viem, which decodes them exactly; cast's display output is for people.
  const client = createPublicClient({ transport: http(rpc) });
  equalNumber(await client.getChainId(), bridge.l1ChainId, 'L1 chain ID');
  equalHex(
    run('cast', ['block', '0', '--field', 'hash', '--rpc-url', rpc]).stdout.trim(),
    bridge.l1GenesisHash,
    'L1 genesis',
  );
  const portal = bridge.portal;
  equalHex(
    run('cast', ['codehash', portal, '--rpc-url', rpc]).stdout.trim(),
    bridge.portalDeployment?.codeHash,
    'Portal code hash',
  );
  for (const [signature, expected, name] of [
    ['UNDERLYING()(address)', seed.underlyingAddress, 'Portal underlying'],
    ['REGISTRY()(address)', chain.registryAddress, 'Portal Registry'],
    ['ROLLUP()(address)', chain.rollup, 'Portal Rollup'],
    ['INBOX()(address)', chain.inbox, 'Portal Inbox'],
    ['OUTBOX()(address)', chain.outbox, 'Portal Outbox'],
    ['$l2Portal()(bytes32)', bridge.token, 'Portal L2 token'],
  ] as [string, unknown, string][])
    equalHex(cast(rpc, portal, signature), expected, name);
  const portalNumber = (functionName: 'ROLLUP_VERSION' | 'FPC_FUNDING_CUT') =>
    client.readContract({ address: portal.toLowerCase() as Address, abi: portalNumbers, functionName });
  equalNumber(await portalNumber('ROLLUP_VERSION'), bridge.rollupVersion, 'Portal rollup version');
  equalNumber(await portalNumber('FPC_FUNDING_CUT'), seed.fpcFundingCut, 'Portal funding cut');
  requireValue(cast(rpc, portal, '$initialized()(bool)') === 'true', 'Portal is not initialized');
  // Registration fees are paid in the underlying; a funder that converts another token would strand them.
  equalHex(cast(rpc, portal, 'FPC_FUNDER()(address)'), fees.initialBeneficiary, 'registration fee beneficiary');
  equalHex(cast(rpc, fees.initialBeneficiary, 'inputToken()(address)'), seed.underlyingAddress, 'FPC funder input');
  equalHex(
    run('cast', ['codehash', seed.underlyingAddress, '--rpc-url', rpc]).stdout.trim(),
    seed.underlyingCodeHash,
    'underlying code hash',
  );
  equalHex(
    run('cast', ['codehash', chain.registryAddress, '--rpc-url', rpc]).stdout.trim(),
    chain.registryCodeHash,
    'Aztec Registry code hash',
  );
  equalHex(
    cast(rpc, chain.registryAddress, 'getRollup(uint256)(address)', [bridge.rollupVersion]),
    bridge.rollup,
    'Registry rollup',
  );
  equalHex(cast(rpc, bridge.rollup, 'getInbox()(address)'), chain.inbox, 'Rollup Inbox');
  equalHex(cast(rpc, bridge.rollup, 'getOutbox()(address)'), chain.outbox, 'Rollup Outbox');
  // The name stack does not use the enclave. Activation requires a verified relayer, whose fleet is ready and so
  // runs an approved PCR0; the composer checks that approval against the fleet's host release.
  const portalOwner = stringField(cast(rpc, portal, 'owner()(address)'), 'Portal owner', address);
  const executor = record(channel.executor, 'executor');
  equalHex(
    run('cast', ['codehash', String(executor.address), '--rpc-url', rpc]).stdout.trim(),
    executor.codeHash,
    'OperationExecutor code hash',
  );
  const node = deploymentAztecNode(aztecUrl);
  await verifyCheckpointedL2Token(node, bridge.token, portal, String(bridge.l1ChainId), bridge.rollup);
  const broadcaster = record(channel.broadcaster, 'broadcaster');
  const l2 = await node.getContract(AztecAddress.fromStringUnsafe(String(broadcaster.address)), 'checkpointed');
  requireValue(
    l2 &&
      l2.address.toString().toLowerCase() === String(broadcaster.address).toLowerCase() &&
      l2.currentContractClassId.toString().toLowerCase() === String(broadcaster.classId).toLowerCase(),
    'Broadcaster differs from intended Aztec network',
  );
  requireValue(
    BigInt(fees.registrationMin) - BigInt(fees.registrationFee) > BigInt(seed.fpcFundingCut),
    'registration minimum cannot fund Portal after fees',
  );
  requireValue(
    BigInt(fees.registrationMin) < BigInt(seed.globalLimit),
    'registration minimum exceeds Portal global limit',
  );
  const capSource = readFileSync(path.join(root, 'l1-contracts/src/generated/OxideConstants.gen.sol'), 'utf8');
  const cap = /TX_AMOUNT_CAP\s*=\s*(0x[a-fA-F0-9]+|[0-9]+)/.exec(capSource)?.[1];
  requireValue(
    cap && BigInt(fees.registrationMin) <= BigInt(cap),
    'registration minimum exceeds Portal transaction amount cap',
  );
  return {
    portalOwner,
    chainId: bridge.l1ChainId,
    genesisHash: bridge.l1GenesisHash,
    token: bridge.token,
    broadcaster: broadcaster.address,
  };
}
