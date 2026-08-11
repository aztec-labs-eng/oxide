# oxide-tee fleet on AWS Nitro

Per-version fleet of Nitro Enclave hosts behind an identity-addressed router. Region `us-east-1`, default VPC.

```
                        public subnets          │ private subnets (no public IPs, NAT egress)
[client] ──HTTP/HPKE──▶ ALB ──▶ router (Fargate)│──▶ host proxy ──VSOCK──▶ enclave
                                   │  x-oxide-tee → host lookup (Cloud Map, private IP)
                                   └─ no header → healthy enclaves, round-robin
                                                │
                      registrar Lambda (in-VPC) ┘ getAttestation at boot
```

Hosts hold no public address and their security group admits exactly two sources — the router and the registrar Lambda — so the ALB is the only route in from the internet. Host egress (EIF from S3, ECR, SSM, package mirrors) and the registrar's (L1 RPC, Aztec node, CRS) leave through one shared NAT gateway; S3 rides a free gateway endpoint instead. The NAT's Elastic IP is published at `/oxide/<deployment-env>/shared/fleet/nat-public-ip` — allow-list it on any RPC provider that filters by source.

Each host runs one enclave. The enclave's keys exist only in its memory, so every request sealed for enclave K must reach the host holding K — the router resolves the `x-oxide-tee` header against Cloud Map (`TEE_ADDRESS` attribute). Requests without the header (`getAttestation`) rotate round-robin over the healthy enclaves; that choice is the fleet's load-balancing decision, because it determines which enclave the client's sealed calls will name. The router, like the host proxy, only ever moves ciphertext.

Each client IP also gets an ingress byte budget, metered fleet-wide in the `oxide-tee-ip-budget-<deployment-env>` DynamoDB table: the router reserves a request's Content-Length before it forwards, settles with the bytes it actually streamed, and answers 429 once the window's budget is spent. This is the fleet's DoS knob for request size: bytes-per-IP bounds host and enclave memory, and a max-size frame also costs tens of seconds of enclave CPU. The ceiling is the SSM parameter `/oxide/<deployment-env>/shared/fleet/ip-budget-mb` (default 2048 per hour), re-read each minute — `aws ssm put-parameter --name ... --overwrite --value <mb>` tunes the live fleet without a deploy. An unreachable table fails open: the budget must never couple fleet availability to DynamoDB.

## Host lifecycle

There is no standing host and no host-side build. The 03-enclave-fleet step builds the EIF **locally** (`nitro-cli build-enclave` in Docker — measuring PCR0 needs the Docker daemon, not Nitro hardware), uploads it plus this directory's boot bundle to the fleet EIF bucket, and creates the version's launch template + ASG (capacity 0).

**Scale-out.** Hosts launch from the fleet host AMI. Boot installs nothing from the internet; its only dependencies are S3 and ECR. A new instance's user-data pulls the boot bundle and runs `fleet_boot.sh`: download + sha-check the EIF, start the enclave/bridge/proxy units, capture the boot enclave's pubkey to `/var/lib/oxide-tee/boot-identity`. The instance freezes in `Pending:Wait` (launch lifecycle hook) until the version's registrar Lambda registers its enclave on L1, consumes the signer on L2, admits it to Cloud Map, and releases the hook. 04-register approves the locally-measured PCR0 (then renounces), so instance registration is permissionless — the registrar's key pays gas and holds no other authority. That key is shared by every version's registrar, so concurrent registrations serialize their L1 sends on a DynamoDB lease keyed by sender address (`oxide-l1-lock-<deployment-env>`) to keep the account nonce race-free.

**Health.** `oxide-tee-probe.timer` runs `fleet_probe.sh` every 10s, which sends a real `getAttestation` RPC through the proxy (via `fleet_attestation.mjs`, since the wire format is length-prefixed frames). Three consecutive failures, or an attested pubkey different from the boot capture (the enclave restarted — its registered identity died with the old memory), condemn the instance: Cloud Map health goes UNHEALTHY and `autoscaling set-instance-health` hands it to the ASG for replacement through the same registration path. In-place recovery is never attempted because it is impossible.

**Scale-in.** `fleet_drain.sh` polls the IMDS target-lifecycle-state; on `Terminated` it flips the Cloud Map record to `DRAINING=true` (routers stop handing out this identity but keep resolving sealed calls already addressed to it), waits `DRAIN_GRACE_SECONDS`, deregisters, lingers past the routers' discovery-cache TTL, and only then releases the termination hook — so no router still resolves the IP when the instance dies. Clients that race the drain recover by re-fetching an attestation and re-sealing.

