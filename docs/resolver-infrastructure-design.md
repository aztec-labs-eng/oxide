# Resolver runtime infrastructure design

> Historical plan: its dedicated-VPC design is superseded by the greenfield [shared network](../infra/root/NETWORK.md).

Status: proposed AWS dev-environment design, 2026-09-26. The concrete resource and apply plan is in [resolver Terraform implementation plan](resolver-terraform-plan.md). This follows the [local resolver contract release](resolver-deployment.md). The current L1 chain 31337 and Aztec node are running on a developer machine; their addresses are rehearsal inputs, not reachable AWS deployment inputs. Provision this stack against a persistent network with reviewed contract addresses and reachable L1/Aztec RPC endpoints.

## Runtime boundary

```mermaid
flowchart LR
  Wallet[Wallet CCIP client] --> Edge[CloudFront + WAF]
  Edge --> API[HTTP API]
  API --> Gateway[Resolver gateway Lambda fleet]
  Gateway --> Cache[Valkey rate limiter]
  Gateway --> Proxy[RDS Proxy]
  Proxy --> PG[(Postgres)]
  Gateway --> L1[L1 RPC]
  Watcher[Single watcher on EC2] --> Proxy
  Watcher --> L1
  Watcher --> Aztec[Aztec node]
  Watcher --> Disk[(Local EBS SQLite index)]
  Watcher --> SDN[Sanctions list]
```

The [service](../yarn-project/resolver-service/src/config.ts) already has `gateway` and `watcher` modes. The gateway allocates a nonce, reads the name and operator record, proves the pinned circuit, stores the predicted SIPA, and returns the CCIP response. The watcher scans deposit-token transfers, screens funders, and broadcasts funded SIPAs on L2. Both use the same Postgres records and watcher heartbeat. The gateway refuses resolves when the watcher heartbeat is stale; its rate limiter refuses them when Valkey is unavailable. The watcher is one active process because its read/broadcast/state-flip sequence has no distributed lease.

## Proposed AWS stack

