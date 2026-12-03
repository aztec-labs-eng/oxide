// TeeRegistry ABI, extracted from the TeeRegistry Forge artifact for the registrar.
export const TeeRegistryAbi = [
  {
    type: 'constructor',
    inputs: [
      {
        name: '_pcr0Hash',
        type: 'bytes32',
        internalType: 'bytes32',
      },
      {
        name: '_certManager',
        type: 'address',
        internalType: 'contract ICertManager',
      },
      {
        name: '_nitroValidator',
        type: 'address',
        internalType: 'contract INitroValidator',
      },
      {
        name: '_registry',
        type: 'address',
        internalType: 'contract IRegistry',
      },
      {
        name: '_rollupVersion',
        type: 'uint256',
        internalType: 'uint256',
      },
      {
        name: '_l2Recipient',
        type: 'bytes32',
        internalType: 'bytes32',
      },
    ],
    stateMutability: 'nonpayable',
  },
  {
    type: 'function',
    name: '$registrationMessages',
    inputs: [
      {
        name: 'teeId',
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
        name: '_teeId',
        type: 'bytes32',
        internalType: 'bytes32',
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
        name: '_keys',
        type: 'tuple[]',
        internalType: 'struct ITeeRegistry.EnclaveKey[]',
        components: [
          {
            name: 'role',
            type: 'uint8',
            internalType: 'uint8',
          },
          {
            name: 'algorithm',
            type: 'uint8',
            internalType: 'uint8',
          },
          {
            name: 'key',
            type: 'bytes',
            internalType: 'bytes',
          },
        ],
      },
    ],
    outputs: [
      {
        name: 'teeId',
        type: 'bytes32',
        internalType: 'bytes32',
      },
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
    name: 'teeKey',
    inputs: [
      {
        name: '_teeId',
        type: 'bytes32',
        internalType: 'bytes32',
      },
      {
        name: '_role',
        type: 'uint8',
        internalType: 'uint8',
      },
    ],
    outputs: [
      {
        name: 'algorithm',
        type: 'uint8',
        internalType: 'uint8',
      },
      {
        name: 'key',
        type: 'bytes',
        internalType: 'bytes',
      },
    ],
    stateMutability: 'view',
  },
  {
    type: 'function',
    name: 'teeKeyAlgorithm',
    inputs: [
      {
        name: '_teeId',
        type: 'bytes32',
        internalType: 'bytes32',
      },
      {
        name: '_role',
        type: 'uint8',
        internalType: 'uint8',
      },
    ],
    outputs: [
      {
        name: '',
        type: 'uint8',
        internalType: 'uint8',
      },
    ],
    stateMutability: 'view',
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
        name: 'teeId',
        type: 'bytes32',
        indexed: true,
        internalType: 'bytes32',
      },
      {
        name: 'keys',
        type: 'tuple[]',
        indexed: false,
        internalType: 'struct ITeeRegistry.EnclaveKey[]',
        components: [
          {
            name: 'role',
            type: 'uint8',
            internalType: 'uint8',
          },
          {
            name: 'algorithm',
            type: 'uint8',
            internalType: 'uint8',
          },
          {
            name: 'key',
            type: 'bytes',
            internalType: 'bytes',
          },
        ],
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
    name: 'TEERegistration__InvalidKeyLength',
    inputs: [
      {
        name: 'role',
        type: 'uint8',
        internalType: 'uint8',
      },
    ],
  },
  {
    type: 'error',
    name: 'TEERegistration__InvalidKeyList',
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
    name: 'TEERegistration__UnsupportedKeyAlgorithm',
    inputs: [
      {
        name: 'role',
        type: 'uint8',
        internalType: 'uint8',
      },
      {
        name: 'algorithm',
        type: 'uint8',
        internalType: 'uint8',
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
