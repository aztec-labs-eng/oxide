import { readFileSync } from 'node:fs';
import path from 'node:path';

import { parseJson, record, requireValue, root, run } from '../lib/commands.js';

export function unitOutput(project: string, workspace: string): Record<string, unknown> {
  const directory = path.join(root, 'etherplan', project);
  if (process.env.ETHERPLAN_ROOT_WORKSPACE) {
    const view = record(
      parseJson(readFileSync(path.join(directory, '.etherplan', workspace, 'plan.json')), 'root unit view'),
      'root unit view',
    );
    requireValue(
      view.kind === 'root-unit-view' &&
        view.planHash === process.env.ETHERPLAN_WORKSPACE_PLAN_HASH &&
        view.rootWorkspace === process.env.ETHERPLAN_ROOT_WORKSPACE,
      'unit output has no matching verified root view',
    );
    return record(
      parseJson(readFileSync(path.join(directory, '.etherplan', workspace, 'verified-output.json')), 'root output'),
      'root output',
    );
  }
  const backend = run('bash', [
    path.join(root, 'deployer/bash/etherplan/etherplan_backend_config.sh'),
    project,
    workspace,
  ]).stdout.trim();
  if (backend) process.env.AWS_REGION = run('jq', ['-er', '.region', backend]).stdout.trim();
  return record(
    parseJson(
      run(
        process.execPath,
        [
          path.join(root, 'node_modules/etherplan/dist/cli.js'),
          'output',
          '--workspace',
          workspace,
          ...(backend ? ['--backend', backend] : []),
        ],
        { cwd: directory },
      ).stdout,
      'unit output',
    ),
    'unit output',
  );
}

export function printUnitOutput(args: string[]): void {
  const [project, workspace, ...extra] = args;
  requireValue(
    project &&
      workspace &&
      extra.length === 0 &&
      /^(features\/)?[a-z][a-z0-9-]*$/.test(project) &&
      /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(workspace),
    'usage: unit_output PROJECT WORKSPACE',
  );
  console.log(JSON.stringify(unitOutput(project, workspace)));
}
