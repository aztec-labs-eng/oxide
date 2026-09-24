import { Fr } from '@aztec/aztec.js/fields';
import { ARCHIVE_HEIGHT, DomainSeparator } from '@aztec/constants';
import { MembershipWitness } from '@aztec/foundation/trees';
import { AppendOnlyTreeSnapshot } from '@aztec/stdlib/trees';
import { BlockHeader, type StateReference } from '@aztec/stdlib/tx';

import { SparseTree } from './sparse_tree.js';

/**
 * A frozen archive whose block 0 is `frozenTip`, with `state` as the tip's state. With no `laterBlocks`, the tip is the
 * latest block, so the same all-zero sibling path proves both archive checks. Each later block is a random leaf after
 * the tip, which keeps the tip a member of the archive but not its latest block.
 */
export async function frozenTipFixture(opts: { state?: StateReference; laterBlocks?: number } = {}) {
  const emptyArchive = await SparseTree.build(ARCHIVE_HEIGHT, [Fr.ZERO], DomainSeparator.MERKLE_HASH);
  const frozenTip = BlockHeader.empty({
    lastArchive: new AppendOnlyTreeSnapshot(emptyArchive.root, 0),
    ...(opts.state ? { state: opts.state } : {}),
  });
  const blockHash = new Fr((await frozenTip.hash()).toBuffer());
  const laterBlocks = Array.from({ length: opts.laterBlocks ?? 0 }, () => Fr.random());
  const archive = await SparseTree.build(ARCHIVE_HEIGHT, [blockHash, ...laterBlocks], DomainSeparator.MERKLE_HASH);
  return {
    frozenArchiveRoot: archive.root,
    frozenTip,
    frozenTipMembershipWitness: new MembershipWitness(
      ARCHIVE_HEIGHT,
      0n,
      archive.siblingPath<typeof ARCHIVE_HEIGHT>(0),
    ),
  };
}
