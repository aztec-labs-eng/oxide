# Deployment seeds

Deployable inputs live under `<environment>/bridges/<bridge ID>.json` and
`<environment>/namestacks/<name stack ID>.json`. IDs use 1–4 lowercase letters
followed by `-vN`; the directory supplies the environment. Copy `example.json`
to the chosen ID filename and review its values before deploying. The dev and
prod bridge directories also contain `sky-example.json`, an incomplete Sky bridge
template. Fill its pending values and save it as `<bridge ID>.json`. The
deployment workflows validate the selected document before applying anything.

Bridge documents contain `deployment`, `policies`, and `token`. Only the
canonical `deployment` object is published to the catalog and hashed as the
bridge seed. Policy and token metadata can change without changing that hash.
For a plain bridge on chain ID 1, provide the pinned ETH/USD feed address and
code hash in `withdrawalPriceFeedAddress` and `withdrawalPriceFeedCodeHash` even
when `withdrawalSubsidyEnabled` is false; the DAI FPC funder uses that feed.

Name-stack documents contain one `deployment` object with seven string values:
`owner`, `domainOwner`, `depositFee`, `registrationMin`, `registrationFee`,
`registrationDepositFee`, and `metadataUpdateFee`. Registration fees go to the
bridge's FPC funder, which turns them into ClaimFPC funding; the workflow takes
its address from the bridge receipt and records it as `initialBeneficiary`. The
workflow hashes the parsed deployment values, records the hash and choices in
the provisioned receipt, and generates temporary Etherplan variables for the
three contract projects. Portal, token, Registry, OperationExecutor, and
Broadcaster data come from verified receipts. AccountFactory creation-proof
pins are computed during provision. The choices are part of the name stack's
anchor, so changing a choice requires a new name-stack ID.

`local/namestacks/example.json` mirrors the local rehearsal inputs. The dev example
uses the dev owner key `0x8fBe…701A` as owner and domain owner, with fees from
the live staging v12 deployment on Sepolia. The domain owner signs name-claim authorizations, so dev smoke registration needs
its key. The deployment signer and owner key come from SSM deployment inputs
and must correspond to the seed's owner address.
