# env-registry-bucket

Private S3 bucket fronted by CloudFront with Origin Access Control, hosting the per-env registry JSON that the `update-env-registry` job appends to on every deploy and that consumer apps fetch to discover the current portal / EIF / PCR0 tuple.
