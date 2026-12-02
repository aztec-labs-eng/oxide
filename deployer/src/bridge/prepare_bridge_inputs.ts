import type { bridgeFactoryInputs } from '../bridge_factory/prepare_bridge_factory_inputs.js';
import { deploymentAztecNode } from '../lib/aztec_node.js';
import { address, bytes32, record, requireValue, run, stringField } from '../lib/commands.js';
import { l1Rpc } from '../lib/l2.js';
import { etherplanMixer, parseUnitId } from '../lib/unit_id.js';
import { type Store, readCurrent } from '../lib/unit_record.js';
import { bridgeUnit } from './bridge_receipt.js';
import { localNetwork, recordedL2Token, verifyCheckpointedL2Token } from './check_checkpointed_l2_token.js';
import {
  type BridgeSeedDocument,
  deploymentSeedSha256,
  isVerifiedSeed,
  parseSeed,
  plainSeed,
  readSeedDocument,
} from './parse_bridge_seed.js';
import { builtTokenArtifact, parseTokenImmutables, predictTokenInstance } from './token_immutables.js';
import { parseVerificationDeployment, verifyPublishedVerification } from './verification.js';

// The address PortalFactory.predictPortalAddress gives for an underlying token and the Portal caps. It does not
// depend on the L2 token, so the token can commit to it before the Portal exists.
export function predictPortalAddress(
  portalFactory: string,
  underlying: string,
  caps: { txAmountCap: string; rate: string; globalLimit: string },
  rpc = l1Rpc(),
): string {
  const result = run('cast', [
    'call',
    portalFactory,
    'predictPortalAddress(address,(uint128,uint256,uint256))(address)',
    underlying,
    `(${caps.txAmountCap},${caps.rate},${caps.globalLimit})`,
    '--rpc-url',
    rpc,
  ]).stdout.trim();
  if (!/^0x[a-fA-F0-9]{40}$/.test(result)) throw new Error(`PortalFactory returned an invalid Portal: ${result}`);
  return result;
}

// The address VerifiedPortalFactory.predictPortalAddress gives for an underlying token, the cap and the DepositAuth.
export function predictVerifiedPortalAddress(
  portalFactory: string,
  underlying: string,
  txAmountCap: string,
  verification: { depositAuth: { address: string } },
  rpc = l1Rpc(),
): string {
  const result = run('cast', [
    'call',
    portalFactory,
    'predictPortalAddress(address,uint128,bytes32)(address)',
    underlying,
    txAmountCap,
    verification.depositAuth.address,
    '--rpc-url',
    rpc,
  ]).stdout.trim();
  if (!/^0x[a-fA-F0-9]{40}$/.test(result))
    throw new Error(`VerifiedPortalFactory returned an invalid Portal: ${result}`);
  return result;
}

// The bridge factory of a bridge run. A bridge keeps its factory for the life of its ID, so a bridge with a revision
// uses the factory of that revision, and `requested`, when given, must be it. A new bridge needs `requested`.
export function runBridgeFactory(store: Store, bridgeId: string, requested: string | undefined): string {
  const current = readCurrent(store, bridgeUnit, bridgeId);
  const bound = current ? parseSeed(store.fetch(current.record.seed)).bridgeFactory : undefined;
  const factory = requested ? parseUnitId('bridgeFactory', requested, 'BRIDGE_FACTORY_ID') : bound;
  requireValue(factory, `bridge ${bridgeId} has no revision; give its bridge factory`);
  requireValue(
    bound === undefined || bound === factory,
    `bridge ${bridgeId} belongs to bridge factory ${bound}, not ${factory}; a new factory needs a new bridge ID`,
  );
  return factory;
}

// The root variables of one bridge: the inputs of its portal and bridge modules. `binding` gives its predicted Portal,
// the runtime hash of the Portal and its L2 token.
export function bridgeVariables(
  environment: string,
  id: string,
  document: BridgeSeedDocument,
  binding: { portal: string; portalCodeHash: string; l2Token: string },
) {
  const seed = plainSeed(document.deployment, `bridge ${id}`);
  return {
    mixer: etherplanMixer(environment, 'bridge', id),
    underlyingAddress: seed.underlyingAddress,
    underlyingCodeHash: seed.underlyingCodeHash,
    portal: binding.portal,
    portalCodeHash: binding.portalCodeHash,
    l2Token: binding.l2Token,
    txAmountCap: seed.txAmountCap,
    rate: seed.rate,
    globalLimit: seed.globalLimit,
    subsidyPolicyEnabled: true,
    subsidyPerProverClaim: document.policies.pricing.subsidyPerProverClaim,
  };
}

