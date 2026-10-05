import { addAdoptedLabels, addAdoptedManifest } from './adopted_label.js';
import { addArtifactResources, readEnclaveArtifact } from './artifacts.js';
import { addEnvironmentCloud, addVersionCloud } from './cloud_resources.js';
import type { DesiredContext } from './context.js';
import { addCutover } from './cutover.js';
import { addEnsBinding } from './ens.js';
import { addFleetActions } from './fleet_resources.js';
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
import { Resources } from './resources.js';
import { addAccountService, addLabelServices } from './services.js';

export async function resolveGraph(
  context: DesiredContext,
  options: {
    sourceDirectory: string;
    planDirectory: string;
    savedPlan?: SavedPlan;
    now: string;
  },
) {
  const managed = new Map(
    Object.entries(context.spec.labels).flatMap(([version, config]) =>
      config.mode === 'managed' ? [[version, { config }] as const] : [],
    ),
  );
  const enclave = managed.size ? await readEnclaveArtifact(context) : null;
  if (managed.size && !enclave) {
    // A managed label resolves only with the enclave measurement, so this plan only builds the artifacts.
    const resources = new Resources();
    const artifacts = await addArtifactResources(resources, context, managed, Promise.resolve(null));
    return { resources, close: () => Promise.resolve(artifacts.close()) };
  }
  const { resources, labels, ids, networkIds, environmentBindings } = await resolveChainResources(
    context,
    enclave?.pcr0,
  );
  const manifestBefore = await readManifest(context);
  assertLabelIdentities(manifestBefore.doc, labels);
  assertGenerationIdentity(context, manifestBefore.doc);
  addExternalLabels(resources, context, options.sourceDirectory);
  const adopted = await addAdoptedLabels(resources, context, options.sourceDirectory);
  if (!labels.size) {
    const manifest = addAdoptedManifest(resources, context, [...resources.byId.keys()]);
    return { resources, labels, adopted, manifest, close: () => Promise.resolve() };
  }
  const l2s = new Map<string, Awaited<ReturnType<typeof addL2Resources>>>();
  let artifacts: Awaited<ReturnType<typeof addArtifactResources>> | undefined;
  try {
    artifacts = await addArtifactResources(resources, context, labels, Promise.resolve(enclave));
    const environment = await addEnvironmentCloud(resources, context, { ...options, artifacts });
    // ENS names the module clients reach, so it moves only once the gateway is configured for that module. It is
    // declared here rather than with the contracts because the gateway resource is what it must follow.
    addEnsBinding(resources, context, [environment.id, ...environmentBindings]);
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
      const dependencies = [
        l1.teeRegistry,
        ...Object.values(l1.contracts),
        ...Object.values(l1.bindings),
        ...Object.values(l2.ids),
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
        }
      },
    };
  } catch (error) {
    artifacts?.close();
    await Promise.all([...l2s.values()].map(l2 => l2.close()));
    throw error;
  }
}
