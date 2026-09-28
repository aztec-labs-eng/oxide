import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';

import type { E2ECoverageConfig } from '../config.js';
import { pathMatcher } from '../glob.js';
import { creationMetadata } from './code_lookup.js';
import { INDEX_VERSION, type L1Code, type L1Index, type L1Unit } from './index_format.js';
import {
  bytecodeToBytes,
  decodeSourceMap,
  dispatcherEntries,
  instructionOffsets,
  metadataLength,
  metadataTail,
} from './source_map.js';

interface ForgeArtifactRef {
  path: string;
  build_id: string;
}

interface ForgeCache {
  paths: { artifacts: string; build_infos: string };
  files: Record<string, { artifacts: Record<string, Record<string, Record<string, ForgeArtifactRef>>> }>;
}

interface ForgeBytecode {
  object: string;
  sourceMap?: string;
}

interface ForgeArtifact {
  bytecode?: ForgeBytecode;
  deployedBytecode?: ForgeBytecode;
  methodIdentifiers?: Record<string, string>;
  ast?: AstNode;
}

interface AstNode {
  nodeType: string;
  src: string;
  [key: string]: unknown;
}

interface ArtifactEntry {
  source: string;
  contract: string;
  path: string;
  buildId: string;
}

/** A unit found in the AST, before the anchors are known. */
interface RawUnit extends Omit<L1Unit, 'anchors' | 'statements' | 'unmappedStatements' | 'entries' | 'callers'> {
  start: number;
  end: number;
  statements: [number, number][];
  /** Names of the functions and modifiers that the unit refers to. */
  refs: Set<string>;
}

/** What the index needs from the AST of one measured file. */
interface FileAst {
  lineStarts: number[];
  /** `start:length` of every contract, function, modifier and block. */
  structural: Set<string>;
  /** `[start, end)` ranges that construct an error. */
  errorRanges: [number, number][];
  units: RawUnit[];
  /** The direct base contracts of each contract, by name. */
  bases: Map<string, string[]>;
}

/**
 * Statements that the mapping-quality count checks. `return`, `break` and `continue` are left out: they compile to
 * jumps that the optimizer merges into shared exit code, so they often have no source range of their own.
 */
const STATEMENT_TYPES = new Set([
  'ExpressionStatement',
  'VariableDeclarationStatement',
  'IfStatement',
  'ForStatement',
  'WhileStatement',
  'DoWhileStatement',
  'EmitStatement',
  'TryStatement',
  'InlineAssembly',
]);

const STRUCTURAL_TYPES = new Set([
  'ContractDefinition',
  'FunctionDefinition',
  'ModifierDefinition',
  'Block',
  'UncheckedBlock',
]);

function sha256(data: string): string {
  return createHash('sha256').update(data).digest('hex');
}

function parseSrc(src: string): [number, number] {
  const [start, length] = src.split(':').map(Number);
  return [start, length];
}

function lineStartsOf(text: Buffer): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === 0x0a) {
      starts.push(i + 1);
    }
  }
  return starts;
}

function lineOf(lineStarts: number[], offset: number): number {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (lineStarts[mid] <= offset) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return lo + 1;
}

/** Visits every AST node below `node`, `node` included. */
function walk(node: unknown, visit: (node: AstNode) => void): void {
  if (Array.isArray(node)) {
    for (const child of node) {
      walk(child, visit);
    }
    return;
  }
  if (node === null || typeof node !== 'object') {
    return;
  }
  if (typeof (node as AstNode).nodeType === 'string') {
    visit(node as AstNode);
  }
  for (const value of Object.values(node)) {
    if (value !== null && typeof value === 'object') {
      walk(value, visit);
    }
  }
}

/** A parameter type as a signature spells it: no data location, no `contract`/`struct`/`enum` prefix. */
export function normalizeType(typeString: string): string {
  return typeString
    .replace(/ (storage ref|storage pointer|memory|calldata|pointer|slice)\b/g, '')
    .replace(/\b(contract|struct|enum) /g, '')
    .replace(/address payable/g, 'address');
}

