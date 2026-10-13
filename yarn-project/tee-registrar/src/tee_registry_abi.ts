// TeeRegistry ABI, extracted from the TeeRegistry Forge artifact for the registrar.
export const TeeRegistryAbi = [
  {
    type: 'function',
    name: '$registrationMessages',
    inputs: [
      {
        name: 'tee',
        type: 'address',
        internalType: 'address',
      },
    ],
    outputs: [
      {
        name: 'key',
        type: 'bytes32',
        internalType: 'bytes32',
      },
      {
        name: 'index',
        type: 'uint256',
        internalType: 'uint256',
      },
    ],
    stateMutability: 'view',
  },
  {
    type: 'function',
    name: '$teeKeys',
    inputs: [
      {
        name: 'tee',
        type: 'address',
        internalType: 'address',
      },
    ],
    outputs: [
      {
        name: 'pubKeyX',
        type: 'bytes32',
        internalType: 'bytes32',
      },
      {
        name: 'pubKeyY',
        type: 'bytes32',
        internalType: 'bytes32',
      },
      {
        name: 'encPubKeyX',
        type: 'bytes32',
        internalType: 'bytes32',
      },
      {
        name: 'encPubKeyY',
        type: 'bytes32',
        internalType: 'bytes32',
      },
    ],
    stateMutability: 'view',
  },
  {
    type: 'function',
    name: 'INBOX',
    inputs: [],
    outputs: [
      {
        name: '',
        type: 'address',
        internalType: 'contract IInbox',
      },
    ],
    stateMutability: 'view',
  },
  {
    type: 'function',
    name: 'L2_RECIPIENT',
    inputs: [],
    outputs: [
      {
        name: '',
        type: 'bytes32',
        internalType: 'bytes32',
      },
    ],
    stateMutability: 'view',
  },
  {
    type: 'function',
    name: 'PCR0_HASH',
    inputs: [],
    outputs: [
      {
        name: '',
        type: 'bytes32',
        internalType: 'bytes32',
      },
    ],
    stateMutability: 'view',
  },
  {
    type: 'function',
    name: 'ROLLUP_VERSION',
    inputs: [],
    outputs: [
      {
        name: '',
        type: 'uint256',
        internalType: 'uint256',
      },
    ],
    stateMutability: 'view',
  },
  {
    type: 'function',
    name: 'TEE_ATTESTATION_MAX_AGE',
    inputs: [],
    outputs: [
      {
        name: '',
        type: 'uint256',
        internalType: 'uint256',
      },
    ],
    stateMutability: 'view',
  },
  {
    type: 'function',
    name: 'TEE_CERT_MANAGER',
    inputs: [],
    outputs: [
      {
        name: '',
        type: 'address',
        internalType: 'contract ICertManager',
      },
    ],
    stateMutability: 'view',
  },
  {
    type: 'function',
    name: 'TEE_NITRO_VALIDATOR',
    inputs: [],
    outputs: [
      {
        name: '',
        type: 'address',
        internalType: 'contract INitroValidator',
      },
    ],
    stateMutability: 'view',
  },
  {
    type: 'function',
    name: 'isTeeRegistered',
    inputs: [
      {
        name: '_tee',
        type: 'address',
        internalType: 'address',
      },
    ],
    outputs: [
      {
        name: '',
        type: 'bool',
        internalType: 'bool',
      },
    ],
    stateMutability: 'view',
  },
  {
    type: 'function',
    name: 'registerTee',
    inputs: [
      {
        name: '_attestationTbs',
        type: 'bytes',
        internalType: 'bytes',
      },
      {
        name: '_signature',
        type: 'bytes',
        internalType: 'bytes',
      },
      {
        name: '_teePubKeyX',
        type: 'bytes32',
        internalType: 'bytes32',
      },
      {
        name: '_teePubKeyY',
        type: 'bytes32',
        internalType: 'bytes32',
      },
      {
        name: '_encPubKeyX',
        type: 'bytes32',
        internalType: 'bytes32',
      },
      {
        name: '_encPubKeyY',
        type: 'bytes32',
        internalType: 'bytes32',
      },
    ],
    outputs: [
      {
        name: 'key',
        type: 'bytes32',
        internalType: 'bytes32',
      },
      {
        name: 'index',
        type: 'uint256',
        internalType: 'uint256',
      },
    ],
    stateMutability: 'nonpayable',
  },
  {
    type: 'function',
    name: 'verifyTeeAttestationHash',
    inputs: [
      {
        name: '_attestationTbs',
        type: 'bytes',
        internalType: 'bytes',
      },
    ],
    outputs: [
      {
        name: 'attestationTbsKeccak',
        type: 'bytes32',
        internalType: 'bytes32',
      },
    ],
    stateMutability: 'nonpayable',
  },
  {
    type: 'function',
    name: 'verifyTeeAttestationSig',
    inputs: [
      {
        name: '_attestationTbsKeccak',
        type: 'bytes32',
        internalType: 'bytes32',
      },
      {
        name: '_signature',
        type: 'bytes',
        internalType: 'bytes',
      },
      {
        name: '_leafCertHash',
        type: 'bytes32',
        internalType: 'bytes32',
      },
    ],
    outputs: [],
    stateMutability: 'nonpayable',
  },
  {
    type: 'function',
    name: 'verifyTeeCACert',
    inputs: [
      {
        name: '_cert',
        type: 'bytes',
        internalType: 'bytes',
      },
      {
        name: '_parentCertHash',
        type: 'bytes32',
        internalType: 'bytes32',
      },
    ],
    outputs: [
      {
        name: 'certHash',
        type: 'bytes32',
        internalType: 'bytes32',
      },
    ],
    stateMutability: 'nonpayable',
  },
  {
    type: 'function',
    name: 'verifyTeeClientCert',
    inputs: [
      {
        name: '_cert',
        type: 'bytes',
        internalType: 'bytes',
      },
      {
        name: '_parentCertHash',
        type: 'bytes32',
        internalType: 'bytes32',
      },
    ],
    outputs: [
      {
        name: 'certHash',
        type: 'bytes32',
        internalType: 'bytes32',
      },
    ],
    stateMutability: 'nonpayable',
  },
  {
    type: 'event',
    name: 'TEEAdded',
    inputs: [
      {
        name: 'tee',
        type: 'address',
        indexed: true,
        internalType: 'address',
      },
      {
        name: 'pubKeyX',
        type: 'bytes32',
        indexed: false,
        internalType: 'bytes32',
      },
      {
        name: 'pubKeyY',
        type: 'bytes32',
        indexed: false,
        internalType: 'bytes32',
      },
      {
        name: 'encPubKeyX',
        type: 'bytes32',
        indexed: false,
        internalType: 'bytes32',
      },
      {
        name: 'encPubKeyY',
        type: 'bytes32',
        indexed: false,
        internalType: 'bytes32',
      },
      {
        name: 'messageKey',
        type: 'bytes32',
        indexed: false,
        internalType: 'bytes32',
      },
      {
        name: 'index',
        type: 'uint256',
        indexed: false,
        internalType: 'uint256',
      },
    ],
    anonymous: false,
  },
  {
    type: 'event',
    name: 'TEEAttestationHashStaged',
    inputs: [
      {
        name: 'attestationTbsKeccak',
        type: 'bytes32',
        indexed: true,
        internalType: 'bytes32',
      },
    ],
    anonymous: false,
  },
  {
    type: 'event',
    name: 'TEEAttestationSigVerified',
    inputs: [
      {
        name: 'attestationTbsKeccak',
        type: 'bytes32',
        indexed: true,
        internalType: 'bytes32',
      },
      {
        name: 'leafCertHash',
        type: 'bytes32',
        indexed: true,
        internalType: 'bytes32',
      },
    ],
    anonymous: false,
  },
  {
    type: 'event',
    name: 'TEECACertVerified',
    inputs: [
      {
        name: 'certHash',
        type: 'bytes32',
        indexed: true,
        internalType: 'bytes32',
      },
      {
        name: 'parentCertHash',
        type: 'bytes32',
        indexed: true,
        internalType: 'bytes32',
      },
    ],
    anonymous: false,
  },
  {
    type: 'event',
    name: 'TEEClientCertVerified',
    inputs: [
      {
        name: 'certHash',
        type: 'bytes32',
        indexed: true,
        internalType: 'bytes32',
      },
      {
        name: 'parentCertHash',
        type: 'bytes32',
        indexed: true,
        internalType: 'bytes32',
      },
    ],
    anonymous: false,
  },
  {
    type: 'error',
    name: 'TEERegistration__AlreadyRegistered',
    inputs: [],
  },
  {
    type: 'error',
    name: 'TEERegistration__DebugModeTEEPcr0Hash',
    inputs: [],
  },
  {
    type: 'error',
    name: 'TEERegistration__InvalidTEERegistrationUserData',
    inputs: [],
  },
  {
    type: 'error',
    name: 'TEERegistration__MissingTEEPcr0',
    inputs: [],
  },
  {
    type: 'error',
    name: 'TEERegistration__OffCurveTEEPubKey',
    inputs: [],
  },
  {
    type: 'error',
    name: 'TEERegistration__StaleTEEAttestation',
    inputs: [],
  },
  {
    type: 'error',
    name: 'TEERegistration__UnapprovedTEEPcr0',
    inputs: [
      {
        name: 'pcr0Hash',
        type: 'bytes32',
        internalType: 'bytes32',
      },
    ],
  },
  {
    type: 'error',
    name: 'TEERegistration__ZeroTEE',
    inputs: [],
  },
  {
    type: 'error',
    name: 'TEERegistration__ZeroTEEPcr0Hash',
    inputs: [],
  },
  {
    type: 'error',
    name: 'TeeRegistry__CertManagerMismatch',
    inputs: [],
  },
  {
    type: 'error',
    name: 'TeeRegistry__ZeroCertManager',
    inputs: [],
  },
  {
    type: 'error',
    name: 'TeeRegistry__ZeroInbox',
    inputs: [],
  },
  {
    type: 'error',
    name: 'TeeRegistry__ZeroL2Recipient',
    inputs: [],
  },
  {
    type: 'error',
    name: 'TeeRegistry__ZeroNitroValidator',
    inputs: [],
  },
] as const;
