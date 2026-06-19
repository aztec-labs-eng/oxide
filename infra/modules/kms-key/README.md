# kms-key

Customer-managed KMS key + alias (30-day deletion window, rotation on).

Key-policy attachment is left to the caller, since this repo's two keys differ:

- Pass `policy_json` for an inline policy (the simple root-only case — the Terraform-state key).
- Leave `policy_json` null and attach an `aws_kms_key_policy` at the call site when the policy must reference resources that depend on this key (the app key's CloudFront-Decrypt grant references distribution ARNs, which inline would form a create-time cycle).
