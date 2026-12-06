import { privateKeyToAccount } from 'viem/accounts';

type Account = ReturnType<typeof privateKeyToAccount>;

// The message does not include the value, because the value is a private key.
function keyAccount(key: unknown, message: string): Account {
  if (typeof key !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(key)) throw new Error(message);
  return privateKeyToAccount(key as `0x${string}`);
}

const encoded = process.env.DEPLOYER_PRIVATE_KEYS ?? process.env.DEPLOYER_PRIVATE_KEY;
if (!encoded) throw new Error('Set DEPLOYER_PRIVATE_KEY or DEPLOYER_PRIVATE_KEYS for Etherplan apply.');
const keys = encoded.split(',').map(value => value.trim());
const accounts = new Map<string, Account>(
  keys.map((key, index) => [`deployer-${index}`, keyAccount(key, 'An Etherplan deployer private key is invalid.')]),
);
const ownerKey = process.env.OWNER_PRIVATE_KEY;
if (ownerKey) accounts.set('owner', keyAccount(ownerKey, 'ETHERPLAN owner private key is invalid.'));

// The named roles of a project, such as portalOwner and nameOwner of the deployment root. Etherplan asks the provider
// for a named role by its name, and it reads the same variable when it signs without a signer module.
const invalidNamedKeys = 'NAMED_SIGNER_PRIVATE_KEYS must be a JSON object that maps each role to a private key.';
let namedKeys: unknown;
try {
  namedKeys = JSON.parse(process.env.NAMED_SIGNER_PRIVATE_KEYS ?? '{}');
} catch {
  // The error of the parser quotes the text, and the text has private keys.
  throw new Error(invalidNamedKeys);
}
if (!namedKeys || typeof namedKeys !== 'object' || Array.isArray(namedKeys)) throw new Error(invalidNamedKeys);
for (const [role, key] of Object.entries(namedKeys)) {
  if (accounts.has(role)) throw new Error(`The named signer role ${role} is the role of a deployer or of the owner.`);
  accounts.set(role, keyAccount(key, `The private key of the named signer ${role} is invalid.`));
}

export const signerRoles = {
  deployer: keys.map((_, index) => `deployer-${index}`),
  ...(ownerKey ? { owner: 'owner' } : {}),
};

function account(role: string): Account {
  const signer = accounts.get(role);
  if (!signer) throw new Error(`No Etherplan signer for role ${role}.`);
  return signer;
}

export const signerProvider = {
  async address(role: string) {
    return account(role).address;
  },
  async signTransaction(role: string, transaction: Parameters<Account['signTransaction']>[0]) {
    return account(role).signTransaction(transaction);
  },
};