function isCallTo(node: AstNode, name: string): boolean {
  const expression = node.expression as AstNode | undefined;
  return node.nodeType === 'FunctionCall' && expression?.nodeType === 'Identifier' && expression.name === name;
}

function errorRangesOf(ast: AstNode): [number, number][] {
  const ranges: [number, number][] = [];
  const add = (src: string) => {
    const [start, length] = parseSrc(src);
    ranges.push([start, start + length]);
  };
  walk(ast, node => {
    if (node.nodeType === 'RevertStatement' || isCallTo(node, 'revert')) {
      add(node.src);
    } else if (isCallTo(node, 'require')) {
      const args = node.arguments as AstNode[];
      if (args.length >= 2) {
        add(args[1].src);
      }
    }
  });
  return ranges;
}

function inside(ranges: [number, number][], start: number, end: number): boolean {
  return ranges.some(([s, e]) => start >= s && end <= e);
}

function statementsOf(body: AstNode | null | undefined, errorRanges: [number, number][]): [number, number][] {
  const statements: [number, number][] = [];
  if (!body) {
    return statements;
  }
  walk(body, node => {
    if (!STATEMENT_TYPES.has(node.nodeType)) {
      return;
    }
    if (node.nodeType === 'ExpressionStatement' && isCallTo(node.expression as AstNode, 'revert')) {
      return;
    }
    const [start, length] = parseSrc(node.src);
    if (!inside(errorRanges, start, start + length)) {
      statements.push([start, start + length]);
    }
  });
  return statements;
}

/** The names of the functions and modifiers that `node` calls, applies or refers to. */
function refsOf(node: AstNode): Set<string> {
  const refs = new Set<string>();
  walk(node, child => {
    if (child.nodeType === 'ModifierInvocation') {
      const name = (child.modifierName as { name: string }).name;
      refs.add(name.split('.').pop()!);
    } else if (child.nodeType === 'Identifier' || child.nodeType === 'MemberAccess') {
      const type = (child.typeDescriptions as { typeString?: string } | undefined)?.typeString ?? '';
      if (type.startsWith('function')) {
        refs.add((child.nodeType === 'Identifier' ? child.name : child.memberName) as string);
      }
    }
  });
  return refs;
}

function unitOf(
  node: AstNode,
  file: number,
  path: string,
  contract: AstNode | undefined,
  fileAst: Pick<FileAst, 'lineStarts' | 'errorRanges'>,
): RawUnit | undefined {
  const isModifier = node.nodeType === 'ModifierDefinition';
  const body = node.body as AstNode | null | undefined;
  const implemented = isModifier ? !!body : (node.implemented as boolean);
  if (!implemented || contract?.contractKind === 'interface') {
    return undefined;
  }
  const kind = (isModifier ? 'modifier' : node.kind) as L1Unit['kind'];
  const name = (node.name as string) || kind;
  const params = (node.parameters as { parameters: { typeDescriptions: { typeString: string } }[] }).parameters;
  const types = params.map(p => normalizeType(p.typeDescriptions.typeString)).join(',');
  const contractName = contract?.name as string | undefined;
  const [start, length] = parseSrc(node.src);
  const visibility = (node.visibility as string) ?? 'internal';
  const mutability = node.stateMutability as string | undefined;
  const readOnly = mutability === 'view' || mutability === 'pure';
  return {
    id: `${path}:${contractName ? `${contractName}.` : ''}${name}(${types})`,
    file,
    contract: contractName,
    name,
    kind,
    visibility,
    mutability,
    startLine: lineOf(fileAst.lineStarts, start),
    endLine: lineOf(fileAst.lineStarts, start + length - 1),
    gated: !((visibility === 'external' || visibility === 'public') && readOnly),
    selector: node.functionSelector as string | undefined,
    overrides: !!node.overrides,
    start,
    end: start + length,
    statements: statementsOf(body, fileAst.errorRanges),
    refs: refsOf(node),
  };
}

