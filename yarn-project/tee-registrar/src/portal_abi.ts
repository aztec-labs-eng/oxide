// Minimal ABI extracted from the OxidePortal Forge artifact for the registrar.
export const PortalAbi = [
  {
    "type": "function",
    "name": "$approvedTeePcr0",
    "inputs": [
      {
        "name": "pcr0Hash",
        "type": "bytes32",
        "internalType": "bytes32"
      }
    ],
    "outputs": [
      {
        "name": "approved",
        "type": "bool",
        "internalType": "bool"
      }
    ],
    "stateMutability": "view"
  },
  {
    "type": "function",
    "name": "$initialized",
    "inputs": [],
    "outputs": [
      {
        "name": "",
        "type": "bool",
        "internalType": "bool"
      }
    ],
    "stateMutability": "view"
  },
  {
    "type": "function",
    "name": "$l2Portal",
    "inputs": [],
    "outputs": [
      {
        "name": "",
        "type": "bytes32",
        "internalType": "bytes32"
      }
    ],
    "stateMutability": "view"
  },
  {
    "type": "function",
    "name": "$teeBindings",
    "inputs": [
      {
        "name": "tee",
        "type": "address",
        "internalType": "address"
      }
    ],
    "outputs": [
      {
        "name": "pcr0Hash",
        "type": "bytes32",
        "internalType": "bytes32"
      },
      {
        "name": "keys",
        "type": "tuple",
        "internalType": "struct TEERegistrationLib.TEEKeys",
        "components": [
          {
            "name": "pubKeyX",
            "type": "bytes32",
            "internalType": "bytes32"
          },
          {
            "name": "pubKeyY",
            "type": "bytes32",
            "internalType": "bytes32"
          },
          {
            "name": "encPubKeyX",
            "type": "bytes32",
            "internalType": "bytes32"
          },
          {
            "name": "encPubKeyY",
            "type": "bytes32",
            "internalType": "bytes32"
          }
        ]
      }
    ],
    "stateMutability": "view"
  },
  {
    "type": "function",
    "name": "ROLLUP_VERSION",
    "inputs": [],
    "outputs": [
      {
        "name": "",
        "type": "uint256",
        "internalType": "uint256"
      }
    ],
    "stateMutability": "view"
  },
  {
    "type": "function",
    "name": "TEE_CERT_MANAGER",
    "inputs": [],
    "outputs": [
      {
        "name": "",
        "type": "address",
        "internalType": "contract ICertManager"
      }
    ],
    "stateMutability": "view"
  },
  {
    "type": "function",
    "name": "TEE_NITRO_VALIDATOR",
    "inputs": [],
    "outputs": [
      {
        "name": "",
        "type": "address",
        "internalType": "contract INitroValidator"
      }
    ],
    "stateMutability": "view"
  },
  {
    "type": "function",
    "name": "registerTee",
    "inputs": [
      {
        "name": "_attestationTbs",
        "type": "bytes",
        "internalType": "bytes"
      },
      {
        "name": "_signature",
        "type": "bytes",
        "internalType": "bytes"
      },
      {
        "name": "_teePubKeyX",
        "type": "bytes32",
        "internalType": "bytes32"
      },
      {
        "name": "_teePubKeyY",
        "type": "bytes32",
        "internalType": "bytes32"
      },
      {
        "name": "_encPubKeyX",
        "type": "bytes32",
        "internalType": "bytes32"
      },
      {
        "name": "_encPubKeyY",
        "type": "bytes32",
        "internalType": "bytes32"
      }
    ],
    "outputs": [
      {
        "name": "key",
        "type": "bytes32",
        "internalType": "bytes32"
      },
      {
        "name": "index",
        "type": "uint256",
        "internalType": "uint256"
      }
    ],
    "stateMutability": "nonpayable"
  },
  {
    "type": "function",
    "name": "verifyTeeAttestationHash",
    "inputs": [
      {
        "name": "_attestationTbs",
        "type": "bytes",
        "internalType": "bytes"
      }
    ],
    "outputs": [
      {
        "name": "attestationTbsKeccak",
        "type": "bytes32",
        "internalType": "bytes32"
      }
    ],
    "stateMutability": "nonpayable"
  },
  {
    "type": "function",
    "name": "verifyTeeAttestationSig",
    "inputs": [
      {
        "name": "_attestationTbsKeccak",
        "type": "bytes32",
        "internalType": "bytes32"
      },
      {
        "name": "_signature",
        "type": "bytes",
        "internalType": "bytes"
      },
      {
        "name": "_leafCertHash",
        "type": "bytes32",
        "internalType": "bytes32"
      }
    ],
    "outputs": [],
    "stateMutability": "nonpayable"
  },
  {
    "type": "function",
    "name": "verifyTeeCACert",
    "inputs": [
      {
        "name": "_cert",
        "type": "bytes",
        "internalType": "bytes"
      },
      {
        "name": "_parentCertHash",
        "type": "bytes32",
        "internalType": "bytes32"
      }
    ],
    "outputs": [
      {
        "name": "certHash",
        "type": "bytes32",
        "internalType": "bytes32"
      }
    ],
    "stateMutability": "nonpayable"
  },
  {
    "type": "function",
    "name": "verifyTeeClientCert",
    "inputs": [
      {
        "name": "_cert",
        "type": "bytes",
        "internalType": "bytes"
      },
      {
        "name": "_parentCertHash",
        "type": "bytes32",
        "internalType": "bytes32"
      }
    ],
    "outputs": [
      {
        "name": "certHash",
        "type": "bytes32",
        "internalType": "bytes32"
      }
    ],
    "stateMutability": "nonpayable"
  },
  {
    "type": "event",
    "name": "TEEAdded",
    "inputs": [
      {
        "name": "tee",
        "type": "address",
        "indexed": true,
        "internalType": "address"
      },
      {
        "name": "pubKeyX",
        "type": "bytes32",
        "indexed": false,
        "internalType": "bytes32"
      },
      {
        "name": "pubKeyY",
        "type": "bytes32",
        "indexed": false,
        "internalType": "bytes32"
      },
      {
        "name": "encPubKeyX",
        "type": "bytes32",
        "indexed": false,
        "internalType": "bytes32"
      },
      {
        "name": "encPubKeyY",
        "type": "bytes32",
        "indexed": false,
        "internalType": "bytes32"
      },
      {
        "name": "messageKey",
        "type": "bytes32",
        "indexed": false,
        "internalType": "bytes32"
      },
      {
        "name": "index",
        "type": "uint256",
        "indexed": false,
        "internalType": "uint256"
      }
    ],
    "anonymous": false
  }
] as const;