| Component | Placement and responsibility | Initial choice |
| --- | --- | --- |
| Network | Create a dedicated resolver VPC across two AZs, with public NAT subnets, private service subnets for Lambda and the watcher, and isolated data subnets for RDS and Valkey. Keep its Terraform state and IAM separate from TEE. | One NAT gateway is the initial dev egress path; both private service subnets use it. The data subnets have no internet route. No peering is required while L1/Aztec endpoints are publicly reachable over HTTPS. |
| Public gateway | CloudFront/WAF → API Gateway HTTP API → VPC Lambda container. The existing [Dockerfile](../yarn-project/resolver-service/Dockerfile) carries the Lambda Web Adapter, pinned circuit, native prover, witness solver, and CRS. | Routes `GET /{sender}/{data}`, `POST /`, `GET /health`; CORS; no response caching; reserved concurrency and edge throttle sized after proof benchmarks. The HTTP API integration has a [30-second maximum](https://docs.aws.amazon.com/apigateway/latest/developerguide/http-api-quotas.html). |
| Shared state | Private Postgres stores nonce allocation, SIPA records, scan cursor, token set, and watcher heartbeat. RDS Proxy bounds gateway connection fanout. | TLS with verified CA, encryption, backup and deletion protection. SG admits only gateway and watcher. Avoid named prepared statements, which can [pin proxy sessions](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/rds-proxy-pinning.html). |
| Rate limiter | Private Valkey shared by all gateway instances. | TLS and AUTH, gateway SG only. One node is acceptable for dev; loss of the cache makes resolves return 503. Add failover before a stricter availability target. |
| Watcher | One private EC2 host, SSM managed, running the same image in `watcher` mode under systemd. No public inbound. | Dedicated EBS filesystem for `OXIDE_RESOLVER_DATA_DIR`; stop the old process before a replacement starts. Watcher `/health` and CloudWatch telemetry gate readiness. |
| Images and secrets | ECR image selected by digest. Secrets Manager for the circuit private key, L1 RPC URL, DB URL, Redis URL, Aztec node credential, and funded L2 account secret/salt. | Separate gateway and watcher IAM roles. Gateway gets only the secrets and endpoints it uses; operator's L1 record-owner key stays with deployment operations. |

The dedicated VPC makes resolver routing, security groups, database access, and egress independently reviewable. Its service subnets use NAT for external L1/Aztec RPC and the sanctions list; its data subnets accept only resolver security groups. If a required RPC endpoint is private in another VPC, add a separately reviewed connection and routes for that specific endpoint before deployment. The watcher has outbound access but no public listener.

The watcher transfer index is [SQLite in WAL mode](../yarn-project/watcher-lib/src/sqlite_transfer_event_store.ts), while its cursor is in Postgres. A task with disposable storage could restart with an empty index and an advanced cursor, losing funder evidence. Put SQLite on local EBS and make loss/replacement of that volume an explicit recovery procedure: keep gateway readiness down, rewind the cursor below every outstanding resolution's funding block (or a reviewed safe floor), reingest transfers, and only then permit a fresh heartbeat. The current runtime does **not** automate that recovery. Do not place this SQLite file on EFS: SQLite's own [network filesystem guidance](https://www.sqlite.org/useovernet.html) warns about locking and sync reliability. Moving the transfer index into Postgres would allow a later Fargate watcher design.

## Configuration and ownership

| Gateway Lambda | Watcher host |
| --- | --- |
| `OXIDE_RESOLVER_MODE=gateway`, `OXIDE_RESOLVER_PROXY_KIND=cloudfront` | `OXIDE_RESOLVER_MODE=watcher`, `OXIDE_RESOLVER_DATA_DIR` on EBS |
| NameRegistry, Resolver, SIPAFactory addresses; L1 RPC; deposit tokens | Same contract/RPC/token inputs, plus Aztec node and Broadcaster addresses |
| Circuit private key, DB URL, Redis URL; proving thread count | DB URL, funded L2 account secret/salt, `OperationExecutor`; optional DepositSubsidy |
| Public HTTPS URL in the on-chain resolver-operator record | No public URL or inbound listener |

Use the exact pinned circuit and verification key from the [resolver pin check](../noir-projects/resolver_circuit/repin.sh) in the image. Record the image digest, proof artifact hash, verifier address, resolver address, and operator public key together. A new verification key requires a new on-chain verifier and Resolver. `OXIDE_RESOLVER_DEPOSIT_TOKENS` is pinned when the watcher first starts; adding a token requires a reviewed historical rescan.

The current config requires `OXIDE_RESOLVER_PRIVATE_KEY` even in `watcher` mode, although only the gateway proves. Split that validation before deploying so the watcher never receives the circuit key. The gateway's `OXIDE_RESOLVER_ADDRESS` must match the on-chain module named as the CCIP `sender`. The operator record's URL must point to the public CloudFront endpoint, including the `/{sender}/{data}.json` template. The operator record is updated by its own L1 EOA; the service does not need that EOA key.

## Deployment order and gates

1. **Complete the runtime build graph.** The POC has resolver source and Dockerfile but lacks several workspace manifests and generated packages the image references. Restore only the required runtime files and build the image with its pinned native prover. Run the pin check and a container proof smoke test. Measure cold and warm prove latency before setting Lambda memory, timeout, concurrency, and API throttle. [Lambda reserved concurrency](https://docs.aws.amazon.com/lambda/latest/dg/configuration-concurrency.html) caps the number of concurrent invokes.
2. **Provision private dependencies.** Use dedicated `infra/resolver` Terraform roots that own the resolver VPC, subnets, NAT, SGs and IAM roles, RDS/Proxy, Valkey, ECR/logs/alarms, watcher EBS host, Lambda/API/CloudFront. Create secret *slots* in Terraform; populate signing material outside Terraform state. Verify network access to L1 RPC, Aztec node, Secrets Manager, and the sanctions-list source from the relevant runtime.
3. **Prepare the funded-deposit path.** Deploy the L1 `OperationExecutor` and L2 Broadcaster; deploy and fund the watcher's L2 account with Fee Juice. Configure token set and scan floor before the first public resolve. Start the singleton watcher; check its cursor, transfer index, fresh heartbeat, and `/health`.
4. **Start the gateway without on-chain cutover.** Publish the Lambda alias and public HTTPS URL. Install the operator record with the gateway's public key, Portal, L2 address, and URL. From an external client, resolve a registered name through CloudFront, validate the proof through `Resolver.resolveWithProof`, and fund a test SIPA. Confirm the watcher sees the ERC20 transfer, retains funder evidence, broadcasts to L2, and the relayer sweeps it.
5. **Cut over last.** Have the NameRegistry owner call `updateResolver` only after those checks pass. The setter rejects zero, so the first pointer change cannot simply be undone by clearing it. Keep a working gateway endpoint or replacement Resolver available for recovery. Verify client discovery and watch resolve failures, proof duration, watcher lag, unscreenable funders, broadcast failures, and Fee Juice balance.

The local rehearsal's `127.0.0.1` operator URL and test scalar are not deployment inputs. The current `NameRegistry.resolver` remains zero until step 5. The staged name-stack release now deploys DepositSubsidy when the bridge has a verified price feed and passes its address to the watcher; its token reserve is funded separately.

## Terraform implementation boundary

`infra/resolver` should own the dedicated resolver network and runtime, with no TEE platform remote-state dependency. Output the VPC/subnet IDs, public gateway URL, gateway function/alias, DB and cache connection secret ARNs, watcher instance/volume IDs, and alarm names. Keep image digest and reviewed contract addresses as deployment inputs, and use a separate apply for the irreversible on-chain registry pointer. Terraform validation and a plan can be completed before AWS apply; no AWS resources have been provisioned by this design document.
