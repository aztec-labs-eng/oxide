import { readFileSync } from 'node:fs';
import { Fr } from '@aztec/aztec.js/fields';
import { getFeeJuiceBalance } from '@aztec/aztec.js/utils';
import { ContractInitializationStatus } from '@aztec/aztec.js/wallet';
import { sha256 } from '@aztec/foundation/crypto/sha256';
import { sha512ToGrumpkinScalar } from '@aztec/foundation/crypto/sha512';
import { EmbeddedWallet } from '@aztec/wallets/embedded';
import { deploymentAztecNode } from './lib/aztec_node.js';
import { bytes32, parseJson, record, requireValue, run, stringField } from './lib/commands.js';

function output(value: Record<string, unknown>, name: string): unknown {
  return record(value[name], `${name} output`).value;
}

function secret(arn: string): string {
  const response = record(parseJson(run('aws', ['secretsmanager', 'get-secret-value',
    '--secret-id', arn, '--output', 'json', '--no-cli-pager']).stdout,
  'watcher account secret'), 'watcher account secret');
  return stringField(response.SecretString, 'watcher account secret value', bytes32);
}

export async function checkResolverWatcherAccount(args: string[]): Promise<void> {
  const [foundationFile, mode = 'verify', ...extra] = args;
  requireValue(foundationFile && extra.length === 0 && ['verify', 'address'].includes(mode),
    'usage: check_resolver_watcher_account FOUNDATION_OUTPUT_JSON [verify|address]');
  const foundation = record(parseJson(readFileSync(foundationFile), 'foundation outputs'), 'foundation outputs');
  const arns = record(output(foundation, 'secret_arns'), 'resolver secret ARNs');
  const accountSecret = secret(stringField(arns['l2-account-secret'], 'L2 account secret ARN'));
  const accountSalt = secret(stringField(arns['l2-account-salt'], 'L2 account salt ARN'));
  const nodeUrl = stringField(process.env.AZTEC_NODE_URL, 'AZTEC_NODE_URL');
  const node = deploymentAztecNode(nodeUrl);
  const wallet = await EmbeddedWallet.create(node, { ephemeral: true, pxe: { proverEnabled: true } });
  try {
    const secretField = Fr.fromString(accountSecret);
    const account = await wallet.createSchnorrAccount(secretField, Fr.fromString(accountSalt),
      sha512ToGrumpkinScalar([secretField,
        sha256(Buffer.from('schnorr_signing_key')).readUInt32BE(0)]));
    if (mode === 'address') {
      console.log(JSON.stringify({ account: account.address.toString() }));
      return;
    }
    const metadata = await wallet.getContractMetadata(account.address);
    requireValue(metadata.initializationStatus === ContractInitializationStatus.INITIALIZED,
      'resolver L2 watcher account is not deployed');
    const balance = await getFeeJuiceBalance(account.address, node);
    requireValue(balance > 0n, 'resolver L2 watcher account has no Fee Juice');
    console.log(JSON.stringify({ account: account.address.toString(), feeJuiceBalance: balance.toString() }));
  } finally {
    await wallet.stop();
  }
}
