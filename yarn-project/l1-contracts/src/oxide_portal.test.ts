import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';

import { describe, expect, it, jest } from '@jest/globals';
import {
  type Account,
  type Chain,
  type Hex,
  type PublicActions,
  type TransactionReceipt,
  type Transport,
  type WalletClient,
  encodeAbiParameters,
  encodeEventTopics,
} from 'viem';

import { OxidePortalEventsAbi } from './events.js';
import { OxidePortalContract } from './oxide_portal.js';

const ADDRESS = '0x1111111111111111111111111111111111111111';
const OTHER_PORTAL = '0x2222222222222222222222222222222222222222';

function setup() {
  const estimateContractGas = jest.fn((_request: unknown) => Promise.resolve(100_000n));
  const writeContract = jest.fn((_request: unknown) => Promise.resolve('0x1234' as const));
  const client = {
    account: { address: ADDRESS, type: 'json-rpc' },
    estimateContractGas,
    writeContract,
  } as unknown as WalletClient<Transport, Chain, Account> & PublicActions;
  const portal = new OxidePortalContract(client, ADDRESS);
  return { portal, estimateContractGas, writeContract };
}

describe('OxidePortal write gas', () => {
  it('pads the deposit estimate by half', async () => {
    const { portal, estimateContractGas, writeContract } = setup();
    const recipientCommitment = new Fr(7n);
    await expect(portal.deposit(recipientCommitment, 5n)).resolves.toEqual({
      txHash: '0x1234',
      receipt: undefined,
      event: undefined,
    });
    const encoded = [recipientCommitment.toString(), 5n];
    expect(estimateContractGas).toHaveBeenCalledWith(
      expect.objectContaining({
        functionName: 'deposit',
        args: encoded,
        account: expect.objectContaining({ address: ADDRESS }),
      }),
    );
    expect(writeContract).toHaveBeenCalledWith(
      expect.objectContaining({ functionName: 'deposit', args: encoded, gas: 150_000n }),
    );
  });

  it('uses an explicit gas limit without estimating', async () => {
    const { portal, estimateContractGas, writeContract } = setup();
    await portal.freeze({ gas: 250_000n });
    expect(estimateContractGas).not.toHaveBeenCalled();
    expect(writeContract).toHaveBeenCalledWith(expect.objectContaining({ functionName: 'freeze', gas: 250_000n }));
  });
});

describe('OxidePortal deposit events', () => {
  type ReceiptLog = TransactionReceipt['logs'][number];

  const RECIPIENT_COMMITMENT = new Fr(9n);

  function portalLog(address: Hex, topics: Hex[], data: Hex): ReceiptLog {
    return {
      address,
      topics: topics as ReceiptLog['topics'],
      data,
      blockHash: '0x',
      blockNumber: 1n,
      logIndex: 0,
      transactionHash: '0x',
      transactionIndex: 0,
      removed: false,
    };
  }

  function depositLog(address: Hex, amount: bigint, key: Fr, index: bigint): ReceiptLog {
    return portalLog(
      address,
      encodeEventTopics({
        abi: OxidePortalEventsAbi,
        eventName: 'Deposit',
        args: { recipientCommitment: RECIPIENT_COMMITMENT.toString() },
      }) as Hex[],
      encodeAbiParameters(
        [{ type: 'uint256' }, { type: 'bytes32' }, { type: 'uint256' }],
        [amount, key.toString(), index],
      ),
    );
  }

  it('reads every Deposit event of one portal from a receipt, in log order', () => {
    const frozenLog = portalLog(
      ADDRESS,
      encodeEventTopics({
        abi: OxidePortalEventsAbi,
        eventName: 'Frozen',
        args: { checkpointNumber: 1n, epochNumber: 2n },
      }) as Hex[],
      encodeAbiParameters([{ type: 'bytes32' }, { type: 'uint256' }], [new Fr(3n).toString(), 4n]),
    );
    const receipt = {
      logs: [
        frozenLog,
        depositLog(ADDRESS, 50n, new Fr(0xaan), 7n),
        depositLog(OTHER_PORTAL, 60n, new Fr(0xbbn), 8n),
        depositLog(ADDRESS, 30n, new Fr(0xccn), 9n),
      ],
    };

    expect(OxidePortalContract.parseDepositEvents(receipt, EthAddress.fromString(ADDRESS))).toEqual([
      { recipientCommitment: RECIPIENT_COMMITMENT, amount: 50n, messageKey: new Fr(0xaan), leafIndex: 7n },
      { recipientCommitment: RECIPIENT_COMMITMENT, amount: 30n, messageKey: new Fr(0xccn), leafIndex: 9n },
    ]);
  });
});
