# Etherplan 0.0.5-beta AWS backend test with Oxide release specs

Tested on 2026-09-27 with the five checked-in Etherplan release projects, Aztec
5.2.0's disposable local L1 chain 31337, and the `aztec-ci` AWS profile in
`eu-west-2`. Each project had its own deployment scope in one temporary
DynamoDB table and stored its plans in one temporary versioned, KMS-encrypted
S3 bucket. The test reused one temporary symmetric KMS key. The release specs
were not edited; downstream projects received live address and code-hash
overrides from the preceding verified releases. The Portal initialization was
a test-only L1 call with a dummy L2 address, as in the local stress test.

## Full release sequence

| Project | First remote plan | Result |
| --- | --- | --- |
| Core | 11 deployments, 2 reused externals | Applied, verified, all reuse on repeat |
| L1 operations | 1 deployment | Applied, verified, all reuse on repeat |
| Stealth deposit | 2 deployments, 1 owner call, 2 reused dependencies | Applied, verified, all reuse on repeat |
| Name registration | 6 deployments, 3 owner calls, 4 reused dependencies | Applied, verified, all reuse on repeat |
| Resolver | 4 deployments, 2 reused dependencies | Applied, verified, all reuse on repeat |

For all five scopes, fresh processes read remote state for `verify` and the
repeat plan. A later verification after the scenario tests still passed for
every project. The backend audit validated each journal's hash chain and head,
recovered all 28 baseline signed transactions through KMS, and matched their
bytes to the recorded transaction hashes. Their S3 plans were versioned and
encrypted with the test KMS key. No local Etherplan state was used for these
commands.

## Change and failure scenarios

| Scenario against remote state | Observed result |
| --- | --- |
| Core chain ID changed to 1 | Planning rejected chain 31337 versus 1. |
| Core underlying-token code hash changed to zero | External, funder, Portal, and withdrawal executor conflicted. |
| Core rate changed from 1,000,000 to 1,000,001 | A new Portal and withdrawal executor were planned; no mutation was applied. |
| Saved core repeat plan applied with the changed rate | `stale-spec` stopped apply before signing. |
| L1 operations salt changed in the same scope | Existing executor conflicted. |
| Stealth Portal code hash changed to zero | Portal external, DepositSIPA, and blessing call conflicted. |
| Resolver NameRegistry code hash changed to zero | Registry and Resolver conflicted. |

The read-only scenarios made no signer calls. They did not change the verified
remote state of any baseline release.

## Actual-spec crash recovery

A second remote scope used the checked-in L1 operations spec with a different
executor salt. Its plan predicted a distinct address. The first apply signed
once, persisted the encrypted transaction and a `broadcast-attempt` record,
then reached a test RPC proxy that held `eth_sendRawTransaction`. The chain had
no receipt for that hash. The runner was killed with `SIGKILL`, leaving its
lease active. An immediate replacement was blocked by that lease.

After lease expiry, a replacement process used a signer module with no private
key whose signing method would throw if called. It recovered the signed bytes
from the remote journal, broadcast the exact transaction hash held by the
proxy, and verified the deployed executor. The replacement never called its
signer. The alternate scope replanned as all reuse; the original L1 operations
scope retained its different executor address and verified independently. The
recovery scope's journal ended at `verified` and both leases were released.

Across the six scopes, 29 signed transactions were encrypted in remote
journals. Every signed record decrypted to bytes matching its stored
transaction hash. The test results and command output are in ignored
`.context/etherplan-remote-578b26d2a80/actual-specs/` in this workspace.

## Cleanup and boundary

The test S3 bucket and DynamoDB table were deleted, and the local Aztec,
Anvil, and proxy processes were stopped. AWS requires a seven-day KMS deletion
window; the reused test key is scheduled for deletion at
2026-10-04 12:33:17 UTC.

This qualifies the AWS backend with the actual Oxide release specs on a
disposable chain. It does not exercise the current deployment helper or GitHub
Actions workflow with `--backend`, a production signing service or KMS
transaction signer, a production confirmation depth, real finality or reorgs,
or an L2 token bound to the test Portal. Those remain workflow and network
qualification steps before unattended production dispatch.
