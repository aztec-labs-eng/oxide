import { type AbiEvent, type Address, type PublicClient, getAddress, parseAbi, parseAbiItem } from 'viem';

import { type DeploymentManifest, distinctAddresses } from './deployment_manifest.js';

export const PROTOCOL_EVENT_KINDS = [
  'tee_added_registrar',
  'tee_added_other',
  'tee_added_unverified',
  'tee_pcr0_approved',
  'portal_frozen',
  'ownership_transferred',
  'registry_admin_changed',
  'implementation_blessed',
  'deposit_config_set',
  'bundler_allowed',
  'subsidy_defunded',
  'swap_escrow_executed',
  'swap_escrow_recovered',
  'fpc_funded',
] as const;

export type ProtocolEventKind = (typeof PROTOCOL_EVENT_KINDS)[number];
export type ProtocolEventCounts = Record<ProtocolEventKind, number>;

export interface BlockRange {
  fromBlock: bigint;
  toBlock: bigint;
}

const OWNER_ABI = parseAbi(['function owner() view returns (address)']);
const EVENTS = {
  teeAdded: parseAbiItem(
    'event TEEAdded(address indexed tee, bytes32 pubKeyX, bytes32 pubKeyY, bytes32 encPubKeyX, bytes32 encPubKeyY, bytes32 messageKey, uint256 index)',
  ),
  pcr0Approved: parseAbiItem('event TEEPcr0Approved(bytes32 indexed pcr0Hash)'),
  frozen: parseAbiItem(
    'event Frozen(uint256 indexed checkpointNumber, uint256 indexed epochNumber, bytes32 archive, uint256 freezeCheckpointCount)',
  ),
  ownershipTransferred: parseAbiItem(
    'event OwnershipTransferred(address indexed previousOwner, address indexed newOwner)',
  ),
  domainOwnerUpdated: parseAbiItem('event DomainOwnerUpdated(address oldDomainOwner, address newDomainOwner)'),
  resolverUpdated: parseAbiItem('event ResolverUpdated(address oldResolver, address newResolver)'),
  metadataRegistryUpdated: parseAbiItem(
    'event AccountMetadataRegistryUpdated(address oldRegistry, address newRegistry)',
  ),
  implementationBlessed: parseAbiItem(
    'event ImplementationBlessed(address indexed portal, address indexed implementation, uint256 rollupVersion, uint8 intent)',
  ),
  depositConfigSet: parseAbiItem('event DepositConfigSet(uint128 approximateMinProfit, uint128 max, uint128 minFee)'),
  bundlerAllowed: parseAbiItem('event BundlerAllowed(address indexed bundler, bool allowed)'),
  transfer: parseAbiItem('event Transfer(address indexed from, address indexed to, uint256 value)'),
  swapExecuted: parseAbiItem('event SwapEscrowExecuted(address indexed escrow, address tipRecipient)'),
  swapRecovered: parseAbiItem(
    'event SwapEscrowRecovered(address indexed token, address indexed target, uint256 amount)',
  ),
  funded: parseAbiItem('event Funded(uint256 feeAssetAmount, uint256 bounty, bytes32 key, uint256 index)'),
} as const;

export function emptyProtocolEventCounts(): ProtocolEventCounts {
  return Object.fromEntries(PROTOCOL_EVENT_KINDS.map(kind => [kind, 0])) as ProtocolEventCounts;
}

export async function scanProtocolEvents(
  client: PublicClient,
  manifest: DeploymentManifest,
  args: { portals: Address[]; range: BlockRange },
): Promise<ProtocolEventCounts> {
  const scan = new Scan(client, args.range);
  const [tees, portal, registry, periphery, defunded, swaps, funded] = await Promise.all([
    countTeeRegistrations(scan, manifest, args.portals),
    countPortalAdminEvents(scan, args.portals),
    countRegistryEvents(scan, manifest),
    countPeripheryEvents(scan, manifest, args.portals),
    countDefunds(scan, manifest),
    countSwapEvents(scan, manifest),
    scan.count(distinctAddresses(manifest, 'fpcFunder'), EVENTS.funded),
  ]);
  return {
    ...emptyProtocolEventCounts(),
    ...tees,
    ...portal,
    ...periphery,
    ...swaps,
    ['registry_admin_changed']: registry,
    ['subsidy_defunded']: defunded,
    ['fpc_funded']: funded,
  };
}

class Scan {
  constructor(
    readonly client: PublicClient,
    readonly range: BlockRange,
  ) {}

