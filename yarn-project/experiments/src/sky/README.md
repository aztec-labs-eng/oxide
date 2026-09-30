# Sky savings

The Sky savings deployment lets a zk.money user stake zkDAI to earn the Sky Savings Rate, and unstake it back to zkDAI. DAI stays the token of every relayer payout, and no core contract changes.

## Contents

- [Goal](#goal)
- [Design](#design)
- [Stake](#stake)
- [Unstake](#unstake)
- [The Sky withdrawal executor](#the-sky-withdrawal-executor)
- [The escrow](#the-escrow)
- [Failure and recovery](#failure-and-recovery)
- [Cuts and caps](#cuts-and-caps)
- [Relayer](#relayer)
- [L1 observer](#l1-observer)
- [Provers](#provers)
- [Gas and fees](#gas-and-fees)
- [Known limitations and risks](#known-limitations-and-risks)
- [Why not the alternatives](#why-not-the-alternatives)

## Goal

A user who holds zkDAI can move it into zk-sUSDS and back with one action in the app. zk-sUSDS notes are shares of the Sky savings vault. Sky pays the savings rate into the share price, so the DAI value of a note increases and the user does nothing to accrue it.

The design has these constraints:

- The core contracts do not change. The sUSDS portal is an unmodified `OxidePortal`.
- The relayer is paid in DAI on every path, so no relayer module needs a share-price adapter. The prover path is the one exception, see [Provers](#provers).
- A stake or an unstake shows in the app as one move from one token to the other. It does not show as a withdrawal followed by a separate deposit.
- A failed move never locks the user's funds. The user can always complete the move later, or recover the funds on L1 with a signature.

## Design

The deployment is an ordinary managed deployment whose portal holds sUSDS, and three contracts around it:

- The **sUSDS portal** is an unmodified `OxidePortal` whose underlying is sUSDS and which takes no FPC cut. Its L2 token is zk-sUSDS, and its balances are shares.
- **`SkyWithdrawalExecutor`** is the withdrawal executor of the sUSDS portal. It converts the shares of a withdrawal to DAI and pays in DAI, so its `ASSET()` is DAI.
- **`SkyEscrow`** is an escrow for one move, which a withdrawal pays into. It moves the DAI it holds into one of the two portals, for the user's L2 recipient. **`SkyEscrowFactory`** deploys and runs the escrows.

The withdrawal subsidy of the Sky executor is a standard withdrawal subsidy that pays DAI.

A move is two L1 operations that the user broadcasts in one L2 transaction, as a swap-on-withdraw does. The first operation completes the withdrawal into the escrow. The second operation runs the escrow, and it becomes ready as soon as the first one funds the escrow.

```mermaid
flowchart LR
    subgraph Stake
      A1["zkDAI burn"] -- "DAI portal withdrawal" --> P1["PlainWithdrawalExecutor"]
      P1 -- "DAI" --> E1["SkyEscrow (stake)"]
      E1 -- "DAI to sUSDS, deposit" --> S1["sUSDS portal"]
      S1 -- "zk-sUSDS" --> U1["User on L2"]
    end
    subgraph Unstake
      A2["zk-sUSDS burn"] -- "sUSDS portal withdrawal" --> X2["SkyWithdrawalExecutor"]
      X2 -- "sUSDS to DAI" --> E2["SkyEscrow (unstake)"]
      E2 -- "DAI deposit" --> D2["DAI portal"]
      D2 -- "zkDAI" --> U2["User on L2"]
    end
```

The user's L2 recipient commitment does not depend on the token, so the escrow can deposit into either portal for the same user.

The Sky deployment is added to an environment that already runs the DAI deployment. Relayers, the L1 observer and zk.money must support it before its manifest entry is published. The deployment runbook in the `deploy` folder gives the steps and these conditions.

## Stake

A stake moves zkDAI into zk-sUSDS.

The user burns zkDAI on the DAI deployment, as a normal withdrawal through its `PlainWithdrawalExecutor`. The recipient is the predicted address of a `SkyEscrow`, a one-per-move clone whose arguments commit to:

- the route (stake);
- the user's L2 recipient commitment;
- the user's recovery commitment;
- the tip for whoever runs the escrow;
- a nonce.

The same L2 transaction broadcasts two L1 operations for relayers. The first completes the DAI withdrawal and pays the DAI into the escrow's address. The DAI portal takes its FPC cut, and the relayer gets its tip and the DAI deployment's withdrawal subsidy, as for any withdrawal. The second calls `SkyEscrowFactory.deployAndExecute`. That deploys the escrow if needed, pays the escrow tip in DAI to the caller, converts the rest of the DAI through Sky's DAI-USDS converter and the sUSDS vault with Sky's referral code, and deposits the shares into the sUSDS portal for the user's recipient commitment. The user then claims zk-sUSDS on L2.

Both operations pay in DAI and use the DAI deployment's Broadcaster, so the relayer's DAI worker runs both. The relayer does not have to know about the sUSDS portal for a stake.

## Unstake

An unstake moves zk-sUSDS back into zkDAI.

The user burns zk-sUSDS on the sUSDS deployment, through `SkyWithdrawalExecutor`, to an unstake-route `SkyEscrow`. When the withdrawal completes, the executor:

- redeems the shares and converts them to DAI;
- pays the relayer tip in DAI;
- pays the rest to the escrow;
- claims the withdrawal subsidy, which also pays DAI.

The escrow's run then pays its tip and deposits the DAI into the DAI portal for the user's recipient commitment. The DAI portal takes its FPC cut. The user claims zkDAI on L2.

Both operations pay in DAI and use the sUSDS deployment's Broadcaster, so the relayer's Sky worker runs both.

The Sky executor also completes a withdrawal of zk-sUSDS to any L1 address in DAI. The app does not have to offer it.

## The Sky withdrawal executor

`SkyWithdrawalExecutor` is a drop-in replacement for the plain executor on the sUSDS portal. It reads the same user payload (recipient and relayer tip) and the same relayer payload (tip recipient and withdrawal subsidy), and it applies the same checks. The relayer and the app therefore build a Sky withdrawal in the same way as a plain withdrawal.

It takes no FPC cut. Only core portals take cuts, see [Cuts and caps](#cuts-and-caps).

The relayer tip is paid in DAI, so the tip must not be larger than the DAI amount. The app checks a tip against the share amount before it burns the note, and a share is never worth less than one DAI, so every tip that the app accepts can be paid.

A conversion that reverts, for example because Sky is paused, reverts the whole withdrawal. The portal then spends nothing: the withdrawal stays unclaimed, and it can complete in DAI when Sky works again.

**Settlement in shares.** When Sky does not work again, the recipient of a withdrawal can take the shares instead. The executor has a second entry point, `withdrawInShares`, through which the recipient completes the withdrawal itself. It then pays all the shares to the recipient, converts nothing, pays no tip and claims no subsidy. Nobody else can settle a withdrawal in shares:

- A recipient that is an L1 address calls the entry point itself.
- A recipient that is an escrow calls it through the escrow, with the owner's signature, see [The escrow](#the-escrow).

Only a withdrawal needs this entry point, because a withdrawal fixes its executor when the user burns the note. A refund names its executor when the user proves the refund, which is after the portal is frozen. A refund through the Sky executor converts to DAI, as a withdrawal does. A refund that should pay sUSDS, for example to move the funds into the sUSDS portal of the next generation, names a different executor, see [Known limitations and risks](#known-limitations-and-risks).

The executor converts only the shares of each withdrawal, so shares that somebody donates to the executor stay there.

## The escrow

`SkyEscrow` and `SkyEscrowFactory` are built on the same escrow bases as the swap escrow. The bases give the clone deployment, the run that only the factory can start, and the signed recovery.

The address of an escrow commits to all of its arguments. The withdrawal that pays the escrow therefore also commits to them, and nobody can change them after the burn. The factory can predict the address of an escrow, deploy it, and deploy and run it in one call. A run does nothing when the escrow holds nothing to move. An unstake escrow that holds only sUSDS from a settlement in shares still has something to move, so the factory runs it.

A run does this:

- **Stake route.** It pays the tip in DAI, converts the rest of the DAI to sUSDS with Sky's referral code, and deposits the shares into the sUSDS portal.
- **Unstake route.** If the escrow holds sUSDS from a settlement in shares, it first redeems the sUSDS to DAI. Then it pays the tip in DAI and deposits the rest into the DAI portal.

The app sets the escrow tip when it plans the move, from a quote of the gas of the run, as it does for a swap escrow. Whoever runs the escrow gets the tip. A relayer can name its own contract as the withdrawal subsidy of an unstake release, and that contract can run the escrow while the release pays the subsidy. The relayer then gets the release tip and the escrow tip in one transaction, which it can also get with two. The move completes with the same amounts, so the user loses nothing.

**The owner's signature.** The recovery commitment of an escrow is the same kind of commitment as the recovery commitment of a SIPA. The app derives it from the user's shared secret and the user's L1 account. The escrow accepts three requests that the owner signs:

- **Recover a token.** It sends the whole balance of one token to an address that the request names. The request is the same as the recovery of a swap escrow, so the app recovers a Sky escrow in the same way.
- **Recover ETH.** It sends the whole ETH balance to an address that the request names. The escrow cannot receive ETH through a call, but ETH can be forced into it.
- **Withdraw in shares.** It settles the unstake release that pays the escrow in shares, so the escrow holds the shares. The owner then recovers them, or a later run redeems them when Sky works again.

Anybody can submit a signed request. The escrow checks the signature of an ordinary account and of a contract account. Each request names the escrow, the chain, a nonce and a deadline, so a signature cannot be used on another escrow, on another chain or a second time. A signature for one kind of request cannot authorize another kind.

The requests are not EIP-712 typed data, so a wallet shows the user only a hash to sign. The recovery requests of a SIPA and of a swap escrow are the same, and the app already signs them.

## Failure and recovery

A move can stop at two points. In each case the funds stay where the user controls them.

**The release does not complete.** A release fails for the reasons that also stop a plain withdrawal, for example a checkpoint that is not proven yet. The release of an unstake also fails while Sky cannot convert. A failed release spends nothing, and the withdrawal has no deadline.

- While the cause lasts, the relayer retries the release. The relayer drops an operation that keeps failing, so after a long Sky pause the user submits the release when Sky works again. Anybody can submit a release.
- When Sky does not work again, the recipient settles the release in shares, see [The Sky withdrawal executor](#the-sky-withdrawal-executor). For an unstake, the owner signs a withdraw-in-shares request to the escrow, and then recovers the shares.

The release of a stake goes through the DAI deployment's plain executor, so Sky's state does not affect it.

**The escrow run does not complete.** The funds stay in the escrow. The causes are:

- Sky is paused, so the stake route cannot convert, or the unstake route cannot redeem the sUSDS from a settlement in shares;
- the destination portal is frozen, or its deposit caps are full;
- on the unstake route, the amount is not larger than the DAI portal's FPC cut;
- on the unstake route, somebody sends sUSDS to the escrow, even 1 wei, while Sky is paused. The run redeems every share that the escrow holds before it deposits, so the run waits for Sky although the DAI alone could move. The sender gains nothing, and the owner can still recover the funds.

Anybody can run an escrow, and a run that succeeds empties it, so anybody can run it again when the cause goes away, and gets the tip. The relayer stops a run that keeps failing, so the app watches the escrow as it watches a swap escrow. When the escrow stays funded and a simulated run fails, the app offers the user to run it or to recover the funds to an L1 address. When the escrow holds only sUSDS from a settlement in shares, the relayer does not run it, because the relayer waits for a DAI balance. The user then runs it or recovers it through the app.

A frozen portal does not unfreeze, so a move into a frozen portal always ends in a recovery.

## Cuts and caps

Only core portals take an FPC cut. The Sky executor and the escrow take none.

- A stake pays the DAI portal's withdrawal cut.
- An unstake pays the DAI portal's deposit cut, when the escrow deposits.
- The sUSDS portal takes no cut, so a withdrawal of zk-sUSDS to an L1 address pays no cut.

The caps follow the portals:

- A stake counts against the DAI portal's cap on the withdrawal, and against the sUSDS portal's caps on the deposit.
- An unstake counts against the sUSDS portal's cap on the withdrawal, and against the DAI portal's caps on the deposit.

The sUSDS portal's caps count shares, because an unmodified portal counts its own underlying. The share price only increases, so a share cap gets looser in DAI terms by about the savings rate each year.

## Relayer

The relayer has no Sky module. It runs one L1-operations worker for each manifest entry on its rollup, and the Sky entry is one of them. The relayer reads the manifest again from time to time, so it starts the Sky worker after the entry is published, with no new configuration.

A worker is paid in the `ASSET()` of its entry's withdrawal executor. On the Sky entry that is DAI, so the Sky worker is paid in DAI and accepts only operations that pay out in DAI. A sweep of a SIPA of the Sky deployment pays sUSDS, so the Sky worker skips it, see [Known limitations and risks](#known-limitations-and-risks). A prover is paid in the portal's own token, see [Provers](#provers).

Each worker runs the operations of its own Broadcaster, so a stake runs on the DAI worker and an unstake runs on the Sky worker. An escrow run is an ordinary L1 operation to the relayer: it simulates the run, checks the DAI payout against the gas cost, screens the addresses in the simulated logs, and submits it.

## L1 observer

The L1 observer publishes metrics for one token, the environment token, which is DAI. It ignores every manifest entry whose portal holds another token, so it reports the DAI deployment and ignores the Sky entry.

The DAI metrics and their alarms do not change. The observer does not report these parts of the Sky deployment:

- the escrows, the volumes of the sUSDS portal, and its frozen state;
- the deposit subsidy and the prover subsidy of the Sky deployment, which hold sUSDS;
- the withdrawal subsidy of the Sky deployment, which holds DAI. The operator watches its balance, because relayers lose the subsidy on unstakes when it is empty.

The FPC funder and the environment contracts are the same contracts that the DAI entry names, so they stay reported.

## Provers

Prover tips and the prover subsidy are in shares. The sUSDS portal pays a prover tip in its own underlying, and its prover subsidy pays sUSDS for the same reason.

**First-prover capture.** A portal credits the first prover of a checkpoint only when the transaction that submits the rollup proof also records the prover on that portal. The standard proof submitter does this for one portal. `MultiPortalProofSubmitter` does it for every portal in its list, so one submission of one rollup proof records the prover on the DAI portal and on the sUSDS portal. The owner manages the list, because each portal in it adds gas and can make an early submission fail. A proof that somebody submits straight to the rollup first is recorded on no portal, as with the standard submitter.

The Sky deployment registers the DAI portal and the sUSDS portal in its `MultiPortalProofSubmitter`. The submitter is not in the manifest entry. A prover node that should be recorded on both portals submits its proofs through it.

**Claiming the tips.** The app sets the prover tip of every withdrawal to zero, so the sUSDS portal holds no prover tips for now. The prover subsidy of the sUSDS portal still pays sUSDS for a first prover's claims. Tooling that claims sUSDS tips and prices them in shares comes with the first release of the app that lets a user pay a prover tip.

## Gas and fees

A move costs two L1 transactions: the release and the escrow run.

- The release of a stake is a plain DAI withdrawal. The release of an unstake adds the vault redeem and the USDS-to-DAI conversion.
- The escrow run adds a clone deploy, the tip, the conversion on the stake route, and a portal deposit.

A fork test measures each of these against the real Sky contracts on mainnet. It also checks that the mainnet addresses that the deployment uses are the DAI, USDS, sUSDS and converter contracts. The unit tests measure the same paths on mocks, which do less work than the real Sky contracts, so their numbers are lower bounds.

The relayer is paid for each transaction on its own:

- The release pays the relayer tip and a withdrawal subsidy. The withdrawal subsidy prices a withdrawal with a fixed gas model that is sized for a plain executor, so it does not cover the Sky conversion. The app therefore quotes a larger relayer tip for an unstake, from the fork test's numbers, so that the tip and the subsidy together cover the release.
- The escrow run pays the escrow tip, which the app quotes when it plans the move.

## Known limitations and risks

- **Balances on L2 are shares.** The zk-sUSDS token, the sUSDS portal's caps and the prover tips count shares. The app converts a share balance to a DAI value for display.
- **A move takes two L1 transactions.** The escrow run is ready as soon as the release lands, but a relayer can wait when the escrow tip does not cover the gas.
- **A Sky pause delays moves.** The release of an unstake, and a withdrawal to an L1 address, wait until Sky works again, and the user may have to submit the release after a long pause. A stake waits in the escrow. When Sky does not work again, the recipient settles in shares and the funds come out as sUSDS, which needs the owner's signature and a submitter with ETH.
- **The sUSDS portal takes no cut.** A user can deposit sUSDS straight into it, or withdraw through an executor of the user's own choice, and fund no FPC. The app and the relayer do not use either path.
- **No executor pays sUSDS yet.** A plain withdrawal executor of the sUSDS portal pays the recipient and the tip in shares. It is not part of this deployment. The operator deploys one when it is needed: for refunds from a frozen sUSDS portal whose funds move to the next generation in sUSDS, and for users who want to withdraw sUSDS to L1. It is not the executor of the manifest entry, so relayers do not complete withdrawals through it, and it cannot claim the withdrawal subsidy. Its users submit their withdrawals and refunds themselves.
- **The SIPAs of the Sky deployment are not usable.** The deploy pipeline builds deposit, registration and metadata-update SIPAs for every deployment, so the Sky deployment has SIPAs for the sUSDS portal. The app must not offer their addresses. A sweep of one pays sUSDS, and the relayer's Sky worker accepts only DAI, so relayers do not sweep them.
- **Prover tips are sUSDS.** The app sets them to zero for now, see [Provers](#provers).
- **Sky governance controls the Sky contracts.** sUSDS is an upgradeable contract, and Sky governance can pause the vault or the DAI-USDS conversion, or shut them down. The deployment trusts Sky governance with the value of the shares, as every holder of sUSDS does, and it assumes that the converter changes DAI and USDS one to one. A pause or a shutdown delays moves and can end in a settlement in shares, see [Failure and recovery](#failure-and-recovery).
- **Only the fork test checks the Sky addresses.** The deployment command and the fork test each hold a copy of the mainnet Sky addresses. Keep the two copies the same.

## Why not the alternatives

- **SIPAs for both moves.** A withdrawal to a deposit SIPA of the other portal, and a sweep, gives the same two transactions. The app then shows the second half of the move as a new deposit, and the stake needs a DAI entry point in front of the sUSDS portal and a deposit subsidy calibrated for the Sky conversion.
- **Executors that deposit into the other portal directly.** They save the second transaction, but the user payload must carry the L2 recipient commitment and a recovery commitment. The relayer can rebuild only the plain payload (recipient and relayer tip) from the data that L2 publishes, so the relayer could not complete these withdrawals.
- **A plain sUSDS portal on the existing mechanisms.** The fees, the tips and the subsidies are then in sUSDS, so every price-aware contract and the relayer need a share-price adapter.
- **A per-user yield escrow on L1.** It holds sUSDS for one user, which leaks the user's position and links the user's L1 address to it.
