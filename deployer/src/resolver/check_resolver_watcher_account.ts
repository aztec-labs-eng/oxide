import { Fr } from '@aztec-labs/aztec.js/fields';
import { getFeeJuiceBalance } from '@aztec-labs/aztec.js/utils';
import { ContractInitializationStatus } from '@aztec-labs/aztec.js/wallet';
import { sha256 } from '@aztec-labs/foundation/crypto/sha256';
import { sha512ToGrumpkinScalar } from '@aztec-labs/foundation/crypto/sha512';
import { EmbeddedWallet } from '@aztec-labs/wallets/embedded';

import { readFileSync } from 'node:fs';

import { deploymentAztecNode } from '../lib/aztec_node.js';
import { bytes32, parseJson, record, requireValue, run, stringField } from '../lib/commands.js';

function output(value: Record<string, unknown>, name: string): unknown {
  return record(value[name], `${name} output`).value;
}

function accountValues(arn: string): { secret: string; salt: string } {
  const response = record(
    parseJson(
      run('aws', ['secretsmanager', 'get-secret-value', '--secret-id', arn, '--output', 'json', '--no-cli-pager'])
        .stdout,
      'watcher account secret',
    ),
    'watcher account secret',
  );
  const value = record(
    parseJson(stringField(response.SecretString, 'watcher account secret value'), 'watcher account secret value'),
    'watcher account secret value',
  );
  return {
    secret: stringField(value.secret, 'watcher account secret', bytes32),
    salt: stringField(value.salt, 'watcher account salt', bytes32),
  };
}

export async function checkResolverWatcherAccount(args: string[]): Promise<void> {
  const [foundationFile, mode = 'verify', ...extra] = args;
  requireValue(
    foundationFile && extra.length === 0 && ['verify', 'address'].includes(mode),
    'usage: check_resolver_watcher_account FOUNDATION_OUTPUT_JSON [verify|address]',
  );
  const foundation = record(parseJson(readFileSync(foundationFile), 'foundation outputs'), 'foundation outputs');
  const arns = record(output(foundation, 'secret_arns'), 'resolver secret ARNs');
  const account = accountValues(stringField(arns['l2-account-secret'], 'L2 account secret ARN'));
  const nodeUrl = stringField(process.env.AZTEC_NODE_URL, 'AZTEC_NODE_URL');
  const node = deploymentAztecNode(nodeUrl);
  const wallet = await EmbeddedWallet.create(node, { ephemeral: true, pxe: { proverEnabled: true } });
  try {
    const secretField = Fr.fromString(account.secret);
    const walletAccount = await wallet.createSchnorrAccount(
      secretField,
      Fr.fromString(account.salt),
      sha512ToGrumpkinScalar([secretField, sha256(Buffer.from('schnorr_signing_key')).readUInt32BE(0)]),
    );
    if (mode === 'address') {
      console.log(JSON.stringify({ account: walletAccount.address.toString() }));
      return;
    }
    const metadata = await wallet.getContractMetadata(walletAccount.address);
    requireValue(
      metadata.initializationStatus === ContractInitializationStatus.INITIALIZED,
      'resolver L2 watcher account is not deployed',
    );
    const balance = await getFeeJuiceBalance(walletAccount.address, node);
    requireValue(balance > 0n, 'resolver L2 watcher account has no Fee Juice');
    console.log(JSON.stringify({ account: walletAccount.address.toString(), feeJuiceBalance: balance.toString() }));
  } finally {
    await wallet.stop();
  }
}
