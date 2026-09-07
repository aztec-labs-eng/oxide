# static-site

Private S3 bucket + CloudFront with Origin Access Control. Two modes via inputs:

- **Routed SPA** (default): `spa_fallback = true` rewrites 403/404 to `/index.html` (200) for deep links; the writer syncs assets (`allow_writer_delete = true`).
- **Path-served single file**: `spa_fallback = false`, `default_root_object = ""` (a bare `/` 404s rather than silently 200-ing), `allow_writer_delete = false` (the bucket policy withholds `DeleteObject`). Used for the deployment-env manifest `<deployment-env>.v4.json`.

The bucket is private in both modes: no public access, and the bucket policy grants read to CloudFront through the OAC alone. `secure-bucket` default-encrypts every object with the KMS key; the bucket-policy write grant is additionally conditional on the caller sending the `aws:kms` header.
