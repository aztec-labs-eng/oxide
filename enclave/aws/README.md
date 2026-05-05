# oxide-tee on AWS Nitro (test rig)

CloudFormation stack for a single-instance Nitro Enclave host. One command to launch, one to
tear down. Default region: `us-east-1`. Lands in the default VPC.

## Prereqs

- AWS CLI v2 configured with credentials that can create EC2/EIP/IAM/SecurityGroup resources.
- An EC2 key pair in the target region:
  ```bash
  aws ec2 create-key-pair --key-name oxide-tee-test \
    --query KeyMaterial --output text > ~/.ssh/oxide-tee-test.pem
  chmod 600 ~/.ssh/oxide-tee-test.pem
  ```

## Launch

```bash
aws cloudformation deploy \
  --region us-east-1 \
  --template-file enclave/aws/stack.yaml \
  --stack-name oxide-tee-test \
  --parameter-overrides KeyName=oxide-tee-test \
  --capabilities CAPABILITY_IAM

# To lock SSH to your current IP instead, add: AllowedSshCidr=$(curl -s ifconfig.me)/32
```

Get the SSH line:
```bash
aws cloudformation describe-stacks --region us-east-1 --stack-name oxide-tee-test \
  --query 'Stacks[0].Outputs[?OutputKey==`SshCommand`].OutputValue' --output text
```

UserData takes ~3-5 minutes to finish on first boot (yum updates + NodeSource install). Tail
`/var/log/cloud-init-output.log` after SSHing if you want to confirm setup completed.

## On the instance

```bash
# Push the repo (excluding bulky generated stuff)
rsync -av --exclude=node_modules --exclude=dest --exclude=.git \
  ./ ec2-user@<PublicIp>:~/oxide_poc/

# Build the EIF (sources scripts/.env for bridge context)
ssh -i ~/.ssh/oxide-tee-test.pem ec2-user@<PublicIp>
cd ~/oxide_poc/enclave
source ../yarn-project/scripts/.env
./build.sh                           # produces oxide-tee.eif + measurements.json
sudo cp oxide-tee.eif /var/lib/oxide-tee/oxide-tee.eif
sudo cp systemd/oxide-tee-enclave.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now oxide-tee-enclave

# Verify it came up
sudo nitro-cli describe-enclaves
sudo journalctl -u oxide-tee-enclave -f --since "1 minute ago"

# Run the deploy + ops scripts (same flow as local-dev, just over real VSOCK now)
cd ~/oxide_poc/yarn-project/scripts
yarn deploy:register-enclave
yarn ops:mint-and-deposit
# ... etc
```

The `TEE_ENCLAVE_VSOCK_CID` env var should be set to `16` (matching the `--enclave-cid 16` in
the systemd unit). Set it in `scripts/.env` alongside the testnet bridge context.

## Fallback access

If SSH stops working (security group lockout, key lost, whatever), Session Manager works as
long as the instance is running:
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

This releases the Elastic IP, terminates the instance, deletes the security group + IAM role.
The key pair persists (it was created out-of-band); delete with `aws ec2 delete-key-pair --key-name oxide-tee-test` if you want.

## What's installed

- `aws-nitro-enclaves-cli` + dev headers
- Docker (for `nitro-cli build-enclave`)
- Node 24 + corepack-enabled yarn
- Allocator pre-configured: 2 vCPU, 3 GB (matches the systemd unit's `--cpu-count 2 --memory 3072`)
- `ec2-user` is in `ne` and `docker` groups (re-login to take effect — first SSH may need to
  use `newgrp ne` / `newgrp docker` or `sudo` until you reconnect)

## Sizing notes

c5.xlarge = 4 vCPU / 8 GB. With the enclave pulling 2 vCPU + 3 GB, the host has 2 vCPU / 5 GB
left for the operator process, Docker layers, and the build itself. If you bump the EIF beyond
3 GB you'll need to (a) edit `allocator.yaml` here, (b) edit the `--memory` flag in the systemd
unit, and (c) potentially upsize the instance.
