import { record, requireValue, stringField } from '../lib/commands.js';

export function requireRootOwnership(current: Record<string, unknown> | undefined, workspace?: string): void {
  if (!current) return;
  const owner = current.etherplanRoot;
  if (owner === undefined) {
    requireValue(!workspace, 'A root requires fresh unit IDs; legacy state adoption needs a separate migration');
    return;
  }
  const expected = stringField(
    record(owner, 'Etherplan root owner').workspace,
    'root owner workspace',
    /^[A-Za-z0-9][A-Za-z0-9_-]*$/,
  );
  requireValue(workspace === expected, `This unit is owned by the complete root ${expected}; use that root for writes`);
}
