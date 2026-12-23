# Verified deposits

An Oxide portal takes two kinds of deposit through one `deposit` function. A deposit with no authorization uses the deposit limits of the portal: see [oxide.md](./oxide.md#deposit). A verified deposit is an authorized deposit: it comes from a depositor that holds an authorization from Aztec. This document describes the authorization, how the portal checks it, and what the check trusts. The two kinds of deposit have the same exits.

## Contents

- [Why](#why)
- [Parts](#parts)
- [Credentials](#credentials)
- [Authorization message](#authorization-message)
- [How a user gets an authorization](#how-a-user-gets-an-authorization)
- [How a depositor authorizes a deposit](#how-a-depositor-authorizes-a-deposit)
- [Which root proves the message](#which-root-proves-the-message)
- [Deposit](#deposit)
- [Trust](#trust)
- [Limits of this version](#limits-of-this-version)

## Why

The portal limits each deposit with no authorization, and its bucket limits the total of these deposits, for every depositor alike. An authorization replaces these limits with a cap for each deposit, so that a user who holds a credential on Aztec can deposit more in one deposit. An authorized deposit does not use the bucket, so it does not decrease what other depositors can deposit. There is no limit on the total of authorized deposits. The credential stays private on Aztec. L1 sees an authorization that names a depositor, a recipient commitment, a cap and a deadline, and no identity.

One portal and one L2 token take the two kinds of deposit. On Aztec, the two kinds are notes of one token. Thus a transfer or a withdrawal does not show which kind of deposit the funds came from.

## Parts

| Part                 | Where                           | Role                                                                                                                                    |
| -------------------- | ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| Credentials contract | Aztec                           | Holds policies, gives private credentials to accounts, and tells another contract if an account holds one through a given time          |
| Policy evaluator     | Aztec                           | Checks a zkPassport proof against the requirements of a policy                                                                          |
| `DepositAuth`        | Aztec                           | Holds the public tiers and their limits for each portal, and sends an authorization for a credential holder                             |
| `OxidePortal`        | L1                              | Takes deposits with and without an authorization. It accepts only the authorizations of the `DepositAuth` that its `DEPOSIT_AUTH` names |
| `PortalFactory`      | L1                              | Deploys a portal at an address that commits to its `DEPOSIT_AUTH`                                                                       |
| `MessageRootLib`     | L1 library                      | Finds the root for an L2 to L1 message and checks that the message is in it. It does not consume the message                            |
| `AuthorizationLib`   | L1 library, mirrored in TS/Noir | Encodes the authorization message                                                                                                       |

`DepositAuth` reaches the credentials contract only through one read, so a different credentials contract needs no change to `DepositAuth` or to the portal.

## Credentials

The credentials contract and the policy evaluator have the same roles as `ZKPassportCredentials` and its evaluator on Ethereum. Any app can use them. `DepositAuth` is one app.

- Anyone can create a policy. The creator is its owner. A policy fixes what a proof must show, how long a credential lasts, and if one passport can give a credential to only one account. Each policy pins the evaluator that checks its proofs.
- A credential is a private note. Only the wallet that has the keys of the account can prove that the account holds it.
- With the one-account rule, a passport stays with one account for good, as on Ethereum. The end of a credential does not release the passport.
- A person who gets a new account address cannot get a credential for the same policy there. This occurs after the loss of an account, and also when a wallet adds a passkey and thus moves the account to a new address. The person can still make ordinary deposits. TODO (ZKP-677): an account that adds a passkey must keep verified deposits, so a passport must be able to move to a new account before the launch.
- An app can add another policy for such persons. But each passport can use a policy that takes proofs, so each person can then use a second account.
- The one-account rule is for each policy. Thus one person can use a different account for each tier that names a different policy.
- A holder can renounce a credential. A transaction that the wallet made before then can still use the credential for at most one day.
- A policy can let its owner change its terms, issue credentials without a proof, or ban an account. The creator selects these powers when it creates the policy, and they cannot change. A ban ends each credential that the account holds for the policy, and an unban does not restore them.
- A private function reads past state. Thus a pause, a retired policy, a new domain or a ban has an effect after one day.

## Authorization message

An authorization is one L2 to L1 message from `DepositAuth` to one portal.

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
- The message names the depositor, so no other L1 address can use the authorization. Thus a user gets no authorized deposit from an L1 address that the user did not select.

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

- A deposit that has no authorization from the same transaction is a deposit with no authorization: it is at most the note cap, and it uses the bucket. It does not fail because the authorization is missing. Thus an account that sends the two calls as two transactions makes a deposit with no authorization. To make an authorized deposit, the depositor is a contract, or an account that sends both calls as one batch.
- The portal keeps the cap for one caller and one recipient. A deposit by another caller, or to another recipient, is a deposit with no authorization.
- An amount above the kept cap fails. The portal does not use the bucket for it.
- The kept cap stays until the transaction ends, and a deposit does not clear it. Thus the depositor can make more than one deposit with it in the same transaction. A second authorization for the same caller and recipient replaces the first.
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

- An authorized deposit does not read or change the bucket. Thus it passes when the bucket is empty.
- The portal checks the full amount against the kept cap. Then it sends the amount to Aztec in parts. Each part is at most the note cap of the portal, which is the maximum note amount of the L2 token.
- Each part is one deposit message with its own `Deposit` event, and the portal records each part as it records a deposit with no authorization. Thus each part is one whole note for the user, and each part can be refunded after a freeze.
- `deposit` returns the key and the index of the first part, and the full amount. A client reads the `Deposit` event of each part to record the parts.
- The exits keep the note cap as their limit for each transaction. An authorization does not increase an exit limit.

## Trust

- `DEPOSIT_AUTH` is set when the portal is deployed, and it cannot change. A portal with a zero `DEPOSIT_AUTH` takes no authorized deposit, and `authorizeDeposit` fails. Such a portal can take authorized deposits only after a migration to a new portal.
- An authorization lets funds in. It cannot move funds out. Each exit needs a proven root and the TEE signature.
- A checkpoint in the log is not proven. At propose time L1 checks only the signature of the proposer. A proposer can thus put a false authorization in a checkpoint. The network then removes that checkpoint and slashes the proposer, but a deposit that used it stays in the portal.
- The result of such a false authorization is a deposit from a depositor that has no credential. The proposer sets the maximum amount of a false authorization, so the limit of a tier does not apply. The portal does not limit the amount of one such deposit or the total of many. The bucket does not limit them.
- This risk applies to each portal with a non-zero `DEPOSIT_AUTH` from the day that it is deployed. It also applies when `DepositAuth` has no limit for the portal.
- A proposer can put any leaf in a checkpoint, also a leaf whose sender is zero. Thus a portal with a zero `DEPOSIT_AUTH` refuses each authorization before it checks the message, so that a log witness for such a leaf cannot pass.
- An escape-hatch epoch has no committee, so the portal reads its checkpoints only after they are proven.
- The credentials contract decides who gets a credential. The portal and `DepositAuth` trust its answer.
- The admin of the credentials contract can pause new credentials, change the domain of the proofs that it accepts, and set the evaluator of new policies. The admin cannot change a policy or give a credential. A passport has another identifier in a new domain, so it can then go to another account.
- The owner of a policy can retire it, which stops new credentials. The policies of the tiers give their owner no other power. For Oxide, the L2 deployer account is the admin and the owner.
- The deployer of the evaluator sets if it accepts proofs of zkPassport's mock documents. Only a test environment accepts them.
- On the Aztec testnet and mainnet, the evaluator checks proofs against zkPassport's registry, and the deployer cannot set a different registry. In tests and on a local network, the deployer sets the registry.

## Limits of this version

- An authorized deposit has no deposit subsidy.
