# Deployment seeds

Deployable inputs live under `<environment>/bridges/<bridge ID>.json` and
`<environment>/name-cores/<name-core ID>.json`. IDs are lowercase DNS labels
of at most 32 characters; the directory supplies the environment. Copy `example.json`
to the chosen ID filename and review its values before deploying. The dev and
prod bridge directories also contain `sky-example.json`, an incomplete Sky bridge
template. Fill its pending values and save it as `<bridge ID>.json`. The
deployment workflows validate the selected document before applying anything.

Bridge documents contain `deployment`, `policies`, and `token`. Only the
canonical `deployment` object is published to the catalog and hashed as the
bridge seed. `deployment.rollupVersion` chooses the bridge's L2: a rollup version
the environment's Aztec Registry knows. The bridge deployment reads its rollup,
Inbox and Outbox from the Registry. Policy and token metadata can change without changing that hash.
For a plain bridge on chain ID 1, provide the pinned ETH/USD feed address and
code hash in `withdrawalPriceFeedAddress` and `withdrawalPriceFeedCodeHash` even
when `withdrawalSubsidyEnabled` is false; the DAI FPC funder uses that feed.

Name-core documents contain one `deployment` object with five string values:
`depositFee`, `registrationMin`, `registrationFee`, `registrationDepositFee`, and
`metadataUpdateFee`. The fees are constructor
inputs, so changing one deploys a new contract under the same name-core ID and
repoints the registry to it. The addresses come from elsewhere:

- `owner` is the environment's `NAME_OWNER` deployment setting, which falls back
  to `PORTAL_OWNER`. Its keystore, `NAME_OWNER_KEYSTORE`, falls back to the
  Portal owner keystore and must open to the same address. The accounts, name-core
  and resolver operator of an environment share this owner.
- `initialBeneficiary` is the first bridge's FPC funder, from the bridge receipt,
  so registration fees become ClaimFPC funding. Later bridges' funders are added
  as beneficiaries.

A new SIPA implementation for the same bridge (new code, or a change to
`depositFee`, `registrationDepositFee` or `metadataUpdateFee`) needs a new
SIPAFactory, because blessings are write-once per Portal and intent. The deployer
does this on its own: when the first plan finds a bless slot holding the
implementation the current receipt recorded, it raises the name-core's
`sipaFactoryGeneration`, which moves the factory. The contracts that take the
factory's address (DepositSubsidy, RegistrationController, Resolver) redeploy and
the registry repoints to them. SIPAs created by the old factory, of every intent,
are no longer recognised.

`local/name-cores/example.json` mirrors the local rehearsal inputs. The dev
example uses the fees of the live staging v12 deployment on Sepolia.
