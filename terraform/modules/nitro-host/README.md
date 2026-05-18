# nitro-host

Single-instance, Nitro-Enclaves-capable EC2 host for the oxide-tee enclave. Hand-port of the legacy `enclave/aws/stack.yaml` CloudFormation template.

## What it provisions

- IAM role + instance profile via [`secure-role`](../secure-role/). `AmazonSSMManagedInstanceCore` is attached so Session Manager and Run Command both work without a public-key fall-back.
- Security group: inbound TCP/22 (SSH) and TCP/`proxy_port` (default 8080) from the configured CIDRs; outbound all (explicit, matches the AWS default).
- One EC2 instance (default `c5.xlarge` — Nitro Enclaves require >= 4 vCPU) with `enclave_options.enabled = true`, gp3 root volume (KMS-encrypted, defaults to the AWS-managed `alias/aws/ebs` key), IMDSv2 required.
- UserData that installs `nitro-cli` + Docker + Node + `socat`, configures the enclave allocator, and enables the base services. No `@aztec` deps land on the host — operator scripts run from the dev box.
- Optional Elastic IP (default on) so the public IP survives stop/start.

The actual EIF and HTTP→VSOCK proxy are pushed by `enclave/aws/deploy.sh` (legacy path) or the cd-dev `register-enclave` job (SSM Run Command path).

## Usage

```hcl
module "nitro_host" {
  source        = "../../modules/nitro-host"
  name          = "tee-dev"
  key_name      = "oxide-tee-dev"
  instance_type = "c5.xlarge"

  allowed_ssh_cidr  = "203.0.113.42/32"
  allowed_http_cidr = "0.0.0.0/0"
}

output "tee_public_ip" {
  value = module.nitro_host.public_ip
}
```

## Migrating from the legacy CFN stack

The existing `oxide-tee-test` CloudFormation stack and this module **coexist with different resource names** — there is no in-place terraform-import path, because:

1. CFN-generated IAM role names (`oxide-tee-test-Role-XXXX`) don't match the `oxide-<name>-host` convention enforced by `secure-role`.
2. The CFN stack omits the explicit egress rule that this module declares; importing would drift on every plan.
3. The CFN stack uses the implicit AWS-default EBS encryption settings; this module forces `encrypted = true` on the root volume regardless of account defaults.

The migration is a destroy + recreate:

```sh
# 1. Capture anything you want to preserve.
aws cloudformation describe-stacks --stack-name oxide-tee-test --profile oxide \
  --query 'Stacks[0].Outputs' > /tmp/oxide-tee-test-outputs.json

# 2. Delete the CFN stack.
aws cloudformation delete-stack --stack-name oxide-tee-test --profile oxide
aws cloudformation wait stack-delete-complete --stack-name oxide-tee-test --profile oxide

# 3. terraform apply this module in terraform/envs/dev (or your environment).
( cd terraform/envs/dev && terraform apply )

# 4. Update TEE_ENCLAVE_HTTP_URL in scripts/.env to the new EIP, run
#    `enclave/aws/deploy.sh` once to push the EIF + proxy bundle, then run
#    the smoke check.
```

Dev tolerates the brief downtime (the dev EOA owns no real value); staging and production will get a multi-AZ rolling-upgrade path in a later phase.

## Knobs worth knowing about

| Variable                  | Why you'd change it                                                    |
| ------------------------- | ---------------------------------------------------------------------- |
| `name`                    | Pick something stable per env. Resource names rebuild on change.       |
| `instance_type`           | Bump to `c5.2xlarge` if the enclave starts paging during EIF unpack.   |
| `enclave_cpu_count` / `enclave_memory_mib` | Adjust if the EIF grows past 1 GiB (allocator must hold ~4× the image during boot). |
| `allowed_ssh_cidr`        | Lock to `<your-ip>/32` for prod-like envs.                             |
| `root_volume_kms_key_id`  | Set a CMK ARN when you need per-tenant key isolation.                  |
| `allocate_eip`            | `false` if you front the host with an NLB later (the EIP becomes dead weight). |
| `node_major_version`      | Bump in lockstep with `yarn-project`'s engine pin.                     |

## Why no terraform-import

The plan in `devops.md` §5 Phase 3.1 originally called for terraform-import from the live CFN stack, gated on an empty `terraform plan` diff. We deviated for the reasons above (naming, egress, encryption), and the migration runbook is the documented substitute. The behavior-equivalence guarantee still holds: after the destroy + recreate, `enclave/aws/deploy.sh` + the existing smoke flow must pass end-to-end.
