# oxide-tee on AWS Nitro

Single-instance Nitro Enclave host for the oxide-tee enclave. Region `us-east-1`, default VPC.

```
[your dev box]                  [EC2: operator]              [Nitro enclave]
yarn ops:*  ──HTTP/HPKE──▶  proxy (Node) ──VSOCK──▶  enclave Node app
            ◀──HTTP/HPKE───┘                ◀────────┘
```

The EC2 carries only `nitro-cli`, Docker, Node, and a tiny stdlib-only HTTP→VSOCK proxy. **No `@aztec` deps land on the EC2.** The operator can read every file on the box and still learn nothing about clients' requests because they're HPKE-sealed by the time they hit the proxy.

## How the host is provisioned

The host is terraform, not CloudFormation. `terraform/modules/nitro-host` (instantiated in `terraform/envs/dev`) owns the EC2 instance, its IAM instance profile (SSM + ECR read-only), security group, EIP, and the boot-time UserData that installs `nitro-cli`, Docker, Node, `socat`, `jq` and configures the Nitro allocator. Apply it with the rest of the env:

```bash
cd terraform/envs/dev
terraform apply
```

The instance is tagged `Name=oxide-tee-dev-host`; everything downstream discovers it by that tag rather than a hardcoded id, so an instance replacement (e.g. an AMI bump) is transparent.

## Deploy the enclave

`enclave/aws/deploy.sh` is the local mirror of cd-dev's `register-enclave` job: it builds the enclave + proxy images, pushes them to ECR, then runs `enclave/aws/host_stage.sh` on the host over SSM (build EIF → install units → start services → `/health`). Both paths share `host_stage.sh` and `lib.sh`, so a green local run is real evidence the cd-dev path will work — run it to build confidence before cutting a release tag.

```bash
# Bridge context — baked into PCR0 by enclave/build.sh
set -a; source yarn-project/scripts/.env; set +a

# Uses --profile oxide and the oxide-tee-dev-host instance by default
./enclave/aws/deploy.sh
```

No SSH key or host address is needed: image delivery is ECR (the host pulls with its instance profile), and orchestration is SSM. The script prints the PCR0, the EIF sha256, the proxy URL, and the exact `deploy:register-enclave` command to run next.

Override the AWS profile or target host via env:

```bash
AWS_PROFILE=other NITRO_HOST_NAME_TAG=oxide-tee-dev-host ./enclave/aws/deploy.sh
```

## Register + run ops

Point the scripts at the proxy and register the enclave on the portal:

```bash
cd yarn-project
export TEE_ENCLAVE_HTTP_URL=http://<PublicIp>:8080/rpc
yarn workspace @oxide/scripts deploy:register-enclave --env dev --portal <PORTAL_ADDRESS>
yarn workspace @oxide/scripts ops:mint-and-deposit
# ... etc
```

`TEE_ENCLAVE_HTTP_URL` is the only enclave transport setting — the same env var works for local dev (point at `127.0.0.1:8080`) and a deployed host. Scripts throw if it's unset.

## Verifying it works

```bash
# From your dev box — should be 200 OK
curl http://<PublicIp>:8080/health

# Confirm the EC2 has zero @aztec packages installed
find / -name '@aztec' -type d 2>/dev/null | grep -v /var/lib/docker
# (output should be empty)

# Confirm the wire is encrypted past `getAttestation`
sudo tcpdump -i any -A -s0 port 8080 -c 50
# request bodies are opaque base64 — no `signTokenOperation`, `nullifier`, etc.
```

## Debugging access

The instance profile carries `AmazonSSMManagedInstanceCore`, so Session Manager works without SSH:

```bash
inst=$(aws --profile oxide ec2 describe-instances \
  --filters "Name=tag:Name,Values=oxide-tee-dev-host" "Name=instance-state-name,Values=running" \
  --query 'Reservations[0].Instances[0].InstanceId' --output text)
aws --profile oxide ssm start-session --target "$inst"

# Then on the host:
sudo journalctl -u oxide-tee-proxy   -f
sudo journalctl -u oxide-tee-enclave -f
```

SSH also works against the terraform key pair (`ec2_key_name = "oxide-tee-dev"`) if the security group's SSH ingress is open to your IP.

## Sizing

`c5.xlarge` = 4 vCPU / 8 GB — the Nitro Enclaves vCPU minimum. With the enclave pulling 2 vCPU / 4 GB, the host keeps 2 vCPU / ~4 GB free at runtime, enough for the proxy + idle Docker. `host_stage.sh` frees the allocator's hugepages before building, so `linuxkit` gets the full 8 GB temporarily for in-memory image decompression. If you outgrow this, `m5.xlarge` / `m6i.xlarge` (4 vCPU / 16 GB) keeps the same 2 host vCPUs with more RAM; `c5.2xlarge` (8 vCPU / 16 GB) adds host vCPUs. Set `instance_type` on the `nitro-host` module.