// The root variables of one verified bridge: the inputs of its verifiedPortal and verifiedBridge modules. `binding`
// also gives the DepositAuth that the Portal takes authorizations from.
export function verifiedBridgeVariables(
  environment: string,
  id: string,
  document: BridgeSeedDocument,
  binding: { portal: string; portalCodeHash: string; l2Token: string; depositAuth: string },
) {
  const seed = document.deployment;
  requireValue(isVerifiedSeed(seed), `bridge ${id} is not a verified bridge`);
  return {
    mixer: etherplanMixer(environment, 'bridge', id),
    underlyingAddress: seed.underlyingAddress,
    underlyingCodeHash: seed.underlyingCodeHash,
    portal: binding.portal,
    portalCodeHash: binding.portalCodeHash,
    l2Token: binding.l2Token,
    depositAuth: binding.depositAuth,
    txAmountCap: seed.txAmountCap,
    subsidyPolicyEnabled: true,
    subsidyPerProverClaim: document.policies.pricing.subsidyPerProverClaim,
  };
}

// The root writer checks factory/Portal predictions against its prepared resources. The token must match the
// built class and seed immutables, and remain published and locked at the checkpointed tip of the intended L2.
export async function bridgeInputs(
  environment: string,
  id: string,
  factoryId: string,
  common: ReturnType<typeof bridgeFactoryInputs>['variables'],
  binding: unknown,
  store: Store,
  teeRegistry: string,
) {
  runBridgeFactory(store, id, factoryId);
  const document = readSeedDocument(environment, id, factoryId);
  const seed = document.deployment;
  requireValue(seed.rollupVersion === common.rollupVersion, `bridge ${id} serves another L2 than its factory`);
  const portalInputs = record(binding, `Portal bindings of ${id}`);
  const portal = stringField(portalInputs.portal, `${id} Portal`, address);
  const portalCodeHash = stringField(portalInputs.portalCodeHash, `${id} Portal code hash`, bytes32);
  const l2Token = stringField(portalInputs.l2Token, `${id} L2 token`, bytes32);
  const { classId } = await builtTokenArtifact();
  const immutables = parseTokenImmutables({ portal, teeRegistry, ...document.token, maxNoteAmount: seed.txAmountCap });
  const l2Deployment = record(portalInputs.l2Deployment, `${id} L2 deployment`);
  const token = recordedL2Token({ l2Deployment }, classId, immutables);
  const predicted = await predictTokenInstance(classId, immutables);
  requireValue(
    token.address.toLowerCase() === l2Token.toLowerCase() &&
      predicted.address.toString().toLowerCase() === l2Token.toLowerCase() &&
      token.immutablesHash.toLowerCase() === predicted.immutablesHash.toString().toLowerCase(),
    `L2 token of ${id} differs from its class and immutables`,
  );
  requireValue(
    l2Deployment.locked === true && l2Deployment.verifiedAt === 'checkpointed',
    `L2 token of ${id} is not locked and checkpointed`,
  );
  const checkpoint = await verifyCheckpointedL2Token(
    deploymentAztecNode(stringField(process.env.AZTEC_NODE_URL, 'AZTEC_NODE_URL')),
    { token: l2Token, classId, immutables, chainId: String(common.chainId), rollup: common.rollup },
    localNetwork(),
  );
  // A verified bridge also needs its L2 contracts published at the checkpointed tip, as the bindings recorded them, and
  // the Portal it binds must take authorizations from that DepositAuth.
  const { portalFactory: _factory, ...recorded } = record(portalInputs.verification ?? {}, `${id} verification`);
  const verification = isVerifiedSeed(seed) ? parseVerificationDeployment(recorded, `${id} verification`) : undefined;
  requireValue(
    verification
      ? verification.depositLimit === (isVerifiedSeed(seed) && seed.verification.depositLimit)
      : portalInputs.verification === undefined,
    `the L2 verification of ${id} differs from its seed`,
  );
  if (verification) {
    requireValue(
      await verifyPublishedVerification(
        deploymentAztecNode(stringField(process.env.AZTEC_NODE_URL, 'AZTEC_NODE_URL')),
        verification,
      ),
      `the L2 contracts of ${id} are not published at the checkpointed tip`,
    );
  }
  const seedSha256 = deploymentSeedSha256(document);
  const current = readCurrent(store, bridgeUnit, id);
  if (current) {
    recordedL2Token(current.record, classId, immutables);
    requireValue(current.record.seed.sha256 === seedSha256, `deployment seed is fixed for bridge ${id}`);
    requireValue(current.record.portal.toLowerCase() === portal.toLowerCase(), `Portal is fixed for bridge ${id}`);
    requireValue(current.record.token.toLowerCase() === l2Token.toLowerCase(), `L2 token is fixed for bridge ${id}`);
    requireValue(
      current.record.rollup.toLowerCase() === common.rollup.toLowerCase(),
      `Rollup is fixed for bridge ${id}`,
    );
  }
  return {
    id,
    document,
    variables: verification
      ? verifiedBridgeVariables(environment, id, document, {
          portal,
          portalCodeHash,
          l2Token,
          depositAuth: verification.depositAuth.address,
        })
      : bridgeVariables(environment, id, document, { portal, portalCodeHash, l2Token }),
    verified: verification !== undefined,
    evidence: {
      id,
      seedSha256,
      previous: current?.ref ?? null,
      token: document.token,
      l2Deployment,
      checkpoint,
      ...(verification ? { verification } : {}),
    },
  };
}
