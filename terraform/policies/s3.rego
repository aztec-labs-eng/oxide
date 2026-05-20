package terraform.s3

# Conftest policies for `terraform show -json` output. Catch any
# `aws_s3_bucket` (including hand-rolled ones that skip the secure-bucket
# wrapper) that lacks the four ancillary controls we require.
#
# Run with:
#   terraform show -json plan.bin | conftest test -p terraform/policies -

import rego.v1

# ---------- helpers ----------

bucket_changes contains change if {
	some change in input.resource_changes
	change.type == "aws_s3_bucket"
	not "delete" in change.change.actions
}

# A bucket address is "supported" if some sibling resource of the expected
# type carries the same root local-name. The companion resources are keyed
# by `bucket = aws_s3_bucket.<name>.id`, so addresses share the suffix.
sibling_present(bucket_address, sibling_type) if {
	some sibling in input.resource_changes
	sibling.type == sibling_type
	expected_prefix := replace(bucket_address, "aws_s3_bucket", sibling_type)
	startswith(sibling.address, expected_prefix)
}

# ---------- rules ----------

deny contains msg if {
	some bucket in bucket_changes
	not sibling_present(bucket.address, "aws_s3_bucket_server_side_encryption_configuration")
	msg := sprintf("S3 bucket %s has no server-side-encryption-configuration. Use module.secure-bucket or add aws_s3_bucket_server_side_encryption_configuration.", [bucket.address])
}

deny contains msg if {
	some bucket in bucket_changes
	not sibling_present(bucket.address, "aws_s3_bucket_public_access_block")
	msg := sprintf("S3 bucket %s has no public-access block. Use module.secure-bucket or add aws_s3_bucket_public_access_block with all four toggles=true.", [bucket.address])
}

deny contains msg if {
	some bucket in bucket_changes
	not sibling_present(bucket.address, "aws_s3_bucket_versioning")
	msg := sprintf("S3 bucket %s has no versioning resource. Use module.secure-bucket or set aws_s3_bucket_versioning.status=Enabled.", [bucket.address])
}

deny contains msg if {
	some bucket in bucket_changes
	not sibling_present(bucket.address, "aws_s3_bucket_ownership_controls")
	msg := sprintf("S3 bucket %s has no ownership-controls resource. Use module.secure-bucket or set object_ownership=BucketOwnerEnforced.", [bucket.address])
}

# Public-access block must have all four toggles=true unless the bucket name
# is on the explicit whitelist (env registry only).
public_access_whitelist := {
	"oxide-env-registry-dev",
	"oxide-env-registry-staging",
	"oxide-env-registry-prod",
}

deny contains msg if {
	some block in input.resource_changes
	block.type == "aws_s3_bucket_public_access_block"
	not "delete" in block.change.actions
	bucket_name := block.change.after.bucket
	not bucket_name in public_access_whitelist
	some toggle in ["block_public_acls", "block_public_policy", "ignore_public_acls", "restrict_public_buckets"]
	block.change.after[toggle] != true
	msg := sprintf("S3 bucket %s: public-access-block.%s must be true (bucket not on the explicit env-registry whitelist).", [bucket_name, toggle])
}
