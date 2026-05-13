# oxide-tee on AWS Nitro (test rig)

CloudFormation stack for a single-instance Nitro Enclave host. Default region: `us-east-1`,
default VPC. The architecture:

```
[your dev box]                  [EC2: operator]              [Nitro enclave]
yarn ops:*  ──HTTP/HPKE──▶  proxy (Node) ──VSOCK──▶  enclave Node app
            ◀──HTTP/HPKE───┘                ◀────────┘
```

The EC2 carries only `nitro-cli`, Docker, Node 24, and a tiny stdlib-only HTTP→VSOCK proxy.
**No `@aztec` deps land on the EC2.** The operator can read every file on the box and still
learn nothing about clients' requests because they're HPKE-sealed by the time they hit the
proxy.

## Prereqs

- AWS CLI v2 with credentials that can create EC2/EIP/IAM/SecurityGroup resources.
- An EC2 key pair in the target region:
  ```bash
  aws ec2 create-key-pair --key-name oxide-tee-test \
    --query KeyMaterial --output text > ~/.ssh/oxide-tee-test.pem
  chmod 600 ~/.ssh/oxide-tee-test.pem
  ```
- Docker running on your dev box (the image is shipped to the EC2 via `docker save | ssh docker load`).

## 1. Launch the EC2

```bash
aws cloudformation deploy \
  --region us-east-1 \
  --template-file enclave/aws/stack.yaml \
  --stack-name oxide-tee-test \
  --parameter-overrides KeyName=oxide-tee-test \
  --capabilities CAPABILITY_IAM

# Defaults: SSH and proxy port 8080 are open to 0.0.0.0/0. Override:
#   AllowedSshCidr=$(curl -s ifconfig.me)/32
#   AllowedHttpCidr=$(curl -s ifconfig.me)/32
```

UserData runs in ~2-3 minutes. Tail `/var/log/cloud-init-output.log` after SSHing if you
want to confirm setup completed.

Get the public IP and the SSH/proxy URLs:

```bash
aws cloudformation describe-stacks --region us-east-1 --stack-name oxide-tee-test \
  --query 'Stacks[0].Outputs' --output table
```

## 2. Push the enclave + proxy from your dev box

`enclave/aws/deploy.sh` builds the Docker image locally (with bridge context baked into PCR0),
builds the proxy bundle, streams the image to the EC2, drops the proxy tarball + systemd
units, builds the EIF on the host, and reboots into the new state.

```bash
# Bridge context — required for the EIF (gets baked into PCR0)
set -a; source yarn-project/scripts/.env; set +a

# Where to ship
export TEE_HOST=ec2-user@<PublicIp>
export TEE_KEY=~/.ssh/oxide-tee-test.pem   # default if unset

./enclave/aws/deploy.sh
```

The first push streams ~2 GB so it's bandwidth-bound (~3-5 min on a typical home connection).
Subsequent iterations only ship changed Docker layers and are much faster.

The script ends by printing the `TEE_ENCLAVE_HTTP_URL=http://...:8080/rpc` line to drop into
`yarn-project/scripts/.env`.

## 3. Run ops scripts from your dev box

Add the proxy URL to `yarn-project/scripts/.env`:

```bash
TEE_ENCLAVE_HTTP_URL=http://<PublicIp>:8080/rpc
```

Then run ops scripts as usual:

```bash
cd yarn-project
yarn workspace @oxide/scripts deploy:register-enclave
yarn workspace @oxide/scripts ops:mint-and-deposit
# ... etc
```

`TEE_ENCLAVE_HTTP_URL` is the only enclave transport setting — the same env var works for
local dev (point at the local proxy on `127.0.0.1:8080`) and production (point at the EC2
proxy). It's required: scripts throw if it's unset.

## Verifying it works

```bash
# From your dev box — should be 200 OK
curl http://<PublicIp>:8080/health

# On the EC2 — see logs
ssh -i ~/.ssh/oxide-tee-test.pem ec2-user@<PublicIp>
sudo journalctl -u oxide-tee-proxy   -f
sudo journalctl -u oxide-tee-enclave -f

# Confirm the EC2 has zero @aztec packages installed
find / -name '@aztec' -type d 2>/dev/null | grep -v /var/lib/docker
# (output should be empty)

# Confirm the wire is encrypted past `getAttestation`
sudo tcpdump -i any -A -s0 port 8080 -c 50
# request bodies are opaque base64 — no `signTokenOperation`, `nullifier`, etc.
```

## Iteration

After a code change on your dev box:

```bash
./enclave/aws/deploy.sh   # ~30s if only Docker layers near the top changed
```

The script always rebuilds the enclave image and the proxy bundle.

## Fallback access

If SSH stops working, Session Manager works as long as the instance is running:

```bash
aws ssm start-session --region us-east-1 --target $(aws cloudformation describe-stacks \
  --region us-east-1 --stack-name oxide-tee-test \
  --query 'Stacks[0].Outputs[?OutputKey==`InstanceId`].OutputValue' --output text)
```

## Teardown

```bash
aws cloudformation delete-stack --region us-east-1 --stack-name oxide-tee-test
aws cloudformation wait stack-delete-complete --region us-east-1 --stack-name oxide-tee-test
```

Releases the Elastic IP, terminates the instance, deletes the security group + IAM role.
The key pair persists (created out-of-band); delete with
`aws ec2 delete-key-pair --key-name oxide-tee-test` if you want.

## What's installed by UserData

- `aws-nitro-enclaves-cli` + dev headers
- Docker (`nitro-cli build-enclave` uses it locally)
- Node 24 (for the proxy)
- `socat`, `jq`
- Allocator pre-configured: 2 vCPU, 4 GB (matches the enclave systemd unit's `--cpu-count 2 --memory 4096`). Nitro requires enclave memory ≥ ~4× the Docker image size; the current ~666 MB image needs ≥ ~2.7 GB, 4 GB is ~6× and leaves headroom for growth.
- `ec2-user` is in `ne` and `docker` groups

The host has no compilers, no yarn, and no `@aztec/*` dependencies. The operator host runs
zero TypeScript that handles user-side data.

## Sizing

`c5.xlarge` (default) = 4 vCPU / 8 GB — the Nitro Enclaves vCPU minimum. With the enclave
pulling 2 vCPU / 4 GB, the host has 2 vCPU / ~4 GB free at runtime, enough for the proxy +
Docker idle (the proxy is single-threaded Node, ~tens of MB resident). During EIF builds
the deploy script stops the allocator first, so `linuxkit` gets the full 8 GB temporarily
for in-memory image decompression — comfortable for the 666 MB image.

If you outgrow this:
- `m5.xlarge` / `m6i.xlarge`: 4 vCPU / 16 GB. Same 2 host vCPUs, much more host RAM.
- `c5.2xlarge`: 8 vCPU / 16 GB. Previous default — go back here only if the image grows
  enough that 4 GB stops being comfortable enclave-side, or if the host needs more vCPUs.
