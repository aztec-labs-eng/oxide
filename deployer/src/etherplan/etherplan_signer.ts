import { privateKeyToAccount } from 'viem/accounts';

const encoded = process.env.DEPLOYER_PRIVATE_KEYS ?? process.env.DEPLOYER_PRIVATE_KEY;
if (!encoded) throw new Error('Set DEPLOYER_PRIVATE_KEY or DEPLOYER_PRIVATE_KEYS for Etherplan apply.');
const keys = encoded.split(',').map(value => value.trim());
if (keys.some(value => !/^0x[0-9a-fA-F]{64}$/.test(value))) {
  throw new Error('An Etherplan deployer private key is invalid.');
}
type Account = ReturnType<typeof privateKeyToAccount>;
const accounts = new Map<string, Account>(
  keys.map((key, index) => [`deployer-${index}`, privateKeyToAccount(key as `0x${string}`)]),
);
const ownerKey = process.env.OWNER_PRIVATE_KEY;
if (ownerKey) {
  if (!/^0x[0-9a-fA-F]{64}$/.test(ownerKey)) throw new Error('ETHERPLAN owner private key is invalid.');
  accounts.set('owner', privateKeyToAccount(ownerKey as `0x${string}`));
}

const named: Record<string, string> = {};
let roleKeys: unknown;
try {
  roleKeys = JSON.parse(process.env.ETHERPLAN_ROLE_PRIVATE_KEYS ?? '{}');
} catch {
  throw new Error('ETHERPLAN_ROLE_PRIVATE_KEYS must be a JSON object.');
}
if (!roleKeys || typeof roleKeys !== 'object' || Array.isArray(roleKeys)) throw new Error('Invalid named signer keys.');
const ownRole = process.env.ETHERPLAN_OWNER_ROLE;
const supplied = { ...roleKeys, ...(ownRole && ownerKey ? { [ownRole]: ownerKey } : {}) };
for (const [role, key] of Object.entries(supplied)) {
  if (
    !/^[a-z][a-zA-Z0-9_-]*$/.test(role) ||
    ['owner', 'deployer'].includes(role) ||
    typeof key !== 'string' ||
    !/^0x[0-9a-fA-F]{64}$/.test(key)
  )
    throw new Error('Invalid named signer keys.');
  accounts.set(role, privateKeyToAccount(key as `0x${string}`));
  named[role] = role;
}

export const signerRoles = {
  ...(Object.keys(named).length ? { named } : {}),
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
