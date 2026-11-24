import { Fr } from '@aztec-labs/aztec.js/fields';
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
      'operator L2 account secret',
    ),
    'operator L2 account secret',
  );
  const value = record(
    parseJson(
      stringField(response.SecretString, 'operator L2 account secret value'),
      'operator L2 account secret value',
    ),
    'operator L2 account secret value',
  );
  return {
    secret: stringField(value.secret, 'operator L2 account secret', bytes32),
    salt: stringField(value.salt, 'operator L2 account salt', bytes32),
  };
}

// read_resolver_operator_account FOUNDATION_OUTPUT_JSON: prints the address of the operator's L2 account. The
// operator entry names it, because the AccountMetadataRegistry requires a nonzero L2 address. Nothing sends from the
// account, so it does not have to be deployed or funded.
export async function readResolverOperatorAccount(args: string[]): Promise<void> {
  const [foundationFile, ...extra] = args;
  requireValue(foundationFile && extra.length === 0, 'usage: read_resolver_operator_account FOUNDATION_OUTPUT_JSON');
  const foundation = record(parseJson(readFileSync(foundationFile), 'foundation outputs'), 'foundation outputs');
  const arns = record(output(foundation, 'secret_arns'), 'resolver secret ARNs');
  const account = accountValues(stringField(arns['l2-account-secret'], 'L2 account secret ARN'));
  const node = deploymentAztecNode(stringField(process.env.AZTEC_NODE_URL, 'AZTEC_NODE_URL'));
  const wallet = await EmbeddedWallet.create(node, { ephemeral: true, pxe: { proverEnabled: false } });
  try {
    const secretField = Fr.fromString(account.secret);
    const walletAccount = await wallet.createSchnorrAccount(
      secretField,
      Fr.fromString(account.salt),
      sha512ToGrumpkinScalar([secretField, sha256(Buffer.from('schnorr_signing_key')).readUInt32BE(0)]),
    );
    console.log(JSON.stringify({ account: walletAccount.address.toString() }));
  } finally {
    await wallet.stop();
  }
}