Capacity is manual: 04-register sets the deployment env profile's floor; anything above it is `aws autoscaling set-desired-capacity`. The router exports its metrics with `@oxide/telemetry` to the env's private OTel collector, which lands them in the CloudWatch `Oxide` namespace (`oxide.tee_router.*`: request count/duration/active, routable targets, discovery age and failures, upstream failures; see `yarn-project/telemetry`). The router task itself holds no metric-write permissions — the collector's task role is the account's only metric-write identity. Budget refusals show up as `oxide.tee_router.request.count` with `oxide.tee_router.outcome=budget_denied` (sustained non-zero means an attack or a budget set too low).

**Dashboard.** `oxide-tee-router-<deployment-env>` (CloudWatch, Terraform-owned in `infra/modules/tee-fleet/dashboard.tf`) shows traffic by outcome, latency (EMF avg/max — no percentiles), routable capacity, active requests, discovery freshness/failures, and the collector heartbeat, across all versions via Metrics Insights. If the heartbeat flatlines, the silence in the other widgets is the metrics pipeline, not the fleet.

**Alarms.** All fire into the deployment env SNS topic `oxide-tee-fleet-alarms-<deployment-env>` (subscribe it or nothing pages). Env-level, Terraform-owned: registrar ETH low (the registrar key is shared deployment-env-wide) and the collector heartbeat. Per-version, created by the deploy (03: `discovery-stale`, `registrar-errors`, `alb-5xx`, `fee-juice-low`; 04-register once the fleet is up: `tee-routable`, `below-floor`) and deleted by teardown. The deploy also sweeps the retired `unroutable` / `stale-discovery` alarms of every version in the env (their source metrics are gone, and `ignore` missing-data would freeze them in their last state). When they fire:

- `tee-routable` — no healthy non-draining enclave as the routers see it, **or the version's telemetry is missing** (the alarm breaches on missing data; the routable gauge exports every minute regardless of traffic). Expected during a redeploy of the version (the deploy drains the fleet to zero first). First response: check the ASG and the router service; if both are healthy, check the OTel collector.
- `discovery-stale` — a router task has not refreshed its Cloud Map view for 6+ poll intervals and may route sealed calls at dead IPs. First response: router logs for discovery errors, then Cloud Map API health.
- `below-floor` — the fleet has been under its capacity floor for 90m: registrations fail faster than replacements land. First response: registrar Lambda logs.
- `alb-5xx` — sustained 5xx at the fleet edge. First response: the dashboard's traffic-by-outcome widget, then router logs by request ID.
- `fee-juice-low` / registrar ETH low — fund the account named in the alarm description.

**Logs.** Host journals and the user-data boot log ship to CloudWatch Logs `/oxide/<deployment-env>/tee-host` (streams `<version>/<instance-id>/journal` and `.../boot`, 30-day retention) — the record that survives instance replacement; an ABANDONed boot is diagnosed from its `boot` stream. The CloudWatch agent reads files only, so `oxide-tee-journal-export.service` materialises the `oxide-tee-*` journals into the file it tails.

## Ops

```bash
# Fleet endpoint (also in /oxide/<deployment-env>/versions/<v>/enclave-url)
export TEE_ENCLAVE_HTTP_URL=http://<alb-dns>/rpc
yarn workspace @oxide/scripts ops:mint-and-deposit alice 1000

# Fleet snapshot (the same Cloud Map view the router routes from)
aws servicediscovery discover-instances --namespace-name oxide-tee-<deployment-env> --service-name tee-<version>

# One host's proxy, from your laptop — hosts have no public address, so tunnel through SSM:
aws ssm start-session --target <instance-id> \
  --document-name AWS-StartPortForwardingSession --parameters 'portNumber=8080,localPortNumber=8080'
curl http://127.0.0.1:8080/health   # proxy liveness only; does not reach the enclave

# Is the enclave itself alive, and which identity? Run the probe on the host:
aws ssm start-session --target <instance-id>
PROXY_HTTP_PORT=8080 /usr/bin/node /opt/oxide-tee-fleet/fleet_attestation.mjs   # prints its pubkey X
```

Hosts carry `AmazonSSMManagedInstanceCore`, so Session Manager works without SSH:

```bash
aws ssm start-session --target <instance-id>
journalctl -u oxide-tee-enclave -u oxide-tee-proxy -u oxide-tee-drain --since -1h
systemctl list-timers oxide-tee-probe.timer
```

Registrar Lambda logs: `/aws/lambda/oxide-tee-registrar-<deployment-env>-<version>`. Router logs: `/oxide/<deployment-env>/tee-router`. A launch that never leaves `Pending:Wait` means the registrar is failing — its hook times out after 1h and the instance is replaced; read the Lambda logs before retrying anything.