function fileAstOf(ast: AstNode, file: number, path: string, text: Buffer): FileAst {
  const lineStarts = lineStartsOf(text);
  const errorRanges = errorRangesOf(ast);
  const structural = new Set<string>();
  walk(ast, node => {
    if (STRUCTURAL_TYPES.has(node.nodeType)) {
      const [start, length] = parseSrc(node.src);
      structural.add(`${start}:${length}`);
    }
  });
  const units: RawUnit[] = [];
  const bases = new Map<string, string[]>();
  const base = { lineStarts, errorRanges };
  for (const node of ast.nodes as AstNode[]) {
    if (node.nodeType === 'FunctionDefinition') {
      const unit = unitOf(node, file, path, undefined, base);
      if (unit) {
        units.push(unit);
      }
    } else if (node.nodeType === 'ContractDefinition') {
      const baseContracts = node.baseContracts as { baseName: { name: string } }[];
      bases.set(
        node.name as string,
        baseContracts.map(b => b.baseName.name.split('.').pop()!),
      );
      for (const member of node.nodes as AstNode[]) {
        if (member.nodeType === 'FunctionDefinition' || member.nodeType === 'ModifierDefinition') {
          const unit = unitOf(member, file, path, node, base);
          if (unit) {
            units.push(unit);
          }
        }
      }
    }
  }
  return { lineStarts, structural, errorRanges, units, bases };
}

function readCacheText(project: string): string {
  return readFileSync(join(project, 'cache', 'solidity-files-cache.json'), 'utf8');
}

/** sha256 of the forge caches of the external projects, so a new version of one rebuilds the index. */
function externalProjectsHash(config: E2ECoverageConfig): string {
  return sha256(config.l1.externalProjects.map(({ project }) => sha256(readCacheText(project))).join(','));
}

/** The last solc metadata of each creation object in the external projects. */
function externalTailsOf(config: E2ECoverageConfig): string[] {
  const tails = new Set<string>();
  for (const { project } of config.l1.externalProjects) {
    const cache = JSON.parse(readCacheText(project)) as ForgeCache;
    for (const entry of artifactEntries(cache)) {
      const artifact = JSON.parse(
        readFileSync(join(project, cache.paths.artifacts, entry.path), 'utf8'),
      ) as ForgeArtifact;
      const metadata = artifact.bytecode && creationMetadata(artifact.bytecode.object);
      if (metadata) {
        tails.add(metadata);
      }
    }
  }
  return [...tails].sort();
}

function artifactEntries(cache: ForgeCache): ArtifactEntry[] {
  const entries = new Map<string, ArtifactEntry>();
  for (const [source, file] of Object.entries(cache.files)) {
    for (const [contract, versions] of Object.entries(file.artifacts)) {
      for (const profiles of Object.values(versions)) {
        for (const ref of Object.values(profiles)) {
          entries.set(ref.path, { source, contract, path: ref.path, buildId: ref.build_id });
        }
      }
    }
  }
  return [...entries.values()].sort((a, b) => a.path.localeCompare(b.path));
}

/**
 * Builds the L1 index from a forge project that was built with `FOUNDRY_AST=true`. Every source id is resolved
 * through the build info of the artifact's own build, because an incremental build leaves several build infos.
 */
