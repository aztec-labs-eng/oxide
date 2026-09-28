import { describe, expect, it } from '@jest/globals';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { keccak256 } from 'viem';

import { loadConfig } from '../config.js';
import { cloneImplementation, creationCodeHash, creationMetadata } from './code_lookup.js';
import { buildL1Index, normalizeType, readL1Index, writeL1Index } from './index_builder.js';

const config = loadConfig(new URL('../../fixtures/forge-project/e2e-coverage.config.json', import.meta.url));
const index = buildL1Index(config);

function unit(id: string) {
  const found = index.units.find(u => u.id === id);
  if (!found) {
    throw new Error(`no unit ${id}`);
  }
  return found;
}

/** The lines of a unit's anchors, with `x` after the lines of error-construction anchors. */
function anchorLines(id: string): string[] {
  return [...new Set(unit(id).anchors.map(a => `${index.anchors[a][3]}${index.anchors[a][4] ? 'x' : ''}`))];
}

describe('buildL1Index on the fixture project', () => {
  it('lists the measured files and no errors', () => {
    expect(index.errors).toEqual([]);
    expect(index.files).toEqual(['src/Factory.sol', 'src/Target.sol']);
  });

  it('builds the inventory from the AST: implemented units only, excluded files left out', () => {
    const ids = index.units.map(u => u.id);
    expect(ids).toContain('src/Target.sol:Target.nonZero(uint256)');
    expect(ids).toContain('src/Target.sol:ChainLib.onlyOnMainnet(uint256)');
    expect(ids).toContain('src/Factory.sol:Child.constructor(uint256)');
    expect(ids).toContain('src/Factory.sol:Factory.tryFail(Target,uint256)');
    expect(ids.filter(id => id.includes('ITarget'))).toEqual([]);
    expect(ids.filter(id => id.includes('Excluded'))).toEqual([]);
  });

  it('keeps a unit that the optimizer removed, with no anchors', () => {
    expect(unit('src/Target.sol:Target.neverCalled(uint256)')).toMatchObject({ anchors: [], gated: true });
  });

  it('does not gate external or public view and pure functions', () => {
    expect(unit('src/Target.sol:Target.peek()').gated).toBe(false);
    expect(unit('src/Target.sol:Target.fail(uint256)').gated).toBe(false);
    expect(unit('src/Target.sol:ChainLib.onlyOnMainnet(uint256)').gated).toBe(true);
  });

  it('marks error constructions in single-line and multi-line requires and reverts', () => {
    expect(anchorLines('src/Target.sol:Target.guarded(uint256)')).toEqual(
      expect.arrayContaining(['46', '48', '51', '51x', '52']),
    );
    expect(anchorLines('src/Target.sol:Target.guarded(uint256)')).not.toContain('49');
    expect(anchorLines('src/Factory.sol:Child.constructor(uint256)')).toEqual(
      expect.arrayContaining(['10', '11x', '13']),
    );
  });

  it('drops the ranges of contracts, functions and blocks', () => {
    const ast = JSON.parse(readFileSync(`${config.l1.project}/out/Target.sol/Target.json`, 'utf8')).ast;
    const structural = new Set<string>();
    const walk = (node: unknown): void => {
      if (Array.isArray(node)) {
        node.forEach(walk);
      } else if (node && typeof node === 'object') {
        const { nodeType, src } = node as { nodeType?: string; src?: string };
        if (['ContractDefinition', 'FunctionDefinition', 'ModifierDefinition', 'Block'].includes(nodeType ?? '')) {
          structural.add(src!.split(':').slice(0, 2).join(':'));
        }
        Object.values(node).forEach(walk);
      }
    };
    walk(ast);
    const target = index.files.indexOf('src/Target.sol');
    const anchors = index.anchors.filter(([file]) => file === target).map(([, start, length]) => `${start}:${length}`);
    expect(anchors.length).toBeGreaterThan(0);
    expect(anchors.filter(a => structural.has(a))).toEqual([]);
    expect(anchorLines('src/Target.sol:ChainLib.onlyOnMainnet(uint256)')).toEqual(['11', '12', '13', '15', '16']);
  });

  it('counts the statements that have no anchor', () => {
    expect(unit('src/Target.sol:Target.neverCalled(uint256)')).toMatchObject({ statements: 0, unmappedStatements: 0 });
    expect(unit('src/Target.sol:Target.branch(uint256)')).toMatchObject({ statements: 4, unmappedStatements: 0 });
  });

  it('finds the dispatcher entry of each external function, in production code only', () => {
    expect(unit('src/Target.sol:Target.branch(uint256)')).toMatchObject({ selector: '1c13c0f4', entries: 1 });
    expect(unit('src/Factory.sol:Child.bump()').entries).toBe(1);
    expect(unit('src/Target.sol:ChainLib.onlyOnMainnet(uint256)')).toMatchObject({ selector: undefined, entries: 0 });
    const entryValues = index.codes.flatMap(c =>
      (c.runtimePcs ?? []).filter((_, i) => i % 2 === 1 && c.runtimePcs![i] < -1),
    );
    expect(entryValues.length).toBe(index.units.reduce((sum, u) => sum + u.entries, 0));
  });

  it('lists the callers of each unit by name, modifiers included', () => {
    const idOf = (i: number) => index.units[i].id;
    expect(unit('src/Target.sol:ChainLib.onlyOnMainnet(uint256)').callers.map(idOf)).toEqual([
      'src/Target.sol:Target.chained(uint256)',
    ]);
    expect(unit('src/Target.sol:Target.nonZero(uint256)').callers.map(idOf)).toEqual([
      'src/Target.sol:Target.guarded(uint256)',
    ]);
    expect(unit('src/Target.sol:Target._assertKnown(address)').callers.map(idOf)).toEqual([
      'src/Target.sol:Target.checkA(bytes32,uint8,bytes32,bytes32)',
      'src/Target.sol:Target.checkB(bytes32,uint8,bytes32,bytes32)',
    ]);
  });

  it('identifies test contracts but gives them no pc map', () => {
    const harness = index.codes.find(c => c.artifact === 'test/Harness.sol:Harness');
    expect(harness).toMatchObject({ contributor: false });
    expect(harness?.runtimeTail).toMatch(/^0xa2/);
    expect(harness?.runtimePcs).toBeUndefined();
  });

  it('lists the creation metadata of each external project', () => {
    const external = {
      ...config,
      l1: { ...config.l1, externalProjects: [{ project: config.l1.project, reason: 'test' }] },
    };
    const child = JSON.parse(readFileSync(join(config.l1.project, 'out/Factory.sol/Child.json'), 'utf8'));
    expect(index.externalTails).toEqual([]);
    expect(buildL1Index(external).externalTails).toContain(creationMetadata(child.bytecode.object));
  });
});

