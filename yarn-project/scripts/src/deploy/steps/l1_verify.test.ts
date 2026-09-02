import { describe, expect, it } from '@jest/globals';

import { linkedLibraries, verifyTargets } from './l1_verify.js';

const LIB = '0x5fbdb2315678afecb367f032d93f642f64180aa3';
const LIBRARIES = [
  `src/generated/FrozenNotesRefundVerifier.sol:RelationsLib:${LIB}`,
  `src/generated/FrozenDepositRefundVerifier.sol:RelationsLib:${LIB}`,
  `src/generated/UnprocessedDepositRefundVerifier.sol:RelationsLib:${LIB}`,
];

describe('linkedLibraries', () => {
  it('reads the path:Name:address entries of a forge broadcast record', () => {
    expect(linkedLibraries({ transactions: [], libraries: [LIBRARIES[0]] })).toEqual([LIBRARIES[0]]);
  });

  it('drops malformed entries and tolerates a record without libraries', () => {
    expect(linkedLibraries({ libraries: ['src/A.sol:Lib', 42, 'src/A.sol:Lib:0x12'] })).toEqual([]);
    expect(linkedLibraries({ transactions: [] })).toEqual([]);
    expect(linkedLibraries(null)).toEqual([]);
  });
});

describe('verifyTargets', () => {
  const manifest = {
    portal: '0xportal',
    frozenNotes: '0xfn',
    frozenDeposit: '0xfd',
    unprocessedDeposit: '0xud',
  };

  it('verifies plain contracts with guessed constructor args', () => {
    const portal = verifyTargets('1', manifest, LIBRARIES).find(t => t.field === 'portal');
    expect(portal).toEqual({
      field: 'portal',
      address: '0xportal',
      contract: 'src/core/OxidePortal.sol:OxidePortal',
      flags: ['--guess-constructor-args'],
    });
  });

  it('verifies each refund verifier with its own linked library and no constructor args', () => {
    const frozenNotes = verifyTargets('1', manifest, LIBRARIES).find(t => t.field === 'frozenNotes');
    expect(frozenNotes).toEqual({
      field: 'frozenNotes',
      address: '0xfn',
      contract: 'src/generated/FrozenNotesRefundVerifier.sol:HonkVerifier',
      flags: ['--libraries', LIBRARIES[0]],
    });
  });

  it('skips a refund verifier whose library is not recorded and names the flag', () => {
    const targets = verifyTargets('1', manifest, [LIBRARIES[0]]);
    expect(targets.find(t => t.field === 'frozenNotes')?.skip).toBeUndefined();
    expect(targets.find(t => t.field === 'frozenDeposit')?.skip).toMatch(
      /--libraries src\/generated\/FrozenDepositRefundVerifier.sol:RelationsLib:<address>/,
    );
  });

  it('omits contracts the manifest does not carry and picks the funder by chain', () => {
    const mainnet = verifyTargets('1', { fpcFunder: '0xf' }, []);
    const sepolia = verifyTargets('11155111', { fpcFunder: '0xf' }, []);
    expect(mainnet.map(t => t.contract)).toEqual(['src/periphery/fpc_funder/FPCFunderDAI.sol:FPCFunderDAI']);
    expect(sepolia.map(t => t.contract)).toEqual(['test/mocks/FPCFunderTestnet.sol:FPCFunderTestnet']);
  });
});
