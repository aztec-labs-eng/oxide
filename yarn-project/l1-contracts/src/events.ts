// `as const` ABIs for the TEEPortal events tooling needs to decode. viem's `parseEventLogs` /
// `decodeEventLog` only narrow `args` when the abi argument is `as const`; the JSON import in
// `./artifacts.js` isn't, so use these slim copies at decode sites and the full one for
// `getContract`. Keep these signatures byte-for-byte aligned with `TEEPortal.sol::event …`.

export const TEEPortalEventsAbi = [
  {
    type: 'event',
    name: 'TEEAdded',
    inputs: [
      { name: 'tee', type: 'address', indexed: true },
      { name: 'pubKeyX', type: 'bytes32', indexed: false },
      { name: 'pubKeyY', type: 'bytes32', indexed: false },
      { name: 'encPubKeyX', type: 'bytes32', indexed: false },
      { name: 'encPubKeyY', type: 'bytes32', indexed: false },
      { name: 'messageKey', type: 'bytes32', indexed: false },
      { name: 'index', type: 'uint256', indexed: false },
    ],
  },
  {
    type: 'event',
    name: 'TEEPcr0ApprovalUpdated',
    inputs: [
      { name: 'pcr0Hash', type: 'bytes32', indexed: true },
      { name: 'approved', type: 'bool', indexed: false },
    ],
  },
  {
    type: 'event',
    name: 'Deposit',
    inputs: [
      { name: 'recipientHash', type: 'bytes32', indexed: true },
      { name: 'amount', type: 'uint256', indexed: false },
      { name: 'key', type: 'bytes32', indexed: false },
      { name: 'index', type: 'uint256', indexed: false },
    ],
  },
  {
    type: 'event',
    name: 'WithdrawFromAztec',
    inputs: [
      { name: 'recipient', type: 'address', indexed: true },
      { name: 'amount', type: 'uint256', indexed: false },
    ],
  },
  {
    type: 'event',
    name: 'Initialized',
    inputs: [{ name: 'l2Bridge', type: 'bytes32', indexed: false }],
  },
] as const;
