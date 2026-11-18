import { hashJson } from 'etherplan';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { type ExpectedL2Token, verifyCheckpointedL2Token } from '../bridge/check_checkpointed_l2_token.js';
import { parseTokenImmutables } from '../bridge/token_immutables.js';
import { deploymentAztecNode } from '../lib/aztec_node.js';
import {
  address,
  bytes32,
  parseJson,
  record,
  requireIgnoredOutput,
  requireValue,
  root,
  run,
  stringField,
} from '../lib/commands.js';

type Json = Record<string, unknown>;
type PhaseUnit = { key: string; projectDirectory: string; workspace: string; spec: Json };
type TokenGate = { token: string; portal: string };

// A factory creation call cannot enter phase A through a renamed project or unit.
export async function validateDeploymentPhase(
  phase: 'A' | 'B',
  units: PhaseUnit[],
  tokens: Record<string, TokenGate>,
  verify: (key: string) => Promise<void>,
): Promise<void> {
  for (const unit of units) {
    const calls = unit.spec.calls ?? [];
    requireValue(Array.isArray(calls), `unit ${unit.key} has no call list`);
    for (const value of calls) {
      const call = record(value, 'phase call');
      if (call.method !== 'deployPortal') continue;
      requireValue(phase === 'B', 'Portal creation requires phase B');
      const token = tokens[unit.key];
      requireValue(token, `unit ${unit.key} has no locked token evidence`);
      const args = call.args;
      requireValue(Array.isArray(args) && args.length === 3, 'Portal call has invalid arguments');
      const check = record(call.check, 'Portal check');
      requireValue(
        String(args[1]).toLowerCase() === token.token.toLowerCase() &&
          String(check.address).toLowerCase() === token.portal.toLowerCase(),
        `unit ${unit.key} Portal or token differs from its locked token evidence`,
      );
      await verify(unit.key);
    }
  }
}

