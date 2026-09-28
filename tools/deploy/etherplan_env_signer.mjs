import { privateKeyToAccount } from 'viem/accounts';

const encoded = process.env.DEPLOYER_PRIVATE_KEYS ?? process.env.DEPLOYER_PRIVATE_KEY;
if (!encoded) throw new Error('Set DEPLOYER_PRIVATE_KEY or DEPLOYER_PRIVATE_KEYS for Etherplan apply.');
const keys = encoded.split(',').map(value => value.trim());
if (keys.some(value => !/^0x[0-9a-fA-F]{64}$/.test(value))) {
  throw new Error('An Etherplan deployer private key is invalid.');
}
const accounts = new Map(keys.map((key, index) => [`deployer-${index}`, privateKeyToAccount(key)]));
const ownerKey = process.env.OWNER_PRIVATE_KEY;
if (ownerKey) {
  if (!/^0x[0-9a-fA-F]{64}$/.test(ownerKey)) throw new Error('ETHERPLAN owner private key is invalid.');
  accounts.set('owner', privateKeyToAccount(ownerKey));
}

export const signerRoles = {
  deployer: keys.map((_, index) => `deployer-${index}`),
  ...(ownerKey ? { owner: 'owner' } : {}),
};

function account(role) {
  const signer = accounts.get(role);
  if (!signer) throw new Error(`No Etherplan signer for role ${role}.`);
  return signer;
}

export const signerProvider = {
  async address(role) { return account(role).address; },
  async signTransaction(role, transaction) { return account(role).signTransaction(transaction); },
};