export function buildL1Index(config: E2ECoverageConfig): L1Index {
  const project = config.l1.project;
  const cacheText = readCacheText(project);
  const cache = JSON.parse(cacheText) as ForgeCache;
  const outDir = join(project, cache.paths.artifacts);
  const buildInfoDir = join(project, cache.paths.build_infos);
  const isSource = pathMatcher(config.l1.sources);
  const isMeasured = pathMatcher(config.l1.include, config.l1.exclude);
  const toRoot = (source: string) => relative(config.root, join(project, source));
  const errors: string[] = [];

  const entries = artifactEntries(cache);
  const readArtifact = (entry: ArtifactEntry) =>
    JSON.parse(readFileSync(join(outDir, entry.path), 'utf8')) as ForgeArtifact;

  const measured = Object.keys(cache.files).filter(isMeasured).sort();
  const fileIndex = new Map(measured.map((source, i) => [source, i]));
  const fileAsts: (FileAst | undefined)[] = measured.map((source, i) => {
    const entry = entries.find(e => e.source === source);
    const ast = entry ? readArtifact(entry).ast : undefined;
    if (!ast) {
      errors.push(`${toRoot(source)}: no AST. Build the forge project with FOUNDRY_AST=true.`);
      return undefined;
    }
    return fileAstOf(ast, i, toRoot(source), readFileSync(join(project, source)));
  });

  const rawUnits = fileAsts.flatMap(fileAst => fileAst?.units ?? []);
  const entryCounts = rawUnits.map(() => 0);
  const bases = new Map(fileAsts.flatMap(fileAst => [...(fileAst?.bases ?? [])]));
  /** Distance from `contract` to each of its bases, by name: 0 for itself. */
  const lineage = (contract: string): Map<string, number> => {
    const depth = new Map([[contract, 0]]);
    const queue = [contract];
    while (queue.length > 0) {
      const name = queue.shift()!;
      for (const parent of bases.get(name) ?? []) {
        if (!depth.has(parent)) {
          depth.set(parent, depth.get(name)! + 1);
          queue.push(parent);
        }
      }
    }
    return depth;
  };
  /** The unit that implements `selector` in `contract`: the candidate in the most derived contract. */
  const implementer = (contract: string, selector: string): number | undefined => {
    const depth = lineage(contract);
    let best: number | undefined;
    rawUnits.forEach((unit, i) => {
      const d = unit.contract === undefined ? undefined : depth.get(unit.contract);
      if (
        unit.selector === selector &&
        d !== undefined &&
        (best === undefined || d < depth.get(rawUnits[best].contract!)!)
      ) {
        best = i;
      }
    });
    return best;
  };

  const buildInfos = new Map<string, Map<number, string>>();
  const sourceIds = (buildId: string) => {
    let ids = buildInfos.get(buildId);
    if (!ids) {
      const info = JSON.parse(readFileSync(join(buildInfoDir, `${buildId}.json`), 'utf8')) as {
        source_id_to_path: Record<string, string>;
      };
      ids = new Map(Object.entries(info.source_id_to_path).map(([id, path]) => [Number(id), path]));
      buildInfos.set(buildId, ids);
    }
    return ids;
  };

  const anchors: L1Index['anchors'] = [];
  const anchorIds = new Map<string, number>();
  const anchorOf = (file: number, start: number, length: number): number => {
    const key = `${file}:${start}:${length}`;
    let id = anchorIds.get(key);
    if (id === undefined) {
      const fileAst = fileAsts[file]!;
      id = anchors.length;
      anchorIds.set(key, id);
      const excluded = inside(fileAst.errorRanges, start, start + length) ? 1 : 0;
      anchors.push([file, start, length, lineOf(fileAst.lineStarts, start), excluded]);
    }
    return id;
  };

  const mapPcs = (
    code: Uint8Array,
    end: number,
    sourceMap: string | undefined,
    ids: Map<number, string>,
    entryPcs = new Map<number, number>(),
  ) => {
    const pairs: number[] = [];
    const entries = decodeSourceMap(sourceMap ?? '');
    const offsets = instructionOffsets(code, end);
    for (let i = 0; i < Math.min(entries.length, offsets.length); i++) {
      const { start, length, file } = entries[i];
      const path = file >= 0 ? ids.get(file) : undefined;
      const measuredFile = path === undefined ? undefined : fileIndex.get(path);
      if (measuredFile === undefined || !fileAsts[measuredFile]) {
        continue;
      }
      if (entryPcs.has(offsets[i])) {
        continue;
      }
      const structural = fileAsts[measuredFile].structural.has(`${start}:${length}`);
      pairs.push(offsets[i], structural ? -1 : anchorOf(measuredFile, start, length));
    }
    for (const [pc, unit] of entryPcs) {
      pairs.push(pc, -2 - unit);
    }
    return pairs;
  };

  const codes: L1Code[] = [];
  for (const entry of entries) {
    const artifact = readArtifact(entry);
    const runtime = artifact.deployedBytecode;
    const creation = artifact.bytecode;
    const hasRuntime = !!runtime && runtime.object.length > 2;
    const hasCreation = !!creation && creation.object.length > 2;
    if (!hasRuntime && !hasCreation) {
      continue;
    }
    const contributor = isSource(entry.source);
    const code: L1Code = { artifact: `${toRoot(entry.source)}:${entry.contract}`, contributor };
    const ids = contributor ? sourceIds(entry.buildId) : new Map<number, string>();
    if (hasRuntime) {
      const bytes = bytecodeToBytes(runtime.object);
      const end = bytes.length - (metadataLength(bytes) ?? 0);
      code.runtimeTail = metadataTail(bytes);
      if (contributor) {
        const selectors = new Set(Object.values(artifact.methodIdentifiers ?? {}));
        const entryPcs = new Map<number, number>();
        for (const [selector, pc] of dispatcherEntries(bytes, end, selectors)) {
          const unit = implementer(entry.contract, selector);
          if (unit !== undefined) {
            entryPcs.set(pc, unit);
            entryCounts[unit]++;
          }
        }
        code.runtimePcs = mapPcs(bytes, end, runtime.sourceMap, ids, entryPcs);
      }
    }
    if (hasCreation) {
      code.creation = creation.object.toLowerCase();
      if (contributor) {
        code.creationPcs = mapPcs(bytecodeToBytes(creation.object), Infinity, creation.sourceMap, ids);
      }
    }
    codes.push(code);
  }

  const units: L1Unit[] = rawUnits.map((raw, i) => {
    const unitAnchors: number[] = [];
    anchors.forEach(([file, start, length], id) => {
      if (file === raw.file && start >= raw.start && start + length <= raw.end) {
        unitAnchors.push(id);
      }
    });
    const starts = unitAnchors.map(id => anchors[id][1]);
    const unmapped = raw.statements.filter(([s, e]) => !starts.some(start => start >= s && start < e)).length;
    const callers = rawUnits.flatMap((other, j) => (j !== i && other.refs.has(raw.name) ? [j] : []));
    const { start: _start, end: _end, statements, refs: _refs, ...unit } = raw;
    return {
      ...unit,
      entries: entryCounts[i],
      callers,
      anchors: unitAnchors,
      statements: statements.length,
      unmappedStatements: unmapped,
    };
  });

  const content: Omit<L1Index, 'hash' | 'inputs'> = {
    version: INDEX_VERSION,
    files: measured.map(toRoot),
    anchors,
    units,
    codes,
    externalTails: externalTailsOf(config),
    errors,
  };
  return {
    ...content,
    hash: sha256(JSON.stringify(content)),
    inputs: {
      forgeCache: sha256(cacheText),
      config: sha256(readFileSync(config.configPath, 'utf8')),
      externalProjects: externalProjectsHash(config),
    },
  };
}

/** Reads an index that the index CLI wrote. */
export function readL1Index(path: string): L1Index {
  return JSON.parse(readFileSync(path, 'utf8')) as L1Index;
}

/**
 * Writes the index to `config.l1.index`. Skips the build when the index on disk has this format and came from the same
 * forge cache and config, unless `force` is set. Returns the index and whether it was built.
 */
export function writeL1Index(config: E2ECoverageConfig, force = false): { index: L1Index; built: boolean } {
  const path = config.l1.index;
  if (!force && existsSync(path)) {
    const current = readL1Index(path);
    const cacheText = readCacheText(config.l1.project);
    const configText = readFileSync(config.configPath, 'utf8');
    const sameInputs =
      current.inputs?.forgeCache === sha256(cacheText) &&
      current.inputs?.config === sha256(configText) &&
      current.inputs?.externalProjects === externalProjectsHash(config);
    if (current.version === INDEX_VERSION && sameInputs) {
      return { index: current, built: false };
    }
  }
  const index = buildL1Index(config);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(index));
  return { index, built: true };
}
