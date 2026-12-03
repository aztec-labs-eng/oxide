# Verified portal

A verified portal is an Oxide portal that takes a deposit only from a depositor that holds an authorization from Aztec. Its exits are the exits of the base portal: see [oxide.md](./oxide.md). This document describes only what is different: the authorization, how the portal checks it, and what the check trusts.

## Contents

- [Why](#why)
- [Parts](#parts)
- [Authorization message](#authorization-message)
- [How a user gets an authorization](#how-a-user-gets-an-authorization)
- [How a depositor authorizes a deposit](#how-a-depositor-authorizes-a-deposit)
- [Which root proves the message](#which-root-proves-the-message)
- [Deposit](#deposit)
- [Trust](#trust)
- [Limits of this version](#limits-of-this-version)

## Why

The base portal limits each deposit and the total of deposits, for every depositor alike. A verified portal replaces these deposit limits with a cap for each deposit, so that a user who holds a credential on Aztec can deposit more in one deposit. It has no limit on the total of deposits. The credential stays private on Aztec. L1 sees an authorization that names a depositor, a recipient commitment, a cap and a deadline, and no identity.

## Parts

| Part                    | Where                           | Role                                                                                                                     |
| ----------------------- | ------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| Credentials contract    | Aztec                           | Gives private credentials to accounts, and tells another contract if an account holds one through a given time           |
| `DepositAuth`           | Aztec                           | Holds the public tiers and their limits for each portal, and sends an authorization for a credential holder              |
| `VerifiedOxidePortal`   | L1                              | Checks an authorization, takes the deposit, and has the exits of `OxidePortal`                                           |
| `VerifiedPortalFactory` | L1                              | Deploys a verified portal at an address that commits to its `DepositAuth`                                                |
| `MessageRootLib`        | L1 library                      | Finds the root for an L2 to L1 message and checks that the message is in it. It does not consume the message             |
| `AuthorizationLib`      | L1 library, mirrored in TS/Noir | Encodes the authorization message                                                                                        |
| Verified L2 token       | Aztec                           | An instance of the Oxide token whose address commits to the verified portal. It is a different token from the base token |

`DepositAuth` reaches the credentials contract only through one read, so a different credentials contract needs no change to `DepositAuth` or to the portal.

## Authorization message

An authorization is one L2 to L1 message from `DepositAuth` to one verified portal.

| Field                 | Set by                                                | Checked on L1 as                            |
| --------------------- | ----------------------------------------------------- | ------------------------------------------- |
| `depositor`           | The wallet: the L1 address that deposits              | The caller of the portal, never an argument |
| `recipientCommitment` | `DepositAuth`, from a salt and the user's own account | The recipient that the caller passes        |
| `maxAmount`           | `DepositAuth`: the limit of a tier at this portal     | `amount <= maxAmount`                       |
| `deadline`            | The wallet, at most the expiry of the credential      | `block.timestamp <= deadline`               |

- The portal is the recipient of the message. The leaf also holds the L1 chain ID and the rollup version. Thus an authorization is valid for one portal on one network.
- The message has no nonce and the portal does not consume it. A depositor can use one authorization for many deposits until the deadline.
- The cap applies to each deposit. There is no limit on the total.
- L1 sees the recipient commitment of each deposit. Thus L1 can link all deposits that have the same recipient commitment, whether they use one authorization or many. To prevent a link between deposits, the wallet uses a new salt for each deposit. A new salt gives a new recipient commitment, so each deposit needs a new authorization. For example, each new SIPA has a new salt and needs its own authorization.
- The message names the depositor, so no other L1 address can use the authorization. Thus a user gets no deposit through the verified portal from an L1 address that the user did not select.

## How a user gets an authorization

1. The owner of `DepositAuth` adds tiers. A tier names one policy of one credentials contract. For each tier and portal, the owner sets one limit. A tier or a limit cannot be changed or removed.
2. The user gets a credential from the credentials contract.
3. The user's wallet calls `DepositAuth` with the portal, the depositor, a salt, a tier and a deadline. `DepositAuth` asks the credentials contract if the user holds a credential through the deadline, and then sends the message.

`DepositAuth` does not check the caller. This is safe because the recipient commitment comes from the account whose credential is read, so the deposit can only go to that account, and because only a wallet that holds the notes of that account can prove the call. A fee-paying contract can thus send the call for the user.

The tier in the call selects an amount. It can be any tier whose limit at the portal is not more than the limit of the tier that the user holds. A wallet selects the lowest tier that covers the deposit, so that the cap on L1 shows no more than the amount shows.

## How a depositor authorizes a deposit

The depositor makes two calls in one L1 transaction:

1. It calls `authorizeDeposit` with the authorization and a witness. The portal builds the expected message from its caller, the recipient commitment, the cap and the deadline, and checks that the message is in a root. Then it keeps the cap for that caller and recipient until the transaction ends.
2. It deposits. The portal accepts an amount up to the kept cap.

- A deposit that has no authorization from the same transaction fails. Thus a depositor is a contract, or an account that sends both calls as one batch.
- An authorization for a different depositor or a different recipient gives a different message, and the check fails. The portal needs no other check of the depositor or the recipient.
- The portal writes nothing to storage for an authorization.

## Which root proves the message

Aztec puts each L2 to L1 message in a tree. L1 holds the root of that tree in two places, and the witness says which one to read.

| Source                           | When                                           | The portal refuses when                                                                                               |
| -------------------------------- | ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| The checkpoint log of the rollup | From the time the checkpoint is proposed on L1 | The checkpoint is at or below the proven tip, a prune is due, or the epoch of the checkpoint has an open escape hatch |
| The Outbox                       | From the time the epoch is proven              | No proof has set the root                                                                                             |

- The log record of a checkpoint holds the root of its epoch through that checkpoint. This is the same value that the Outbox gets when a proof ends at that checkpoint. One path thus proves the message against the two sources.
- The log is a ring. After a prune or an invalidation, the record of a removed checkpoint can become readable again under an older checkpoint number. Each such number is at or below the proven tip. This is why the portal reads the log only above the proven tip.
- If the proven tip moves past the checkpoint before a log witness is used, the portal refuses it, and the depositor builds an Outbox witness.

## Deposit

- The portal checks the full amount against the kept cap. Then it sends the amount to Aztec in parts. Each part is at most the note cap of the portal, which is the maximum note amount of the L2 token. A deposit has at most 16 parts.
- Each part is one deposit message with its own `Deposit` event, and the portal records each one as the base portal does. Thus each part is one whole note for the user, and each part can be refunded after a freeze.
- The exits keep the note cap as their limit for each transaction. An authorization does not increase an exit limit.

## Trust

- An authorization lets funds in. It cannot move funds out. Each exit needs a proven root and the TEE signature, as in the base portal.
- A checkpoint in the log is not proven. At propose time L1 checks only the signature of the proposer. A proposer can thus put a false authorization in a checkpoint. The network then removes that checkpoint and slashes the proposer, but a deposit that used it stays in the portal.
- The result of such a false authorization is a deposit from a depositor that has no credential. The proposer sets the maximum amount of a false authorization, so the limit of a tier does not apply. Each such deposit is at most the limit of the portal for one deposit: 16 parts of the note cap. The portal has no total limit that stops many such deposits.
- An escape-hatch epoch has no committee, so the portal reads its checkpoints only after they are proven.
- The credentials contract decides who gets a credential. The portal and `DepositAuth` trust its answer.
- The deployer of the credentials contract sets the domain of the proofs that it accepts, and if it accepts proofs of zkPassport's mock documents. Only a test environment accepts mock documents.
- On the Aztec testnet and mainnet, the credentials contract checks proofs against zkPassport's registry, and the deployer cannot set a different registry. In tests and on a local network, the deployer sets the registry.

## Limits of this version

- `VerifiedOxidePortal` has its own copy of the exits of `OxidePortal`, because a change to the bytecode of the base portal is a new contract generation. A fix to an exit must go into the two contracts.
- The deployment pipeline does not deploy verified portals.
- A verified portal has no deposit subsidy.
