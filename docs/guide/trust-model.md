# Trust model

## What Oxide assumes

Aztec's public side is honest. The committee and the L1 rollup contract enforce public execution, the derivation of transaction effects, the tree rules and block building. Oxide treats these parts of L2 state as safe:

- the L1 to L2 message tree, which only L1 can write
- the public data tree, which only public functions can write
- the archive tree, including the transaction effects of each block
- the uniqueness of nullifiers (their values are not trusted)

Aztec's private side can be broken. Oxide assumes that an attacker can produce any private kernel output. The enclave repeats each check that matters.

AWS Nitro works as AWS describes. Oxide trusts the Nitro hardware and its root certificate. An enclave is honest when its measured code (PCR0) is the PCR0 of the `TeeRegistry`.

Enclave hosts and network proxies are not trusted. They can deny service. They cannot read sealed requests or forge signatures.

## What the enclave guarantees

- Notes or deposits of equal value back each note it signs.
- A registered enclave signed each input note, and the transaction that created the note met its validity conditions.
- Each signature names one portal link: the L1 portal, the L2 token and the `TeeRegistry`. Each L1 signature also commits to the L1 chain and the rollup version.
- A wallet checks incoming notes with the same rules, so it accepts exactly the notes that an enclave will spend.

Each enclave instance signs at most 1,000,000 signatures. At its limit the process exits and its keys are lost. The limit bounds the damage if a bug leaks a key.

## Who controls what

| Role | Can | Cannot |
| --- | --- | --- |
| Deployer of the `PortalFactory` | Choose the `TeeRegistry`, and so the one PCR0 that every portal of the factory accepts | Change the registry or its PCR0 after construction |
| `PortalFactory` owner | Deploy a portal and pair it with its L2 token | Change, freeze or drain a deployed portal |
| `ProverSubsidy` owner | Set the subsidy per prover claim, fund it and take its balance back | Pay from the escrow |
| Enclave host operator | Keep an enclave online or take it down | Read sealed requests or forge signatures |
| Relayer | Send L1 transactions for users | Change a recipient, an amount or a committed tip |
| Anyone | Register an enclave that runs the registry's PCR0, freeze after a rollup change, finalize withdrawals and submit refunds | |

The portal has no owner.

A registration is permanent, and no key is ever revoked. Thus a vulnerability in an enclave image cannot be revoked. The funds in the portals of that image stay exposed until their owners move them. A new enclave image needs a new `TeeRegistry`, and so new portals.

## Known limitations

| Limitation | Effect |
| --- | --- |
| One token contract | The enclave validates the `OxideToken` contract only. |
| Private only | The token has no public balances. It touches public state only for deposits and withdrawals. |
| Spend authority is a key | The enclave authorizes a spend from knowledge of the owner's nullifier hiding key (NHK). If Aztec's private side breaks, account abstraction no longer protects a balance, and balances of escrow contracts and other accounts that depend on it are at risk. |
| Not autonomously composable | The checks happen off-chain, after the fact. A contract cannot check that the notes it receives are signed, so it cannot, for example, swap Oxide tokens for another token. See [L2 integration](/contracts/l2#composability). |
| Unconstrained note delivery | A valid transaction can leave out or corrupt the delivery of a note that it creates, including the sender's change note. The owner then loses the tokens in that note. |
| Sizes are visible | Encryption hides the content of a request. The size of a request shows how many notes and withdrawals the operation has, and which block created each spent note. |
| Recovery reads chain data | A refund after a freeze needs the frozen chain from a node or a [snapshot](/portal/freeze#reading-the-frozen-chain). The user trusts that source to answer honestly. |
