import { isDeepStrictEqual } from 'node:util';

import { type Declaration, type Observation, type PlannedNode, orderResources } from './plan.js';

/** Reads at the same time; the Sepolia RPC providers return HTTP 429 above a small burst. */
export const OBSERVE_CONCURRENCY = 8;

export interface Resource {
  declaration: Declaration;
  observe: () => Observation | Promise<Observation>;
  apply?: () => void | Promise<void>;
}

export class Resources {
  readonly byId = new Map<string, Resource>();

  add(resource: Resource): string {
    const previous = this.byId.get(resource.declaration.id);
    if (previous && !isDeepStrictEqual(previous.declaration, resource.declaration)) {
      throw new Error(`Conflicting declarations for ${resource.declaration.id}.`);
    }
    if (!previous) {
      this.byId.set(resource.declaration.id, resource);
    }
    return resource.declaration.id;
  }

  /** Reads every resource. A resource is read only after its dependencies, as in dependency order. */
  async observe(concurrency = OBSERVE_CONCURRENCY): Promise<PlannedNode[]> {
    const ordered = orderResources([...this.byId.values()].map(r => r.declaration));
    const baselines = new Map<string, Promise<Observation>>();
    let running = 0;
    const waiting: (() => void)[] = [];
    const slot = async () => {
      while (running >= concurrency) {
        await new Promise<void>(resolve => waiting.push(resolve));
      }
      running++;
    };
    const release = () => {
      running--;
      waiting.shift()?.();
    };
    for (const declaration of ordered) {
      const dependencies = declaration.dependencies.map(id => baselines.get(id)!);
      const baseline = (async () => {
        await Promise.all(dependencies);
        await slot();
        try {
          return await this.byId.get(declaration.id)!.observe();
        } finally {
          release();
        }
      })();
      // The first failure in order is rethrown below; the others must not surface as unhandled rejections.
      baseline.catch(() => undefined);
      baselines.set(declaration.id, baseline);
    }
    const nodes: PlannedNode[] = [];
    for (const declaration of ordered) {
      nodes.push({ resource: declaration, baseline: await baselines.get(declaration.id)! });
    }
    return nodes;
  }
}
