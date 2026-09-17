# Legacy SIPA recovery fixture

`legacy_sipa.json` contains the factory and deposit implementation built from Oxide commit `f421a6ffbf6cf837d35438c6148b3b06f5db0696`. It uses that commit's lockfile and Foundry configuration, solc 0.8.30, and one optimizer run. Each compiler metadata source hash was checked against the archived source and installed dependencies. The ABI contains only the constructor and factory blessing method needed by the test.

The recovery test deploys these contracts on a local chain, sends tokens to an address with no code, and uses the public legacy codecs to deploy and recover in one transaction. It also recovers a later balance from the deployed address. Keep the fixture while clients must recover deposits made under this historical protocol. Do not rebuild it from current sources.
