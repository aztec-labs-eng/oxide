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
- Docker running on your dev box (we ship the image to the EC2 via `docker save`).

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

UserData runs in ~2-3 minutes (only nitro-cli + Docker + Node 24 install — no aztec deps,
no native compile tools). Tail `/var/log/cloud-init-output.log` after SSHing if you want
to confirm setup completed.

Get the public IP and the SSH/proxy URLs:

```bash
aws cloudformation describe-stacks --region us-east-1 --stack-name oxide-tee-test \
  --query 'Stacks[0].Outputs' --output table
```

## 2. Push the enclave + proxy from your dev box

`enclave/aws/deploy.sh` does it all — builds the Docker image locally with bridge context
baked in, builds the proxy bundle, streams the image to the EC2 (`docker save | ssh ec2 docker load`,
no ECR), drops the proxy tarball + systemd units, builds the EIF on the host, restarts both
services.

```bash
# Bridge context — required for the EIF (gets baked into PCR0)
set -a; source yarn-project/scripts/.env; set +a

# Where to ship
export TEE_HOST=ec2-user@<PublicIp>
export TEE_KEY=~/.ssh/oxide-tee-test.pem   # default if unset

./enclave/aws/deploy.sh
```

The first push streams ~2 GB so it's bandwidth-bound (~3-5 min on a typical home connection).
Subsequent iterations only ship changed Docker layers, so they're much faster.

The script ends by printing the `TEE_ENCLAVE_HTTP_URL=http://...:8080/rpc` line you need to
drop into `yarn-project/scripts/.env`.

## 3. Run ops scripts from your dev box

Add the proxy URL to `yarn-project/scripts/.env`:

```bash
TEE_ENCLAVE_HTTP_URL=http://<PublicIp>:8080/rpc
```

Then everything is the same as local-dev — but going through the real enclave:

```bash
cd yarn-project
yarn workspace @oxide/scripts deploy:register-enclave
yarn workspace @oxide/scripts ops:mint-and-deposit
# ... etc
```

`enclaveTransportFromEnv` picks `HttpTransport` when `TEE_ENCLAVE_HTTP_URL` is set, in
preference to `TEE_ENCLAVE_VSOCK_CID` and `TEE_ENCLAVE_TCP_HOST`.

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

If only the proxy changed (rare), redeploy is the same script — it always rebuilds both.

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
- Allocator pre-configured: 2 vCPU, 10 GB (matches the enclave systemd unit's `--cpu-count 2 --memory 10240`). Nitro demands enclave memory ≥ ~4× the Docker image size; our ~2 GB image needs ≥ 8 GB.
- `ec2-user` is in `ne` and `docker` groups

What's **not** installed: gcc/g++/make/python3, yarn, any `@aztec/*` dependencies. The
operator host runs zero TypeScript that handles user-side data.

## Sizing notes

c5.2xlarge = 8 vCPU / 16 GB (default). With the enclave pulling 2 vCPU / 10 GB, the host has
6 vCPU / ~6 GB free at runtime — enough for the proxy + Docker idle. During EIF builds the
deploy script stops the allocator first, so linuxkit gets the full 16 GB temporarily.

We started on c5.xlarge (8 GB) and hit OOM during EIF builds: the allocator reserves 4 GB of
hugepages at boot, leaving only ~3.6 GB for linuxkit's in-memory image decompression. The
deploy script works around this by stopping the allocator before the build, but the margin
is uncomfortable. c5.2xlarge gives proper headroom.

If you want to slim the image enough to fit comfortably on c5.xlarge, the prior README round
covered options (production-only yarn install, drop unused workspaces). For now, paying ~$0.34/hr
instead of ~$0.17/hr is the simpler trade.
