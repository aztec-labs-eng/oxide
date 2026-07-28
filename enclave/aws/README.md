# oxide-tee on AWS Nitro

Single-instance Nitro Enclave host for the oxide-tee enclave. Region `us-east-1`, default VPC.

```
[your dev box]                  [EC2: operator]              [Nitro enclave]
yarn ops:*  ──HTTP/HPKE──▶  proxy (Node) ──VSOCK──▶  enclave Node app
            ◀──HTTP/HPKE───┘                ◀────────┘
```

The EC2 carries only `nitro-cli`, Docker, Node, and a tiny stdlib-only HTTP→VSOCK proxy. **No `@aztec` deps land on the EC2.** The operator can read every file on the box and still learn nothing about the _contents_ of clients' requests because they're HPKE-sealed by the time they hit the proxy.

HPKE hides content, not length, so the operator can read each request/response _byte size_ off the plain-HTTP wire. Response size scales with array counts (created notes, withdrawals, spent+deposit nullifiers), so the operator can fingerprint the operation type and recover those counts. This is acceptable: the same counts are public in the eventual L2 tx effects, so the size oracle reveals nothing the chain doesn't already publish. No application-layer padding is applied.

This directory is the host-side staging toolkit the deploy drives over SSM: `lib.sh` (SSM orchestration helpers), `host_stage.sh` (turns a pushed image into a running enclave on the host), and the three systemd units.

## How a host is deployed

There is no standing host. The infra account bootstrap provisions only a **launch template** (+ security group, host IAM role, instance profile); no instance runs until a deploy needs one.

The 03-enclave step of `deploy/deploy` (`steps/enclave.ts`, whose host orchestration lives in `deploy/enclave-stage.sh`) owns the per-version host lifecycle:

1. Build the `oxide-tee` + `oxide-tee-proxy` images with this version's portal context baked into PCR0 (portal, L1 chain id, L2 token, rollup version), push to ECR.
2. Launch-or-reuse a host from the shared launch template, tagged `Name=oxide-tee-<env>-<version>-host` + `oxide:tier=tee-host`, and wait for SSM registration + cloud-init.
3. Stage the EIF over SSM (`oxide::ssm_run_host_stage` in `lib.sh` → `host_stage.sh`): build the EIF on the host (where the real PCR0 emerges), install the units, start services, return `pcr0` + `eifSha256`.
4. Gate on external `/health`, then publish `pcr0` + `enclave-url` to version SSM.

The EIF is **always** built on the Nitro host, never a laptop, so no dev box needs `nitro-cli`; local Docker only builds/pushes the wrapper images. Downstream discovers the host by its `Name` tag, so a host replacement (e.g. `deploy/deploy teardown --version <v>` then redeploy) is transparent.

## Register + run ops

`deploy/deploy --only 04-register --version <v>` registers the staged enclave on the portal (attestation → L1 → L2 consume); `deploy/deploy --only 09-smoke --version <v>` runs a deposit→claim→balance round-trip. For ad-hoc ops against a running enclave, point the scripts at its proxy:

```bash
cd yarn-project
export TEE_ENCLAVE_HTTP_URL=http://<host-ip>:8080/rpc
yarn workspace @oxide/scripts ops:mint-and-deposit alice 1000
# ... etc
```

`TEE_ENCLAVE_HTTP_URL` is the only enclave transport setting — the same env var works for local dev (point at `127.0.0.1:8080`) and a deployed host. Scripts throw if it's unset.

## Verifying it works

```bash
# From your dev box — should be 200 OK
curl http://<host-ip>:8080/health

# Confirm the EC2 has zero @aztec packages installed
find / -name '@aztec' -type d 2>/dev/null | grep -v /var/lib/docker
# (output should be empty)

# Confirm the wire is encrypted past `getAttestation`
sudo tcpdump -i any -A -s0 port 8080 -c 50
# request bodies are opaque base64 — no plaintext operation payloads
```

## Debugging access

The instance profile carries `AmazonSSMManagedInstanceCore`, so Session Manager works without SSH:

```bash
inst=$(aws --profile oxide ec2 describe-instances \
  --filters "Name=tag:Name,Values=oxide-tee-dev-<version>-host" "Name=instance-state-name,Values=running" \
  --query 'Reservations[0].Instances[0].InstanceId' --output text)
aws --profile oxide ssm start-session --target "$inst"

# Then on the host:
sudo journalctl -u oxide-tee-proxy   -f
sudo journalctl -u oxide-tee-enclave -f
```

## Sizing

`host_stage.sh` sizes the enclave from the host: 2 vCPUs and 3 GiB stay with the host (proxy + idle Docker), everything else goes to the enclave; hosts with less than 7 GiB of RAM are rejected. It writes the allocator config and the enclave unit's env file from the same numbers, and frees the allocator's hugepages before building so `linuxkit` has RAM headroom for in-memory image decompression. `c5.xlarge` (4 vCPU / 8 GB, the Nitro Enclaves vCPU minimum) gives the enclave 2 vCPU / ~4.7 GB. The instance type is set on the launch template in infra (modules/tee-host-template).
