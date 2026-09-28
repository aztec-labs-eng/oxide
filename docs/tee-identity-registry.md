# Package 5: lease-based TEE identity registry

**Choice:** DynamoDB leases. This is a first-fleet implementation; no table or router has been deployed. Cloud Map's health view can remove an unhealthy host, but it does not carry an authoritative per-identity lease and drain deadline. A failed discovery poll in the old router retained the last successful view indefinitely and pinned requests could resolve unhealthy entries. The DynamoDB model makes expiry a property of each record and bounds the age of every router snapshot.

## Record and ownership

The platform table has partition key `TeeAddress` (lowercase `0x` address). The registrar writes `InstanceId`, `BootGeneration` (the host's `/run/oxide/enclave.json` generation), `ReleaseId`, private `Ip`, `Port`, `Status` (`READY` or `DRAINING`), `LeaseExpiresAt` (Unix milliseconds), optional `DrainDeadlineAt` (Unix milliseconds), and `ExpiresAt` (Unix seconds for DynamoDB cleanup). The router filters expiry itself: DynamoDB TTL deletion is asynchronous, so a TTL-visible row is never evidence of liveness. [AWS TTL documentation](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/ttl-expired-items.html).

Only the registrar role gets `PutItem`, `UpdateItem`, and `DeleteItem`. The router gets `Scan`; parent hosts get no table permission. The registrar's `RegistryWriter` operations are conditional on the exact instance and boot generation. A failed probe or detected restart must revoke the old identity before a replacement is admitted. If revocation fails, its old lease still expires. A replacement at the same IP gets a separate TEE address and must never inherit the old identity's record.

The standalone package 4 worker currently emits an `admitted` decision after on-chain and sealed readiness checks. Its supervisor can import `RegistryWriter` from `@oxide/tee-router/registry-writer` and call `admit` only for that decision. It must obtain and compare the host boot generation before admission and every renewal. The current private `/rpc` response does not expose the host's `/run/oxide/enclave.json` generation, so session 4's integration needs a trusted private read path or a registrar-owned generation journal before it can use this field. Every renewal requires a new sealed liveness probe. A probe failure calls `revoke`; a lost registrar leaves the lease to expire. The worker must not use `/health` as proof. The integration is left at this writer interface while session 4 owns the registrar files. A production service also needs event delivery for launch, restart, and termination, plus a single active supervisor per host.

## Routing and failure behavior

The router polls the complete table with consistent `Scan` pages. A failed page never publishes a partial view. DynamoDB's consistent scan is consistent per item, not a table snapshot, so duplicate identities observed across pages are dropped for that poll. [AWS Scan API](https://docs.aws.amazon.com/amazondynamodb/latest/APIReference/API_Scan.html). Request handling checks the local clock on every call:

| Situation | New unpinned request | Pinned request |
| --- | --- | --- |
| `READY`, live lease, fresh view | Eligible | Exact identity only |
| `DRAINING`, live lease and drain deadline, fresh view | Excluded | Exact identity only |
| Expired lease or drain deadline | Excluded | `tee-unknown` |
| View older than `MAX_VIEW_AGE_MS` | `no-tee-routable` | `no-tee-routable` |

The router's default poll interval is 10 seconds and maximum view age is 25 seconds. `RegistryWriter` accepts leases from 5 to 300 seconds; a 30 second lease with renewal after each successful 10 second probe is a starting experiment, not a production capacity setting. Drain can last 1 to 3600 seconds, but pinned calls still require continuously renewed leases. The first host run should measure probe time, registration time, restart detection, DynamoDB scan duration, and normal request duration before these values are selected. Host termination must wait at least the drain deadline plus the router's view bound, and the host must remain live throughout that interval.

There is a bounded race between a host restart or revocation and the router's next successful scan. In that window the router may attempt the old private socket; the new enclave cannot decrypt a request sealed to the old key, but the router cannot prove the host's current identity from a cached table row. The host proxy should enforce the expected identity before forwarding if the deployment requires immediate rejection on restart. Until that guard exists, keep the lease and view bounds short and treat a wrong-key response as a failed request requiring a fresh attestation.

## Configuration and verification

`OXIDE_ROUTER_REGISTRY_TABLE` names the platform table. `OXIDE_ROUTER_DISCOVERY_INTERVAL_MS` and `OXIDE_ROUTER_MAX_VIEW_AGE_MS` set the poll and view bounds. The existing `OXIDE_ROUTER_IP_BUDGET_TABLE` and SSM budget parameter remain separate. The platform exposes the registry table name and the reader/writer IAM policy ARNs for the later router and registrar runtimes. Its service subnet has a DynamoDB gateway endpoint; there is no registry egress from the host subnet.

`yarn workspace @oxide/telemetry build`, `yarn workspace @oxide/tee-router build`, and `yarn workspace @oxide/tee-router test` run the fake-clock cases for dead enclave expiry, restart at one IP, missed polls, and draining. `terraform fmt -check -recursive` and `terraform validate` check the platform root. A live DynamoDB fault test and the two-host fleet edge remain deployment verification steps.
