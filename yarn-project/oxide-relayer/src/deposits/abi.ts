// TODO: Remove once all L1 contracts are moved into root oxide/l1-contracts repo

/** SIPA Registry reads + resolver lifecycle events the watcher relies on. */
export const SipaRegistryAbi = [
  {
    type: 'function',
    name: 'predictDepositAddress',
    stateMutability: 'view',
    inputs: [
      { name: 'recipientHash', type: 'bytes32' },
      { name: 'recoveryAddress', type: 'address' },
      { name: 'rollupVersion', type: 'uint32' },
      { name: 'depositPool', type: 'address' },
      { name: 'subsidyManager', type: 'address' },
    ],
    outputs: [{ name: '', type: 'address' }],
  },
  {
    type: 'function',
    name: 'getResolver',
    stateMutability: 'view',
    inputs: [{ name: 'resolver', type: 'address' }],
    outputs: [
      {
        name: '',
        type: 'tuple',
        components: [
          {
            name: 'stealthPublicKey',
            type: 'tuple',
            components: [
              { name: 'x', type: 'uint256' },
              { name: 'y', type: 'uint256' },
            ],
          },
          { name: 'url', type: 'string' },
          { name: 'depositPool', type: 'address' },
          { name: 'subsidyManager', type: 'address' },
        ],
      },
    ],
  },
  {
    type: 'event',
    name: 'ResolverSignup',
    inputs: [{ name: 'resolver', type: 'address', indexed: true }],
  },
  {
    type: 'event',
    name: 'ResolverDepositPoolChange',
    inputs: [
      { name: 'resolver', type: 'address', indexed: true },
      { name: 'oldDepositPool', type: 'address', indexed: false },
      { name: 'newDepositPool', type: 'address', indexed: false },
    ],
  },
  {
    type: 'event',
    name: 'ResolverSubsidyManagerChange',
    inputs: [
      { name: 'resolver', type: 'address', indexed: true },
      { name: 'oldSubsidyManager', type: 'address', indexed: false },
      { name: 'newSubsidyManager', type: 'address', indexed: false },
    ],
  },
] as const;

/** ERC20 `Transfer`, used to spot funds landing on a known SIPA. */
export const Erc20TransferAbi = [
  {
    type: 'event',
    name: 'Transfer',
    inputs: [
      { name: 'from', type: 'address', indexed: true },
      { name: 'to', type: 'address', indexed: true },
      { name: 'value', type: 'uint256', indexed: false },
    ],
  },
] as const;