// This file describes preparation inputs. It is not a unit receipt or publication reference.
export async function prepareDeploymentPhase(args: string[]): Promise<void> {
  const [inputFile, outputDirectory, ...extra] = args;
  requireValue(
    inputFile && outputDirectory && extra.length === 0,
    'usage: prepare_deployment_phase INPUT_JSON OUTPUT_DIR',
  );
  const inputPath = path.resolve(inputFile);
  const source = record(parseJson(readFileSync(inputPath), 'phase inputs'), 'phase inputs');
  requireValue(source.phase === 'A' || source.phase === 'B', 'phase must be A or B');
  requireValue(Array.isArray(source.units) && source.units.length > 0, 'phase inputs need units');
  const directory = requireIgnoredOutput(outputDirectory, 'phase output directory');
  const base = path.dirname(inputPath);
  const units: PhaseUnit[] = [];
  const manifestUnits: Json[] = [];
  for (const value of source.units) {
    const unit = record(value, 'phase unit');
    const key = stringField(unit.key, 'unit key', /^[a-z][a-zA-Z0-9_]*$/);
    const projectDirectory = path.resolve(root, stringField(unit.projectDirectory, 'projectDirectory'));
    requireValue(projectDirectory.startsWith(`${root}/etherplan/`), 'phase project must be under etherplan');
    const workspace = stringField(unit.workspace, 'workspace', /^[A-Za-z0-9][A-Za-z0-9_-]*$/);
    const varFiles = unit.varFiles ?? [];
    const variables = unit.vars ?? [];
    requireValue(Array.isArray(varFiles) && varFiles.every(file => typeof file === 'string'), 'invalid varFiles');
    requireValue(Array.isArray(variables) && variables.every(value => typeof value === 'string'), 'invalid vars');
    const files = varFiles.map(file => path.resolve(base, String(file)));
    const flags = [
      ...files.flatMap(file => ['--var-file', file]),
      ...variables.flatMap(value => ['--var', String(value)]),
    ];
    const compiled = run(
      process.execPath,
      [path.join(root, 'node_modules/etherplan/dist/cli.js'), 'compile', '--workspace', workspace, ...flags],
      { cwd: projectDirectory },
    );
    const spec = record(parseJson(compiled.stdout, 'phase compiled spec'), 'phase compiled spec');
    units.push({ key, projectDirectory, workspace, spec });
    manifestUnits.push({
      key,
      project: path.relative(path.join(root, 'etherplan'), projectDirectory),
      projectDirectory,
      workspace,
      varFiles: files,
      vars: variables,
      ...(unit.stateFile === undefined
        ? {}
        : { stateFile: path.resolve(base, stringField(unit.stateFile, 'stateFile')) }),
      ...(unit.journalFile === undefined
        ? {}
        : { journalFile: path.resolve(base, stringField(unit.journalFile, 'journalFile')) }),
      ...(unit.backendFile === undefined
        ? {}
        : { backendFile: path.resolve(base, stringField(unit.backendFile, 'backendFile')) }),
    });
  }
  const supplied = record(source.lockedTokens ?? {}, 'lockedTokens');
  const evidence: Record<string, TokenGate> = {};
  const expected: Record<string, ExpectedL2Token> = {};
  for (const [key, value] of Object.entries(supplied)) {
    const gate = record(value, 'token gate');
    const file = path.resolve(base, stringField(gate.reportFile, 'reportFile'));
    const report = record(parseJson(readFileSync(file), 'token deployment'), 'token deployment');
    requireValue(
      report.locked === true && report.verifiedAt === 'checkpointed',
      'token is not locked at the checkpointed tip',
    );
    const immutables = parseTokenImmutables(report.immutables);
    const token = stringField(report.address, 'token address', bytes32);
    expected[key] = {
      token,
      classId: stringField(report.classId, 'classId', bytes32),
      immutables,
      chainId: stringField(gate.chainId, 'chainId', /^[1-9][0-9]*$/),
      rollup: stringField(gate.rollup, 'rollup', address),
    };
    evidence[key] = { token, portal: immutables.portal };
  }
  await validateDeploymentPhase(source.phase, units, evidence, async key => {
    const url = stringField(process.env.AZTEC_NODE_URL, 'AZTEC_NODE_URL');
    await verifyCheckpointedL2Token(deploymentAztecNode(url), expected[key]!);
  });
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    path.join(directory, 'workspace.json'),
    `${JSON.stringify({ units: manifestUnits, links: source.links ?? [] }, null, 2)}\n`,
    { mode: 0o600 },
  );
  writeFileSync(
    path.join(directory, 'gates.json'),
    `${JSON.stringify({ phase: source.phase, tokens: evidence }, null, 2)}\n`,
    { mode: 0o600 },
  );
  console.log(path.join(directory, 'workspace.json'));
}

export function requirePhaseManifest(manifest: Json, plan: Json): void {
  const saved = record(plan.workspace, 'workspace plan');
  requireValue(Array.isArray(saved.units), 'workspace plan has no units');
  const expected = saved.units.map(value => {
    const unit = record(value, 'workspace unit');
    return { key: unit.key, project: unit.project, ...record(unit.source, 'workspace source') };
  });
  requireValue(
    hashJson({ units: manifest.units, links: manifest.links ?? [] }) ===
      hashJson({ units: expected, links: saved.links }),
    'phase gate inputs differ from the saved plan inputs',
  );
}
export function verifyDeploymentPhasePlan(args: string[]): void {
  const [manifest, plan, ...extra] = args;
  requireValue(manifest && plan && extra.length === 0, 'usage: verify_deployment_phase_plan MANIFEST_JSON PLAN_JSON');
  requirePhaseManifest(
    record(parseJson(readFileSync(manifest), 'phase manifest'), 'phase manifest'),
    record(parseJson(readFileSync(plan), 'saved phase plan'), 'saved phase plan'),
  );
}