describe('writeL1Index', () => {
  it('keeps an index with the same inputs, and rebuilds one of another format', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'e2e-coverage-index-')), 'index.json');
    const target = { ...config, l1: { ...config.l1, index: path } };
    expect(writeL1Index(target).built).toBe(true);
    expect(writeL1Index(target).built).toBe(false);
    writeFileSync(path, JSON.stringify({ ...readL1Index(path), version: 1 }));
    expect(writeL1Index(target).built).toBe(true);
  });
});

describe('normalizeType', () => {
  it('spells parameter types as a signature does', () => {
    expect(normalizeType('bytes memory')).toBe('bytes');
    expect(normalizeType('contract IOxidePortal')).toBe('IOxidePortal');
    expect(normalizeType('struct DepositSIPA.Intent calldata')).toBe('DepositSIPA.Intent');
    expect(normalizeType('struct A.B[] memory')).toBe('A.B[]');
    expect(normalizeType('address payable')).toBe('address');
    expect(normalizeType('enum A.Kind')).toBe('A.Kind');
  });
});

describe('creationCodeHash', () => {
  it('stops at the end of the solc metadata, so constructor arguments do not change it', () => {
    const object = `0x6080${'00'.repeat(4)}a264697066735822${'11'.repeat(34)}64736f6c634300081e0033`;
    const withArgs = `${object}${'22'.repeat(32)}`;
    expect(creationCodeHash(withArgs)).toBe(keccak256(object as `0x${string}`));
    expect(creationCodeHash('0x6001600200')).toBe(keccak256('0x6001600200'));
  });
});

describe('creationMetadata', () => {
  it('reads the last solc metadata, so link placeholders and constructor arguments do not change it', () => {
    const metadata = `a264697066735822${'11'.repeat(34)}64736f6c634300081e0033`;
    const object = `0x6080__$${'ab'.repeat(17)}$__${'00'.repeat(4)}${metadata}`;
    expect(creationMetadata(`${object}${'22'.repeat(32)}`)).toBe(`0x${metadata}`);
    expect(creationMetadata('0x6001600200')).toBeUndefined();
  });
});

describe('cloneImplementation', () => {
  const impl = '1234567890123456789012345678901234567890';

  it('reads an EIP-1167 minimal proxy', () => {
    const initcode = `0x3d602d80600a3d3981f3363d3d373d3d3d363d73${impl}5af43d82803e903d91602b57fd5bf3`;
    expect(cloneImplementation(initcode)).toBe(`0x${impl}`);
  });

  it('reads the OpenZeppelin layout with immutable args, and checks the args length', () => {
    const args = 'ff'.repeat(3);
    const body = `3d81600a3d39f3363d3d373d3d3d363d73${impl}5af43d82803e903d91602b57fd5bf3${args}`;
    expect(cloneImplementation(`0x610030${body}`)).toBe(`0x${impl}`);
    expect(cloneImplementation(`0x610031${body}`)).toBeUndefined();
  });

  it('rejects other code', () => {
    expect(cloneImplementation('0x6080604052')).toBeUndefined();
  });
});
