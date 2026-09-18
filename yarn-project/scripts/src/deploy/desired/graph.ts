import { addAdoptedLabels, addAdoptedManifest } from './adopted_label.js';
import { addFunderBinding } from './allowlist.js';
import { addArtifactResources } from './artifacts.js';
import { addCanonicalClaimFpc } from './canonical_claim_fpc.js';
import { addCanonicalFrontend } from './canonical_frontend.js';
import { addEnvironmentCloud, addVersionCloud } from './cloud_resources.js';
import type { DesiredContext } from './context.js';
import { addCutover } from './cutover.js';
import { addFleetActions } from './fleet_resources.js';
import { addFrontend } from './frontend.js';
import { addTestFunding } from './funding.js';
import { addL2Resources } from './l2_resources.js';
import {
  addExternalLabels,
  addManifestResource,
  assertGenerationIdentity,
  assertLabelIdentities,
  readManifest,
} from './manifest.js';
import type { SavedPlan } from './plan.js';
import { resolveChainResources } from './resolve.js';
import { addAccountService, addLabelServices } from './services.js';

export async function resolveGraph(
  context: DesiredContext,
  options: {
    sourceDirectory: string;
    planDirectory: string;
    frontendCheckout?: string;
    frontendProfile?: string;
    savedPlan?: SavedPlan;
    now: string;
  },
) {
  const { resources, labels, ids, networkIds, environmentBindings } = await resolveChainResources(context);
  const manifestBefore = await readManifest(context);
  assertLabelIdentities(manifestBefore.doc, labels);
  assertGenerationIdentity(context, manifestBefore.doc);
  addExternalLabels(resources, context, options.sourceDirectory);
  const adopted = await addAdoptedLabels(resources, context, options.sourceDirectory);
  if (!labels.size) {
    const manifest = addAdoptedManifest(resources, context, [...resources.byId.keys()]);
    if (context.spec.zkMoney) {
      const label = adopted.get(context.spec.zkMoney.label);
      if (
        !label ||
        (context.spec.zkMoney.target !== 'canonical-staging' &&
          context.spec.zkMoney.target !== 'canonical-production') ||
        !options.frontendCheckout
      ) {
        throw new Error('An adopted frontend needs a canonical target and pinned checkout.');
      }
      await addCanonicalFrontend(resources, context, {
        ...options,
        checkout: options.frontendCheckout,
        portal: label.entry.portal,
        dependencies: [manifest.delivery, ...label.dependencies],
      });
    }
    return { resources, labels, adopted, manifest, close: () => Promise.resolve() };
  }
  const l2s = new Map<string, Awaited<ReturnType<typeof addL2Resources>>>();
  let frontend: Awaited<ReturnType<typeof addFrontend>> | undefined;
  let artifacts: Awaited<ReturnType<typeof addArtifactResources>> | undefined;
  try {
    artifacts = await addArtifactResources(resources, context, labels);
    const environment = await addEnvironmentCloud(resources, context, { ...options, artifacts });
    const accountService = await addAccountService(resources, context, artifacts, environment);
    const clouds = new Map<string, Awaited<ReturnType<typeof addVersionCloud>>>();
    const fleets = new Map<string, Awaited<ReturnType<typeof addFleetActions>>>();
    const publicationDependencies = [
      accountService,
      ...environmentBindings,
      ...[...adopted.values()].flatMap(label => label.dependencies),
    ];
    for (const [version, label] of labels) {
      if (label.config.retired) {
        throw new Error(
          `Label ${version} needs a reviewed retirement proof before destruction. Keep its external snapshot until that proof is available.`,
        );
      }
      const l1 = ids.get(version)!;
      const l2 = await addL2Resources(resources, context, label, l1.contracts.portal, networkIds.get(version)!);
      l2s.set(version, l2);
      const funder = await addFunderBinding(resources, context, label, l1.contracts.fpcFunder, environmentBindings, {
        checkout: options.frontendCheckout,
        profile: options.frontendProfile,
      });
      const dependencies = [
        ...Object.values(l1.contracts),
        ...Object.values(l1.bindings),
        ...Object.values(l2.ids),
        funder,
      ];
      const cloud = await addVersionCloud(resources, context, label, { ...options, artifacts, l2, dependencies });
      clouds.set(version, cloud);
      const fleet = await addFleetActions(resources, context, label, {
        artifacts,
        infrastructureId: cloud.id,
        l1PortalId: l1.contracts.portal,
        dependencies,
      });
      fleets.set(version, fleet);
      publicationDependencies.push(cloud.id, fleet.capacity, ...dependencies);
    }
    const manifest = addManifestResource(resources, context, labels, {
      ...options,
      artifacts,
      clouds,
      dependencies: publicationDependencies,
    });
    let cutover: string | undefined;
    for (const [version, label] of labels) {
      const services = await addLabelServices(resources, context, label, {
        artifacts,
        environment,
        cloud: clouds.get(version)!,
        l2: l2s.get(version)!,
        manifestId: manifest.delivery,
        fleetId: fleets.get(version)!.capacity,
      });
      await addTestFunding(resources, context, label, services.relayer ? [services.relayer] : []);
      if (services.watcher) {
        cutover = await addCutover(resources, context, label, l2s.get(version)!, [
          services.watcher,
          ...(services.relayer ? [services.relayer] : []),
          manifest.delivery,
        ]);
      }
    }
    const transitions = [...resources.byId.values()].filter(
      resource =>
        resource.declaration.id.startsWith('environment/bindings/') && resource.declaration.phase === 'cutover',
    );
    for (const transition of transitions) {
      if (!cutover) {
        throw new Error('A registry transition requires healthy active services and an operator cutover.');
      }
      transition.declaration.dependencies.push(cutover);
    }
    if (
      context.spec.zkMoney?.target === 'canonical-staging' ||
      context.spec.zkMoney?.target === 'canonical-production'
    ) {
      const label = labels.get(context.spec.zkMoney.label);
      if (!label || !cutover || !options.frontendCheckout) {
        throw new Error('Canonical promotion needs a healthy active deployment and pinned checkout.');
      }
      const claimFpc = await addCanonicalClaimFpc(resources, context, label, {
        ...options,
        checkout: options.frontendCheckout,
        l2: l2s.get(label.version)!,
        environmentBindings,
      });
      await addCanonicalFrontend(resources, context, {
        ...options,
        checkout: options.frontendCheckout,
        portal: label.predicted.addresses.portal,
        dependencies: [
          cutover,
          manifest.delivery,
          accountService,
          ...claimFpc,
          ...transitions.map(resource => resource.declaration.id),
        ],
      });
    } else if (context.spec.zkMoney) {
      const label = labels.get(context.spec.zkMoney.label);
      if (!label || !cutover || !options.frontendCheckout) {
        throw new Error('The frontend needs a managed active label and --frontend-checkout at its pinned revision.');
      }
      frontend = await addFrontend(resources, context, label, {
        ...options,
        checkout: options.frontendCheckout,
        l2: l2s.get(label.version)!,
        environmentBindings,
        dependencies: [cutover, manifest.delivery, accountService],
      });
    }
    return {
      resources,
      labels,
      adopted,
      l2s,
      manifest,
      cutover,
      close: async () => {
        try {
          await Promise.all([...l2s.values()].map(l2 => l2.close()));
        } finally {
          artifacts?.close();
          frontend?.close();
        }
      },
    };
  } catch (error) {
    artifacts?.close();
    frontend?.close();
    await Promise.all([...l2s.values()].map(l2 => l2.close()));
    throw error;
  }
}