  logs(address: Address[] | undefined, event: AbiEvent, args?: Record<string, unknown>) {
    if (address !== undefined && address.length === 0) {
      return Promise.resolve([]);
    }
    return this.client.getLogs({ address, event, args, ...this.range, strict: true } as Parameters<
      PublicClient['getLogs']
    >[0]);
  }

  async count(address: Address[] | undefined, event: AbiEvent, args?: Record<string, unknown>): Promise<number> {
    return (await this.logs(address, event, args)).length;
  }
}

async function countTeeRegistrations(scan: Scan, manifest: DeploymentManifest, portals: Address[]) {
  const logs = await scan.logs(portals, EVENTS.teeAdded);
  const registrars = new Set(distinctAddresses(manifest, 'registrarAddress').map(address => address.toLowerCase()));
  const senders = await Promise.all(
    logs.map(async log => (await scan.client.getTransaction({ hash: log.transactionHash! })).from.toLowerCase()),
  );
  const counts = { ['tee_added_registrar']: 0, ['tee_added_other']: 0, ['tee_added_unverified']: 0 };
  for (const sender of senders) {
    const kind =
      registrars.size === 0
        ? 'tee_added_unverified'
        : registrars.has(sender)
          ? 'tee_added_registrar'
          : 'tee_added_other';
    counts[kind] += 1;
  }
  return counts;
}

async function countPortalAdminEvents(scan: Scan, portals: Address[]) {
  const [pcr0, frozen] = await Promise.all([
    scan.count(portals, EVENTS.pcr0Approved),
    scan.count(portals, EVENTS.frozen),
  ]);
  return { ['tee_pcr0_approved']: pcr0, ['portal_frozen']: frozen };
}

async function countRegistryEvents(scan: Scan, manifest: DeploymentManifest): Promise<number> {
  const registries = distinctAddresses(manifest, 'nameRegistry');
  const counts = await Promise.all(
    [EVENTS.domainOwnerUpdated, EVENTS.resolverUpdated, EVENTS.metadataRegistryUpdated].map(event =>
      scan.count(registries, event),
    ),
  );
  return counts.reduce((total, count) => total + count, 0);
}

async function countPeripheryEvents(scan: Scan, manifest: DeploymentManifest, portals: Address[]) {
  const owned = [
    ...portals,
    ...distinctAddresses(manifest, 'depositSubsidy'),
    ...distinctAddresses(manifest, 'withdrawalSubsidy'),
    ...distinctAddresses(manifest, 'proverSubsidy'),
    ...distinctAddresses(manifest, 'sipaFactory'),
    ...distinctAddresses(manifest, 'nameRegistry'),
    ...distinctAddresses(manifest, 'paymaster'),
  ];
  const [ownership, blessed, depositConfig, bundler] = await Promise.all([
    scan.count(owned, EVENTS.ownershipTransferred),
    scan.count(distinctAddresses(manifest, 'sipaFactory'), EVENTS.implementationBlessed),
    scan.count(distinctAddresses(manifest, 'depositSubsidy'), EVENTS.depositConfigSet),
    scan.count(distinctAddresses(manifest, 'paymaster'), EVENTS.bundlerAllowed),
  ]);
  return {
    ['ownership_transferred']: ownership,
    ['implementation_blessed']: blessed,
    ['deposit_config_set']: depositConfig,
    ['bundler_allowed']: bundler,
  };
}

async function countDefunds(scan: Scan, manifest: DeploymentManifest): Promise<number> {
  const token = manifest.deployments[0].token;
  const subsidies = [
    ...new Set([
      ...distinctAddresses(manifest, 'depositSubsidy'),
      ...distinctAddresses(manifest, 'withdrawalSubsidy'),
      ...distinctAddresses(manifest, 'proverSubsidy'),
    ]),
  ];
  const counts = await Promise.all(
    subsidies.map(async subsidy => {
      const owner = await scan.client.readContract({
        address: subsidy,
        abi: OWNER_ABI,
        functionName: 'owner',
        blockNumber: scan.range.toBlock,
      });
      return scan.count([token], EVENTS.transfer, { from: subsidy, to: getAddress(owner) });
    }),
  );
  return counts.reduce((total, count) => total + count, 0);
}

async function countSwapEvents(scan: Scan, manifest: DeploymentManifest) {
  const factories = distinctAddresses(manifest, 'swapEscrowFactory');
  if (factories.length === 0) {
    return { ['swap_escrow_executed']: 0, ['swap_escrow_recovered']: 0 };
  }
  const [executed, recovered] = await Promise.all([
    scan.count(factories, EVENTS.swapExecuted),
    scan.count(undefined, EVENTS.swapRecovered),
  ]);
  return { ['swap_escrow_executed']: executed, ['swap_escrow_recovered']: recovered };
}
