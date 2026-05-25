---
"@oxide/scripts": patch
---

Harden the per-version deploy against transient public-testnet RPC failures and make enclave registration resumable across the L2 consume. `setupContext` now wraps the Aztec node so every idempotent `get*`/`simulate*` read used inside aztec.js's polling loops (the wallet's `waitForTx`, `waitForL1ToL2MessageReady`) retries on transient transport errors (e.g. intermittent `502 Bad Gateway`) instead of aborting the whole wait — working around aztecprotocol/aztec-packages#23546. `register_enclave` additionally checks the L2 token's `approved_signers` map before consuming: if the registration message was already consumed (a prior run that landed the consume but died before renouncing ownership), it skips the L1→L2 wait + consume and proceeds straight to renounce, rather than reverting on the nullified message.
