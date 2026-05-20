# secrets

AWS Secrets Manager wrapper (one secret per call) that owns the metadata but never the value — secret material is set out-of-band so plaintext never lands in Terraform state, plan output, or PR diffs.
