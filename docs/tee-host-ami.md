# Shared TEE host AMI

`infra/root` defines one shared TEE **host** AMI per environment. The Image Builder
component installs stable host tools, bakes and tests an AL2023 x86_64 image,
and exposes its AMI ID as the `tee_host_ami_id` Terraform output and the SSM
String parameter `/oxide/<environment>/shared/tee-host/ami`. The builder is implemented
and was applied in the dev account on 2026-09-28. Its current output is
`ami-054baa8294b59c26a`; the Image Builder test passed and the SSM read-back
matched. It has not been smoke-tested on a real enclave-capable instance.

The AMI does not contain an EIF, proxy, or host runtime bundle. Those change
with each release. `infra/tee/releases` still takes the exact `amiId` pinned
in a reviewed release lock and never reads the current SSM value during a plan.

## Bake inputs and contents

The current reviewed inputs are the AWS-owned AL2023 x86_64 AMI
`ami-07524133e69bdba59` in `eu-west-2`, Node `24.21.0`, and the official
SHA256 of `node-v24.21.0-linux-x64.tar.gz`:
`6e1db87ef58b8819e5d5402eff1536491b18edd8eb7bee5ef7897876e88dc5ff`.
The Node binary is installed at `/usr/bin/node`. The component also installs
`awscli-2`, `aws-nitro-enclaves-cli`, `socat`, `tar`, and `curl-minimal`; AL2023 supplies
systemd utilities. The build and test phases check the commands, allocator
configuration, and allocator unit. Docker, `jq`, CloudWatch Agent, and
logrotate are not used by the current [`tee-host`](../tee-host/README.md)
runtime and are not installed for it.

The temporary `t3.medium` build and test instances cannot launch a Nitro
Enclave. The component verifies that the allocator unit exists but leaves it
disabled on those instances. The release host's `boot-tee prepare` restarts the
allocator before starting an enclave. A real launch requires a separate smoke
test on an enclave-capable instance with the reviewed release artifacts.

The build uses a public-IP subnet in the dev account's default VPC, with a
dedicated outbound build security group. The selected subnet, parent AMI,
Node version, checksum, and bake revision are root variables. The parent AMI
pins AL2023's package repository version; a new OS update requires selecting
a newer parent, not merely rerunning the same bake.

## Lifecycle and release handoff

The first root apply waits for Image Builder to finish; the Terraform create
timeout is 90 minutes. Ordinary root applies reuse the image. Image Builder
recipes are immutable, so increment `tee_host_bake_revision` with every
component, package, parent, or Node change. A new revision creates a new
recipe and image. Terraform then publishes the resulting AMI ID to the output
and SSM parameter. It does not automatically deregister older EC2 AMIs.

After applying, read back and validate the SSM value:

```sh
AWS_PROFILE=zkmoney-dev TARGET_ENVIRONMENT=dev node infra/tee/resolve_host_ami.mjs
```

This read-back matters because AWS validates SSM `aws:ec2:image` values
asynchronously. The resolver checks the caller account and confirms the AMI is
private, available, x86_64, and owned by the environment's account in its region.
The TEE release workflow always reads this SSM value and passes the validated
ID to `prepare_lock --ami-id`. For a manual reviewed rollback, an operator can
pass a historical ID to `resolve_host_ami.mjs --ami-id`; it performs the same
checks. The resulting lock pins that exact ID, so a later bake cannot change
an already reviewed release.

Keep old AMIs and their EBS snapshots while a release lock or live launch
template refers to them. Deregister and remove them only after those
references are gone.
