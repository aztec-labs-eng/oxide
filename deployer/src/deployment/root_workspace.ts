import { requireValue } from '../lib/commands.js';
import { splitDeploymentWorkspaces } from '../lib/environment.js';
import { parseUnitId } from '../lib/unit_id.js';

export function rootWorkspace(environment: string, deploymentId: unknown = process.env.DEPLOYMENT_ID): string {
  return splitDeploymentWorkspaces(environment)
    ? `${environment}__${parseUnitId('entry', deploymentId, 'DEPLOYMENT_ID')}`
    : environment;
}

// Historical receipts remain readable regardless of the current profile setting.
export function receiptWorkspaceMatches(
  workspace: string,
  environment: string,
  unitId: string,
  deploymentId?: string,
): boolean {
  if (deploymentId !== undefined) return workspace === `${environment}__${deploymentId}`;
  return workspace === environment || workspace === `${environment}__${unitId}`;
}

export function requireRootWorkspace(environment: string, workspace: unknown): void {
  const expected = rootWorkspace(environment);
  if (expected !== environment || workspace !== undefined) {
    requireValue(
      workspace === expected,
      'unit or inputs belong to another deployment workspace; use separate unit IDs',
    );
  }
}

export function rootWorkspaceCommand(args: string[]): void {
  requireValue(args.length === 1, 'usage: root_workspace ENVIRONMENT');
  console.log(rootWorkspace(args[0]!));
}
