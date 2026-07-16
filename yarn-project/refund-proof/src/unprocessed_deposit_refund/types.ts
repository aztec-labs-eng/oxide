import type { AztecAddress } from '@aztec/aztec.js/addresses';
import type { Fr } from '@aztec/aztec.js/fields';
import type { ARCHIVE_HEIGHT } from '@aztec/constants';
import type { EthAddress } from '@aztec/foundation/eth-address';
import type { Logger } from '@aztec/foundation/log';
import type { Tuple } from '@aztec/foundation/serialize';
import type { CompleteAddress } from '@aztec/stdlib/contract';
import type { PublicKey } from '@aztec/stdlib/keys';
import type { BlockHeader } from '@aztec/stdlib/tx';

import type { GrumpkinPoseidonSignature } from '@oxide/oxide-lib/types.js';

export interface UnprocessedDepositRefundProofInput {
  chainId: bigint;
  rollupVersion: bigint;
  l1Portal: EthAddress;
  frozenArchiveRoot: Fr;
  amount: bigint;
  processorTip: bigint;
  l1Recipient: EthAddress;
  messageHash: Fr;
  messageLeafIndex: Fr;
  l2Token: AztecAddress;
  blockHeader: BlockHeader;
  blockHeaderArchiveSiblingPath: Tuple<Fr, typeof ARCHIVE_HEIGHT>;
  messageSecret: Fr;
  l2Recipient: AztecAddress;
  l2RecipientAddressPreimage: CompleteAddress;
  l2RecipientTpkM: PublicKey;
  authSignature: GrumpkinPoseidonSignature;
}

export interface UnprocessedDepositRefundProofOptions {
  logger?: Logger;
}
