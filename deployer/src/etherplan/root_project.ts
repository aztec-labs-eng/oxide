import { type HclBlock, type HclExpression, parseHcl } from 'etherplan';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { requireValue } from '../lib/commands.js';

export type RootUnit = {
  key: string;
  project: string;
  workspace: string;
  directory: string;
  values: Record<string, unknown>;
  bindings?: Record<string, string>;
  aliases?: Record<string, string>;
  extraSource?: string;
  readiness?: Record<string, string[]>;
};

// The source remains reusable. Only the root call selects instance inputs and connections.
export async function writeRootProject(directory: string, chainId: number, units: RootUnit[]): Promise<void> {
  requireValue(new Set(units.map(unit => unit.key)).size === units.length, 'duplicate root module instance');
  await mkdir(directory, { recursive: true });
  const calls: string[] = [`chain_id = ${chainId}`];
  for (const unit of units) {
    requireValue(/^[a-z][a-zA-Z0-9_]*$/.test(unit.key), 'invalid root module instance');
    const moduleDirectory = path.join(directory, 'modules', unit.key);
    await mkdir(moduleDirectory, { recursive: true });
    const files = (await readdir(unit.directory))
      .filter(file => file.endsWith('.ethp') && !(unit.extraSource && file === 'rows.ethp'))
      .sort();
    const documents = await Promise.all(
      files.map(async file => parseHcl(file, await readFile(path.join(unit.directory, file), 'utf8'))),
    );
    if (unit.extraSource) documents.push(parseHcl(`${unit.key}/generated.ethp`, unit.extraSource));
    const attributes = documents
      .flatMap(document => [...document.attributes.values()])
      .filter(attribute => !['chain_id', 'dependency_mode'].includes(attribute.name));
    const blocks = documents.flatMap(document => document.blocks);
    const resourceNames = new Set(
      blocks.filter(block => block.type === 'resource').map(block => `${block.labels[0]}:${block.labels[1]}`),
    );
    const aliases = Object.fromEntries(Object.entries(unit.aliases ?? {}).filter(([id]) => resourceNames.has(id)));
    const removed = (block: HclBlock): string | undefined =>
      block.type === 'resource' ? aliases[`${block.labels[0]}:${block.labels[1]}`] : undefined;
    const aliasTarget = (node: HclExpression): string | undefined => {
      if (node.kind !== 'reference') return;
      const kind = node.parts[0] === 'contracts' ? 'contract' : node.parts[0] === 'externals' ? 'external' : '';
      return aliases[`${kind}:${node.parts[1]}`];
    };
    const used = new Set<string>();
    const expression = (node: HclExpression, artifact = false): string => {
      switch (node.kind) {
        case 'literal':
          return JSON.stringify(
            artifact && typeof node.value === 'string'
              ? path.relative(moduleDirectory, path.resolve(unit.directory, node.value))
              : node.value,
          );
        case 'reference': {
          const alias = aliasTarget(node);
          if (alias) {
            used.add(alias);
            return `var.${alias}`;
          }
          if (node.parts[0] === 'var') used.add(node.parts[1]!);
          return node.parts.join('.');
        }
        case 'list':
          return `[${node.items.map(item => expression(item, artifact)).join(', ')}]`;
        case 'object':
          return `{${node.entries.map(entry => `${JSON.stringify(entry.key)} = ${expression(entry.value, artifact)}`).join(', ')}}`;
        case 'conditional':
          return `(${expression(node.condition)}) ? (${expression(node.then, artifact)}) : (${expression(node.otherwise, artifact)})`;
        case 'binary':
          return `(${expression(node.left)} ${node.operator} ${expression(node.right)})`;
        case 'not':
          return `!(${expression(node.operand)})`;
        case 'call':
          return `${node.name}(${node.args.map(item => expression(item)).join(', ')})`;
      }
    };
    const abiFor = new Map<string, HclExpression>();
    for (const block of blocks) {
      const input = removed(block),
        abi = block.body.attributes.get('abi');
      if (input && abi) abiFor.set(input, abi.value);
    }
    const body = (block: HclBlock): string => {
      const lines = [...block.body.attributes.values()].map(
        attribute => `  ${attribute.name} = ${expression(attribute.value, attribute.name === 'artifact')}`,
      );
      const target = block.body.attributes.get('target');
      const targetAlias = target && aliasTarget(target.value);
      if (block.type === 'resource' && block.labels[0] === 'call' && targetAlias && !block.body.attributes.has('abi')) {
        const abi = abiFor.get(targetAlias);
        if (abi) lines.push(`  abi = ${expression(abi)}`);
      }
      return `${block.type}${block.labels.map(label => ` ${JSON.stringify(label)}`).join('')} {\n${lines.join('\n')}\n}`;
    };
    const content = attributes.map(attribute => `${attribute.name} = ${expression(attribute.value)}`);
    for (const block of blocks) {
      if (block.type === 'variable' || removed(block)) continue;
      const target = block.body.attributes.get('target');
      if (block.type === 'resource' && block.labels[0] === 'check' && target && aliasTarget(target.value)) continue;
      requireValue(
        block.type !== 'factory' && block.type !== 'module' && block.type !== 'output',
        'root source adapter expects flat resource definitions',
      );
      content.push(body(block));
      if (block.type !== 'resource' || block.labels[0] !== 'contract') continue;
      const name = block.labels[1]!,
        enabled = block.body.attributes.get('enabled');
      const condition = enabled ? expression(enabled.value) : undefined;
      const after = `[${[`contracts.${name}`, ...(unit.readiness?.[name] ?? []).map(call => `calls.${call}`)].join(', ')}]`;
      content.push(
        `output "${name}" {\n value = ${condition ? `(${condition}) ? contracts.${name}.address : null` : `contracts.${name}.address`}\n after = ${condition ? `(${condition}) ? ${after} : []` : after}\n}`,
      );
    }
    for (const [id, input] of Object.entries(aliases)) {
      used.add(input);
      const [kind, name] = id.split(':');
      content.push(`output "view${kind === 'contract' ? 'Contract' : 'External'}_${name}" {\n value = var.${input}\n}`);
    }
    const declarations = blocks.filter(block => block.type === 'variable');
    const declared = new Set(declarations.map(block => block.labels[0]!));
    for (const block of declarations) if (used.has(block.labels[0]!)) content.unshift(body(block));
    for (const name of used) if (!declared.has(name)) content.unshift(`variable "${name}" {\n type = address\n}`);
    await writeFile(path.join(moduleDirectory, 'main.ethp'), `${content.join('\n\n')}\n`, { mode: 0o600 });
    calls.push(
      `module "${unit.key}" {\n source = "./modules/${unit.key}"\n${[...used]
        .sort()
        .map(name => {
          const binding = unit.bindings?.[name];
          requireValue(
            binding !== undefined ||
              Object.hasOwn(unit.values, name) ||
              declarations.some(block => block.labels[0] === name && block.body.attributes.has('default')),
            `missing ${unit.key} module input ${name}`,
          );
          return binding !== undefined
            ? ` ${name} = ${binding}`
            : Object.hasOwn(unit.values, name)
              ? ` ${name} = ${JSON.stringify(unit.values[name])}`
              : '';
        })
        .filter(Boolean)
        .join('\n')}\n}`,
    );
  }
  await writeFile(path.join(directory, 'main.ethp'), `${calls.join('\n\n')}\n`, { mode: 0o600 });
}
