import { isDeepStrictEqual } from 'node:util';

import { type Declaration, type Observation, type PlannedNode, orderResources } from './plan.js';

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

  async observe(): Promise<PlannedNode[]> {
    const nodes: PlannedNode[] = [];
    for (const declaration of orderResources([...this.byId.values()].map(r => r.declaration))) {
      nodes.push({ resource: declaration, baseline: await this.byId.get(declaration.id)!.observe() });
    }
    return nodes;
  }
}
