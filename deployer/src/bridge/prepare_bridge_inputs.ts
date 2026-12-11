import { isDeepStrictEqual } from 'node:util';

import type { bridgeFactoryInputs } from '../bridge_factory/prepare_bridge_factory_inputs.js';
import { deploymentAztecNode } from '../lib/aztec_node.js';
import { address, bytes32, record, requireValue, stringField } from '../lib/commands.js';
import { parseUnitId } from '../lib/unit_id.js';
import { type Store, readCurrent } from '../lib/unit_record.js';
import { bridgeUnit } from './bridge_receipt.js';
import { localNetwork, recordedL2Token, verifyCheckpointedL2Token } from './check_checkpointed_l2_token.js';
import {
  type BridgeSeedDocument,
  deploymentSeedSha256,
  parseDepositLimits,
  parseSeed,
  readSeedDocument,
} from './parse_bridge_seed.js';
import { noDepositAuth, portalParameters, portalVariables } from './portal_binding.js';
import { builtTokenArtifact, parseTokenImmutables, predictTokenInstance } from './token_immutables.js';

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

// The root writer checks factory/Portal predictions against its prepared resources. The token must match the
// built class and seed immutables, and remain published and locked at the checkpointed tip of the intended L2. The
// Portal names `factoryDepositAuth`, the DepositAuth of the bridge factory, unless the seed sets "none". The deposit
// limit of the binding is the one that the L2 step read, and it must be the limit of the seed.
export async function bridgeInputs(
  environment: string,
  id: string,
  factoryId: string,
  common: ReturnType<typeof bridgeFactoryInputs>['variables'],
  binding: unknown,
  store: Store,
  teeRegistry: string,
  factoryDepositAuth?: string,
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
  const l2Evidence = bridgeL2Evidence(id, document, portalInputs, factoryDepositAuth);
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
    variables: portalVariables(environment, id, document, { portal, portalCodeHash, l2Token }, factoryDepositAuth),
    evidence: {
      id,
      seedSha256,
      previous: current?.ref ?? null,
      token: document.token,
      l2Deployment,
      checkpoint,
      ...l2Evidence,
    },
  };
}

// The DepositAuth that the Portal of a bridge names, and the deposit limits that the L2 step read into its binding, as
// the bridge evidence keeps them: each is absent when the bridge has none. The limits must be the limits of the seed.
// The L2 step sets no limit at a Portal that names no DepositAuth, so this refuses a seed that gives it one.
export function bridgeL2Evidence(
  id: string,
  document: BridgeSeedDocument,
  binding: Record<string, unknown>,
  factoryDepositAuth: string | undefined,
) {
  const { depositAuth } = portalParameters(document.deployment, factoryDepositAuth);
  const depositLimits =
    binding.depositLimits === undefined ? undefined : parseDepositLimits(binding.depositLimits, `${id} deposit limits`);
  requireValue(
    isDeepStrictEqual(depositLimits, document.verification?.depositLimits),
    `the deposit limits of ${id} on the L2 differ from its seed; a Portal that names no DepositAuth has no limit`,
  );
  return {
    ...(depositAuth === noDepositAuth ? {} : { depositAuth }),
    ...(depositLimits === undefined ? {} : { depositLimits }),
  };
}
