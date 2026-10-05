# Deployment seeds

Deployable inputs live under `<environment>/bridges/<bridge ID>.json` and
`<environment>/namestacks/<name stack ID>.json`. IDs are lowercase DNS labels
of at most 32 characters; the directory supplies the environment. Copy `example.json`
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

Name-stack documents contain one `deployment` object with five string values:
`depositFee`, `registrationMin`, `registrationFee`, `registrationDepositFee`, and
`metadataUpdateFee`. The addresses come from elsewhere:

- `owner` is the name stack's `NAME_STACK_OWNER` deployment setting, which falls
  back to `PORTAL_OWNER`. Its keystore, `NAME_STACK_OWNER_KEYSTORE`, falls back to
  the Portal owner keystore and must open to the same address.
- `domainOwner` is the owner. The pipeline signs name-claim approvals with the
  owner keystore. The owner can move the role later with `updateDomainOwner`.
- `initialBeneficiary` is the bridge's FPC funder, from the bridge receipt, so
  registration fees become ClaimFPC funding.

The workflow hashes the seed, records the hash and the resolved choices in the
provisioned receipt, and generates temporary Etherplan variables for the three
contract projects. Portal, token, Registry, OperationExecutor, and Broadcaster
data come from verified receipts. AccountFactory creation-proof pins are
computed during provision. The choices are part of the name stack's anchor, so
changing a fee or the owner requires a new name-stack ID.

`local/namestacks/example.json` mirrors the local rehearsal inputs. The dev
example uses the fees of the live staging v12 deployment on Sepolia.
